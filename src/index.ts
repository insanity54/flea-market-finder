import { createApp } from "./app";

const app = createApp();
const stopBackground = app.startBackground();

const server = Bun.serve({
  port: app.config.port,
  hostname: "0.0.0.0",
  idleTimeout: 120,
  fetch: (req) => app.fetch(req),
  error(error) {
    console.error("[server] unhandled error:", error);
    return new Response(JSON.stringify({ error: "internal_error", message: "Something went wrong." }), {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  },
});

console.log(
  `[flea-market-finder] listening on :${server.port} (${app.config.env}) - ${app.seeded.total} markets, base ${app.config.baseUrl}`,
);

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[flea-market-finder] ${signal} received, shutting down`);
  stopBackground();
  server.stop(true);
  app.close();
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
