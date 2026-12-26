import { createDemoServer } from "./site.js";

const port = Number(process.env.PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535.");

const release = process.env.AGENTPATH_DEMO_RELEASE ?? "broken";
if (!["broken", "fixed"].includes(release)) throw new Error("AGENTPATH_DEMO_RELEASE must be broken or fixed.");
const server = createDemoServer({ recoveryReady: () => release === "fixed" });
server.listen(port, "127.0.0.1", () => {
  console.log(`AgentPath Demo Shop at http://127.0.0.1:${port}`);
});
