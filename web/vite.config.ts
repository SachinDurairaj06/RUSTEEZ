import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: { outDir: "../dist/web", emptyOutDir: true },
  // `npm run dev` expects the API from `node src/cli.ts studio --no-open`. The server checks Origin, so drop the dev one.
  server: { proxy: { "/api": { target: "http://127.0.0.1:4747", changeOrigin: true, configure: (p) => p.on("proxyReq", (r) => r.removeHeader("origin")) } } },
});
