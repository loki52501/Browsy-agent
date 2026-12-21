import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** In dev the read API comes from a running panel (`npm run panel -- <data dir>`, or the service). */
const panel = process.env.PANEL_URL ?? "http://127.0.0.1:4317";

export default defineConfig({
  base: "/monitor/",
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: { port: 5174, proxy: { "/monitor/api": panel } },
});
