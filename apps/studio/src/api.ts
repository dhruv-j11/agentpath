import {
  compareRequestSchema, detailedComparisonSchema, errorResponseSchema, healthSchema, integrityReportSchema, runDetailSchema,
  runEventsSchema, runListSchema, runSummarySchema, taskListSchema, taskSchema,
} from "@agentpath/contracts";
import type { CompareRequest, RunStatusFilter, Task } from "@agentpath/contracts";

export type RunQuery = { limit?: number; cursor?: string; status?: RunStatusFilter[]; taskId?: string; since?: string; until?: string };

type Schema<T> = { parse(data: unknown): T };
const segment = encodeURIComponent;

async function request<T>(path: string, schema: Schema<T>, method = "GET", body?: unknown): Promise<T> {
  return (await exchange(path, schema, method, body)).data;
}

async function exchange<T>(path: string, schema: Schema<T>, method = "GET", body?: unknown) {
  const headers: Record<string, string> = {};
  if (method !== "GET") headers["X-AgentPath-Client"] = "studio";
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) {
    const error = errorResponseSchema.safeParse(await response.json().catch(() => undefined));
    throw new Error(error.success
      ? [error.data.error, ...(error.data.issues ?? []).map((issue) => `${issue.path || "Task"} — ${issue.message}`)].join("\n")
      : `Request failed (HTTP ${response.status}).`);
  }
  return { data: schema.parse(response.status === 204 ? undefined : await response.json()), headers: response.headers };
}

export const api = {
  health: () => request("/api/health", healthSchema),
  tasks: () => request("/api/tasks", taskListSchema),
  // The workspace listing also reports task files that could not be read.
  taskListing: async () => {
    const { data, headers } = await exchange("/api/tasks", taskListSchema);
    return { tasks: data, unreadable: Number(headers.get("x-agentpath-unreadable-tasks") ?? 0) || 0 };
  },
  task: (id: string) => request(`/api/tasks/${segment(id)}`, taskSchema),
  save: (task: Task, update: boolean) => update
    ? request(`/api/tasks/${segment(task.id)}`, taskSchema, "PUT", task)
    : request("/api/tasks", taskSchema, "POST", task),
  delete: (id: string) => request(`/api/tasks/${segment(id)}`, { parse: () => undefined }, "DELETE"),
  // One bounded page of runs. The next page cursor travels in a response header.
  runs: async (query: RunQuery = {}) => {
    const parameters = new URLSearchParams();
    if (query.limit) parameters.set("limit", String(query.limit));
    if (query.cursor) parameters.set("cursor", query.cursor);
    if (query.status?.length) parameters.set("status", query.status.join(","));
    if (query.taskId) parameters.set("taskId", query.taskId);
    if (query.since) parameters.set("since", query.since);
    if (query.until) parameters.set("until", query.until);
    const { data, headers } = await exchange(`/api/runs${parameters.size ? `?${parameters}` : ""}`, runListSchema);
    return { runs: data, nextCursor: headers.get("x-agentpath-next-cursor") ?? undefined };
  },
  integrity: (id: string) => request(`/api/runs/${segment(id)}/integrity`, integrityReportSchema),
  start: (taskId: string) => request("/api/runs", runSummarySchema, "POST", { taskId }),
  run: (id: string) => request(`/api/runs/${segment(id)}`, runDetailSchema),
  events: (id: string) => request(`/api/runs/${segment(id)}/events`, runEventsSchema),
  cancel: (id: string) => request(`/api/runs/${segment(id)}/cancel`, runDetailSchema, "POST"),
  compare: (input: CompareRequest) => {
    const query = new URLSearchParams(compareRequestSchema.parse(input));
    return request(`/api/compare?${query}`, detailedComparisonSchema);
  },
  artifact: (id: string, index: number) => `/api/runs/${segment(id)}/artifacts/${index}`,
  jsonArtifact: <T,>(id: string, index: number, schema: Schema<T>) => request(api.artifact(id, index), schema),
};

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "AgentPath could not complete the request.";
}
