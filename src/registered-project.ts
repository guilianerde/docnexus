import { existsSync, lstatSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { removeAgentContext } from "./agent-context.js";
import { ensureCategoryGuide } from "./category-guide.js";
import { writeConceptIndex } from "./concepts.js";
import { DocNexusError, parseJsonArtifact } from "./errors.js";
import { validateRegisteredStagedProject } from "./git-hooks.js";
import { SHARED_BINDING, SHARED_PROJECT_MARKER, internalPath, isSharedProjectId, projectMarkerPath, registeredGitMode, sharedHome, withRegisteredWorkspace } from "./layout.js";
import { ensureManagedWorkspace, inspectRecords } from "./managed-documents.js";
import { withPathLock, withProjectLock } from "./project-lock.js";
import { assertNoTrackedState, manageRegisteredGitHooks } from "./registered-git-hooks.js";
import { linkSkills, SKILL_NAMES, unlinkSkills, type SkillsTarget } from "./skills.js";
import { assertNoPendingTextTransaction, recoverTextTransaction } from "./text-transaction.js";
import { assertRegisteredStateIgnored, containingGitRepository, isGitIgnored, pinRegisteredRepository, registeredRepositoryBranch, runWorkspaceGit } from "./workspace-git.js";
import { assertNoSymbolicLinks, atomicWrite, readIfExists } from "./workspace-io.js";

const REGISTRY = "projects.json";
type Registration = { directory: string; git_mode: "standalone" } | { directory: string; git_mode: "host"; repository: string };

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
    throw new DocNexusError("unsupported_format", "Invalid DocNexus marker: " + join(root, file));
  }
  return marker.project_id;
}

const identity = (id: string) => JSON.stringify({ format_version: 1, project_id: id }, null, 2) + "\n";

export function readSharedBinding(root: string): Promise<string | undefined> {
  return readIdentity(root, SHARED_BINDING);
}

export function readKnowledgeIdentity(root: string): Promise<string | undefined> {
  return readIdentity(root, SHARED_PROJECT_MARKER);
}

function isAbsoluteDirectory(path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path) && resolve(path) === path;
}

async function readRegistry(home: string): Promise<Map<string, Registration>> {
  await assertNoSymbolicLinks(home, REGISTRY);
  const text = await readIfExists(join(home, REGISTRY));
  if (text === undefined) return new Map();
  const registry = parseJsonArtifact<{ format_version?: number; projects?: Record<string, unknown> } | null>(text, "unsupported_format", "project registry");
  if (!(registry?.format_version === 1 || registry?.format_version === 2) || !registry.projects
    || typeof registry.projects !== "object" || Array.isArray(registry.projects)) {
    throw new DocNexusError("unsupported_format", "Invalid DocNexus project registry.");
  }
  const entries = new Map<string, Registration>();
  for (const [id, raw] of Object.entries(registry.projects)) {
    const entry = (registry.format_version === 1 && typeof raw === "string"
      ? { directory: raw, git_mode: "standalone" }
      : raw) as Partial<{ directory: string; git_mode: string; repository: string }> | undefined;
    if (!isSharedProjectId(id) || !isAbsoluteDirectory(entry?.directory)
      || !(entry.git_mode === "standalone" || (entry.git_mode === "host" && isAbsoluteDirectory(entry.repository)
        && entry.repository !== entry.directory && contains(entry.repository, entry.directory)))) {
      throw new DocNexusError("unsupported_format", "The DocNexus project registry contains an invalid project registration.");
    }
    entries.set(id, entry.git_mode === "host"
      ? { directory: entry.directory, git_mode: "host", repository: entry.repository! }
      : { directory: entry.directory, git_mode: "standalone" });
  }
  return entries;
}

export async function listRegisteredProjects(): Promise<string[]> {
  return [...(await readRegistry(sharedHome())).keys()].sort();
}

export async function requireSharedProject(root: string, id: string): Promise<void> {
  if (await readKnowledgeIdentity(root) !== id) {
    throw new DocNexusError("project_not_initialized", "The knowledge repository marker does not match registered project " + id + ".");
  }
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

async function canonicalPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonicalPath(parent), basename(path));
  }
}

export async function withRegisteredProject<T>(name: string, operation: (root: string) => Promise<T>): Promise<T> {
  const id = validateId(name);
  const registration = (await readRegistry(sharedHome())).get(id);
  if (!registration) throw new DocNexusError("project_not_initialized", "Project " + id + " has no local registration. Run init with --knowledge-dir and --git-remote or --use-host-git.");
  const root = registration.directory;
  if (await canonicalPath(root) !== root) throw new DocNexusError("git_operation_failed", "The registered knowledge directory resolves to a different location.");
  await requireSharedProject(root, id);
  if (registration.git_mode === "host") {
    if (await containingGitRepository(root) !== registration.repository) {
      throw new DocNexusError("git_operation_failed", "The knowledge directory no longer belongs to its registered business Git repository.");
    }
    await assertNoTrackedState(root);
    await assertRegisteredStateIgnored(root);
  }
  return withRegisteredWorkspace(root, id, () => operation(root), registration.git_mode);
}

function remoteAddress(value: string, base: string): string {
  if (!value || value !== value.trim() || value.startsWith("-") || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new DocNexusError("invalid_params", "--git-remote requires a valid Git remote.");
  }
  return isAbsolute(value) || /^[^/\\]+:/.test(value) ? value : resolve(base, value);
}

async function cloneKnowledge(root: string, remote: string): Promise<void> {
  await mkdir(dirname(root), { recursive: true });
  await runWorkspaceGit(dirname(root), ["clone", "--", remote, root], { timeout: 120_000 });
  const local = (await runWorkspaceGit(root, ["for-each-ref", "--format=%(refname)", "refs/heads/"])).trim();
  if (local) return;
  const branches = (await runWorkspaceGit(root, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/"]))
    .trim().split("\n").filter(branch => branch && branch !== "origin/HEAD");
  if (!branches.length) return;
  const branch = branches.includes("origin/main") ? "origin/main" : branches.length === 1 ? branches[0] : undefined;
  if (!branch) throw new DocNexusError("git_operation_failed", "Set the default branch of the knowledge remote before initializing.");
  await runWorkspaceGit(root, ["checkout", "-b", branch.slice("origin/".length), branch]);
}

async function appendIgnore(root: string, file: string, rule: string, last = false): Promise<void> {
  await assertNoSymbolicLinks(root, file);
  const path = join(root, file);
  const current = await readIfExists(path) ?? "";
  const lines = current.split(/\r?\n/).filter(Boolean);
  if (last ? lines.at(-1) === rule : lines.includes(rule)) return;
  await atomicWrite(path, current + (current && !current.endsWith("\n") ? "\n" : "") + rule + "\n");
}

async function enclosingGit(host: string, knowledge: string): Promise<{ repository: string; path: string } | undefined> {
  let parent = dirname(knowledge);
  while (!existsSync(parent)) {
    if (dirname(parent) === parent) throw new DocNexusError("invalid_params", "The knowledge directory volume is unavailable.");
    parent = dirname(parent);
  }
  const repository = await containingGitRepository(parent);
  if (!repository) return undefined;
  if (!contains(repository, host)) throw new DocNexusError("invalid_params", "Choose a knowledge directory outside the unrelated Git repository.");
  const path = relative(repository, knowledge).split(sep).join("/");
  if (/[\u0000-\u001f\u007f]/.test(path) || path.split("/").some(segment => [".git", ".docnexus", ".agents", ".claude", "node_modules"].includes(segment))) {
    throw new DocNexusError("invalid_params", "Choose a knowledge directory outside Git metadata and tool state directories.");
  }
  return { repository, path };
}

async function outerIgnore(enclosing?: { repository: string; path: string }): Promise<(() => Promise<void>) | undefined> {
  if (!enclosing) return undefined;
  const { repository, path } = enclosing;
  if (await runWorkspaceGit(repository, ["ls-files", "-z", "--", path])) {
    throw new DocNexusError("git_operation_failed", "The enclosing Git repository already tracks the selected knowledge directory.");
  }
  await assertNoSymbolicLinks(repository, ".gitignore");
  const escaped = path.replace(/[\\*?[\]]/g, "\\$&");
  return () => appendIgnore(repository, ".gitignore", "/" + escaped + "/", true);
}

export interface RegisterProjectInput {
  name?: string;
  directory?: string;
  remote?: string;
  useHostGit?: boolean;
  bind: boolean;
  agents: SkillsTarget[];
}

export async function initializeRegisteredProject(projectRoot: string, input: RegisterProjectInput) {
  if (input.useHostGit && input.remote !== undefined) throw new DocNexusError("invalid_params", "--use-host-git cannot be combined with --git-remote.");
  const host = await realpath(projectRoot);
  const home = await canonicalPath(sharedHome());
  if (contains(home, host) || await readKnowledgeIdentity(host)) {
    throw new DocNexusError("invalid_params", "Run init from a business project outside the knowledge workspace and registry.");
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  return withPathLock(home, () => withPathLock(host, async () => {
    await assertNoSymbolicLinks(host, ".docnexus/project.json");
    if (existsSync(projectMarkerPath(host))) throw new DocNexusError("invalid_params", "This project uses the local layout. Back up its knowledge and move its local marker before rebinding.");
    const prior = await readSharedBinding(host);
    const inferred = basename(host).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 80);
    const id = validateId(input.name ?? prior ?? inferred);
    if (prior && prior !== id) throw new DocNexusError("invalid_params", "This business directory is already bound to " + prior + ".");
    const projects = await readRegistry(home);
    const registered = projects.get(id);
    if ((registered?.git_mode === "host" && input.remote !== undefined) || (registered?.git_mode === "standalone" && input.useHostGit)) {
      throw new DocNexusError("invalid_params", "This project is already registered with a different Git mode.");
    }
    const gitMode = registered?.git_mode ?? (input.useHostGit ? "host" : "standalone");
    if (!registered && (!input.directory || (gitMode === "standalone" && !input.remote))) {
      throw new DocNexusError("invalid_params", "Initial registration requires --knowledge-dir and either --git-remote or --use-host-git.");
    }
    if (registered && !prior && !input.bind) throw new DocNexusError("invalid_params", "This project ID is already registered. Use --bind to attach it or choose a different --name.");
    const root = await canonicalPath(input.directory ? resolve(host, input.directory) : registered!.directory);
    if (registered && registered.directory !== root) throw new DocNexusError("invalid_params", "This project ID is already registered at a different directory.");
    if (contains(root, host) || contains(root, home) || contains(home, root)
      || [...projects].some(([other, { directory }]) => other !== id && (contains(directory, root) || contains(root, directory)))) {
      throw new DocNexusError("invalid_params", "Knowledge directories cannot overlap the registry, the business root, or another registered knowledge directory.");
    }
    const requestedRemote = input.remote ? remoteAddress(input.remote, host) : undefined;
    if (requestedRemote) {
      for (const [other, { directory: path, git_mode }] of projects) {
        if (other === id || git_mode !== "standalone" || !existsSync(join(path, ".git", "config"))) continue;
        await assertNoSymbolicLinks(path, ".git/config");
        const origin = (await runWorkspaceGit(path, ["config", "--get", "remote.origin.url"])).trim();
        if (remoteAddress(origin, path) === requestedRemote) throw new DocNexusError("invalid_params", "The Git remote is already registered for " + other + ".");
      }
    }
    const enclosing = await enclosingGit(host, root);
    let hostGit: { repository: string; path: string } | undefined;
    if (gitMode === "host") {
      if (!enclosing || await containingGitRepository(host) !== enclosing.repository
        || (registered?.git_mode === "host" && registered.repository !== enclosing.repository)) {
        throw new DocNexusError("invalid_params", "--use-host-git requires a knowledge directory inside the business project's Git repository.");
      }
      if (await isGitIgnored(enclosing.repository, enclosing.path + "/")) {
        throw new DocNexusError("git_operation_failed", "The business Git repository ignores the knowledge directory. Remove the matching ignore rule before registering it.");
      }
      await assertNoTrackedState(enclosing.repository, undefined, enclosing.path + "/.docnexus");
      hostGit = enclosing;
    }
    const ignore = hostGit ? undefined : await outerIgnore(enclosing);
    const entry = await lstat(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (entry && !entry.isDirectory()) throw new DocNexusError("invalid_params", "The knowledge destination must be a directory.");
    await assertNoSymbolicLinks(root, ".git");
    const hasGit = existsSync(join(root, ".git"));
    if (hostGit) {
      if (hasGit) throw new DocNexusError("git_operation_failed", "Host Git mode requires a knowledge directory without its own Git metadata.");
      await mkdir(root, { recursive: true });
    } else if (!hasGit) {
      if (registered || !input.remote || (entry && (await readdir(root)).length)) {
        throw new DocNexusError("git_operation_failed", "Use an empty directory or an existing standalone knowledge clone.");
      }
      await cloneKnowledge(root, requestedRemote!);
    }
    return withPathLock(root, async () => withRegisteredWorkspace(root, id, async () => {
      if (!hostGit) {
        if (!(await stat(join(root, ".git"))).isDirectory() || await containingGitRepository(root) !== root) {
          throw new DocNexusError("git_operation_failed", "The knowledge directory must be the root of a standalone Git clone.");
        }
        await assertNoSymbolicLinks(root, ".git/config");
        const origin = (await runWorkspaceGit(root, ["config", "--get", "remote.origin.url"])).trim();
        if (requestedRemote && remoteAddress(origin, root) !== requestedRemote) {
          throw new DocNexusError("git_operation_failed", "The existing knowledge clone uses a different origin.");
        }
        await assertNoTrackedState(root);
      }
      const existing = await readKnowledgeIdentity(root);
      if (existing !== undefined && existing !== id) throw new DocNexusError("unsupported_format", "The knowledge clone belongs to a different project ID.");
      if (registered && !existing) await requireSharedProject(root, id);
      await ignore?.();
      await appendIgnore(root, ".gitignore", "/.docnexus/", true);
      const branch = hostGit ? undefined : await pinRegisteredRepository(root);
      if (existing) await recoverTextTransaction(root);
      else await assertNoPendingTextTransaction(root);
      await ensureManagedWorkspace(root);
      await ensureCategoryGuide(root);
      await assertNoSymbolicLinks(root, ".gitattributes");
      if (await readIfExists(join(root, ".gitattributes")) === undefined) await atomicWrite(join(root, ".gitattributes"), "* text=auto eol=lf\n");
      if (!existing) {
        await writeConceptIndex(root);
        await atomicWrite(join(root, SHARED_PROJECT_MARKER), identity(id));
      }
      if (!registered) {
        projects.set(id, hostGit
          ? { directory: root, git_mode: "host", repository: hostGit.repository }
          : { directory: root, git_mode: "standalone" });
        await atomicWrite(join(home, REGISTRY), JSON.stringify({ format_version: 2, projects: Object.fromEntries(projects) }, null, 2) + "\n");
      }
      if (!prior) await atomicWrite(join(host, SHARED_BINDING), identity(id));
      const links = [];
      for (const agent of input.agents) links.push(await linkSkills(host, agent, true));
      const git_hooks = await manageRegisteredGitHooks(root, hostGit ? "status" : "install").catch((error: Error) => ({ ok: false, message: error.message }));
      return { project_root: host, project_id: id, workspace: root, internal_directory: internalPath(root), git_mode: gitMode, branch, initialized: true, created: !prior, skills: SKILL_NAMES, links, git_hooks };
    }, gitMode));
  }));
}

export async function detachSharedProject(host: string, force: boolean) {
  if (!force) throw new DocNexusError("confirmation_required", "reset requires --force");
  return withPathLock(host, async () => {
    const id = await readSharedBinding(host);
    for (const file of ["AGENTS.md", "CLAUDE.md"]) await assertNoSymbolicLinks(host, file);
    const removed_links = await unlinkSkills(host, true);
    const cleaned_context_files = await removeAgentContext(host);
    await rm(join(host, SHARED_BINDING));
    return { detached_project: id, removed_links, cleaned_context_files };
  });
}

export async function syncRegisteredProject(id: string, options: { message?: string; pullOnly?: boolean }) {
  return withRegisteredProject(id, repository => {
    if (registeredGitMode(repository) === "host") throw new DocNexusError("invalid_params", "This project uses the business Git repository. Run Git commands there to commit, pull or push.");
    return syncStandaloneProject(repository, id, options);
  });
}

async function syncStandaloneProject(repository: string, id: string, options: { message?: string; pullOnly?: boolean }) {
  return withProjectLock(repository, async () => {
    const branch = await registeredRepositoryBranch(repository);
    for (const operation of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"]) {
      if (existsSync(join(repository, ".git", operation))) throw new DocNexusError("git_operation_failed", "Finish the current Git operation before syncing this project.");
    }
    const git = (args: string[]) => runWorkspaceGit(repository, args, { timeout: 120_000 });
    await assertNoTrackedState(repository);
    await git(["fetch", "--prune", "origin"]);
    const upstream = "refs/remotes/origin/" + branch;
    if ((await git(["for-each-ref", "--format=%(refname)", upstream])).trim().split("\n").includes(upstream)) {
      if (await git(["ls-tree", "-z", upstream, "--", ".docnexus"])) throw new DocNexusError("git_operation_failed", "The remote tracks the reserved .docnexus state directory.");
      const remoteMarker = await git(["ls-tree", "-z", upstream, "--", SHARED_PROJECT_MARKER]);
      if (remoteMarker) {
        const marker = parseJsonArtifact<{ format_version?: number; project_id?: string } | null>(
          await git(["show", upstream + ":" + SHARED_PROJECT_MARKER]), "unsupported_format", "remote knowledge marker"
        );
        if (!/^(100644|100755) blob /.test(remoteMarker) || marker?.format_version !== 1 || marker.project_id !== id) {
          throw new DocNexusError("git_operation_failed", "The remote knowledge marker does not match project " + id + ".");
        }
      }
      try { await git(["merge", "--ff-only", upstream]); }
      catch { throw new DocNexusError("git_operation_failed", "Cannot fast-forward the knowledge branch. Review divergence or overlapping local changes, then retry."); }
    }
    await requireSharedProject(repository, id);
    await ensureManagedWorkspace(repository);
    if (options.pullOnly) return { project_id: id, repository, branch, committed: false };
    if (!(await inspectRecords(repository)).ok) throw new DocNexusError("text_integrity_error", "Review and adopt local document edits with docnexus document sync before syncing Git.");
    await assertRegisteredStateIgnored(repository);
    await git(["add", "-A", "--", "."]);
    await assertNoTrackedState(repository);
    const changed = Boolean(await git(["diff", "--cached", "--name-only", "-z"]));
    if (changed) {
      await validateRegisteredStagedProject(repository);
      await git(["commit", "-m", options.message ?? "Sync DocNexus project " + id]);
    }
    const branches = await git(["for-each-ref", "--format=%(refname)", "refs/heads/" + branch]);
    if (branches.trim().split("\n").includes("refs/heads/" + branch)) await git(["push", "origin", "HEAD:refs/heads/" + branch]);
    return { project_id: id, repository, branch, committed: changed };
  });
}
