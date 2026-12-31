import { resolve } from "node:path";
import { defineConfig } from "vite";

const proxyTarget = process.env.KEYLINE_WEB_PROXY_TARGET?.trim() || "http://127.0.0.1:8787";
const devHost = process.env.KEYLINE_WEB_HOST?.trim() || "127.0.0.1";

export default defineConfig({
  base: "/app/",
  clearScreen: false,
  publicDir: false,
  plugins: [
    {
      name: "serve-web-html-at-app-root",
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          const url = req.url ?? "";
          if (url === "/" || url === "/app" || url === "/app/" || url.startsWith("/app/?")) {
            const q = url.includes("?") ? url.slice(url.indexOf("?")) : "";
            req.url = `/app/web.html${q}`;
          }
          next();
        });
      },
    },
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
    assetsInlineLimit: (filePath) => (filePath.endsWith(".woff2") ? false : undefined),
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "web.html"),
        share: resolve(import.meta.dirname, "share.html"),
      },
    },
  },
  server: {
    host: devHost,
    port: 1421,
    strictPort: true,
    proxy: {
      "/v1": {
        target: proxyTarget,
        changeOrigin: true,
        ws: true,
        cookieDomainRewrite: "",
      },
      "/health": {
        target: proxyTarget,
        changeOrigin: true,
      },
      "/share": {
        target: proxyTarget,
        changeOrigin: true,
      },
      "/s": {
        target: proxyTarget,
        changeOrigin: true,
      },
    },
  },
});
