import { lstat, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import fastify from "fastify";
import type { FastifyReply } from "fastify";
import fastifyStatic from "@fastify/static";
import {
  artifactPathSchema, compareRequestSchema, errorResponseSchema, healthSchema, integrityReportSchema, runDetailSchema,
  runEventsSchema, runListQuerySchema, runListSchema, runPathSchema, runRequestSchema, runSummarySchema, taskListSchema,
  taskPathSchema, taskSchema,
} from "@agentpath/contracts";
import type { RunSummary } from "@agentpath/contracts";
import {
  chromiumAvailability, compareRuns, ComparisonUnavailable, InvalidCursor, isInvalidRecord, isMissing, RunRepository, runTask,
} from "@agentpath/core";
import { TaskStore, taskBytesLimit } from "./task-store.js";

export const studioPort = 4317;

class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Schema<T> = {
  safeParse(value: unknown): { success: true; data: T } |
    { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  parse(value: unknown): T;
};

class InvalidRequest extends Error {
  constructor(readonly issues: { path: string; message: string }[]) { super("Invalid request."); }
}

function input<T>(schema: Schema<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new InvalidRequest(parsed.error.issues.map((issue) => ({
    path: issue.path.map(String).join("."), message: issue.message,
  })));
  return parsed.data;
}

function send<T>(reply: FastifyReply, schema: Schema<T>, value: unknown, code = 200) {
  return reply.code(code).send(schema.parse(value));
}

type ActiveRun = { controller: AbortController; done: Promise<unknown> };

export function createLocalApi(options: { workspace?: string; port?: number; studioDirectory?: string } = {}) {
  const workspace = resolve(options.workspace ?? ".");
  const dataDirectory = join(workspace, ".agentpath");
  const taskStore = new TaskStore(join(dataDirectory, "tasks"));
  const runs = new RunRepository(join(dataDirectory, "runs"));
  // preClose aborts and awaits evidence writes before Fastify closes lingering local HTTP connections.
  const server = fastify({ bodyLimit: taskBytesLimit, requestTimeout: 30_000, forceCloseConnections: true });
  const active = new Map<string, ActiveRun>();
  const pending = new Set<ActiveRun>();
  const concurrency = 1;
  let closing = false;

  server.addHook("onReady", async () => {
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    if (!(await lstat(dataDirectory)).isDirectory()) throw new Error("The workspace storage directory must be a real directory.");
  });

  server.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-origin",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    const bound = server.server.address();
    const port = bound && typeof bound === "object" ? bound.port : options.port ?? studioPort;
    const host = `127.0.0.1:${port}`;
    if (request.headers.host !== host) {
      // Someone who typed localhost is sent to the fixed loopback address. The target never comes from the
      // request, and API requests are still refused.
      const page = request.routeOptions.url !== undefined && !request.routeOptions.url.startsWith("/api/");
      if (page && request.method === "GET" && request.headers.host === `localhost:${port}`) {
        return reply.redirect(`http://${host}/`, 307);
      }
      throw new ApiError(403, `Unrecognized local Host. Open http://${host}/ instead.`);
    }
    if (request.headers.origin !== undefined && request.headers.origin !== `http://${host}`) {
      throw new ApiError(403, "Unrecognized Origin.");
    }
    // Use the matched route, not the raw URL, so percent-encoded paths such as /%61pi/ cannot skip
    // these checks. Unmatched paths are treated like API paths.
    const route = request.routeOptions.url;
    const apiRequest = route === undefined || route.startsWith("/api/");
    const fetchSite = request.headers["sec-fetch-site"];
    if (apiRequest && fetchSite && !["none", "same-origin"].includes(String(fetchSite))) {
      throw new ApiError(403, "Cross-origin API requests are blocked.");
    }
    if (apiRequest && !(await lstat(dataDirectory)).isDirectory()) {
      throw new ApiError(403, "The workspace storage directory must be a real directory.");
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && request.headers["x-agentpath-client"] !== "studio") {
      throw new ApiError(403, "State changes require the X-AgentPath-Client header.");
    }
  });

  server.setErrorHandler((error, _request, reply) => {
    if (error instanceof InvalidRequest) {
      return send(reply, errorResponseSchema, { error: error.message, issues: error.issues }, 400);
    }
    if (error instanceof InvalidCursor) return send(reply, errorResponseSchema, { error: error.message }, 400);
    if (error instanceof ApiError || error instanceof ComparisonUnavailable) {
      return send(reply, errorResponseSchema, { error: error.message }, error instanceof ApiError ? error.status : 409);
    }
    if (isMissing(error)) return send(reply, errorResponseSchema, { error: "Local record or artifact unavailable." }, 404);
    if (isInvalidRecord(error)) {
      return send(reply, errorResponseSchema, {
        error: "The stored record is unreadable or uses an unsupported format.",
      }, 422);
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return send(reply, errorResponseSchema, { error: status === 413 ? "Request exceeds the size limit." : "Invalid HTTP request." }, status);
    }
    return send(reply, errorResponseSchema, { error: "AgentPath could not read or write the local record." }, 500);
  });

  server.setNotFoundHandler((_request, reply) => send(reply, errorResponseSchema, { error: "Route not found." }, 404));
  if (options.studioDirectory) {
    server.register(fastifyStatic, { root: options.studioDirectory, wildcard: false, index: false });
    server.get("/", (_request, reply) => reply.sendFile("index.html"));
  }

  server.get("/api/health", async (_request, reply) => send(reply, healthSchema, {
    status: "ready", runtime: process.version, platform: `${process.platform} / ${process.arch}`,
    chromium: await chromiumAvailability(), activeRuns: pending.size, concurrency,
  }));

  server.get("/api/tasks", async (_request, reply) => {
    const { tasks, unreadable } = await taskStore.list();
    return send(reply.header("x-agentpath-unreadable-tasks", String(unreadable)), taskListSchema, tasks);
  });
  server.get("/api/tasks/:taskId", async (request, reply) => {
    const { taskId } = input(taskPathSchema, request.params);
    return send(reply, taskSchema, await requireTask(taskId));
  });
  server.post("/api/tasks", async (request, reply) => {
    const task = input(taskSchema, request.body);
    if (!await taskStore.save(task, true)) throw new ApiError(409, "A task already has that ID.");
    return send(reply, taskSchema, task, 201);
  });
  server.put("/api/tasks/:taskId", async (request, reply) => {
    const { taskId } = input(taskPathSchema, request.params);
    const task = input(taskSchema, request.body);
    if (task.id !== taskId) throw new ApiError(400, "A saved task ID cannot be changed.");
    if (!await taskStore.save(task, false)) throw new ApiError(404, "Task not found.");
    return send(reply, taskSchema, task);
  });
  server.delete("/api/tasks/:taskId", async (request, reply) => {
    const { taskId } = input(taskPathSchema, request.params);
    if (!await taskStore.remove(taskId)) throw new ApiError(404, "Task not found.");
    return reply.code(204).send();
  });

  server.post("/api/runs", async (request, reply) => {
    const { taskId } = input(runRequestSchema, request.body);
    const task = await requireTask(taskId);
    if (task.mode === "autonomous" && !task.agent) throw new ApiError(409, "Configure a model endpoint and model before running.");
    if (closing || pending.size >= concurrency) throw new ApiError(409, "A browser run is already in progress.");
    if (task.allowedHosts.includes(request.headers.host ?? "")) {
      throw new ApiError(400, "Use a separate site origin for browser runs.");
    }
    const controller = new AbortController();
    const started = Promise.withResolvers<RunSummary>();
    const job: ActiveRun = { controller, done: Promise.resolve() };
    pending.add(job);
    let id: string | undefined;
    job.done = runTask(task, {
      runsDirectory: runs.root, signal: controller.signal,
      onEvent(event) {
        if (event.type !== "run.started") return;
        id = event.runId;
        active.set(id, job);
        started.resolve({ runId: id, taskId, startedAt: event.at, status: "running" });
      },
    }).catch(started.reject).finally(() => {
      pending.delete(job);
      if (id) active.delete(id);
    });
    const summary = await started.promise;
    return send(reply.header("location", `/api/runs/${summary.runId}`), runSummarySchema, summary, 202);
  });

  // The body stays a summary array. Pagination state travels in headers, like the unreadable-task count.
  server.get("/api/runs", async (request, reply) => {
    const query = input(runListQuerySchema, request.query);
    const page = await runs.list({ ...query, state: runState });
    if (page.nextCursor) reply.header("x-agentpath-next-cursor", page.nextCursor);
    return send(reply.header("x-agentpath-run-source", page.source), runListSchema, page.runs);
  });
  server.get("/api/runs/:runId/integrity", async (request, reply) => {
    const { runId } = input(runPathSchema, request.params);
    await existingEvents(runId);
    return send(reply, integrityReportSchema, await runs.integrity(runId));
  });
  server.get("/api/runs/:runId", async (request, reply) => {
    const { runId } = input(runPathSchema, request.params);
    const events = await existingEvents(runId);
    return send(reply, runDetailSchema, await detail(runId, events));
  });
  server.get("/api/runs/:runId/events", async (request, reply) => {
    const { runId } = input(runPathSchema, request.params);
    return send(reply, runEventsSchema, await existingEvents(runId));
  });
  server.get("/api/runs/:runId/artifacts/:index", async (request, reply) => {
    const { runId, index } = input(artifactPathSchema, request.params);
    const { ref, data } = await runs.artifact(runId, index);
    if (ref.kind === "trace") {
      return reply.type("application/zip").header("content-disposition", 'attachment; filename="trace.zip"').send(data);
    }
    return reply.type(ref.kind === "screenshot" ? "image/png" : "application/json").send(data);
  });
  server.post("/api/runs/:runId/cancel", async (request, reply) => {
    const { runId } = input(runPathSchema, request.params);
    const events = await existingEvents(runId);
    const job = active.get(runId);
    // Runs owned by another process, such as a direct CLI run, are observed but never signalled from here.
    if (!job || events.at(-1)?.type === "run.finished") throw new ApiError(409, "This run is no longer active in this Studio server.");
    job.controller.abort();
    return send(reply, runDetailSchema, await detail(runId), 202);
  });
  server.get("/api/compare", async (request) => {
    const { baseline, candidate, mode } = input(compareRequestSchema, request.query);
    const [a, b] = await Promise.all([existingEvents(baseline), existingEvents(candidate)]);
    if (a.at(-1)?.type !== "run.finished" || b.at(-1)?.type !== "run.finished") {
      throw new ComparisonUnavailable("Comparison requires two finalized runs.");
    }
    return compareRuns(await runs.comparisonDetail(baseline), await runs.comparisonDetail(candidate), mode);
  });

  server.addHook("preClose", async () => {
    closing = true;
    for (const job of pending) job.controller.abort();
    await Promise.all([...pending].map((job) => job.done));
  });

  async function requireTask(id: string) {
    const task = await taskStore.get(id);
    if (!task) throw new ApiError(404, "Task not found.");
    return task;
  }

  async function existingEvents(id: string) {
    const events = await runs.events(id);
    if (!events.length && !(await runs.ids()).includes(id)) throw new ApiError(404, "Run not found.");
    return events;
  }

  function runState(id: string) {
    const job = active.get(id);
    return { active: Boolean(job), cancelling: job?.controller.signal.aborted ?? false };
  }

  function detail(id: string, events?: Awaited<ReturnType<RunRepository["events"]>>) {
    return runs.detail(id, runState(id), events);
  }

  return server;
}

export async function listenLocalApi(options: Parameters<typeof createLocalApi>[0] = {}) {
  const server = createLocalApi(options);
  try {
    const url = await server.listen({ host: "127.0.0.1", port: options.port ?? studioPort });
    return { server, url };
  } catch (error) {
    await server.close().catch(() => {});
    throw error;
  }
}
