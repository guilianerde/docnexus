import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DocNexusError, parseJsonArtifact } from "./errors.js";

export const PROJECT_FORMAT_VERSION = 7;
export const INTERNAL_DIRNAME = ".docnexus";
export const WORKSPACE_DIRNAME = "docnexus";
export const WORKSPACE_INSTALLATION_ENTRIES = ["package.json", "package-lock.json", "node_modules"];
const initializing = new AsyncLocalStorage<{ root: string; directory: string }>();
export type RegisteredGitMode = "standalone" | "host";
const registered = new AsyncLocalStorage<{ root: string; id: string; gitMode: RegisteredGitMode }>();
export const SHARED_BINDING = ".docnexus.json";
export const SHARED_PROJECT_MARKER = ".docnexus-project.json";

export function sharedHome(): string {
  const home = resolve(process.env.DOCNEXUS_HOME || join(homedir(), ".docnexus"));
  try { return realpathSync(home); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return home;
  }
}

export function isSharedProjectId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(value)
    && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(value);
}

export function sharedProjectId(root: string): string | undefined {
  const project = registered.getStore();
  return project?.root === resolve(root) ? project.id : undefined;
}

export function registeredGitMode(root: string): RegisteredGitMode | undefined {
  const project = registered.getStore();
  return project?.root === resolve(root) ? project.gitMode : undefined;
}

export function withRegisteredWorkspace<T>(root: string, id: string, operation: () => Promise<T>, gitMode: RegisteredGitMode = "standalone"): Promise<T> {
  return registered.run({ root, id, gitMode }, operation);
}

export function displayPath(root: string, path: string): string {
  return sharedProjectId(root) ? resolve(root, path) : path;
}

export function internalPath(projectRoot: string): string {
  return join(projectRoot, INTERNAL_DIRNAME);
}

export function projectMarkerPath(projectRoot: string): string {
  return join(internalPath(projectRoot), "project.json");
}

/** Output selects a parent within the project; knowledge always lives in its docnexus/ child. */
export function normalizeOutputDirectory(projectRoot: string, value: string): string {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f`]/.test(value) || value.includes("\\")) {
    throw new DocNexusError("invalid_params", "--output-dir requires a project-relative directory");
  }
  const path = relative(resolve(projectRoot), resolve(projectRoot, value));
  const first = path.split(sep)[0];
  if (isAbsolute(value) || first === ".." || [INTERNAL_DIRNAME, ".git", ".agents", ".claude", "node_modules"].includes(first)) {
    throw new DocNexusError("invalid_params", "--output-dir must be a parent directory inside the project, outside .docnexus and agent/runtime directories");
  }
  return path.split(sep).join("/") || ".";
}

export function workspaceDirectory(projectRoot: string): string {
  if (sharedProjectId(projectRoot)) return ".";
  const pending = initializing.getStore();
  if (pending?.root === resolve(projectRoot)) return join(pending.directory, WORKSPACE_DIRNAME).split(sep).join("/");
  let text: string;
  try { text = readFileSync(projectMarkerPath(projectRoot), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return WORKSPACE_DIRNAME;
    throw error;
  }
  const marker = parseJsonArtifact<{ format_version: number; output_dir: string } | null>(text, "unsupported_format", "project marker " + projectMarkerPath(projectRoot));
  if (marker?.format_version !== PROJECT_FORMAT_VERSION || typeof marker.output_dir !== "string") {
    throw new DocNexusError("unsupported_format", `unsupported DocNexus project format at ${projectMarkerPath(projectRoot)}; use a fresh project`);
  }
  return join(normalizeOutputDirectory(projectRoot, marker.output_dir), WORKSPACE_DIRNAME).split(sep).join("/");
}

/** Init preflight uses the proposed layout before persisting the project marker. */
export function withOutputDirectory<T>(root: string, directory: string, operation: () => Promise<T>): Promise<T> {
  return initializing.run({ root: resolve(root), directory }, operation);
}

export function workspacePath(projectRoot: string): string {
  return join(projectRoot, workspaceDirectory(projectRoot));
}

export function skillsPath(projectRoot: string): string {
  return join(internalPath(projectRoot), "skills");
}

export function draftsPath(projectRoot: string): string {
  return join(internalPath(projectRoot), "drafts");
}

export function libraryPath(projectRoot: string): string {
  return join(workspacePath(projectRoot), "library");
}

export function schemasPath(projectRoot: string): string {
  return join(internalPath(projectRoot), "schemas");
}

export function recordsPath(projectRoot: string): string {
  return join(workspacePath(projectRoot), "records");
}

export function conceptIndexPath(projectRoot: string): string {
  return join(workspacePath(projectRoot), "CONCEPTS.md");
}

export function conceptShardsPath(projectRoot: string): string {
  return join(workspacePath(projectRoot), "concepts");
}

export function recordRelativePath(documentId: string, projectRoot: string): string {
  return `${workspacePrefix(projectRoot)}records/${documentId}`;
}

export function libraryRelativePath(filePath: string, projectRoot?: string): string {
  return `${projectRoot ? workspacePrefix(projectRoot) : `${WORKSPACE_DIRNAME}/`}library/${filePath}`;
}

export function workspacePrefix(projectRoot: string): string {
  const directory = workspaceDirectory(projectRoot);
  return directory === "." ? "" : `${directory}/`;
}

/** Retrieval data is local and rebuildable; it never lives in the knowledge output. */
export function storePath(projectRoot: string): string {
  return join(internalPath(projectRoot), "store");
}

export function projectModelsPath(projectRoot: string): string {
  return join(storePath(projectRoot), "models");
}
