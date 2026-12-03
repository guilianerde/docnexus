import { chmod, lstat, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DocNexusError } from "./errors.js";
import { validateSharedStagedProject, type GitHooksHealth } from "./git-hooks.js";
import { isSharedProjectId, SHARED_PROJECT_MARKER, sharedHome } from "./layout.js";
import { withPathLock } from "./project-lock.js";
import { assertNoPendingTextTransaction } from "./text-transaction.js";
import { runWorkspaceGit, sharedRepositoryBranch } from "./workspace-git.js";
import { assertNoSymbolicLinks, atomicWrite, readIfExists } from "./workspace-io.js";

const events = ["pre-commit", "pre-merge-commit"];
const marker = "# DocNexus shared Git hook";
const script = `#!/bin/sh
${marker}
[ -n "$DOCNEXUS_GIT_INTERNAL" ] && exit 0
if [ -x "$0.docnexus-original" ]; then
  "$0.docnexus-original" "$@" || exit $?
fi
if ! command -v docnexus >/dev/null 2>&1; then
  echo 'docnexus: global CLI is required on PATH to validate this knowledge commit.' >&2
  exit 1
fi
DOCNEXUS_HOME="$(cd .. && pwd -P)" docnexus git shared-check >/dev/null
`;

export async function manageSharedGitHooks(action: string): Promise<GitHooksHealth> {
  if (!["install", "status", "uninstall"].includes(action)) throw new DocNexusError("invalid_params", "Usage: docnexus git hooks install|status|uninstall");
  const home = sharedHome();
  return withPathLock(home, async () => {
    await sharedRepositoryBranch(home);
    const repository = join(home, "repo");
    const directory = join(repository, ".git", "hooks");
    const configured = (await runWorkspaceGit(repository, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"])).trim();
    if (configured !== directory) throw new DocNexusError("git_operation_failed", "Integrate docnexus git shared-check explicitly in your custom Git hook manager.");
    const entries = [];
    for (const event of events) {
      const path = join(directory, event);
      const backup = path + ".docnexus-original";
      for (const name of [event, event + ".docnexus-original"]) await assertNoSymbolicLinks(home, join("repo", ".git", "hooks", name));
      const content = await readIfExists(path);
      const saved = await readIfExists(backup);
      const managed = content?.includes(marker) ?? false;
      if (action !== "status" && !managed && content !== undefined && saved !== undefined) {
        throw new DocNexusError("git_operation_failed", `Review existing hook backup before changing ${event}.`);
      }
      entries.push({ name: event, path, backup, content, saved, managed });
    }
    for (const entry of entries) {
      if (action === "install") {
        if (!entry.managed && entry.content !== undefined) await rename(entry.path, entry.backup);
        await atomicWrite(entry.path, script);
        await chmod(entry.path, 0o755);
      } else if (action === "uninstall") {
        if (entry.managed) await rm(entry.path);
        if (entry.saved !== undefined) await rename(entry.backup, entry.path);
      }
    }
    const hooks = [];
    for (const entry of entries) {
      const current = (await readIfExists(entry.path)) === script;
      const executable = current && Boolean((await lstat(entry.path)).mode & 0o111);
      hooks.push({ name: entry.name, installed: current, current, executable });
    }
    const installed = hooks.every(hook => hook.installed);
    const ok = hooks.every(hook => hook.executable);
    return { ok, status: ok ? "ready" : installed ? "unavailable" : "missing", installed, repository, hooks };
  });
}

export async function checkSharedGitCommit(cwd: string) {
  const home = sharedHome();
  const repository = join(home, "repo");
  if (resolve(cwd) !== repository) throw new DocNexusError("invalid_params", "Run the shared Git check from the knowledge repository root.");
  return withPathLock(home, async () => {
    await sharedRepositoryBranch(home);
    const indexFile = process.env.GIT_INDEX_FILE ? resolve(repository, process.env.GIT_INDEX_FILE) : undefined;
    const options = { indexFile };
    const changed = (await runWorkspaceGit(repository, ["diff", "--cached", "--no-renames", "--name-only", "-z"], options)).split("\0");
    const ids = new Set(changed.map(path => path.split("/")[0]).filter(isSharedProjectId));
    let checked = 0;
    for (const id of ids) {
      const tracked = (await runWorkspaceGit(repository, ["ls-files", "--", `${id}/${SHARED_PROJECT_MARKER}`], options)).trim();
      if (!tracked) continue;
      await assertNoSymbolicLinks(home, `repo/${id}`);
      await assertNoSymbolicLinks(home, `state/${id}`);
      const root = join(home, "state", id);
      await assertNoPendingTextTransaction(root);
      await mkdir(root, { recursive: true, mode: 0o700 });
      checked += await validateSharedStagedProject(root, indexFile);
    }
    return { status: "verified", checked_documents: checked };
  });
}
