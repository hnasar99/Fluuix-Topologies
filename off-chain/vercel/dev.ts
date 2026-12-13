// Local server for the two demo routes, for vite dev (proxied from :5173) and
// for tests. Reads BLOCKFROST_URL, BLOCKFROST_PROJECT_ID and SIGNING_ENABLED
// from the environment. Run: npx tsx vercel/dev.ts (from off-chain/).
import { createServer } from "node:http";

import { actHandler, blockfrostHandler, makeApi } from "../src/server/node.js";
import { record } from "./record.js";

const bf = blockfrostHandler(record, process.env);
const act = actHandler(makeApi(record, process.env));
const port = Number(process.env.PORT ?? 3001);

createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0]!;
  if (path.startsWith("/api/bf/")) return void bf(req, res);
  if (path === "/api/agent/act") return void act(req, res);
  res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
}).listen(port, () => console.log("demo API on http://localhost:" + port));
