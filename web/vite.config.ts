import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));
const backend = process.env.RSSLISTENER_BACKEND ?? "http://localhost:8080";

export default defineConfig({
  root,
  plugins: [react()],
  build: { outDir: path.join(root, "dist"), emptyOutDir: true, sourcemap: true, target: "es2022" },
  server: {
    port: 5173,
    proxy: Object.fromEntries(["/api", "/media", "/out", "/push", "/reader", "/accounts", "/websub", "/share"].map((p) => [p, { target: backend, changeOrigin: false }])),
  },
});
