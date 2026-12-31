import express from "express";
import protect from "../middleware/authMiddleware.js";
import {
  getConfig,
  startSession,
  interact,
  endSession,
  voicePreview,
} from "../controllers/aiTutorController.js";

const router = express.Router();

// Require verified JWT on all AI Tutor endpoints
router.use(protect);

router.get("/config", getConfig);
router.get("/entitlements", getConfig);
router.get("/voice-preview", voicePreview);
router.post("/voice-preview", voicePreview);
router.post("/sessions", startSession);
router.post("/sessions/:sessionId/interact", interact);
router.post("/sessions/:sessionId/end", endSession);

export default router;
