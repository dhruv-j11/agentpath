import { parseArgs } from "node:util";
import { inspectionRequestSchema, INSPECTION_LIMITS } from "@agentpath/contracts";
import type { PageInspection } from "@agentpath/contracts";
import { inspectPage, InspectionFailure } from "@agentpath/core";

const quote = (value: string) => JSON.stringify(value);
const times = (count: number) => `${count} match${count === 1 ? "" : "es"}`;

function matchNote(entry: { match: PageInspection["targets"][number]["match"]; matches?: number }): string {
  switch (entry.match) {
    case "unique": return "";
    case "ambiguous": return ` — ambiguous, ${times(entry.matches ?? 0)}; a step would fail`;
    case "not-matched": return " — the exact locator found no match";
    case "unconfirmed": return " — not confirmed before the deadline";
  }
}

function blockedLine(hosts: PageInspection["blockedHosts"], truncated: boolean): string | undefined {
  if (!hosts.length) return undefined;
  const list = hosts.map(({ host, requests }) => `${quote(host)} (${requests})`).join(", ");
  return `Blocked requests to hosts outside --allow: ${list}${truncated ? ", and more" : ""}`;
}

/** Human-readable listing. Every page-provided name, label and host is quoted, never interpreted. */
export function formatInspection(result: PageInspection): string[] {
  const lines = [`Targets on ${result.url}`];
  lines.push("", "Role and name (use { \"by\": \"role\", \"role\": <role>, \"name\": <name> }):");
  for (const target of result.targets) {
    const cut = target.nameTruncated ? ` — name cut at ${INSPECTION_LIMITS.text} characters` : "";
    lines.push(`  ${target.role} ${quote(target.name)}${cut}${matchNote(target)}`);
  }
  if (!result.targets.length) lines.push("  (none)");
  if (result.targetsTruncated) lines.push(`  … more targets not listed (limit ${INSPECTION_LIMITS.targets})`);

  lines.push("", "Label (use { \"by\": \"label\", \"label\": <label> }):");
  for (const label of result.labels) {
    const cut = label.labelTruncated ? ` — label cut at ${INSPECTION_LIMITS.text} characters` : "";
    lines.push(`  ${quote(label.label)}${cut}${matchNote(label)}`);
  }
  if (!result.labels.length) lines.push("  (none)");
  if (result.labelsTruncated) lines.push(`  … more labels not listed (limit ${INSPECTION_LIMITS.labels})`);

  if (result.unnamed.length) {
    lines.push("", "Unnamed (cannot be targeted by name):");
    for (const entry of result.unnamed) {
      const nameless = entry.roleMatches === 1
        ? " — the only " + entry.role + ": usable without a name in waits and assertions"
        : "";
      lines.push(`  ${entry.role} ×${entry.count}${nameless}`);
    }
  }
  if (result.embeddedFrames) {
    lines.push("", `The page has ${result.embeddedFrames} embedded frame${result.embeddedFrames === 1 ? "" : "s"} (iframe). Targets inside frames are not listed or searched.`);
  }
  const blocked = blockedLine(result.blockedHosts, result.blockedHostsTruncated);
  if (blocked) lines.push("", blocked);
  return lines;
}

export async function inspectCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: { allow: { type: "string", multiple: true }, json: { type: "boolean" }, mobile: { type: "boolean" } },
  });
  if (positionals.length !== 1) throw new Error("inspect requires exactly one URL.");
  // Without --allow, only the URL's own host is reachable: the operator typed it.
  let allowed = values.allow ?? [];
  if (!allowed.length) {
    try { allowed = [new URL(positionals[0]!).host]; } catch { /* the schema names the invalid URL */ }
  }
  if (!allowed.length) throw new Error("inspect requires a valid http(s) URL, such as http://127.0.0.1:4173/.");
  const request = inspectionRequestSchema.safeParse({ url: positionals[0], allowedHosts: allowed });
  if (!request.success) {
    const issues = request.error.issues.map((issue) => `${issue.path[0] === "allowedHosts" ? "--allow" : issue.path.join(".") || "(request)"} — ${issue.message}`);
    throw new Error(`Invalid inspect options\n${issues.join("\n")}`);
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  let interrupted = 130;
  const terminate = () => {
    interrupted = 143;
    abort();
  };
  process.on("SIGINT", abort);
  process.on("SIGTERM", terminate);
  try {
    const result = await inspectPage(request.data, { signal: controller.signal, mobile: values.mobile === true });
    if (values.json) console.log(JSON.stringify(result));
    else for (const line of formatInspection(result)) console.log(line);
    return 0;
  } catch (error) {
    if (controller.signal.aborted) return interrupted;
    if (error instanceof InspectionFailure) {
      const lines = [error.message];
      if (error.observation.disallowedHost !== undefined) lines.push(`Blocked destination host: ${quote(error.observation.disallowedHost)}`);
      const blocked = blockedLine(error.blockedHosts, error.blockedHostsTruncated);
      if (blocked) lines.push(blocked);
      if (error.investigation) lines.push(`Next: ${error.investigation}`);
      throw new Error(lines.join("\n"));
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", terminate);
  }
}
