// Entry point for `just agent-demo`. The chain code lives in the off-chain
// package so it can see Mesh. This file only starts that run.

import { runAgentDemo } from "../../../off-chain/src/agentDemo.js";

runAgentDemo().catch((error: unknown) => {
  const text = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(text);
  process.exit(1);
});
