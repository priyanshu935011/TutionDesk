import express from "express";
import protect from "../middleware/authMiddleware.js";
import {
  getAgentOverview,
  saveAgentConfig,
  startAgent,
  pauseAgent,
  triggerSingleRun,
  enqueueTopics,
  retryQueueItem,
  retryAllQueueItems,
  deleteQueueItem,
  getDraftById,
  updateDraft,
  approveDraft,
  approveAllDrafts,
  rejectDraft,
  deleteDraft,
} from "../controllers/agentController.js";
import {
  listNotesDrafts,
  updateNotesDraft,
  approveNotesDraft,
  approveAllNotesDrafts,
  rejectNotesDraft,
  deleteNotesDraft,
} from "../controllers/agentNotesController.js";

const router = express.Router();

const requireSuperAdmin = (req, res, next) => {
  if (
    req.user?.isSuperAdmin ||
    req.user?.role === "super_admin" ||
    req.user?.role === "tech_admin"
  ) {
    return next();
  }
  return res.status(403).json({
    success: false,
    message: "Super Admin access required.",
  });
};

// All 24/7 Test Series Agent endpoints are Super Admin only
router.use(protect, requireSuperAdmin);

router.get("/overview", getAgentOverview);
router.put("/config", saveAgentConfig);
router.post("/start", startAgent);
router.post("/pause", pauseAgent);
router.post("/stop", pauseAgent); // Alias for AdminPage quick stop button
router.post("/run-once", triggerSingleRun);

// Topic Queue
router.post("/queue", enqueueTopics);
router.post("/queue/retry-all", retryAllQueueItems);
router.post("/queue/:id/retry", retryQueueItem);
router.delete("/queue/:id", deleteQueueItem);

// Review Drafts (Get full draft, Edit, Approve -> moves into Main Test Series, Reject -> archives)
router.post("/drafts/approve-all", approveAllDrafts);
router.get("/drafts/:id", getDraftById);
router.put("/drafts/:id", updateDraft);
router.post("/drafts/:id/approve", approveDraft);
router.post("/drafts/:id/reject", rejectDraft);
router.delete("/drafts/:id", deleteDraft);

// Handwritten Notes Review Drafts (Preview PDF, Edit metadata, Approve -> publishes to Store)
router.get("/notes-drafts", listNotesDrafts);
router.post("/notes-drafts/approve-all", approveAllNotesDrafts);
router.put("/notes-drafts/:id", updateNotesDraft);
router.post("/notes-drafts/:id/approve", approveNotesDraft);
router.post("/notes-drafts/:id/reject", rejectNotesDraft);
router.delete("/notes-drafts/:id", deleteNotesDraft);

export default router;
