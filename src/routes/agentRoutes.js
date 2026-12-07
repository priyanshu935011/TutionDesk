import express from "express";
import protect, { superAdminOnly } from "../middleware/authMiddleware.js";
import {
  getAgentOverview,
  saveAgentConfig,
  startAgent,
  pauseAgent,
  triggerSingleRun,
  enqueueTopics,
  retryQueueItem,
  deleteQueueItem,
  approveDraft,
  rejectDraft,
  deleteDraft,
} from "../controllers/agentController.js";

const router = express.Router();

// All 24/7 Test Series Agent endpoints are Super Admin only
router.use(protect, superAdminOnly);

router.get("/overview", getAgentOverview);
router.put("/config", saveAgentConfig);
router.post("/start", startAgent);
router.post("/pause", pauseAgent);
router.post("/stop", pauseAgent); // Alias for AdminPage quick stop button
router.post("/run-once", triggerSingleRun);

// Topic Queue
router.post("/queue", enqueueTopics);
router.post("/queue/:id/retry", retryQueueItem);
router.delete("/queue/:id", deleteQueueItem);

// Review Drafts (Approve -> moves into Main Test Series, Reject -> archives)
router.post("/drafts/:id/approve", approveDraft);
router.post("/drafts/:id/reject", rejectDraft);
router.delete("/drafts/:id", deleteDraft);

export default router;
