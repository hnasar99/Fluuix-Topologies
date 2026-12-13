// The preprod deployment record the dashboard also serves as /preprod.json.
// Bundled into the functions by esbuild (scripts/build-vercel.mjs).
import raw from "../../frontend/public/preprod.json";

import type { PreprodRecord } from "../src/liveState.js";

export const record = raw as unknown as PreprodRecord;
