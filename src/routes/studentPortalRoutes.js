import express from "express";
import multer from "multer";
import {
  downloadStudentNote,
  getStudentPortalData,
  getStudentSyncData,
  getStudentAttendance,
  getStudentNotes,
  getStudentTestMarks,
  getStudentVideos,
  getStudentFeePayment,
  getStudentNotifications,
  markNotificationRead,
  updateStudentFcmToken,
  unregisterStudentFcmToken,
} from "../controllers/studentController.js";
import {
  changeStudentPassword,
  switchProfile,
  completeStudentOnboarding,
  updateStudentProfile,
  uploadStudentProfilePicture,
} from "../controllers/studentAuthController.js";
import { getStudentStreaks, recordStudentStreakActivity } from "../controllers/streakController.js";
import { getStudentTodayQotd, submitStudentQotdAttempt } from "../controllers/qotdController.js";
import { getStudentStudyAnalytics } from "../controllers/studentD2cController.js";
import { recordStudyTimeHeartbeat, getStudyTimeSummary } from "../controllers/studyTimeController.js";
import protectStudent from "../middleware/studentAuthMiddleware.js";

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

// Must run BEFORE protectStudent because brand-new direct students hold a
// pending-onboarding JWT and do not have a `students` row until this endpoint succeeds.
router.post("/complete-onboarding", completeStudentOnboarding);

router.use(protectStudent);

router.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  next();
});

router.get("/sync", getStudentSyncData);
router.get("/attendance", getStudentAttendance);
router.get("/notes", getStudentNotes);
router.get("/test-marks", getStudentTestMarks);
router.get("/videos", getStudentVideos);
router.get("/fee-payment", getStudentFeePayment);
router.get("/dashboard", getStudentPortalData);
router.get("/streaks", getStudentStreaks);
router.post("/streaks/record", recordStudentStreakActivity);
router.get("/qotd", getStudentTodayQotd);
router.post("/qotd/attempt", submitStudentQotdAttempt);
router.get("/study-analytics", getStudentStudyAnalytics);
router.post("/study-time/heartbeat", recordStudyTimeHeartbeat);
router.get("/study-time/summary", getStudyTimeSummary);
router.get("/notes/:id/download", downloadStudentNote);
router.get("/notifications", getStudentNotifications);
router.put("/notifications/read-all", async (req, res) => {
  return res.status(200).json({ success: true, message: "All notifications marked as read" });
});
router.put("/notifications/:id/read", markNotificationRead);
router.post("/fcm-token", updateStudentFcmToken);
router.post("/fcm-token/unregister", unregisterStudentFcmToken);
router.delete("/fcm-token", unregisterStudentFcmToken);
router.post("/change-password", changeStudentPassword);
router.post("/switch-profile", switchProfile);
router.put("/profile", updateStudentProfile);
router.post("/profile-picture", upload.single("image"), uploadStudentProfilePicture);

export default router;
