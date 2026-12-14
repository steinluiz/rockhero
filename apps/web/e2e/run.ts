import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";
import { startServer } from "../../server/src/transport/server.ts";
import { runSuite } from "./suite.ts";

const server = await startServer({
  hostname: "127.0.0.1",
  port: 0,
  leaderboardDb: ":memory:",
  // Under the virtual clock, songs end seconds apart.
  leaderboardSubmitIntervalMs: 0,
});
Bun.env.PORT = String(server.server.port);
try {
  const vite = await createServer({
    // fileURLToPath, not .pathname: on Windows that yields "/C:/…".
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    logLevel: "error",
  });
  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    if (!address || typeof address === "string")
      throw new Error("Missing Vite port");
    const browser = await chromium.launch({
      args: [
        "--enable-unsafe-swiftshader",
        "--disable-renderer-backgrounding",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
      ],
    });
    try {
      await runSuite(browser, `http://127.0.0.1:${address.port}`);
    } finally {
      await browser.close();
    }
  } finally {
    await vite.close();
  }
} finally {
  await server.stop();
}
