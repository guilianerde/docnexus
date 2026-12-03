import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { withRegisteredProject } from "../src/registered-project.js";
import { bundledSkillsRoot } from "../src/skills.js";
import { startDocumentViewer } from "../src/viewer.js";

const execute = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execute("git", args, { cwd })).stdout.trim();
const cli = async (cwd: string, ...args: string[]) => JSON.parse(await runCli(args, cwd));
let fixture: string;
let home: string;
let remote: string;
let betaRemote: string;
let first: string;
let second: string;
let alpha: string;
let beta: string;

async function identity(repository: string) {
  await git(repository, "config", "user.name", "DocNexus Test");
  await git(repository, "config", "user.email", "docnexus@example.invalid");
  await git(repository, "config", "commit.gpgsign", "false");
}

async function register(host: string, directory: string, origin: string, ...options: string[]) {
  const output = await cli(host, "init", "--knowledge-dir", directory, "--git-remote", origin, ...options);
  await identity(output.workspace);
  return output;
}

async function capture(project: string, title: string) {
  const draft = await cli(project, "draft", "new");
  await writeFile(draft.artifacts.source, `Source for ${title}\n`);
  await writeFile(draft.artifacts.document, `# ${title}\n\nProjectmarker ${title}\n`);
  await writeFile(draft.artifacts.metadata, JSON.stringify({ title, summary: `About ${title}`, tags: [], entities: [], relationships: [] }));
  expect((await cli(project, "metadata", "validate", "--file", draft.artifacts.metadata)).valid).toBe(true);
  const sealed = await cli(project, "draft", "seal", "--id", draft.draft_id, "--file", "topic.md");
  expect(sealed.artifacts).toEqual(draft.artifacts);
  const added = await cli(project, "document", "add", "--draft", draft.draft_id);
  expect(added.library_path).toBe(sealed.library_path);
  expect(await readFile(added.timeline_path, "utf8")).toContain(title);
  return { draft, added };
}

beforeEach(async () => {
  fixture = await realpath(await mkdtemp(join(tmpdir(), "docnexus-shared-test-")));
  home = join(fixture, "docnexus-home");
  remote = join(fixture, "remote.git");
  betaRemote = join(fixture, "beta.git");
  first = join(fixture, "alpha");
  second = join(fixture, "beta");
  alpha = join(fixture, "knowledge", "alpha");
  beta = join(fixture, "knowledge", "beta");
  await Promise.all([mkdir(first), mkdir(second)]);
  vi.stubEnv("DOCNEXUS_HOME", home);
  vi.stubEnv("DOCNEXUS_EMBEDDER", "hash");
  vi.stubEnv("DOCNEXUS_DATABASE_URL", undefined);
  await git(fixture, "init", "--bare", "--initial-branch=main", remote);
  await git(fixture, "init", "--bare", "--initial-branch=main", betaRemote);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(fixture, { recursive: true, force: true });
});

describe("registered project repositories", () => {
  it("isolates default capture, search, retrieval state and agent links, with explicit opt-in to wider searches", async () => {
    const initialized = await register(first, "../knowledge/alpha", remote);
    expect(initialized).toMatchObject({ project_id: "alpha", workspace: alpha, internal_directory: join(alpha, ".docnexus"), git_hooks: { ok: true } });
    expect((await readdir(first)).sort()).toEqual([".agents", ".claude", ".docnexus.json", "AGENTS.md", "CLAUDE.md"]);
    expect(await realpath(join(first, ".agents/skills/docnexus"))).toBe(await realpath(join(bundledSkillsRoot(), "docnexus")));
    expect(await readFile(join(first, "AGENTS.md"), "utf8")).toContain("only when the user explicitly asks");
    await writeFile(join(home, "projects.json"), JSON.stringify({ format_version: 1, projects: { alpha } }));
    expect(await cli(first, "status")).toMatchObject({ project_id: "alpha", git_mode: "standalone" });
    await register(second, beta, betaRemote, "--agent", "none");
    expect(await readdir(home)).toEqual(["projects.json"]);
    expect(JSON.parse(await readFile(join(home, "projects.json"), "utf8"))).toEqual({
      format_version: 2,
      projects: { alpha: { directory: alpha, git_mode: "standalone" }, beta: { directory: beta, git_mode: "standalone" } }
    });
    const { added } = await capture(first, "Alpha memory");
    const { draft } = await capture(second, "Beta memory");
    await expect(cli(first, "metadata", "validate", "--file", draft.artifacts.metadata)).rejects.toMatchObject({ code: "invalid_params" });
    await expect(cli(first, "document", "sync", "--file", "../../beta/library/topic.md")).rejects.toMatchObject({ code: "invalid_params" });
    const deep = join(first, "src", "module");
    await mkdir(deep, { recursive: true });
    expect(await cli(deep, "init", "--agent", "none")).toMatchObject({ project_root: first, project_id: "alpha", created: false });
    expect(await cli(deep, "status")).toMatchObject({ project_root: first, project_id: "alpha" });
    expect((await cli(deep, "search", "Projectmarker")).results).toEqual([expect.objectContaining({ id: added.id, title: "Alpha memory" })]);
    expect((await cli(deep, "recall", "Projectmarker")).context_groups).toHaveLength(1);
    const viewer = await withRegisteredProject("alpha", root => startDocumentViewer(root));
    try {
      const response = await fetch(viewer.url + "/api/documents");
      expect(response.ok).toBe(true);
      expect(await response.json()).toMatchObject({ documents: [expect.objectContaining({ title: "Alpha memory" })] });
    } finally { await viewer.close(); }
    const index = await cli(second, "index", "status");
    expect(index.available).toBe(false);
    const results = await cli(fixture, "--all-projects", "search", "Projectmarker");
    expect(results.projects.map((project: { project_id: string; results: { title: string }[] }) => [project.project_id, project.results[0].title]))
      .toEqual([["alpha", "Alpha memory"], ["beta", "Beta memory"]]);
    expect((await cli(fixture, "search", "Projectmarker", "--project", "beta,alpha,beta")).projects).toHaveLength(2);
    expect((await cli(first, "--project", "beta", "recall", "Projectmarker")).projects[0]).toMatchObject({ project_id: "beta", context_groups: expect.any(Array) });
    expect(await cli(second, "--project", "alpha", "document", "get", "--id", added.id)).toMatchObject({ project_id: "alpha", document: expect.stringContaining("Alpha memory") });
    await expect(cli(first, "--all-projects", "document", "delete", "--force")).rejects.toMatchObject({ code: "invalid_params" });
    await expect(cli(first, "--project", "../alpha", "search", "Projectmarker")).rejects.toMatchObject({ code: "invalid_params" });
    expect(await git(remote, "for-each-ref", "refs/heads")).toBe("");
  }, 25_000);

  it("pushes each project to its own remote and can clone and rebind on another machine", async () => {
    await register(first, alpha, remote, "--agent", "none");
    await register(second, beta, betaRemote, "--agent", "none");
    await capture(first, "Alpha memory");
    await capture(second, "Beta memory");
    await git(beta, "add", "--", "library");
    expect((await cli(first, "sync")).committed).toBe(true);
    expect(await git(remote, "show", "main:library/topic.md")).toContain("Alpha memory");
    expect(await git(beta, "diff", "--cached", "--name-only")).toBe("library/topic.md");
    expect(await git(betaRemote, "for-each-ref", "refs/heads")).toBe("");
    expect((await cli(second, "sync")).committed).toBe(true);
    expect(await git(betaRemote, "show", "main:library/topic.md")).toContain("Beta memory");
    expect(await git(remote, "ls-tree", "-r", "--name-only", "main")).not.toMatch(/\.docnexus\/|node_modules|pglite|drafts\//);
    const recipient = join(fixture, "recipient");
    await mkdir(recipient);
    vi.stubEnv("DOCNEXUS_HOME", join(fixture, "second-home"));
    await expect(cli(recipient, "--project", "beta", "search", "Projectmarker")).rejects.toMatchObject({ code: "project_not_initialized" });
    await expect(cli(recipient, "init", "--name", "alpha")).rejects.toMatchObject({ code: "invalid_params" });
    const existingClone = join(fixture, "other-alpha");
    await git(fixture, "clone", "--", remote, existingClone);
    await expect(cli(recipient, "init", "--name", "alpha", "--knowledge-dir", existingClone, "--git-remote", betaRemote)).rejects.toThrow(/different origin/);
    await register(recipient, existingClone, remote, "--name", "alpha", "--agent", "codex");
    expect((await cli(recipient, "search", "Projectmarker")).results[0].title).toBe("Alpha memory");
    await cli(recipient, "reset", "--force");
    expect(await readdir(recipient)).not.toContain(".docnexus.json");
    expect((await cli(recipient, "--project", "alpha", "search", "Projectmarker")).projects[0].results[0].title).toBe("Alpha memory");
    await cli(recipient, "init", "--name", "alpha", "--bind", "--agent", "none");
  }, 25_000);

  it("rejects stale registrations redirected into another project's clone", async () => {
    await register(first, alpha, remote, "--agent", "none");
    await register(second, beta, betaRemote, "--agent", "none");
    await rm(alpha, { recursive: true });
    await symlink(beta, alpha, "junction");
    await expect(cli(first, "draft", "new")).rejects.toThrow(/different location/);
    await expect(cli(first, "init", "--agent", "none")).rejects.toThrow(/different directory/);
  });

  it("pulls updates for the bound project and stops on divergent history", async () => {
    await register(first, alpha, remote, "--agent", "none");
    await cli(first, "sync");
    const firstHome = home;
    const otherHome = join(fixture, "other-home");
    const otherRepository = join(fixture, "other-alpha");
    vi.stubEnv("DOCNEXUS_HOME", otherHome);
    await register(second, otherRepository, remote, "--name", "alpha", "--agent", "none");
    await capture(second, "Remote Alpha");
    await cli(second, "sync");
    vi.stubEnv("DOCNEXUS_HOME", firstHome);
    expect((await cli(first, "sync", "--pull-only")).committed).toBe(false);
    expect((await cli(first, "search", "Remote Alpha")).results).toHaveLength(1);
    const firstRepository = alpha;
    const localChange = join(firstRepository, "local.md");
    await writeFile(localChange, "Local only\n");
    await git(firstRepository, "add", "--", "local.md");
    await git(firstRepository, "-c", "core.hooksPath=.git/disabled-hooks", "commit", "-m", "Local only");
    vi.stubEnv("DOCNEXUS_HOME", otherHome);
    const categories = join(otherRepository, "categories.md");
    await writeFile(categories, "# Remote categories\n");
    await cli(second, "sync");
    vi.stubEnv("DOCNEXUS_HOME", firstHome);
    await expect(cli(first, "sync")).rejects.toMatchObject({ code: "git_operation_failed", message: expect.stringContaining("Cannot fast-forward") });
    expect(await readFile(localChange, "utf8")).toBe("Local only\n");
    expect(await git(firstRepository, "status", "--porcelain")).toBe("");
    expect(await git(remote, "show", "main:categories.md")).toBe("# Remote categories");
  }, 25_000);

  it("ignores a nested checkout and refuses to replace tracked or registered directories", async () => {
    await git(first, "init", "--initial-branch=main");
    await mkdir(join(first, "tracked"));
    await writeFile(join(first, "tracked", "file.md"), "Tracked by the business project\n");
    await git(first, "add", "tracked/file.md");
    await expect(cli(first, "init", "--knowledge-dir", "tracked", "--git-remote", remote)).rejects.toThrow(/already tracks/);
    const nested = join(first, "knowledge [local]");
    await register(first, nested, remote, "--agent", "none");
    expect(await git(first, "check-ignore", "--", "knowledge [local]/CONCEPTS.md")).toBe("knowledge [local]/CONCEPTS.md");
    expect(await git(nested, "check-ignore", "--", ".docnexus/schemas/metadata.schema.json")).toBe(".docnexus/schemas/metadata.schema.json");
    await expect(cli(second, "init", "--knowledge-dir", beta, "--git-remote", remote)).rejects.toThrow(/already registered for alpha/);
    await expect(cli(second, "init", "--knowledge-dir", nested, "--git-remote", betaRemote)).rejects.toThrow(/overlap/);
    await writeFile(join(nested, ".gitignore"), "# No rules\n");
    await expect(cli(first, "sync")).rejects.toThrow(/must ignore .docnexus/);
    expect(await git(nested, "ls-files", "--", ".docnexus")).toBe("");
    await cli(first, "init", "--agent", "none");
    await git(nested, "add", "-f", ".docnexus/schemas/metadata.schema.json");
    await expect(cli(nested, "git", "knowledge-check")).rejects.toThrow(/outside the Git index/);
    await expect(cli(first, "sync")).rejects.toThrow(/outside the Git index/);
  });

  it("registers knowledge tracked by the parent business Git repo and leaves its commits and hooks under user control", async () => {
    await git(first, "init", "--initial-branch=main");
    await identity(first);
    const business = join(first, "apps", "payments");
    const knowledge = join(first, "docs", "knowledge");
    await mkdir(business, { recursive: true });
    await mkdir(knowledge, { recursive: true });
    await writeFile(join(knowledge, "existing.md"), "Keep existing tracked documentation\n");
    await git(first, "add", "docs/knowledge/existing.md");
    await git(first, "commit", "-m", "Existing documentation");
    const existingHead = await git(first, "rev-parse", "HEAD");
    const initialized = await cli(first, "--project-root", business, "init", "--knowledge-dir", "../../docs/knowledge", "--use-host-git", "--agent", "codex");
    expect(initialized).toMatchObject({ project_id: "payments", workspace: knowledge, git_mode: "host", git_hooks: { status: "skipped", reason: "host_git_managed" } });
    expect(await readdir(knowledge)).not.toContain(".git");
    expect(await readFile(join(knowledge, "existing.md"), "utf8")).toBe("Keep existing tracked documentation\n");
    expect(await cli(business, "status")).toMatchObject({ git_mode: "host", workspace_path: knowledge });
    expect(await cli(business, "git", "hooks", "status")).toMatchObject({ status: "skipped" });
    await expect(cli(business, "git", "hooks", "install")).rejects.toThrow(/Manage Git hooks directly/);
    expect(await readdir(join(first, ".git", "hooks"))).not.toContain("pre-commit");
    const { added } = await capture(business, "Host Git memory");
    await register(second, beta, betaRemote, "--agent", "none");
    await capture(second, "Standalone memory");
    expect((await cli(business, "search", "Projectmarker")).results).toEqual([expect.objectContaining({ id: added.id })]);
    expect((await cli(business, "--all-projects", "search", "Projectmarker")).projects).toHaveLength(2);
    await writeFile(join(first, "business.ts"), "export {};\n");
    await git(first, "add", "business.ts");
    await expect(cli(business, "sync")).rejects.toThrow(/Run Git commands there/);
    await expect(cli(business, "sync", "--pull-only")).rejects.toThrow(/Run Git commands there/);
    expect(await git(first, "rev-parse", "HEAD")).toBe(existingHead);
    expect(await git(first, "diff", "--cached", "--name-only")).toBe("business.ts");
    await git(first, "add", "--", "docs/knowledge");
    expect(await git(first, "ls-files", "--", "docs/knowledge/.docnexus")).toBe("");
    await git(first, "commit", "-m", "Capture business knowledge", "--", "docs/knowledge");
    expect(await git(first, "show", "HEAD:docs/knowledge/library/topic.md")).toContain("Host Git memory");
    await git(first, "switch", "-c", "next");
    expect((await cli(business, "search", "Host Git memory")).results).toHaveLength(1);
  }, 25_000);

  it("refuses host Git registration with a conflicting remote, ignored directory, nested clone or tracked state", async () => {
    await expect(cli(first, "init", "--use-host-git", "--knowledge-dir", "docs")).rejects.toThrow(/inside the business project's Git repository/);
    await git(first, "init", "--initial-branch=main");
    await expect(cli(first, "init", "--use-host-git", "--knowledge-dir", "docs", "--git-remote", remote)).rejects.toThrow(/cannot be combined/);
    await writeFile(join(first, ".gitignore"), "/ignored/\n");
    await expect(cli(first, "init", "--use-host-git", "--knowledge-dir", "ignored")).rejects.toThrow(/ignores the knowledge directory/);
    const nested = join(first, "nested");
    await git(first, "init", "--initial-branch=main", nested);
    await expect(cli(first, "init", "--use-host-git", "--knowledge-dir", nested)).rejects.toThrow(/without its own Git metadata/);
    const localState = join(first, "docs", ".docnexus");
    await mkdir(localState, { recursive: true });
    await writeFile(join(localState, "local.md"), "Local state\n");
    await git(first, "add", "docs/.docnexus/local.md");
    await expect(cli(first, "init", "--use-host-git", "--knowledge-dir", "docs")).rejects.toThrow(/outside the Git index/);
  });
});
