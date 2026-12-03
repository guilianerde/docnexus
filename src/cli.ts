#!/usr/bin/env node
import { DocNexusError, asDocNexusError, errorEnvelope } from "./errors.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { runDoctor } from "./doctor.js";
import { ensureManagedWorkspace } from "./managed-documents.js";
import { requireInitializedProject } from "./project.js";
import { ensureSkillsCurrent, parseSkillsTargets } from "./skills.js";
import { withProjectLock } from "./project-lock.js";
import { startDocumentViewer } from "./viewer.js";
import { observeUsage } from "./usage.js";
import { resolveCommand } from "./cli-commands.js";
import { json, parseOptions, requireKnownOptions, takeFlag } from "./cli-options.js";
import { isSharedProjectId, sharedProjectId } from "./layout.js";
import { detachSharedProject, findProjectRoot, initializeRegisteredProject, listRegisteredProjects, readKnowledgeIdentity, readSharedBinding, syncRegisteredProject, withRegisteredProject } from "./registered-project.js";
import { checkRegisteredGitCommit, manageRegisteredGitHooks } from "./registered-git-hooks.js";

export interface RunCliDependencies {
  doctor?: typeof runDoctor;
}

const defaultDependencies = {
  doctor: runDoctor
} satisfies Required<RunCliDependencies>;

export async function runCli(
  argv: string[],
  cwd = process.cwd(),
  dependencies: RunCliDependencies = defaultDependencies
): Promise<string> {
  try {
    const invocation = parseInvocation(argv, cwd);
    const { projectRoot: host, scope } = invocation;
    if (scope) {
      const ids = scope === "all" ? await listRegisteredProjects() : [...new Set(scope)];
      const fullDocument = invocation.argv[0] === "document";
      const projects = [];
      for (const id of ids) {
        const result = await withRegisteredProject(id, async root => ({
          project_id: id, ...JSON.parse(await runProjectCommand({ ...invocation, projectRoot: root }, dependencies))
        }));
        if (fullDocument) return json(result);
        projects.push(result);
      }
      return json({ projects });
    }
    const [command, ...args] = invocation.argv;
    if (command === "git" && args.length === 1 && args[0] === "knowledge-check") {
      const id = await readKnowledgeIdentity(cwd);
      if (!id) throw new DocNexusError("invalid_params", "Run the knowledge Git check from its repository root.");
      return json(await checkRegisteredGitCommit(cwd, id));
    }
    if (command === "setup") {
      throw new DocNexusError("invalid_params", "Register a knowledge directory with docnexus init --knowledge-dir <directory> and --git-remote or --use-host-git.");
    }
    const id = await readSharedBinding(host);
    if (id && command === "git") {
      if (args[0] === "hooks" && args.length === 2) return withRegisteredProject(id, async root => json(await manageRegisteredGitHooks(root, args[1])));
      throw new DocNexusError("invalid_params", "Usage: docnexus git hooks install|status|uninstall");
    }
    if (command === "init") {
      const [bind, remaining] = takeFlag(args, "--bind");
      const [useHostGit, optionsArgs] = takeFlag(remaining, "--use-host-git");
      requireKnownOptions(optionsArgs, ["--name", "--agent", "--git-remote", "--output-dir", "--knowledge-dir"], option => `unknown init option: ${option}`);
      const options = parseOptions(optionsArgs);
      if (id || bind || useHostGit || options.name !== undefined || options["knowledge-dir"] !== undefined) {
        if (options["output-dir"] !== undefined) throw new DocNexusError("invalid_params", "Use --knowledge-dir for registered projects; --output-dir selects a project-local workspace.");
        const agents = options.agent === "none" ? [] : parseSkillsTargets(options.agent ?? "all");
        return json(await initializeRegisteredProject(host, { name: options.name, directory: options["knowledge-dir"], remote: options["git-remote"], useHostGit, bind, agents }));
      }
    }
    if (command === "sync") {
      if (!id) throw new DocNexusError("project_not_initialized", "Run sync from a business project bound to a knowledge repository.");
      if (args.length === 1 && args[0] === "--pull-only") return json(await syncRegisteredProject(id, { pullOnly: true }));
      requireKnownOptions(args, ["--message"], () => "Usage: docnexus sync [--message <message> | --pull-only]");
      return json(await syncRegisteredProject(id, { message: parseOptions(args).message }));
    }
    if (id && command === "reset") {
      if (args.some(arg => arg !== "--force")) throw new DocNexusError("invalid_params", "Usage: docnexus reset --force");
      return json(await detachSharedProject(host, args.includes("--force")));
    }
    if (id && command !== "protocol") {
      return await withRegisteredProject(id, root => runProjectCommand({ ...invocation, projectRoot: root }, dependencies, host));
    }
    if (command !== "protocol" && await readKnowledgeIdentity(host)) throw new DocNexusError("invalid_params", "Run from a bound business directory or select a project explicitly for retrieval.");
    return await runProjectCommand(invocation, dependencies);
  } catch (error) { throw asDocNexusError(error); }
}

async function runProjectCommand(invocation: Invocation, dependencies: RunCliDependencies, host?: string): Promise<string> {
  const [command, subcommand] = invocation.argv;
  // Hook callbacks must capture state without preflight writes or recovery;
  // their handlers own the project/index lock ordering.
  if (command === "git") return runCliUnlocked(invocation, dependencies, host);
  const computesEmbeddings = command === "recall"
    || (command === "index" && ["sync", "rebuild"].includes(subcommand))
    || (command === "graph" && subcommand === "repair");
  return observeUsage(invocation.projectRoot, invocation.argv, () => computesEmbeddings
    ? runCliUnlocked(invocation, dependencies, host)
    : withProjectLock(invocation.projectRoot, () => runCliUnlocked(invocation, dependencies, host)));
}

async function runCliUnlocked(invocation: Invocation, dependencies: RunCliDependencies, host?: string): Promise<string> {
  const { doctor } = { ...defaultDependencies, ...dependencies };
  const [command, subcommand, ...rest] = invocation.argv;
  const projectRoot = invocation.projectRoot;
  const resolved = resolveCommand(command, subcommand);

  if (resolved?.definition.workspace) {
    await preflightWorkspace(projectRoot, command === "skills" && subcommand === "sync");
  }
  if (!resolved?.handler) {
    throw new DocNexusError("unknown_command", `Unknown command. Usage:
${USAGE}`);
  }
  return resolved.handler({ projectRoot, host, subcommand, rest, args: invocation.argv.slice(1), doctor });
}

async function preflightWorkspace(projectRoot: string, syncingSkills: boolean): Promise<void> {
  await withProjectLock(projectRoot, async () => {
    await requireInitializedProject(projectRoot);
    // Workspace skills follow the installed package; reads use text records directly.
    if (syncingSkills || sharedProjectId(projectRoot)) return;
    const synced = await ensureSkillsCurrent(projectRoot);
    if (synced) {
      await ensureManagedWorkspace(projectRoot);
      process.stderr.write(`docnexus: refreshed .docnexus/skills to ${synced.version}\n`);
    }
  });
}

const USAGE = `Setup
  docnexus init [--name <project_id>] --knowledge-dir <directory> (--git-remote <url> | --use-host-git) [--agent claude|codex|all|none]
  docnexus init --name <project_id> --bind [--agent claude|codex|all|none]
  docnexus sync [--message <message> | --pull-only]  # Standalone Git mode; host mode uses business Git
  docnexus init [--output-dir <directory>] [--agent claude|codex|all] [--git-remote <url>]
  docnexus --project-root path/to/project init [--git-remote <url>]
  docnexus skills sync
  docnexus skills link --target claude|codex|all
  docnexus doctor [--json]
  docnexus protocol
  docnexus status

Capture (extract -> seal -> ingest)
  docnexus draft new [--slug auth]
  docnexus metadata validate --file <metadata path returned by draft new>
  docnexus draft seal --id <draft_id> --file <library-relative.md> [--base-version <record_version|new>] [--category <name> [--category-reason <basis>]]
  docnexus draft preview --id <draft_id>
  docnexus document add --draft <draft_id> [--replace]
  docnexus draft list [--status open|ready|ingested|invalid]
  docnexus draft discard --id <draft_id> --force
  Managed document --file paths are relative to the configured library root, e.g. auth/rotation.md.
  Seal and preview return library_path as the destination; pass file_path to --file.

Related-page impact tracking
  docnexus impact save --file <project-relative-input.json>
  docnexus impact list [--status pending|done|dismissed|needs_review]
  docnexus impact get --id <impact_id>
  docnexus impact set --id <impact_id> --document <document_id> --status pending|done|dismissed --reason <basis> --revision <hash>

Find and read
  docnexus [--project <a,b> | --all-projects] search|recall <query> [--limit 5]
  docnexus --project <project_id> document get --id <document_id>
  docnexus search "local memory" --limit 5 [--category <name>]
  docnexus recall "local memory" --limit 5 [--mode hybrid|vector] [--category <name>]
  docnexus recall "local memory" --return-unit window|section|page --context-budget 4000 [--category <name>]
  docnexus concepts [--type component] [--query auth] [--category <name>] [--format json|md]
  docnexus facts list [--entity name-or-alias] [--at ISO-timestamp] [--include-inactive]

Library
  docnexus document query [--all | --page 1 --page-size 20] [--category guide] [--revision <snapshot>]
  docnexus view [--port 0]   # Local read-only document browser; Ctrl+C to stop
  docnexus document list [--limit 50] [--tag tag]
  docnexus document get --id <document_id> [--include source,document,metadata,timeline,template]
  docnexus document render
  docnexus document classify --id <document_id> --category <project-category> --reason <basis> [--revision <snapshot>]
  docnexus document sync --id <document_id> [--metadata-file <path>]
  docnexus document sync --file <library-relative.md> [--metadata-file <path>]
  docnexus document delete --file <library-relative.md> --force
  docnexus document delete --id doc_0000000000000000 --force

Maintenance
  docnexus git hooks install|status|uninstall
  docnexus usage enable|disable|status
  docnexus usage export   # Redirect JSON to a file to share for analysis
  docnexus usage feedback --rating useful|partial|miss [--reason needs_multihop|missing_document|irrelevant|truncated|stale|slow|other] [--event <event_id>]
  docnexus index status
  docnexus index sync
  docnexus index rebuild --force
  docnexus graph audit
  docnexus graph repair --force
  docnexus embeddings install --from <model_dir> [--replace]
  docnexus reset --force`;

interface Invocation { argv: string[]; projectRoot: string; json: boolean; scope?: "all" | string[] }

function parseInvocation(argv: string[], cwd: string): Invocation {
  const args = [...argv];
  let projectRoot: string | undefined, json = false, scope: Invocation["scope"];
  const scopeFlags = ["--project", "--all-projects"];
  const readScope = (flag: string, value: string | undefined) => {
    if (scope) throw new DocNexusError("invalid_params", "Choose only one project scope.");
    if (flag === "--all-projects") { scope = "all"; return; }
    if (!value || value.startsWith("--")) throw new DocNexusError("invalid_params", "--project requires a comma-separated project list.");
    const ids = value.split(",");
    if (!ids.every(isSharedProjectId)) throw new DocNexusError("invalid_params", "--project requires valid lowercase shared project names.");
    scope = ids;
  };
  while (["--json", "--project-root", ...scopeFlags].includes(args[0])) {
    const flag = args.shift()!;
    if (flag === "--json") { json = true; continue; }
    if (scopeFlags.includes(flag)) { readScope(flag, flag === "--project" ? args.shift() : undefined); continue; }
    const root = args.shift();
    if (!root || root.startsWith("--")) throw new DocNexusError("invalid_params", "--project-root requires a value");
    projectRoot = resolve(cwd, root);
  }
  const retrieval = ["search", "recall"].includes(args[0]);
  if (retrieval) {
    for (let index = 2; index < args.length; index++) {
      const flag = args[index];
      if (scopeFlags.includes(flag)) {
        const [removed, value] = args.splice(index, flag === "--project" ? 2 : 1);
        readScope(removed, value);
        index--;
      } else if (flag.startsWith("--") && flag !== "--json") index++;
    }
  }
  const singleDocument = args[0] === "document" && args[1] === "get" && Array.isArray(scope) && scope.length === 1;
  if (scope && (projectRoot !== undefined || (!retrieval && !singleDocument))) {
    throw new DocNexusError("invalid_params", "Explicit scope supports search and recall, or document get with one --project, without --project-root.");
  }
  const filtered = args.filter((arg, index) => {
    if (arg !== "--json" || (index === 1 && ["search", "recall"].includes(args[0]))) return true;
    json = true; return false;
  });
  projectRoot ??= ["setup", "protocol"].includes(args[0]) ? resolve(cwd) : findProjectRoot(cwd);
  return { argv: filtered, projectRoot, json, scope };
}

export async function runMain(argv: string[], cwd = process.cwd()): Promise<void> {
  try {
    const invocation = parseInvocation(argv, cwd);
    if (invocation.argv[0] === "view") {
      const args = invocation.argv.slice(1);
      if (args.length !== 0 && (args.length !== 2 || args[0] !== "--port" || !/^\d+$/.test(args[1]))) {
        throw new DocNexusError("invalid_params", "Usage: docnexus view [--port 0]");
      }
      const id = await readSharedBinding(invocation.projectRoot);
      const port = args.length ? Number(args[1]) : 0;
      const viewer = id ? await withRegisteredProject(id, root => startDocumentViewer(root, port)) : await startDocumentViewer(invocation.projectRoot, port);
      process.stdout.write(`DocNexus document viewer: ${viewer.url}\nProject: ${invocation.projectRoot}\nRead-only · Ctrl+C to stop\n`);
      const stop = () => { void viewer.close().catch(() => { process.exitCode = 1; }); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return;
    }
    process.stdout.write(await runCli(argv, cwd));
  } catch (error) {
    let root = resolve(cwd), machine = argv.includes("--json");
    try { const invocation = parseInvocation(argv, cwd); root = invocation.projectRoot; machine = invocation.json; } catch {}
    if (!machine) throw asDocNexusError(error);
    const envelope = errorEnvelope(error, root);
    process.stdout.write(json(envelope));
    process.exitCode = 1;
  }
}

export function isDirectCliInvocation(
  moduleUrl: string,
  argv1: string | undefined,
  realpath: (path: string) => string = realpathSync.native ?? realpathSync
): boolean {
  if (!argv1) {
    return false;
  }
  try {
    const modulePath = realpath(fileURLToPath(moduleUrl));
    const argvPath = realpath(argv1);
    return modulePath === argvPath;
  } catch {
    return false;
  }
}

if (isDirectCliInvocation(import.meta.url, process.argv[1])) {
  void runMain(process.argv.slice(2)).catch(error => {
    let root = process.cwd();
    try { root = parseInvocation(process.argv.slice(2), root).projectRoot; } catch {}
    const envelope = errorEnvelope(error, root);
    process.stderr.write(`${envelope.code}: ${envelope.message}\nNext: ${envelope.next_action.message}\n`);
    process.exitCode = 1;
  });
}
