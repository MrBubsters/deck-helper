import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev: `npm run dev` serves the UI on :5173 and proxies /api to the Python backend (`dh-web`).
// Build: output goes into the Python package so `dh-web` serves the finished app by itself.
export default defineConfig({
  plugins: [react()],
  build: { outDir: "../deckhelper/web/static", emptyOutDir: true },
  server: { proxy: { "/api": "http://127.0.0.1:8787" } },
});
