import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import GithubSlugger from "github-slugger";
import { fromMarkdown } from "mdast-util-from-markdown";

function* walk(node) {
  yield node;
  for (const child of node.children ?? []) yield* walk(child);
}

function headingText(node) {
  return node.value ?? node.alt ?? (node.children ?? []).map(headingText).join("");
}

export async function validatePackedDocs(archive, required) {
  // This archive is produced by the release packer. Extract it away from the source tree.
  const directory = await mkdtemp(join(tmpdir(), "agentpath-packed-docs-"));
  try {
    execFileSync("tar", ["-xzf", resolve(archive), "-C", directory], { stdio: "pipe" });
    const root = join(directory, "package");
    const paths = (await readdir(root, { recursive: true })).filter((path) => /\.md$/i.test(path));
    const documents = new Map();
    for (const path of paths) {
      const nodes = [...walk(fromMarkdown(await readFile(join(root, path), "utf8")))];
      const slugger = new GithubSlugger();
      const anchors = new Set(nodes.filter(({ type }) => type === "heading").map((node) => slugger.slug(headingText(node))));
      documents.set(join(root, path), { nodes, anchors });
    }

    const errors = required.filter((path) => !documents.has(join(root, path))).map((path) => `Missing guide: ${path}`);
    let checked = 0;
    for (const [path, { nodes }] of documents) {
      // Definitions carry the destinations for both reference links and reference images.
      for (const node of nodes.filter(({ type }) => ["link", "image", "definition"].includes(type))) {
        const { url } = node;
        if (/^(?:https?:|mailto:)/i.test(url)) continue;
        try {
          const [target, fragment] = url.split("#", 2);
          const decoded = decodeURIComponent(target.split("?", 1)[0]);
          if (isAbsolute(decoded) || /[:\\]/.test(decoded)) throw new Error("expected an offline relative destination");
          const destination = decoded ? resolve(dirname(path), decoded) : path;
          const fromRoot = relative(root, destination);
          if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`)) {
            throw new Error("destination escapes the package");
          }
          await stat(destination);
          if (fragment && documents.has(destination) && !documents.get(destination).anchors.has(decodeURIComponent(fragment))) {
            throw new Error("heading fragment does not exist");
          }
          checked++;
        } catch (error) {
          errors.push(`${relative(root, path)}:${node.position.start.line} → ${url} (${error.code === "ENOENT" ? "destination does not exist" : error.message})`);
        }
      }
    }
    assert.equal(errors.length, 0, `Broken packed documentation:\n${errors.join("\n")}`);
    return { documents: documents.size, checked };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
