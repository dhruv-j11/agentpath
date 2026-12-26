# AgentPath Studio

The React, Vite, and Tailwind client is served by the loopback Fastify API. Run `pnpm dev` from the repository root to build and start Studio at `http://127.0.0.1:4317`. Start the demo separately with `pnpm demo`.

Studio uses hash links so each task and run can be reopened directly. Task authoring, polling, comparison, and artifact reads use the same-origin `/api` routes. Fonts and assets are bundled locally. A new build and page reload apply client changes.

The browser integration tests start real API and demo services on ephemeral loopback ports. They use a separate workspace and execute actual Chromium runs.
