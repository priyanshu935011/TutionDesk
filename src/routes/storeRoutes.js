import express from "express";
import multer from "multer";
import protect from "../middleware/authMiddleware.js";
import staffOnly from "../middleware/staffMiddleware.js";
import protectStudent from "../middleware/studentAuthMiddleware.js";
import { edgeCache } from "../middleware/edgeCacheMiddleware.js";
import { verifyJwtToken } from "../utils/jwtHelper.js";
import {
  getAdminProducts,
  getAdminStoreStats,
  getLockedTestSeries,
  getAdminTestSeriesPricing,
  syncAdminTestSeriesToStore,
  getAdminFlashcardsPricing,
  updateAdminFlashcardsPricing,
  getMindmapById,
  upsertAdminMindmap,
  getAdminMindmapsPricing,
  updateAdminMindmapsPricing,
  getAdminProductTypesPricing,
  updateAdminProductTypesPricing,
  createAdminProduct,
  updateAdminProduct,
  deleteAdminProduct,
  generateProductDescription,
  getAdminOrders,
  updateOrderTracking,
  getAdminAnalytics,
  getAdminTransactions,
  getStoreSettings,
  updateStoreSettings,
  uploadStoreBanner,
  getStoreProducts,
  getStoreProductById,
  getStudentAddresses,
  createStudentAddress,
  updateStudentAddress,
  deleteStudentAddress,
  storeCheckout,
  verifyStorePayment,
  getStudentOrders,
  reconcilePendingStudentOrders,
  getClassTechPassDetails,
  getStudentPassStatus,
  claimProductWithPass,
  passCheckout,
  verifyPassPayment,
  getAdminClassTechPass,
  updateAdminClassTechPass,
  uploadPassPoster,
} from "../controllers/storeController.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB for notes PDF
});
const productUpload = upload.fields([
  { name: "notesFile", maxCount: 1 },
  { name: "thumbnailFile", maxCount: 1 },
]);

const router = express.Router();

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

// ---------------- PUBLIC / STORE FRONT (Accessible to students/visitors) ----------------
router.get("/products", edgeCache({ maxAge: 30, sMaxAge: 180, staleWhileRevalidate: 1800 }), getStoreProducts);
router.get("/products/:id", edgeCache({ maxAge: 60, sMaxAge: 300, staleWhileRevalidate: 3600 }), getStoreProductById);
router.get("/mindmaps/:id", edgeCache({ maxAge: 60, sMaxAge: 300, staleWhileRevalidate: 3600 }), getMindmapById);
router.get("/settings", edgeCache({ maxAge: 60, sMaxAge: 300, staleWhileRevalidate: 3600 }), getStoreSettings);
router.get("/pass/details", edgeCache({ maxAge: 60, sMaxAge: 300, staleWhileRevalidate: 3600 }), getClassTechPassDetails);

// ---------------- STUDENT PROTECTED STORE ROUTES ----------------
router.get("/student/orders", studentAuth, getStudentOrders);
router.post("/student/reconcile-pending-orders", studentAuth, reconcilePendingStudentOrders);
router.get("/student/addresses", studentAuth, getStudentAddresses);
router.post("/student/addresses", studentAuth, createStudentAddress);
router.put("/student/addresses/:id", studentAuth, updateStudentAddress);
router.delete("/student/addresses/:id", studentAuth, deleteStudentAddress);
router.post("/checkout", studentAuth, storeCheckout);
router.post("/verify-payment", studentAuth, verifyStorePayment);
router.get("/pass/my-status", studentAuth, getStudentPassStatus);
router.post("/pass/checkout", studentAuth, passCheckout);
router.post("/pass/verify-payment", studentAuth, verifyPassPayment);
router.post("/pass/claim-product", studentAuth, claimProductWithPass);

// ---------------- SUPER ADMIN STORE MANAGEMENT ----------------
router.use("/admin", protect, staffOnly);

// Products
router.get("/admin/stats", getAdminStoreStats);
router.get("/admin/products", getAdminProducts);
router.get("/admin/locked-test-series", getLockedTestSeries);
router.get("/admin/test-series-pricing", getAdminTestSeriesPricing);
router.post("/admin/sync-test-series", syncAdminTestSeriesToStore);
router.get("/admin/flashcards-pricing", getAdminFlashcardsPricing);
router.put("/admin/flashcards-pricing", updateAdminFlashcardsPricing);
router.post("/admin/mindmaps", upsertAdminMindmap);
router.put("/admin/mindmaps/:id", upsertAdminMindmap);
router.get("/admin/mindmaps-pricing", getAdminMindmapsPricing);
router.put("/admin/mindmaps-pricing", updateAdminMindmapsPricing);
router.get("/admin/product-types-pricing", getAdminProductTypesPricing);
router.put("/admin/product-types-pricing", updateAdminProductTypesPricing);
router.post("/admin/products", productUpload, createAdminProduct);
router.put("/admin/products/:id", productUpload, updateAdminProduct);
router.delete("/admin/products/:id", deleteAdminProduct);
router.post("/admin/generate-description", generateProductDescription);

// ClassTech Pass Management
router.get("/admin/classtech-pass", getAdminClassTechPass);
router.put("/admin/classtech-pass", updateAdminClassTechPass);
router.post("/admin/classtech-pass/upload-poster", upload.single("posterImage"), uploadPassPoster);

// Orders & Fulfillment
router.get("/admin/orders", getAdminOrders);
router.put("/admin/orders/:id/tracking", updateOrderTracking);

// Analytics, Transactions & Settings
router.get("/admin/analytics", getAdminAnalytics);
router.get("/admin/transactions", getAdminTransactions);
router.get("/admin/settings", getStoreSettings);
router.put("/admin/settings", updateStoreSettings);
router.post("/admin/upload-banner", upload.single("bannerImage"), uploadStoreBanner);

export default router;
