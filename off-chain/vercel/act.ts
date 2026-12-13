// Vercel Node function: POST /api/agent/act (builds, signs and submits on preprod).
import { actHandler } from "../src/server/node.js";
import { record } from "./record.js";

export default actHandler(record, process.env);
