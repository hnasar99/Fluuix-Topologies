#!/usr/bin/env node
// Builds the public demo in Vercel's Build Output API format (.vercel/output):
// the static dashboard (frontend/dist) plus two Node functions bundled with
// esbuild (Node, not Edge: Mesh loads WASM). Deploy with:
//   vercel deploy --prebuilt --prod
// Run from the repo root after installing frontend/ and off-chain/ deps.

import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, ".vercel/output");
const offChain = path.join(root, "off-chain");
const require = createRequire(path.join(offChain, "package.json"));
const esbuild = require("esbuild");

if (!process.argv.includes("--skip-frontend")) {
  execSync("npm run build", { cwd: path.join(root, "frontend"), stdio: "inherit" });
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(path.join(root, "frontend/dist"), path.join(out, "static"), { recursive: true });

// WASM and other files Mesh's Node dependencies read from disk next to their JS.
function wasmFiles(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) wasmFiles(full, found);
    else if (entry.name.endsWith(".wasm")) found.push(full);
  }
  return found;
}
const wasm = wasmFiles(path.join(offChain, "node_modules")).filter((file) => !file.includes("/undici/"));

const functions = [
  { entry: "vercel/bf.ts", name: "api/bf", maxDuration: 15 },
  { entry: "vercel/act.ts", name: "api/agent/act", maxDuration: 300 },
];
for (const fn of functions) {
  const dir = path.join(out, "functions", fn.name + ".func");
  mkdirSync(dir, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(offChain, fn.entry)],
    outfile: path.join(dir, "index.js"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    loader: { ".json": "json" },
    logLevel: "warning",
  });
  for (const file of wasm) cpSync(file, path.join(dir, path.basename(file)));
  writeFileSync(
    path.join(dir, ".vc-config.json"),
    JSON.stringify(
      { runtime: "nodejs22.x", handler: "index.js", launcherType: "Nodejs", shouldAddHelpers: false, supportsResponseStreaming: true, maxDuration: fn.maxDuration },
      null,
      2,
    ),
  );
}
writeFileSync(
  path.join(out, "config.json"),
  JSON.stringify(
    {
      version: 3,
      routes: [
        { src: "^/api/bf/(.*)$", dest: "/api/bf?__path=$1" },
        { handle: "filesystem" },
      ],
    },
    null,
    2,
  ),
);
const size = (dir) => readdirSync(dir).length;
console.log("Built .vercel/output: static files " + size(path.join(out, "static")) + ", functions " + functions.map((f) => f.name).join(", "));
if (!existsSync(path.join(out, "static/index.html"))) throw new Error("frontend build is missing index.html");
void readFileSync;
