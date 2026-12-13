import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

const here = path.dirname(fileURLToPath(import.meta.url));
const shims = path.join(here, "node_modules/vite-plugin-node-polyfills/shims");
const shimFile = (name: string) => path.join(shims, name, "dist/index.js");

function resolvePolyfillShims() {
  const files: Record<string, string> = {
    "vite-plugin-node-polyfills/shims/buffer": shimFile("buffer"),
    "vite-plugin-node-polyfills/shims/global": shimFile("global"),
    "vite-plugin-node-polyfills/shims/process": shimFile("process"),
  };
  return {
    name: "resolve-polyfill-shims",
    enforce: "pre" as const,
    resolveId(id: string) {
      return files[id];
    },
  };
}

export default defineConfig({
  plugins: [
    resolvePolyfillShims(),
    nodePolyfills({
      include: ["buffer", "crypto", "events", "stream", "util", "process"],
      globals: { Buffer: true, global: true, process: true },
    }),
  ],
  server: {
    port: 5173,
    fs: { allow: [".."] },
    // The demo API (off-chain/vercel/dev.ts) in development; Vercel serves /api in production.
    proxy: { "/api": process.env.DEMO_API ?? "http://localhost:3001" },
  },
});
