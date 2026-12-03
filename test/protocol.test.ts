import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runCli, runMain } from "../src/cli.js";
import { DocNexusError, errorEnvelope, rereadCommand } from "../src/errors.js";
import { runDoctor } from "../src/doctor.js";
import { initializeProject } from "../src/project.js";
import { upsertManagedDocument } from "../src/managed-documents.js";
import { recall } from "../src/recall.js";

const roots: string[] = [];
const previousExitCode = process.exitCode;
afterEach(async () => { process.exitCode = previousExitCode; vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function root() { const path = await mkdtemp(join(tmpdir(), "docnexus-protocol-")); roots.push(path); return path; }

it("prints one machine-readable error on stdout and preserves nonzero exit status", async () => {
  const path = await root();
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await runMain(["--project-root", path, "document", "list", "--json"], "/tmp");
  expect(process.exitCode).toBe(1);
  expect(stdout).toHaveBeenCalledTimes(1);
  const envelope = JSON.parse(String(stdout.mock.calls[0][0]));
  expect(envelope).toMatchObject({ protocol_version: 1, status: "error", code: "project_not_initialized", retryable: false,
    next_action: { argv: ["docnexus", "--project-root", path, "init"] }, verify: { argv: ["docnexus", "--project-root", path, "doctor"] } });
  expect(stderr).not.toHaveBeenCalled();
});

it("shares error definitions across discovery, core exceptions and doctor", async () => {
  const path = await root();
  const protocol = JSON.parse(await runCli(["--json", "protocol"], path));
  expect(protocol).toMatchObject({ protocol_version: 1, errors: { project_busy: { retryable: true } } });
  await expect(runCli(["document", "list"], path)).rejects.toMatchObject({ code: "project_not_initialized" });
  expect((await runDoctor(path)).issues[0]).toMatchObject({ code: "project_not_initialized", next_action: { kind: "configure" } });
});

it("never infers retryability or success from a native error's text", () => {
  expect(errorEnvelope(new Error("project is busy, target changed, operation succeeded"), "/tmp")).toMatchObject({ code: "internal_error", retryable: false });
  expect(errorEnvelope(new DocNexusError("project_busy", "Occupied"), "/tmp")).toMatchObject({ code: "project_busy", retryable: true, retry_after_ms: 1000 });
  expect(errorEnvelope(new DocNexusError("target_changed", "Stale draft"), "/tmp")).toMatchObject({ code: "target_changed", retryable: false, next_action: { kind: "review" } });
  expect(errorEnvelope(new DocNexusError("target_changed", "Stale draft", undefined, { command: rereadCommand("doc_1") }), "/tmp").next_action.argv)
    .toEqual(["docnexus", "--project-root", "/tmp", "document", "get", "--id", "doc_1", "--include", "document,template,metadata,timeline"]);
});

it("reports damaged text as review work, without suggesting an index repair first", async () => {
  const path = await root(); await initializeProject(path);
  await upsertManagedDocument(path, { file_path: "notes.md", source: "Source", document: "Original", metadata: { title: "Notes", summary: "Notes", tags: [], entities: [], relationships: [] } });
  await writeFile(join(path, "docnexus/library/notes.md"), "Unadopted edit");
  const output = await runDoctor(path);
  expect(output.issues).toContainEqual(expect.objectContaining({ code: "text_integrity_error", next_action: expect.objectContaining({ kind: "review" }) }));
  expect(output.issues.some(issue => issue.code === "index_outdated")).toBe(false);
});

it("distinguishes a missing graph index from an unavailable database", async () => {
  const path = await root(); await initializeProject(path);
  await expect(runCli(["graph", "audit"], path)).rejects.toMatchObject({ code: "index_outdated" });
  vi.stubEnv("DOCNEXUS_DATABASE_URL", "invalid-db-config");
  await expect(runCli(["graph", "audit"], path)).rejects.toMatchObject({
    code: "index_unavailable", message: expect.stringContaining("DOCNEXUS_DATABASE_URL")
  });
});

it("reports malformed project markers as an unsupported format", async () => {
  const path = await root(); await initializeProject(path);
  for (const content of ["{", "null"]) {
    await writeFile(join(path, ".docnexus/project.json"), content);
    await expect(runCli(["status"], path)).rejects.toMatchObject({ code: "unsupported_format" });
    await expect(runCli(["reset", "--force"], path)).rejects.toMatchObject({ code: "unsupported_format" });
  }
});

it("rejects damaged transaction journals before replaying any entry", async () => {
  const path = await root(); await initializeProject(path);
  const file = "docnexus/library/notes.md";
  const journal = join(path, ".docnexus/.runtime/transaction.json");
  await mkdir(join(path, ".docnexus/.runtime"), { recursive: true });
  await writeFile(join(path, file), "original");
  const entry = { path: file, before: "original", after: "changed" };
  const intent = { version: 1, phase: "apply", entries: [entry], remove_directories: [], rollback_directories: [] };
  for (const content of ["{", "null", JSON.stringify({ ...intent, entries: [entry, null] }),
    JSON.stringify({ ...intent, entries: [entry, { ...entry, path: null }] }),
    JSON.stringify({ ...intent, remove_directories: [null] })]) {
    await writeFile(journal, content);
    await expect(runCli(["status"], path)).rejects.toMatchObject({ code: "text_integrity_error" });
    expect(await readFile(join(path, file), "utf8")).toBe("original");
    expect(await readFile(journal, "utf8")).toBe(content);
  }
});

it("marks model failures explicitly and retains their message", async () => {
  const path = await root();
  await expect(recall(path, { query: "Memory" }, { dimension: 512, embed: async () => { throw new Error("offline model missing"); } })).rejects.toMatchObject({ code: "embedding_failed", message: "offline model missing" });
});
