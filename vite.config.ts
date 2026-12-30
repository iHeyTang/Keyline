import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  // Both documents share the same workbench chunk. Only the embedded document
  // uses the selected computer's RPC and event handlers.
  resolve: {
    alias: [{
      find: /^@tauri-apps\/api\/(core|event|window)$/,
      replacement: fileURLToPath(new URL("./src/app/desktop-api.ts", import.meta.url)),
    }],
  },
  build: {
    assetsInlineLimit: (filePath) => (filePath.endsWith(".woff2") ? false : undefined),
    license: { fileName: "third-party-licenses.md" },
    rollupOptions: { input: ["index.html", "remote.html"] },
  },
  server: { host: "127.0.0.1", port: 1420, strictPort: true },
});
