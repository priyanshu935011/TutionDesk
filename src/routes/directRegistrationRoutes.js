import express from "express";
import {
  sendRegistrationOtp,
  verifyOtpAndRegister,
  getAdminDirectRegistrations,
  updateAdminDirectRegistration,
  convertTrialToInstitute,
  deleteAdminDirectRegistration,
  syncAdminDirectRegistrations,
  getAdminTrialDefaults,
  updateAdminTrialDefaults,
} from "../controllers/directRegistrationController.js";
import protect from "../middleware/authMiddleware.js";
import staffOnly from "../middleware/staffMiddleware.js";
import { authLimiter } from "../middleware/rateLimiter.js";

const router = express.Router();

// Public registration endpoints (called from mobile/web app, rate-limited)
router.post("/send-otp", authLimiter, sendRegistrationOtp);
router.post("/verify-otp", authLimiter, verifyOtpAndRegister);
router.get("/defaults", getAdminTrialDefaults);

// Super Admin management endpoints (strictly platform staff only)
router.get("/admin/registrations", protect, staffOnly, getAdminDirectRegistrations);
router.post("/admin/sync", protect, staffOnly, syncAdminDirectRegistrations);
router.put("/admin/registrations/:id", protect, staffOnly, updateAdminDirectRegistration);
router.delete("/admin/registrations/:id", protect, staffOnly, deleteAdminDirectRegistration);
router.post("/admin/registrations/:id/convert", protect, staffOnly, convertTrialToInstitute);
router.get("/admin/defaults", protect, staffOnly, getAdminTrialDefaults);
router.put("/admin/defaults", protect, staffOnly, updateAdminTrialDefaults);

export default router;
