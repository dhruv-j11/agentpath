/** A validation problem in a task file, with its path and a message a newcomer can act on. */
export type TaskIssue = { path: PropertyKey[]; message: string };

const UNSUPPORTED_TARGET = `Use {"by": "role", "role": "button", "name": "Save"} or {"by": "label", "label": "Email"}; CSS selectors, XPath and test IDs are not accepted. agentpath inspect <url> lists the roles, names and labels on a page.`;

/**
 * Plain messages for a task's schema issues. A target of an unsupported kind (CSS, XPath, test ID) fails every
 * branch of the target union, so its per-branch errors become one line that says what is accepted.
 */
export function taskIssues(raw: unknown, issues: readonly { path: readonly PropertyKey[]; message: string }[]): TaskIssue[] {
  const unsupported = new Map<string, { path: PropertyKey[]; by: unknown }>();
  for (const issue of issues) {
    const at = issue.path.lastIndexOf("target");
    if (at < 0) continue;
    const path = issue.path.slice(0, at + 1);
    // Only a target that is there but of another kind; a missing target keeps its own "Required".
    const target = valueAt(raw, path);
    if (typeof target !== "object" || target === null || Array.isArray(target)) continue;
    const by = (target as { by?: unknown }).by;
    if (by !== "role" && by !== "label") unsupported.set(path.map(String).join("."), { path, by });
  }
  const inside = (path: readonly PropertyKey[]) => [...unsupported.keys()].some((key) => `${path.map(String).join(".")}.`.startsWith(`${key}.`));
  return [
    ...issues.filter((issue) => !inside(issue.path)).map((issue) => ({
      path: [...issue.path], message: /received undefined$/.test(issue.message) ? "Required" : issue.message,
    })),
    ...[...unsupported.values()].map(({ path, by }) => ({
      path, message: `${by === undefined ? `A target needs "by"` : `Targets by ${JSON.stringify(by)} are not supported`}. ${UNSUPPORTED_TARGET}`,
    })),
  ];
}

function valueAt(value: unknown, path: readonly PropertyKey[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return current;
}
