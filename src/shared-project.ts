import { existsSync, lstatSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { removeAgentContext } from "./agent-context.js";
import { ensureCategoryGuide } from "./category-guide.js";
import { writeConceptIndex } from "./concepts.js";
import { DocNexusError, parseJsonArtifact } from "./errors.js";
import { SHARED_BINDING, SHARED_PROJECT_MARKER, internalPath, isSharedProjectId, libraryPath, projectMarkerPath, recordsPath, sharedHome, workspacePath } from "./layout.js";
import { ensureManagedWorkspace, inspectRecords } from "./managed-documents.js";
import { validateSharedStagedProject } from "./git-hooks.js";
import { withPathLock, withProjectLock } from "./project-lock.js";
import { manageSharedGitHooks } from "./shared-git-hooks.js";
import { linkSkills, SKILL_NAMES, unlinkSkills, type SkillsTarget } from "./skills.js";
import { assertNoPendingTextTransaction } from "./text-transaction.js";
import { runWorkspaceGit, sharedRepositoryBranch } from "./workspace-git.js";
import { assertNoSymbolicLinks, atomicWrite, readIfExists } from "./workspace-io.js";

export function findProjectRoot(cwd: string): string {
  for (let root = resolve(cwd); ; root = dirname(root)) {
    if ([join(root, SHARED_BINDING), projectMarkerPath(root)].some(path => {
      try { return Boolean(lstatSync(path)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    })) return root;
    if (existsSync(join(root, ".git"))) return root;
    if (dirname(root) === root) return resolve(cwd);
  }
}

export function sharedSetupExists(): boolean {
  return existsSync(join(sharedHome(), "repo", ".git", "docnexus-shared-branch"));
}

function validateId(value: unknown): string {
  if (!isSharedProjectId(value)) throw new DocNexusError("invalid_params", "Project names must use 1–80 lowercase letters, digits, hyphens or underscores and begin with a letter or digit.");
  return value;
}

async function readIdentity(root: string, file: string): Promise<string | undefined> {
  await assertNoSymbolicLinks(root, file);
  const text = await readIfExists(join(root, file));
  if (text === undefined) return undefined;
  const marker = parseJsonArtifact<{ format_version?: number; project_id?: string } | null>(text, "unsupported_format", file);
  if (marker?.format_version !== 1 || !isSharedProjectId(marker.project_id)) {
    throw new DocNexusError("unsupported_format", `Invalid DocNexus marker: ${join(root, file)}`);
  }
  return marker.project_id;
}

const identity = (id: string) => `${JSON.stringify({ format_version: 1, project_id: id }, null, 2)}\n`;

export function readSharedBinding(root: string): Promise<string | undefined> {
  return readIdentity(root, SHARED_BINDING);
}

export async function setupSharedRepository(remote: string, cwd: string) {
  if (!remote || remote !== remote.trim() || remote.startsWith("-") || /[\u0000-\u001f\u007f]/.test(remote)) {
    throw new DocNexusError("invalid_params", "setup requires --git-remote <url>.");
  }
  const home = sharedHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  return withPathLock(home, async (root) => {
    const repository = join(root, "repo");
    const remoteAddress = isAbsolute(remote) || /^[A-Za-z][A-Za-z0-9+.-]*:|^[^/]+:/.test(remote)
      ? remote : resolve(cwd, remote);
    const entry = await lstat(repository).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (entry) {
      const branch = await sharedRepositoryBranch(root);
      const currentRemote = (await runWorkspaceGit(repository, ["config", "--get", "remote.origin.url"])).trim();
      if (currentRemote !== remoteAddress) throw new DocNexusError("invalid_params", "DocNexus home already uses a different remote.");
      return { repository, branch, created: false, git_hooks: await installSharedHooks() };
    }
    const temporary = await mkdtemp(join(root, "clone-"));
    try {
      await runWorkspaceGit(root, ["clone", "--", remoteAddress, temporary], { timeout: 120_000 });
      if (!(await runWorkspaceGit(temporary, ["for-each-ref", "--format=%(refname)", "refs/heads/"])).trim()) {
        const refs = (await runWorkspaceGit(temporary, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/"]))
          .trim().split("\n").filter(ref => ref && ref !== "origin/HEAD");
        if (!refs.length) {
          await runWorkspaceGit(temporary, ["symbolic-ref", "HEAD", "refs/heads/main"]);
        } else {
          const remoteBranch = refs.includes("origin/main") ? "origin/main" : refs.length === 1 ? refs[0] : undefined;
          if (!remoteBranch) throw new DocNexusError("git_operation_failed", "Set the default branch of the shared remote before setup.");
          await runWorkspaceGit(temporary, ["checkout", "-b", remoteBranch.slice("origin/".length), remoteBranch]);
        }
      }
      const branch = (await runWorkspaceGit(temporary, ["symbolic-ref", "--short", "HEAD"])).trim();
      await atomicWrite(join(temporary, ".git", "docnexus-shared-branch"), `${branch}\n`);
      await rename(temporary, repository);
      return { repository, branch, created: true, git_hooks: await installSharedHooks() };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
}

async function installSharedHooks() {
  try { return await manageSharedGitHooks("install"); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`docnexus: shared Git hook setup failed: ${message}\n`);
    return { ok: false, message };
  }
}

export async function requireSharedProject(root: string, id: string): Promise<void> {
  await assertNoSymbolicLinks(sharedHome(), `repo/${id}`);
  if (await readIdentity(workspacePath(root), SHARED_PROJECT_MARKER) !== id) {
    throw new DocNexusError("project_not_initialized", `Shared project ${id} was not found in the local knowledge repository.`);
  }
}

export async function sharedProjectRoot(name: string): Promise<string> {
  const id = validateId(name);
  const home = sharedHome();
  await sharedRepositoryBranch(home);
  return withPathLock(home, async () => {
    const root = join(home, "state", id);
    await assertNoSymbolicLinks(home, `repo/${id}`);
    await assertNoSymbolicLinks(home, `state/${id}`);
    await requireSharedProject(root, id);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await withProjectLock(root, async () => {
      for (const directory of ["library", "records"]) {
        await assertNoSymbolicLinks(home, `repo/${id}/${directory}`);
        await mkdir(join(workspacePath(root), directory), { recursive: true });
      }
    });
    return root;
  });
}

export async function listSharedProjects(): Promise<string[]> {
  const home = sharedHome();
  await sharedRepositoryBranch(home);
  return withPathLock(home, async () => {
    const repository = join(home, "repo");
    const ids: string[] = [];
    for (const entry of await readdir(repository, { withFileTypes: true })) {
      if (entry.isDirectory() && isSharedProjectId(entry.name)
        && await readIdentity(join(repository, entry.name), SHARED_PROJECT_MARKER) === entry.name) ids.push(entry.name);
    }
    return ids.sort();
  });
}

export async function initializeSharedProject(projectRoot: string, name: string | undefined, bind: boolean, agents: SkillsTarget[]) {
  const home = sharedHome();
  await sharedRepositoryBranch(home);
  const host = await realpath(projectRoot);
  if (host === home || host.startsWith(home + (process.platform === "win32" ? "\\" : "/"))) {
    throw new DocNexusError("invalid_params", "Initialize from a business project outside DocNexus home.");
  }
  return withPathLock(home, () => withPathLock(host, async () => {
    await assertNoSymbolicLinks(host, ".docnexus/project.json");
    if (existsSync(projectMarkerPath(host))) throw new DocNexusError("invalid_params", "This project uses the local layout. Preserve its knowledge and follow the shared migration instructions before rebinding.");
    const prior = await readSharedBinding(host);
    const inferred = basename(host).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 80);
    const id = validateId(name ?? prior ?? inferred);
    if (prior && prior !== id) throw new DocNexusError("invalid_params", `This project is already bound to ${prior}.`);
    const root = join(home, "state", id);
    const workspace = workspacePath(root);
    await assertNoSymbolicLinks(home, `repo/${id}`);
    await assertNoSymbolicLinks(home, `state/${id}`);
    const existing = await readIdentity(workspace, SHARED_PROJECT_MARKER);
    if (existing !== undefined && existing !== id) throw new DocNexusError("unsupported_format", "Shared project marker does not match its directory.");
    if (existing && !prior && !bind) throw new DocNexusError("invalid_params", `Shared project ${id} already exists. Use --bind to attach it or choose a different --name.`);
    if (bind && !existing) throw new DocNexusError("project_not_initialized", `Shared project ${id} does not exist to bind.`);
    if (!existing && !prior && existsSync(workspace) && (await readdir(workspace)).length) throw new DocNexusError("unsupported_format", "Refusing to initialize over an existing unrecognized knowledge directory.");
    if (!prior) await atomicWrite(join(host, SHARED_BINDING), identity(id));
    await mkdir(root, { recursive: true, mode: 0o700 });
    await withProjectLock(root, async () => {
      await ensureManagedWorkspace(root);
      await ensureCategoryGuide(root);
      for (const file of [".gitattributes", SHARED_PROJECT_MARKER]) await assertNoSymbolicLinks(workspace, file);
      if (await readIfExists(join(workspace, ".gitattributes")) === undefined) {
        await atomicWrite(join(workspace, ".gitattributes"), "* text=auto eol=lf\n");
      }
      if (!existing) await writeConceptIndex(root);
      if (!existing) await atomicWrite(join(workspace, SHARED_PROJECT_MARKER), identity(id));
    });
    const links = [];
    for (const agent of agents) links.push(await linkSkills(host, agent, true));
    return { project_root: host, project_id: id, workspace, internal_directory: internalPath(root), initialized: true, created: !prior, skills: SKILL_NAMES, links };
  }));
}

export async function detachSharedProject(host: string, force: boolean) {
  if (!force) throw new DocNexusError("confirmation_required", "reset requires --force");
  return withPathLock(sharedHome(), () => withPathLock(host, async () => {
    const id = await readSharedBinding(host);
    for (const file of ["AGENTS.md", "CLAUDE.md"]) await assertNoSymbolicLinks(host, file);
    const removed_links = await unlinkSkills(host, true);
    const cleaned_context_files = await removeAgentContext(host);
    await rm(join(host, SHARED_BINDING));
    return { detached_project: id, removed_links, cleaned_context_files };
  }));
}

export async function syncSharedRepository(id?: string, message?: string) {
  const home = sharedHome();
  return withPathLock(home, async () => {
    const branch = await sharedRepositoryBranch(home);
    const repository = join(home, "repo");
    const root = id === undefined ? undefined : await sharedProjectRoot(id);
    for (const operation of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"]) {
      if (existsSync(join(repository, ".git", operation))) throw new DocNexusError("git_operation_failed", "Finish the current Git operation before syncing the shared repository.");
    }
    await assertNoSymbolicLinks(home, "state");
    const stateEntries = await readdir(join(home, "state"), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of stateEntries) {
      if (entry.isDirectory() && isSharedProjectId(entry.name)) await assertNoPendingTextTransaction(join(home, "state", entry.name));
    }
    const git = (args: string[]) => runWorkspaceGit(repository, args, { timeout: 120_000 });
    await git(["fetch", "--prune", "origin"]);
    const upstream = `refs/remotes/origin/${branch}`;
    if ((await git(["for-each-ref", "--format=%(refname)", upstream])).trim().split("\n").includes(upstream)) {
      try { await git(["merge", "--ff-only", upstream]); }
      catch { throw new DocNexusError("git_operation_failed", "Cannot fast-forward the shared branch. Review divergence or overlapping local changes in the shared checkout, then retry."); }
    }
    if (id === undefined || root === undefined) return { repository, branch, committed: false };
    await requireSharedProject(root, id);
    for (const directory of [libraryPath(root), recordsPath(root)]) {
      await assertNoSymbolicLinks(workspacePath(root), basename(directory));
      await mkdir(directory, { recursive: true });
    }
    if (!(await inspectRecords(root)).ok) throw new DocNexusError("text_integrity_error", "Review and adopt local document edits with docnexus document sync before syncing Git.");
    await git(["add", "-A", "--", id]);
    const changed = Boolean(await git(["diff", "--cached", "--name-only", "-z", "--", id]));
    if (changed) {
      await validateSharedStagedProject(root);
      await git(["commit", "--only", "-m", message ?? `Sync DocNexus project ${id}`, "--", id]);
    }
    const branches = await git(["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`]);
    if (branches.trim().split("\n").includes(`refs/heads/${branch}`)) await git(["push", "origin", `HEAD:refs/heads/${branch}`]);
    return { project_id: id, repository, branch, committed: changed };
  });
}
