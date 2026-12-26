import type { taskSchema } from "@agentpath/contracts";

type ParseError = NonNullable<ReturnType<typeof taskSchema.safeParse>["error"]>;
type Issue = ParseError["issues"][number];

export type FieldIssue = { path: string; label: string; message: string };

const names: Record<string, string> = {
  id: "Task ID", name: "Task name", goal: "Goal", baseUrl: "Base URL", allowedHosts: "Allowed hosts",
  url: "Destination", value: "Value", key: "Key or chord", pattern: "URL pattern", contains: "Contains",
  count: "Expected count", label: "Label", option: "Option", state: "State", target: "Target",
  width: "Viewport width", height: "Viewport height", timeoutMs: "Operation timeout", runTimeoutMs: "Overall run deadline",
  description: "Description", mode: "Mode", actions: "Protected actions", methods: "Methods", host: "Host", match: "Path match", rules: "Rules", steps: "Actions", assertions: "Independent assertions", schemaVersion: "Schema version",
};

/** Turns a schema path such as steps.2.target.name into "Step 3 · Accessible name". */
export function fieldLabel(path: PropertyKey[]) {
  const parts: string[] = [];
  for (let index = 0; index < path.length; index++) {
    const segment = path[index];
    const next = path[index + 1];
    if ((segment === "steps" || segment === "assertions") && typeof next === "number") {
      parts.push(`${segment === "steps" ? "Step" : "Assertion"} ${next + 1}`);
      index++;
    } else if (segment === "policy") {
      parts.push("Action policy");
    } else if (segment === "rules" && typeof next === "number") {
      parts.push(`Rule ${next + 1}`);
      index++;
      const field = path[index + 1];
      if (field === "id") { parts.push("Rule ID"); index++; }
      else if (field === "path") { parts.push("Request path"); index++; }
    } else if (segment === "allowedHosts" && typeof next === "number") {
      parts.push(`Allowed hosts (line ${next + 1})`);
      index++;
    } else if (segment === "setup" || segment === "teardown") parts.push(segment === "setup" ? "Setup" : "Teardown");
    else if (segment === "name" && path.length > 1) parts.push("Accessible name");
    else if (segment === "browser" || segment === "viewport" || segment === "artifacts") continue;
    else if (typeof segment === "string") parts.push(names[segment] ?? segment);
  }
  return parts.join(" · ") || "Task";
}

/** Plain-language messages for the schema issues that form fields can produce. */
export function friendlyMessage(issue: Issue) {
  const last = issue.path.at(-1);
  if (last === "id" && issue.path.length === 1) return "Use 1–80 lowercase letters, digits, underscores, or hyphens, starting with a letter or digit.";
  switch (issue.code) {
    case "too_small":
      if (issue.origin === "string") return "Enter a value.";
      if (issue.origin === "array") return issue.path.length === 1 && last === "assertions" ? "Add at least one independent assertion."
        : last === "steps" ? "Add at least one action." : "Add at least one entry.";
      return `Use a value of at least ${String(issue.minimum)}.`;
    case "too_big":
      if (issue.origin === "string") return `Use at most ${String(issue.maximum)} characters.`;
      if (issue.origin === "array") return `Use at most ${String(issue.maximum)} entries.`;
      return `Use a value of at most ${String(issue.maximum)}.`;
    case "invalid_type":
      return issue.expected === "number" ? "Enter a whole number." : "Enter a valid value.";
    case "invalid_value":
    case "invalid_union":
      return "Choose one of the listed options.";
    case "unrecognized_keys":
      return `Remove unsupported fields: ${issue.keys.join(", ")}.`;
    default:
      return issue.message;
  }
}

export function fieldIssues(error: ParseError): FieldIssue[] {
  return error.issues.map((issue) => {
    // Host lines are edited in one text area, so attach per-line issues to that field.
    const path = issue.path[0] === "allowedHosts" ? ["allowedHosts"] : issue.path;
    return { path: path.map(String).join("."), label: fieldLabel(issue.path), message: friendlyMessage(issue) };
  });
}

export function fieldId(path: string) {
  return `field-${path.replace(/[^a-zA-Z0-9]+/g, "-")}`;
}

/** Schema paths edited only in the advanced task view. Validation issues on these paths reveal that view. */
export function isAdvancedPath(path: string) {
  if (/^(browser|artifacts|policy|setup|teardown)(\.|$)/.test(path)) return true;
  return /^agent\./.test(path) && !/^agent\.(provider|endpoint|model)$/.test(path);
}
