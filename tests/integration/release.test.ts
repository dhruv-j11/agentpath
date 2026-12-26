import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("packs and extracts the private release to verify its offline Markdown destinations", async () => {
  const output = await mkdtemp(join(tmpdir(), "agentpath-release-test-"));
  try {
    execFileSync(process.execPath, ["scripts/pack-release.mjs", output], { stdio: "pipe" });
    const manifest = JSON.parse(await readFile(join(output, "pack-manifest.json"), "utf8"));
    const { version } = JSON.parse(await readFile("package.json", "utf8"));
    expect(manifest.filename).toBe(`agentpath-full-${version}.tgz`);
    const archive = await readFile(join(output, manifest.filename));
    expect(manifest.size).toBe(archive.byteLength);
    expect(manifest.sha256).toBe(createHash("sha256").update(archive).digest("hex"));
    expect(manifest.docs.documents).toBeGreaterThanOrEqual(8);
    expect(manifest.docs.checked).toBeGreaterThan(10);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
