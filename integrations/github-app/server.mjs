#!/usr/bin/env node
// The AgentPath GitHub App's webhook server. Untested on GitHub. It needs, from the environment:
//   AGENTPATH_APP_ID, AGENTPATH_APP_PRIVATE_KEY (PEM text) and AGENTPATH_WEBHOOK_SECRET; PORT (default 3000).
// It answers check_run.requested_action and workflow_run.completed; every other event gets 204 and is ignored.
import { createServer } from "node:http";
import { appJwt, onRequestedAction, onWorkflowRun, verifySignature } from "./app.mjs";

const appId = Number(process.env.AGENTPATH_APP_ID);
const privateKey = process.env.AGENTPATH_APP_PRIVATE_KEY;
const secret = process.env.AGENTPATH_WEBHOOK_SECRET;
if (!Number.isInteger(appId) || !privateKey || !secret) {
  console.error("Set AGENTPATH_APP_ID, AGENTPATH_APP_PRIVATE_KEY and AGENTPATH_WEBHOOK_SECRET.");
  process.exit(2);
}
const API = "https://api.github.com";
const MAX_BODY = 5 * 1024 * 1024;

async function request(token, method, path, body) {
  const response = await fetch(path.startsWith("https://") ? path : `${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "follow",
  });
  if (!response.ok) throw Object.assign(new Error(`GitHub answered ${response.status} to ${method} ${path}`), { status: response.status });
  return response;
}

/** A client acting as the App's installation on the event's account, with a token that lasts an hour. */
async function installationClient(installationId) {
  const token = (await (await request(appJwt(appId, privateKey), "POST", `/app/installations/${installationId}/access_tokens`)).json()).token;
  const api = async (method, path, body) => {
    const response = await request(token, method, path, body);
    return response.status === 204 ? undefined : response.json();
  };
  const download = async (url) => new Uint8Array(await (await request(token, "GET", url)).arrayBuffer());
  return { api, download };
}

createServer((req, res) => {
  if (req.method !== "POST") { res.writeHead(405).end(); return; }
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => { size += chunk.length; if (size > MAX_BODY) req.destroy(); else chunks.push(chunk); });
  req.on("end", async () => {
    const body = Buffer.concat(chunks);
    if (!verifySignature(secret, body, req.headers["x-hub-signature-256"])) { res.writeHead(401).end(); return; }
    const kind = req.headers["x-github-event"];
    let event;
    try { event = JSON.parse(body.toString("utf8")); } catch { res.writeHead(400).end(); return; }
    if (!event.installation?.id || !["check_run", "workflow_run"].includes(kind)) { res.writeHead(204).end(); return; }
    try {
      const { api, download } = await installationClient(event.installation.id);
      const outcome = kind === "check_run" && event.action === "requested_action" ? await onRequestedAction(api, event)
        : kind === "workflow_run" ? await onWorkflowRun(api, download, event, appId) : { done: false, why: "Ignored." };
      console.log(JSON.stringify({ event: `${kind}.${event.action}`, repository: event.repository?.full_name, ...outcome }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(outcome));
    } catch (error) {
      console.error(JSON.stringify({ event: `${kind}.${event.action}`, error: error instanceof Error ? error.message : String(error) }));
      res.writeHead(500).end();
    }
  });
}).listen(Number(process.env.PORT ?? 3000), () => console.log(`AgentPath GitHub App listening on ${process.env.PORT ?? 3000}`));
