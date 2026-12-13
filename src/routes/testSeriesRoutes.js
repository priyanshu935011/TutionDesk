import express from "express";
import multer from "multer";
import protect from "../middleware/authMiddleware.js";
import protectStudent from "../middleware/studentAuthMiddleware.js";
import { edgeCache } from "../middleware/edgeCacheMiddleware.js";
import { verifyJwtToken } from "../utils/jwtHelper.js";
import {
  getCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  addSubject,
  updateSubject,
  deleteSubject,
  addTopic,
  updateTopic,
  deleteTopic,
  getFolders,
  createFolder,
  updateFolder,
  deleteFolder,
  getTestSeriesList,
  getTestSeriesById,
  createTestSeries,
  updateTestSeries,
  deleteTestSeries,
  assignTestSeries,
  getTestSeriesAnalytics,
  getStudentTests,
  startStudentTest,
  submitStudentTest,
  getStudentAttemptResult,
  analyzeStudentTestAttempt,
  convertPdfToTestSeries,
  getEducatorLibraryGoals,
  getEducatorLibrarySubjects,
  getEducatorLibraryTopics,
  getEducatorLibraryTests,
  addLibraryTestToMyTests,
} from "../controllers/testSeriesController.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const router = express.Router();

// Middleware to accept either student portal token or general user token
const studentAuth = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    try {
      const token = authHeader.split(" ")[1];
      const decoded = verifyJwtToken(token);
      if (decoded && decoded.role && decoded.role !== "student") {
        return protect(req, res, next);
      }
    } catch (_) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }
  }
  return protectStudent(req, res, next);
};

// ---------------- STUDENT ROUTES ----------------
router.get("/student/my-tests", studentAuth, getStudentTests);
router.get("/student/:id/start", studentAuth, startStudentTest);
router.post("/student/:id/submit", studentAuth, submitStudentTest);
router.get("/student/attempt/:attemptId", studentAuth, getStudentAttemptResult);
router.get("/student/attempt/:attemptId/analyze", studentAuth, analyzeStudentTestAttempt);
router.post("/student/attempt/:attemptId/analyze", studentAuth, analyzeStudentTestAttempt);

// ---------------- COMMON / TEACHER / ADMIN ROUTES ----------------
router.use(protect);

// AI PDF Converter
router.post("/convert-pdf", upload.single("pdfFile"), convertPdfToTestSeries);

// Categories
router.get("/categories", getCategories);
router.post("/categories", createCategory);
router.put("/categories/:id", updateCategory);
router.delete("/categories/:id", deleteCategory);

// Subjects inside Categories
router.post("/categories/:id/subjects", addSubject);
router.put("/categories/:id/subjects/:subjectName", updateSubject);
router.delete("/categories/:id/subjects/:subjectName", deleteSubject);

// Topics inside Subjects inside Categories
router.post("/categories/:id/subjects/:subjectName/topics", addTopic);
router.put("/categories/:id/subjects/:subjectName/topics/:topicName", updateTopic);
router.delete("/categories/:id/subjects/:subjectName/topics/:topicName", deleteTopic);

// Folders
router.get("/folders", getFolders);
router.post("/folders", createFolder);
router.put("/folders/:id", updateFolder);
router.delete("/folders/:id", deleteFolder);

// Educator Library (Goal -> Subject -> Topic -> Paginated Tests + Add to My Tests)
router.get("/library/goals", edgeCache({ maxAge: 60, sMaxAge: 0, staleWhileRevalidate: 600, isPrivate: true }), getEducatorLibraryGoals);
router.get("/library/subjects", edgeCache({ maxAge: 60, sMaxAge: 0, staleWhileRevalidate: 600, isPrivate: true }), getEducatorLibrarySubjects);
router.get("/library/topics", edgeCache({ maxAge: 60, sMaxAge: 0, staleWhileRevalidate: 600, isPrivate: true }), getEducatorLibraryTopics);
router.get("/library/tests", edgeCache({ maxAge: 20, sMaxAge: 0, staleWhileRevalidate: 300, isPrivate: true }), getEducatorLibraryTests);
router.post("/library/add", addLibraryTestToMyTests);

// Test Series CRUD
router.get("/", getTestSeriesList);
router.post("/", createTestSeries);
router.get("/:id", getTestSeriesById);
router.put("/:id", updateTestSeries);
router.delete("/:id", deleteTestSeries);

// Teacher Batch Assignment & Analytics
router.post("/:id/assignment", assignTestSeries);
router.post("/:id/access", assignTestSeries);
router.put("/:id/access", assignTestSeries);
router.get("/:id/analytics", getTestSeriesAnalytics);

export default router;
