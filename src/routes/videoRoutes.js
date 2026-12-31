import express from "express";
import {
  getBunnySettings,
  updateBunnySettings,
  updateInstituteVideoSettings,
  initVideoUpload,
  completeVideoUpload,
  checkVideoStatus,
  handleBunnyWebhook,
  getTeacherVideos,
  updateVideoLecture,
  archiveVideoLecture,
  restoreVideoLecture,
  deleteVideoLecture,
  getVideoPlaylists,
  createVideoPlaylist,
  updateVideoPlaylist,
  deleteVideoPlaylist,
  getPlaylistVideos,
  createVideoRelease,
  getVideoReleases,
  revokeVideoRelease,
  getStudentReleasedLectures,
  getStudentPlaybackAuthorization,
  recordStudentWatchProgress,
  getVideoWatchAnalytics,
  uploadThumbnail,
  extendVideoValidity,
  getSuperAdminVideoStats,
} from "../controllers/videoController.js";
import protect from "../middleware/authMiddleware.js";
import staffOnly from "../middleware/staffMiddleware.js";
import protectStudent from "../middleware/studentAuthMiddleware.js";

const router = express.Router();

// Middleware to accept either student portal token or general user token
const studentAuth = (req, res, next) => {
  protectStudent(req, res, (err) => {
    if (!err && req.student) {
      if (!req.user) req.user = req.student;
      return next();
    }
    protect(req, res, next);
  });
};

// Public Webhook from Bunny Stream (Supports both POST notifications and GET verification pings)
router.all("/bunny/webhook", express.json(), handleBunnyWebhook);

// Student Released Lectures & Playback Authorization (Supports Student & Teacher Auth)
router.get("/student/released", studentAuth, getStudentReleasedLectures);
router.get("/student", studentAuth, getStudentReleasedLectures); // Legacy compatibility alias
router.get("/student/:id/playback", studentAuth, getStudentPlaybackAuthorization);
router.post("/student/watch-progress", studentAuth, recordStudentWatchProgress);
router.post("/student/:id/watch-progress", studentAuth, recordStudentWatchProgress);

// Protected Teacher & Super Admin Routes
router.use(protect);

// Super Admin Settings (strictly platform staff only)
router.get("/super-admin/bunny-settings", staffOnly, getBunnySettings);
router.put("/super-admin/bunny-settings", staffOnly, updateBunnySettings);
router.get("/super-admin/stats", staffOnly, getSuperAdminVideoStats);
router.put("/super-admin/institute-settings/:instituteId", staffOnly, updateInstituteVideoSettings);

// Direct Upload Flow
router.post("/upload/init", initVideoUpload);
router.post("/bunny/signature", initVideoUpload); // Legacy compatibility alias
router.post("/upload/complete", completeVideoUpload);
router.get("/teacher/:id/status", checkVideoStatus);

// Teacher Video Management & Search
router.get("/teacher", getTeacherVideos);
router.get("/teacher/:id/analytics", getVideoWatchAnalytics);
router.put("/teacher/:id", updateVideoLecture);
router.post("/teacher/:id/extend", extendVideoValidity);
router.post("/teacher/:id/archive", archiveVideoLecture);
router.post("/teacher/:id/restore", restoreVideoLecture);
router.delete("/teacher/:id", deleteVideoLecture);
router.post("/thumbnail", uploadThumbnail);

// Playlists
router.get("/playlists", getVideoPlaylists);
router.get("/playlist", getVideoPlaylists);
router.post("/playlists", createVideoPlaylist);
router.post("/playlist", createVideoPlaylist);
router.put("/playlists/:id", updateVideoPlaylist);
router.put("/playlist/:id", updateVideoPlaylist);
router.delete("/playlists/:id", deleteVideoPlaylist);
router.delete("/playlist/:id", deleteVideoPlaylist);
router.get("/playlists/:id/videos", getPlaylistVideos);
router.get("/playlist/:id/videos", getPlaylistVideos);

// Video Releases
router.post("/releases", createVideoRelease);
router.get("/releases", getVideoReleases);
router.post("/releases/:id/revoke", revokeVideoRelease);

export default router;
