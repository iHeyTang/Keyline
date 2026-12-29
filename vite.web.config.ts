import { resolve } from "node:path";
import { defineConfig } from "vite";
import { keylineFontScalePlugin } from "./scripts/vite-font-scale-plugin.mjs";

export default defineConfig({
  base: "/app/",
  clearScreen: false,
  publicDir: false,
  plugins: [
    keylineFontScalePlugin(),
    {
      name: "rename-web-html-to-index",
      enforce: "post",
      generateBundle(_options, bundle) {
        if (bundle["web.html"]) {
          bundle["index.html"] = {
            ...bundle["web.html"],
            fileName: "index.html",
          };
          delete bundle["web.html"];
        }
      },
    },
  ],
  resolve: {
    alias: {
      "@tauri-apps/api/core": resolve(import.meta.dirname, "src/web/tauri-core-shim.ts"),
      "@tauri-apps/api/event": resolve(import.meta.dirname, "src/web/tauri-event-shim.ts"),
      "@tauri-apps/api/window": resolve(import.meta.dirname, "src/web/tauri-window-shim.ts"),
    },
  },
  build: {
    outDir: "dist-web",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "web.html"),
        share: resolve(import.meta.dirname, "share.html"),
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 1421,
    strictPort: true,
    proxy: {
      "/v1": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        ws: true,
      },
      "/health": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
      "/share": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
      "/s": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
    },
  },
});
