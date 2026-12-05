import express from "express";
import {
  loginUser,
  changeUserPassword,
  forgotUserPassword,
  resetUserPassword,
  bookDemo,
  appForgotUserPassword,
  appResetUserPassword,
  sendLoginOtp,
  verifyLoginOtp,
  getAccountStatus,
} from "../controllers/authController.js";
import protect from "../middleware/authMiddleware.js";
const router = express.Router();

router.post("/login", loginUser);
router.post("/send-login-otp", sendLoginOtp);
router.post("/verify-login-otp", verifyLoginOtp);
router.get("/account-status", getAccountStatus);
router.post("/change-password", protect, changeUserPassword);
router.post("/forgot-password", appForgotUserPassword);
router.post("/reset-password", appResetUserPassword);
router.post("/web-forgot-password", forgotUserPassword);
router.post("/web-reset-password", resetUserPassword);
router.post("/book-demo", bookDemo);
router.post("/app-forgot-password", appForgotUserPassword);
router.post("/app-reset-password", appResetUserPassword);

export default router;
