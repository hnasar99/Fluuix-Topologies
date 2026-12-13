// Vercel Node function: POST /api/agent/act (builds, signs and submits on preprod)
// and GET /api/agent/act (what is running now: this instance's lock, the mempool, recent txs).
import { actHandler, makeApi } from "../src/server/node.js";
import { record } from "./record.js";

export default actHandler(makeApi(record, process.env));
