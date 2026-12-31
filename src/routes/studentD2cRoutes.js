import express from "express";
import protect, { optionalAuth } from "../middleware/authMiddleware.js";
import superAdminOnly from "../middleware/superAdminMiddleware.js";
import {
  sendDirectStudentOtp,
  verifyDirectStudentOtp,
  solveStudentDoubtWithAi,
  getStudentMistakes,
  logMistakeToBook,
  generateMistakesRetest,
  resolveMistakeItem,
  generateAiRevisionPack,
  getAiCareerGuidance,
  completeFocusSession,
  getVirtualStudyRooms,
  getPyqQuestions,
  generateParentSnapshotToken,
  viewParentSnapshot,
  getStorePackages,
  getPremiumPackageDetails,
  updateAdminPremiumPackageDetails,
  createPackageOrder,
  verifyAndUnlockPackage,
  getWelcomeOffer,
  claimWelcomeOffer,
  dismissWelcomeOffer,
  transitionArchivedStudent,
  getAdminStudentPackages,
  createOrUpdateStudentPackage,
  setStudentFeatureOverride,
  getAdminTierLimits,
  updateAdminTierLimits,
  getStudentStudyAnalytics,
} from "../controllers/studentD2cController.js";
import { getStudentStreaks, recordStudentStreakActivity } from "../controllers/streakController.js";
import { getPublicTelemetryConfig } from "../controllers/posthogAnalyticsController.js";

const router = express.Router();

// 1. Direct Student OTP Auth
router.post("/auth/send-otp", sendDirectStudentOtp);
router.post("/auth/verify-otp", verifyDirectStudentOtp);

// Streaks & Badges (IST timezone)
router.get("/streaks", optionalAuth, getStudentStreaks);
router.post("/streaks/record", optionalAuth, recordStudentStreakActivity);

// Study Analytics (Performance, Accuracy, Score history)
router.get("/study-analytics", optionalAuth, getStudentStudyAnalytics);

// 2. Multimodal AI Doubt Solver
router.post("/ai/solve-doubt", optionalAuth, solveStudentDoubtWithAi);

// 3. AI Mistake Book
router.get("/mistakes", optionalAuth, getStudentMistakes);
router.post("/mistakes/log", optionalAuth, logMistakeToBook);
router.post("/mistakes/retest", optionalAuth, generateMistakesRetest);
router.patch("/mistakes/:id/resolve", optionalAuth, resolveMistakeItem);

// 4. AI Revision & Spaced Repetition
router.post("/ai/generate-revision", optionalAuth, generateAiRevisionPack);

// 5. AI Career & Stream Guidance
router.post("/ai/career-guidance", optionalAuth, getAiCareerGuidance);

// 6. Gamified Focus Mode
router.post("/focus/complete", optionalAuth, completeFocusSession);

// 7. Virtual Study Rooms
router.get("/study-rooms", optionalAuth, getVirtualStudyRooms);

// 8. Interactive PYQ Bank
router.get("/pyqs", optionalAuth, getPyqQuestions);

// 9. Parent Progress Snapshot
router.post("/parent-snapshot/generate", optionalAuth, generateParentSnapshotToken);
router.get("/parent-snapshot/view/:token", viewParentSnapshot);

// 10. In-Dashboard Store & Native Cashfree Checkout
router.get("/public-telemetry-config", getPublicTelemetryConfig);
router.get("/store/packages", getStorePackages);
router.get("/premium-package", optionalAuth, getPremiumPackageDetails);
router.post("/store/create-order", optionalAuth, createPackageOrder);
router.post("/store/verify-payment", optionalAuth, verifyAndUnlockPackage);

// 10.5. Post-Onboarding FOMO Welcome Offer (Direct / Non-Institute Students)
router.get("/welcome-offer", optionalAuth, getWelcomeOffer);
router.post("/welcome-offer/claim", optionalAuth, claimWelcomeOffer);
router.post("/welcome-offer/dismiss", optionalAuth, dismissWelcomeOffer);

// 11. Institute Archive Transition (Super Admin / Platform Staff only)
router.post("/archive-transition", protect, superAdminOnly, transitionArchivedStudent);

// 12. Super Admin Package & Feature Manager
router.get("/admin/packages", protect, superAdminOnly, getAdminStudentPackages);
router.post("/admin/packages", protect, superAdminOnly, createOrUpdateStudentPackage);
router.post("/admin/packages/:id", protect, superAdminOnly, createOrUpdateStudentPackage);
router.put("/admin/packages/:id", protect, superAdminOnly, createOrUpdateStudentPackage);
router.get("/admin/premium-package", protect, superAdminOnly, getPremiumPackageDetails);
router.put("/admin/premium-package", protect, superAdminOnly, updateAdminPremiumPackageDetails);
router.post("/admin/student-override", protect, superAdminOnly, setStudentFeatureOverride);

// 13. Tier Flashcard Limits Management
router.get("/tier-limits", getAdminTierLimits);
router.get("/admin/tier-limits", protect, superAdminOnly, getAdminTierLimits);
router.put("/admin/tier-limits", protect, superAdminOnly, updateAdminTierLimits);

export default router;
