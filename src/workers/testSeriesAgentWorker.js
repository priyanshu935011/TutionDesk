import "dotenv/config";
import connectDB from "../config/db.js";
import { startTestSeriesAgentLoop, stopTestSeriesAgentLoop, logAgentEvent } from "../services/agentService.js";

/**
 * Standalone 24/7 Railway Worker Process for the Autonomous Test Series AI Agent.
 *
 * Deploy on Railway as a separate Worker service with start command:
 *   npm run worker:test-series-agent
 */
async function bootWorker() {
  console.log("🚀 Booting ClassTech 24/7 Test Series AI Agent Worker...");
  await connectDB();
  await logAgentEvent("info", "24/7 Test Series Agent Worker booted on Railway.");
  startTestSeriesAgentLoop();
}

process.on("SIGTERM", () => {
  console.log("🛑 SIGTERM received — shutting down Test Series Agent Worker cleanly.");
  stopTestSeriesAgentLoop();
  process.exit(0);
});

process.on("SIGINT", () => {
  console.log("🛑 SIGINT received — shutting down Test Series Agent Worker cleanly.");
  stopTestSeriesAgentLoop();
  process.exit(0);
});

bootWorker().catch((err) => {
  console.error("Fatal Test Series Agent Worker startup error:", err);
  process.exit(1);
});
