// Vercel Node function: GET /api/bf/* (read-only Blockfrost proxy).
import { blockfrostHandler } from "../src/server/node.js";
import { record } from "./record.js";

export default blockfrostHandler(record, process.env);
