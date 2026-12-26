import { execFile, spawn } from "node:child_process";

/** Runs one read-only git command with an argument list (never a shell). */
export function git(cwd: string, args: string[], maxBuffer = 64 * 1024 * 1024): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile("git", args, { cwd, maxBuffer, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout) => error ? reject(error) : resolvePromise(stdout));
  });
}

/**
 * Reads many blobs ("<commit>:<path>") with one read-only `git cat-file --batch`. A missing object, a path with a line
 * break, or a blob over `maxBytes` reads as undefined.
 */
export function readBlobs(cwd: string, specs: readonly string[], maxBytes: number): Promise<Map<string, string | undefined>> {
  const out = new Map<string, string | undefined>();
  const asked = specs.filter((spec) => !spec.includes("\n"));
  for (const spec of specs) out.set(spec, undefined);
  if (!asked.length) return Promise.resolve(out);
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) { reject(new Error("git cat-file failed.")); return; }
      const data = Buffer.concat(chunks);
      let at = 0;
      for (const spec of asked) {
        const end = data.indexOf(10, at);
        if (end < 0) break;
        const header = data.subarray(at, end).toString("utf8");
        at = end + 1;
        const parts = header.split(" ");
        if (parts.length !== 3) continue; // "<spec> missing" or "<spec> ambiguous"
        const size = Number(parts[2]);
        if (parts[1] === "blob" && size <= maxBytes) out.set(spec, data.subarray(at, at + size).toString("utf8"));
        at += size + 1;
      }
      resolvePromise(out);
    });
    child.stdin.on("error", () => { /* the close handler reports a failed git */ });
    child.stdin.end(asked.join("\n") + "\n");
  });
}

/** The object ids of many "<commit>:<path>" specs, with one read-only `git cat-file --batch-check`; missing ones are absent. */
export function objectIds(cwd: string, specs: readonly string[]): Promise<Map<string, string>> {
  const asked = specs.filter((spec) => !spec.includes("\n"));
  if (!asked.length) return Promise.resolve(new Map());
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { cwd, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) { reject(new Error("git cat-file failed.")); return; }
      const ids = new Map<string, string>();
      output.split("\n").slice(0, asked.length).forEach((line, index) => {
        const [id, type] = line.split(" ");
        if (type === "blob" && id && /^[0-9a-f]{40,64}$/.test(id)) ids.set(asked[index]!, id);
      });
      resolvePromise(ids);
    });
    child.stdin.on("error", () => { /* the close handler reports a failed git */ });
    child.stdin.end(asked.join("\n") + "\n");
  });
}
