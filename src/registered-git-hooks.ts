import { chmod, lstat, realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DocNexusError } from "./errors.js";
import { validateRegisteredStagedProject, type GitHooksHealth } from "./git-hooks.js";
import { registeredGitMode, withRegisteredWorkspace } from "./layout.js";
import { withPathLock } from "./project-lock.js";
import { assertNoPendingTextTransaction } from "./text-transaction.js";
import { registeredRepositoryBranch, runWorkspaceGit } from "./workspace-git.js";
import { assertNoSymbolicLinks, atomicWrite, readIfExists } from "./workspace-io.js";

const events = ["pre-commit", "pre-merge-commit"];
const marker = "# DocNexus project knowledge Git hook";
const script = "#!/bin/sh\n" + marker + "\n" +
  '[ -n "$DOCNEXUS_GIT_INTERNAL" ] && exit 0\n' +
  'if [ -x "$0.docnexus-original" ]; then\n  "$0.docnexus-original" "$@" || exit $?\nfi\n' +
  "docnexus git knowledge-check >/dev/null\n";

export async function assertNoTrackedState(repository: string, indexFile?: string, statePath = ".docnexus"): Promise<void> {
  if (await runWorkspaceGit(repository, ["ls-files", "-z", "--", statePath], { indexFile })) {
    throw new DocNexusError("git_operation_failed", "The knowledge repository must keep .docnexus state outside the Git index.");
  }
}

export async function manageRegisteredGitHooks(repository: string, action: string): Promise<GitHooksHealth> {
  if (!["install", "status", "uninstall"].includes(action)) throw new DocNexusError("invalid_params", "Usage: docnexus git hooks install|status|uninstall");
  if (registeredGitMode(repository) === "host") {
    if (action !== "status") throw new DocNexusError("invalid_params", "Manage Git hooks directly in the business repository.");
    return { ok: true, status: "skipped", skipped: true, installed: false, reason: "host_git_managed" };
  }
  return withPathLock(repository, async () => {
    await registeredRepositoryBranch(repository);
    const directory = join(repository, ".git", "hooks");
    const configured = (await runWorkspaceGit(repository, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"])).trim();
    if (resolve(configured) !== directory) throw new DocNexusError("git_operation_failed", "Integrate docnexus git knowledge-check explicitly in your custom Git hook manager.");
    const entries = [];
    for (const event of events) {
      const path = join(directory, event);
      const backup = path + ".docnexus-original";
      for (const name of [event, event + ".docnexus-original"]) await assertNoSymbolicLinks(repository, join(".git", "hooks", name));
      const content = await readIfExists(path);
      const saved = await readIfExists(backup);
      const managed = content?.includes(marker) ?? false;
      if (action !== "status" && !managed && content !== undefined && saved !== undefined) {
        throw new DocNexusError("git_operation_failed", "Review the existing hook backup before changing " + event + ".");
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

export async function checkRegisteredGitCommit(cwd: string, id: string) {
  const root = await realpath(cwd);
  return withRegisteredWorkspace(root, id, () => withPathLock(root, async () => {
    await registeredRepositoryBranch(root);
    await assertNoPendingTextTransaction(root);
    const indexFile = process.env.GIT_INDEX_FILE ? resolve(root, process.env.GIT_INDEX_FILE) : undefined;
    await assertNoTrackedState(root, indexFile);
    return { status: "verified", checked_documents: await validateRegisteredStagedProject(root, indexFile) };
  }));
}
