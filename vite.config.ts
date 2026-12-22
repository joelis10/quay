import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { mockMediaDataUrl } from "./src/dev/mockMedia.ts";

const host = process.env.TAURI_DEV_HOST;

/** Serves the browser mock's generated attachment images in dev, optionally
 * delayed with `?slow=` so the loading placeholder can be previewed. */
function mockMedia() {
  return {
    name: "quay-mock-media",
    configureServer(server: { middlewares: { use: (fn: (req: { url?: string }, res: { statusCode: number; setHeader: (name: string, value: string) => void; end: (body: string) => void }, next: () => void) => void) => void } }) {
      server.middlewares.use((req, res, next) => {
        const raw = req.url ?? "";
        if (!raw.startsWith("/__mock-media/")) {
          next();
          return;
        }
        const parsed = new URL(raw, "http://localhost");
        const id = parsed.pathname.replace(/^\/__mock-media\//, "").replace(/\.svg$/, "");
        const data = mockMediaDataUrl(id);
        if (!data) {
          next();
          return;
        }
        const slow = Math.min(10_000, Math.max(0, Number(parsed.searchParams.get("slow")) || 0));
        const send = () => {
          const body = decodeURIComponent(data.slice(data.indexOf(",") + 1));
          res.statusCode = 200;
          res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(body);
        };
        if (slow > 0) setTimeout(send, slow);
        else send();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), mockMedia()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**", "**/target/**", "**/.worktrees/**"] },
  },
  build: {
    // Safari 16 is the oldest WKWebView on macOS 13. WebKitGTK on current distros is newer.
    target: "safari16",
    sourcemap: false,
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test/setup.ts"],
  },
});
