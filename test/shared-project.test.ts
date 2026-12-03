import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { bundledSkillsRoot } from "../src/skills.js";

const execute = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execute("git", args, { cwd })).stdout.trim();
const cli = async (cwd: string, ...args: string[]) => JSON.parse(await runCli(args, cwd));
let fixture: string;
let home: string;
let remote: string;
let first: string;
let second: string;

async function identity(repository: string) {
  await git(repository, "config", "user.name", "DocNexus Test");
  await git(repository, "config", "user.email", "docnexus@example.invalid");
  await git(repository, "config", "commit.gpgsign", "false");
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
  first = join(fixture, "alpha");
  second = join(fixture, "beta");
  await Promise.all([mkdir(first), mkdir(second)]);
  vi.stubEnv("DOCNEXUS_HOME", home);
  vi.stubEnv("DOCNEXUS_EMBEDDER", "hash");
  vi.stubEnv("DOCNEXUS_DATABASE_URL", undefined);
  await git(fixture, "init", "--bare", "--initial-branch=main", remote);
  expect(await cli(fixture, "setup", "--git-remote", remote)).toMatchObject({ branch: "main", created: true, git_hooks: { ok: true } });
  await identity(join(home, "repo"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(fixture, { recursive: true, force: true });
});

describe("shared projects", () => {
  it("isolates default capture, search, retrieval state and agent links, with explicit opt-in to wider searches", async () => {
    const initialized = await cli(first, "init");
    expect(initialized).toMatchObject({ project_id: "alpha", workspace: join(home, "repo", "alpha") });
    expect((await readdir(first)).sort()).toEqual([".agents", ".claude", ".docnexus.json", "AGENTS.md", "CLAUDE.md"]);
    expect(await realpath(join(first, ".agents/skills/docnexus"))).toBe(await realpath(join(bundledSkillsRoot(), "docnexus")));
    expect(await readFile(join(first, "AGENTS.md"), "utf8")).toContain("only when the user explicitly asks");
    await cli(second, "init", "--agent", "none");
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

  it("commits only the selected project and can bind shared history on another machine", async () => {
    await cli(first, "init", "--agent", "none");
    await cli(second, "init", "--agent", "none");
    await capture(first, "Alpha memory");
    await capture(second, "Beta memory");
    const repository = join(home, "repo");
    await git(repository, "add", "--", "beta");
    expect((await cli(first, "sync")).committed).toBe(true);
    expect(await git(remote, "ls-tree", "--name-only", "main")).toBe("alpha");
    expect(await git(repository, "diff", "--cached", "--name-only")).toContain("beta/library/topic.md");
    const otherHome = join(fixture, "second-home");
    vi.stubEnv("DOCNEXUS_HOME", otherHome);
    await cli(fixture, "setup", "--git-remote", remote);
    vi.stubEnv("DOCNEXUS_HOME", home);
    expect((await cli(second, "sync")).committed).toBe(true);
    expect(await git(remote, "ls-tree", "--name-only", "main")).toBe("alpha\nbeta");
    expect(await git(remote, "ls-tree", "-r", "--name-only", "main")).not.toMatch(/\.docnexus\/|node_modules|pglite|drafts\//);
    const recipient = join(fixture, "recipient");
    await mkdir(recipient);
    vi.stubEnv("DOCNEXUS_HOME", otherHome);
    await expect(cli(recipient, "--project", "beta", "search", "Projectmarker")).rejects.toMatchObject({ code: "project_not_initialized" });
    await cli(recipient, "sync", "--pull-only");
    await expect(cli(recipient, "init", "--name", "alpha")).rejects.toMatchObject({ code: "invalid_params" });
    const remoteDocuments = await cli(recipient, "--project", "beta", "search", "Projectmarker");
    expect(remoteDocuments.projects[0].results[0].title).toBe("Beta memory");
    await cli(recipient, "init", "--name", "alpha", "--bind", "--agent", "codex");
    expect((await cli(recipient, "search", "Projectmarker")).results[0].title).toBe("Alpha memory");
    await cli(recipient, "reset", "--force");
    expect(await readdir(recipient)).not.toContain(".docnexus.json");
    expect((await cli(recipient, "--project", "alpha", "search", "Projectmarker")).projects[0].results[0].title).toBe("Alpha memory");
  }, 25_000);

  it("rejects shared workspace symlinks before loading or writing their contents", async () => {
    await cli(first, "init", "--agent", "none");
    await cli(second, "init", "--agent", "none");
    const alpha = join(home, "repo", "alpha");
    await rm(alpha, { recursive: true });
    await symlink(join(home, "repo", "beta"), alpha, "junction");
    await expect(cli(first, "draft", "new")).rejects.toThrow(/symbolic links/);
    await expect(cli(first, "init", "--agent", "none")).rejects.toThrow(/symbolic links/);
  });

  it("fast-forwards another checkout and stops on divergent shared history", async () => {
    await cli(first, "init", "--agent", "none");
    await cli(first, "sync");
    const firstHome = home;
    const otherHome = join(fixture, "other-home");
    const otherRepository = join(otherHome, "repo");
    vi.stubEnv("DOCNEXUS_HOME", otherHome);
    await cli(fixture, "setup", "--git-remote", remote);
    await identity(otherRepository);
    await cli(second, "init", "--name", "alpha", "--bind", "--agent", "none");
    await capture(second, "Remote Alpha");
    await cli(second, "sync");
    vi.stubEnv("DOCNEXUS_HOME", firstHome);
    expect((await cli(first, "sync")).committed).toBe(false);
    expect((await cli(first, "search", "Remote Alpha")).results).toHaveLength(1);
    const firstRepository = join(firstHome, "repo");
    const localChange = join(firstRepository, "local.md");
    await writeFile(localChange, "Local only\n");
    await git(firstRepository, "add", "--", "local.md");
    await git(firstRepository, "-c", "core.hooksPath=.git/disabled-hooks", "commit", "-m", "Local only");
    vi.stubEnv("DOCNEXUS_HOME", otherHome);
    const categories = join(otherRepository, "alpha", "categories.md");
    await writeFile(categories, "# Remote categories\n");
    await cli(second, "sync");
    vi.stubEnv("DOCNEXUS_HOME", firstHome);
    await expect(cli(first, "sync")).rejects.toMatchObject({ code: "git_operation_failed", message: expect.stringContaining("Cannot fast-forward") });
    expect(await readFile(localChange, "utf8")).toBe("Local only\n");
    expect(await git(firstRepository, "status", "--porcelain")).toBe("");
    expect(await git(remote, "ls-tree", "--name-only", "main")).toBe("alpha");
  }, 25_000);
});
