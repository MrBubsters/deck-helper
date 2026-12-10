import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev: `npm run dev` serves the UI on :5173 and proxies /api to the API server (`npm run dev:server`, :8787).
// Build: `npm run build` writes dist/, which the API server (`dh-web`) serves by itself.
export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  // changeOrigin: false keeps the browser's Host header, so the API server's same-origin check (Origin vs Host) passes.
  // The string shorthand would set it to true and every edit would get a 403.
  server: { proxy: { "/api": { target: "http://127.0.0.1:8787", changeOrigin: false } } },
});
