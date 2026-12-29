import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validatePackedDocs } from "./validate-packed-docs.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
// `--public` packs the archive for the npm registry: it drops `private: true`, the switch that makes `npm publish`
// refuse the package. Without it, nothing packed here can be published by accident.
const args = process.argv.slice(2);
const forRegistry = args.includes("--public");
// `--gate` packs the merge gate alone: audit, ledger, explain, the Playwright reporter and fixture, and the modules they
// load, found by following their imports. No server, Studio, demo site or browser tasks; zod and Playwright's library
// (never a browser download) are its only dependencies. It is written to a `gate` folder beside the full package.
const gateOnly = args.includes("--gate");
const output = resolve(args.find((arg) => !arg.startsWith("--")) ?? join(root, ".agentpath", "release", ...(gateOnly ? ["gate"] : [])));
const stage = await mkdtemp(join(tmpdir(), "agentpath-pack-"));
// The gate carries the name `agentpath`; the full toolkit (the gate, browser tasks, Studio, watch and MCP) is `agentpath-full`.
const name = gateOnly ? "agentpath" : "agentpath-full";
const bin = gateOnly ? "packages/cli/bin/agentpath-gate.js" : "packages/cli/bin/agentpath.js";
// The gate package ships only the guides about the gate. The browser runner's contracts, the MCP server and the
// security guide of the browser toolkit stay in the full package; the gate's own security notes are in its README.
const guides = gateOnly ? ["audit.md", "ledger.md", "ci.md", "github-action.md", "try-on-your-repo.md", "playwright.md", "report-formats.md"] : [
  "installation.md", "quickstart.md", "concepts.md", "understanding-results.md",
  "writing-tasks.md", "autonomous-mode.md", "security.md", "contracts.md", "coding-agents.md", "playwright.md", "report-formats.md",
  "ci.md", "github-action.md", "ci-browser-tasks.md",
  "audit.md", "ledger.md", "try-on-your-repo.md",
];
const guideFigures = [
  "overview-desktop", "run-failed-desktop", "run-failed-mobile",
  "task-editor-laptop", "run-missing-artifact-desktop", "run-autonomous-passed-desktop",
  "compare-variants-desktop", "compare-recovery-desktop",
];
const runtime = {
  contracts: "packages/contracts/dist/index.js",
  core: "packages/core/dist/index.js",
  "core/gate": "packages/core/dist/gate.js",
  "core/explain": "packages/core/dist/explain.js",
  server: "packages/server/dist/index.js",
  "demo-site": "apps/demo-site/dist/site.js",
};

const included = ["package.json"];

async function stageFile(destination, content) {
  const path = join(stage, destination);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  included.push(destination);
}

const repositoryFile = (path) => readFile(join(root, path));
const readJSON = async (path) => JSON.parse(await readFile(path, "utf8"));

async function stageModule(path) {
  const built = await repositoryFile(path);
  // Internal workspace imports become package-private Node ESM aliases. Other imports are unchanged.
  const code = built.toString().replaceAll(/(from |import\()(["'])@agentpath\/([\w-]+(?:\/[\w-]+)?)\2/g, (_match, prefix, quote, name) => {
    assert.ok(Object.hasOwn(runtime, name), `Unknown internal import ${name} in ${path}`);
    return `${prefix}${quote}#agentpath/${name}${quote}`;
  }).replace(/^\/\/# sourceMappingURL=.*$/m, "");
  await stageFile(path, code);
}

async function stageCompiled(folder) {
  for (const entry of await readdir(join(root, folder, "src"), { withFileTypes: true })) {
    assert.ok(entry.isFile() && entry.name.endsWith(".ts"), `Unexpected runtime source in ${folder}: ${entry.name}`);
    await stageModule(`${folder}/dist/${entry.name.replace(/\.ts$/, ".js")}`);
  }
}

/**
 * Stages the modules the entry points load, following relative imports and internal package imports, static and
 * dynamic, and returns the internal packages they reached.
 */
async function stageReachable(entries) {
  const seen = new Set();
  const reached = new Set();
  const queue = [...entries];
  while (queue.length) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    await stageModule(path);
    const code = (await repositoryFile(path)).toString();
    for (const [, specifier] of code.matchAll(/(?:from |import\()["']([^"']+)["']/g)) {
      if (specifier.startsWith(".")) queue.push(join(dirname(path), specifier));
      else if (specifier.startsWith("@agentpath/")) {
        const key = specifier.slice("@agentpath/".length);
        assert.ok(Object.hasOwn(runtime, key), `Unknown internal import ${key} in ${path}`);
        reached.add(key);
        queue.push(runtime[key]);
      }
    }
  }
  return reached;
}

async function stageStudioAndExamples() {
  await stageFile("apps/studio/dist/index.html", await repositoryFile("apps/studio/dist/index.html"));
  for (const entry of await readdir(join(root, "apps/studio/dist/assets"), { withFileTypes: true })) {
    assert.ok(entry.isFile() && /^(index-[\w-]+\.(js|css)|geist-[\w-]+\.woff2)$/.test(entry.name),
      `Review unexpected Studio asset ${entry.name} before packing.`);
    const path = `apps/studio/dist/assets/${entry.name}`;
    await stageFile(path, await repositoryFile(path));
  }
  for (const task of ["fixed", "broken", "ambiguous", "assertion-failure", "recovery"]) {
    const path = `examples/tasks/${task}.json`;
    await stageFile(path, await repositoryFile(path));
  }
}

async function stageLicenses(dependencies) {
  const studioModules = join(root, "apps/studio/node_modules");
  const reactDom = await realpath(join(studioModules, "react-dom"));
  const embedded = [
    ...["react", "react-dom", "lucide-react", "tailwindcss", "@fontsource-variable/geist", "@fontsource-variable/geist-mono"]
      .map((name) => join(studioModules, name)),
    dirname(createRequire(join(reactDom, "package.json")).resolve("scheduler/package.json")),
    dependencies.zod,
  ];
  const notices = [];
  for (const folder of embedded) {
    const { name, version, license } = await readJSON(join(folder, "package.json"));
    assert.ok(["MIT", "ISC", "OFL-1.1"].includes(license), `Review the terms for ${name}@${version} (${license}).`);
    const filename = name.replace(/[^a-z0-9-]/gi, "-");
    await stageFile(`licenses/${filename}.txt`, await readFile(join(folder, "LICENSE")));
    notices.push(`${name}@${version} (${license}), licenses/${filename}.txt`);
  }
  await stageFile("THIRD_PARTY_NOTICES", [
    "Components incorporated into the compiled Studio assets", "", ...notices, "",
    "Node runtime dependencies are installed by npm and include their own terms and notices.", "",
  ].join("\n"));
}

try {
  let reachable;
  if (gateOnly) {
    reachable = await stageReachable(["packages/cli/dist/gate-main.js", "packages/cli/dist/playwright-reporter.js", "packages/cli/dist/playwright-fixture.js"]);
    assert.ok(!reachable.has("server") && !reachable.has("demo-site") && !reachable.has("core"), `The gate reached ${[...reachable].join(", ")}: it must load no server, demo site or browser runner.`);
  } else {
    for (const folder of ["packages/cli", "packages/contracts", "packages/core", "packages/server"]) {
      await stageCompiled(folder);
    }
    await stageModule(runtime["demo-site"]);
  }
  await stageFile(bin, await repositoryFile(bin));
  await chmod(join(stage, bin), 0o755);

  if (!gateOnly) await stageStudioAndExamples();

  const direct = {
    ...(gateOnly ? {} : {
      "@fastify/static": join(root, "packages/server/node_modules/@fastify/static"),
      fastify: join(root, "packages/server/node_modules/fastify"),
    }),
    playwright: join(root, "packages/core/node_modules/playwright"),
    zod: join(root, "packages/contracts/node_modules/zod"),
  };
  const dependencies = Object.fromEntries(await Promise.all(Object.entries(direct).map(async ([name, folder]) => {
    const pkg = await readJSON(join(folder, "package.json"));
    return [name, pkg.version];
  })));
  // The full package embeds Studio's compiled components and lists their terms; the gate embeds none.
  if (!gateOnly) await stageLicenses(direct);
  await stageFile("LICENSE.md", await repositoryFile("LICENSE.md"));
  await stageFile("README.md", await repositoryFile(gateOnly ? "docs/gate.md" : "docs/installation.md"));
  for (const guide of guides) await stageFile(guide, await repositoryFile(`docs/${guide}`));
  for (const figure of gateOnly ? [] : guideFigures) {
    const path = `images/${figure}.jpg`;
    await stageFile(path, await repositoryFile(`docs/${path}`));
  }

  const { version, engines, license } = JSON.parse(await repositoryFile("package.json"));
  assert.match(version, /-alpha\.\d+$/);
  const manifest = {
    name, version, ...(forRegistry ? {} : { private: true }),
    description: gateOnly
      ? "Checks whether a failing Playwright test was fixed or just weakened: lists skipped and loosened tests in a pull request, reruns the old ones, and explains failures."
      : "Checks AI-made changes to Playwright tests before they merge, and explains why a Playwright test failed: the test or the site.",
    keywords: ["playwright", "playwright-test", "playwright-reporter", "e2e", "testing", "test-automation", "ci", "github-actions", "flaky-tests", "test-healing", "coding-agents", "ai-agents", "code-review"],
    homepage: "https://useagentpath.vercel.app",
    // The packed README and guides come from docs/, so npm resolves their relative links there.
    repository: { type: "git", url: "git+https://github.com/dhruv-j11/agentpath.git", directory: "docs" },
    bugs: { url: "https://github.com/dhruv-j11/agentpath/issues" },
    // The MCP registry checks that the full package's mcpName matches server.json's name.
    ...(gateOnly ? {} : { mcpName: "io.github.dhruv-j11/agentpath" }),
    license, type: "module", engines, bin: { agentpath: `./${bin}` },
    // The modules a project imports: the reporter (reporter: [["agentpath/playwright-reporter"]]) and the
    // fixture (withAgentPath from "agentpath/playwright-fixture"); in the full package, under `agentpath-full/`.
    exports: { "./playwright-reporter": "./packages/cli/dist/playwright-reporter.js", "./playwright-fixture": "./packages/cli/dist/playwright-fixture.js", "./package.json": "./package.json" },
    imports: Object.fromEntries(Object.entries(runtime).filter(([key]) => !gateOnly || reachable.has(key)).map(([key, path]) => [`#agentpath/${key}`, `./${path}`])),
    files: included.filter((path) => path !== "package.json").sort(),
    dependencies,
  };
  await writeFile(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");

  const npm = process.platform === "win32"
    ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "npm", "pack", "--json", "--ignore-scripts"], { cwd: stage, encoding: "utf8" })
    : spawnSync("npm", ["pack", "--json", "--ignore-scripts"], { cwd: stage, encoding: "utf8" });
  assert.equal(npm.status, 0, npm.stderr || npm.error?.message);
  const [artifact] = JSON.parse(npm.stdout);
  assert.deepEqual(artifact.files.map(({ path }) => path).sort(), [...included].sort());
  assert.equal(artifact.name, name);
  assert.equal(artifact.version, version);
  assert.equal(artifact.filename, basename(artifact.filename));
  const archive = join(stage, artifact.filename);
  const docs = await validatePackedDocs(archive, ["README.md", ...guides]);
  const sha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
  // A clean checkout records the build revision in the sidecar, independently of the archive bytes.
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  const revision = status.status === 0 && !status.stdout.trim()
    ? spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }) : undefined;
  const sourceRevision = revision?.status === 0 ? revision.stdout.trim() : undefined;
  await mkdir(output, { recursive: true });
  await copyFile(archive, join(output, artifact.filename));
  await writeFile(join(output, "pack-manifest.json"), JSON.stringify({ ...artifact, sha256, sourceRevision, docs }, null, 2) + "\n");
  console.log(`${join(output, artifact.filename)} (${artifact.entryCount} files, ${artifact.size} bytes packed, ${artifact.unpackedSize} bytes unpacked)`);
  console.log(`Verified ${docs.checked} offline destinations across ${docs.documents} packed Markdown files.`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
