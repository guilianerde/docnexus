import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isExecutableFile } from "../src/workspace-io.js";

const roots: string[] = [];
async function root() {
  const path = await mkdtemp(join(tmpdir(), "docnexus-io-"));
  roots.push(path);
  return path;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("hook file executability", () => {
  it.skipIf(process.platform === "win32")("requires the POSIX execute bit outside Windows", async () => {
    const path = join(await root(), "hook");
    await writeFile(path, "#!/bin/sh\n", { mode: 0o600 });
    expect(await isExecutableFile(path)).toBe(false);
    await chmod(path, 0o755);
    expect(await isExecutableFile(path)).toBe(true);
  });

  it("accepts regular files on Windows, which has no execute bit", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const path = join(await root(), "hook");
    await writeFile(path, "#!/bin/sh\n", { mode: 0o600 });
    expect(await isExecutableFile(path)).toBe(true);
    expect(await isExecutableFile(join(path, "..", "missing"))).toBe(false);
  });
});
