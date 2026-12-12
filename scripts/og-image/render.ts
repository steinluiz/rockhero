// Renders the link-preview card (Open Graph / Twitter) to apps/web/public/og.jpg.
// Run with `bun scripts/og-image/render.ts` after editing card.html.
// The card is served over HTTP because CSS masks don't load from file:// URLs.
import { join, normalize } from "node:path";
import { chromium } from "playwright";

const root = normalize(join(import.meta.dir, "../.."));
const out = join(root, "apps/web/public/og.jpg");

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const path = normalize(
      join(root, decodeURIComponent(new URL(request.url).pathname)),
    );
    if (!path.startsWith(root)) return new Response(null, { status: 403 });
    return new Response(Bun.file(path));
  },
});

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 630 },
  });
  await page.goto(`${server.url}scripts/og-image/card.html`, {
    waitUntil: "networkidle",
  });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: out, type: "jpeg", quality: 86 });
  console.log(`wrote ${out}`);
} finally {
  await browser.close();
  server.stop();
}
