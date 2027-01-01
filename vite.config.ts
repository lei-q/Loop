import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { checkSpaces } from "./scripts/check-spaces.mjs";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import { readFile } from "node:fs/promises";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    // Vite strips the path after '#' before reading ?raw. Dev already uses a
    // junction on Windows, but production builds run in the original checkout.
    {
      name: "loop-raw-css",
      apply: "build",
      enforce: "pre",
      async load(id) {
        if (!id.includes("#") || !id.endsWith(".css?raw")) return;
        const file = id.slice(0, -"?raw".length);
        this.addWatchFile(file);
        return `export default ${JSON.stringify(await readFile(file, "utf8"))}`;
      },
    },
    { name: "loop-spaces", buildStart() { checkSpaces(); } },
    {
      name: "loop-preview-url",
      configureServer(server) {
        server.httpServer?.once("listening", () => {
          const url = server.resolvedUrls?.local[0];
          if (url) server.config.logger.info(`  Loop: ${url}?mock`);
        });
      },
    },
  ],
  // Preserve the temporary junction on Windows; resolve React DOM's pnpm-only dependency explicitly.
  ...(command === "serve" && process.env.LOOP_DEV_SCHEDULER && {
    resolve: { preserveSymlinks: true, alias: {
      scheduler: process.env.LOOP_DEV_SCHEDULER.replaceAll("\\", "/"),
      ...(process.env.LOOP_DEV_JSBI && { jsbi: process.env.LOOP_DEV_JSBI.replaceAll("\\", "/") }),
    } },
    optimizeDeps: { include: ["react-dom/client"] },
  }),

  // Two apps from one source tree: the desktop Loop (index.html) and the phone remote (mobile.html).
  build: {
    rollupOptions: {
      input: { main: "index.html", mobile: "mobile.html" },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. Keep the desktop preview on a port that is available on Windows by default.
  server: {
    port: 5173,
    strictPort: true,
    // Bind IPv4 explicitly. macOS environments with IPv6 loopback restrictions
    // otherwise resolve localhost to ::1 and fail before Tauri starts.
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // Cargo's workspace target can contain hundreds of thousands of build files.
      ignored: ["**/src-tauri/**", "**/target/**"],
    },
  },
}));
