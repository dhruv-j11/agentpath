import { existsSync, readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const plugin = "integrations/agent-plugin";
const text = (path: string) => readFileSync(new URL(path, root), "utf8");
const json = (path: string) => JSON.parse(text(path));

it("gives the agent plugin one name, version and description in every manifest", () => {
  const { version } = json("package.json");
  const [entry] = json(".claude-plugin/marketplace.json").plugins;
  expect(entry.source).toBe(`./${plugin}`);
  for (const manifest of [entry, json(`${plugin}/plugin.json`), json(`${plugin}/.claude-plugin/plugin.json`)]) {
    expect(manifest).toMatchObject({ name: "agentpath", version, description: entry.description, keywords: entry.keywords });
  }
});

it("runs only the released gate, at an exact version, from the agent instructions", () => {
  const { version } = json("package.json");
  for (const path of [`${plugin}/skills/playwright-test-changes/SKILL.md`, "integrations/cursor/agentpath.mdc", "docs/for-agents.md"]) {
    const commands = text(path).match(/npx --yes \S+/g) ?? [];
    expect(commands.length, path).toBeGreaterThan(1);
    for (const command of commands) expect(command, path).toMatch(new RegExp(`^npx --yes agentpath(-full)?@${version.replaceAll(".", "\\.")}$`));
  }
});

it("keeps the plugin to text: no server, hook or script, and its own licence", () => {
  const files = readdirSync(new URL(plugin, root), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => entry.name).filter((name) => name !== ".DS_Store");
  expect(files.sort()).toEqual(["LICENSE.md", "README.md", "SKILL.md", "icon.png", "plugin.json", "plugin.json"]);
  expect(existsSync(new URL(`${plugin}/.mcp.json`, root))).toBe(false);
  expect(text(`${plugin}/LICENSE.md`)).toBe(text("LICENSE.md"));
});
