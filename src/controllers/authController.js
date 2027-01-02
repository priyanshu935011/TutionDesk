import mongoose from "../utils/idValidator.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import Institute from "../models/Institute.js";
import User from "../models/User.js";
import Student from "../models/Student.js";
import ContactMessage from "../models/ContactMessage.js";
import redisClient from "../config/redis.js";
import { sendResetEmail, sendDemoRequestEmail, sendOTPEmail, getSmtpConfig } from "../utils/mailer.js";
import { sendSMSOTP, isDummyPhoneNumber, getTextBeeConfig } from "../utils/smsHelper.js";
import { checkAccountBanStatus, SUPPORT_EMAIL } from "../services/banService.js";
import { signSessionToken, verifyJwtToken } from "../utils/jwtHelper.js";
import ConsentRecord from "../models/ConsentRecord.js";
import { DPDP_NOTICE_VERSION } from "../utils/dpdpConfig.js";
import { maskIp } from "../utils/piiSanitizer.js";
import { supabase } from "../utils/supabaseModel.js";
import { getOrCreateStudentEntitlement } from "../services/studentEntitlementService.js";
import { getGlobalTrialDefaults } from "./directRegistrationController.js";
import { isSubscriptionExpired } from "../utils/subscription.js";

const isStudentDocArchived = (s) =>
  Boolean(
    s &&
      (s.isArchived === true ||
        s.is_archived === true ||
        String(s.isArchived).toLowerCase() === "true" ||
        String(s.is_archived).toLowerCase() === "true")
  );

const resolveEffectiveStudentType = async (studentDoc, fallbackType = "independent_direct") => {
  if (!studentDoc || !studentDoc.user) return "independent_direct";
  if (isStudentDocArchived(studentDoc)) return "independent_direct";

  let inst = null;
  try {
    inst = await Institute.findById(studentDoc.user).select("status subscriptionEnd");
    if (!inst) {
      inst = await Institute.findOne({ adminUser: studentDoc.user }).select("status subscriptionEnd");
    }
    if (!inst) {
      const uDoc = await User.findById(studentDoc.user).select("institute");
      if (uDoc && uDoc.institute) {
        inst = await Institute.findById(uDoc.institute).select("status subscriptionEnd");
      }
    }
  } catch (_) {}

  if (!inst || isSubscriptionExpired(inst)) {
    return "independent_direct";
  }

  return studentDoc.batch || (Array.isArray(studentDoc.batches) && studentDoc.batches.length > 0)
    ? "institute_enrolled"
    : fallbackType || "institute_enrolled";
};

const sanitizeDelinkedStudentDoc = (studentDoc) => {
  if (!studentDoc) return null;
  return {
    id: studentDoc._id || studentDoc.id,
    _id: studentDoc._id || studentDoc.id,
    name: studentDoc.name || "Student",
    phone: studentDoc.phone || "",
    email: studentDoc.email || "",
    enrollmentNumber: studentDoc.enrollmentNumber || "",
    student_type: "independent_direct",
    isDirectStudent: true,
    isDelinked: true,
    dashboard_type: "new",
    batch: null,
    batches: [],
    institute: null,
  };
};

export const SUPER_ADMIN_PHONE = "9310280167";
export const SUPER_ADMIN_EMAIL = (process.env.SUPER_ADMIN_EMAIL || "").toLowerCase().trim();
export const SUPER_ADMIN_PASSWORD = process.env.SUPER_ADMIN_PASSWORD || "";

export const generateToken = (payload) => signSessionToken(payload, "30d");

import { getInstituteWalletBalance, getInstituteMessageCharge } from "../services/whatsappService.js";

export const buildInstituteState = async (user) => {
  const rawInst = user.institute;
  const instIdStr = String(rawInst?._id || rawInst?.id || rawInst || "").trim();

  let institute = null;
  if (instIdStr && mongoose.Types.ObjectId.isValid(instIdStr)) {
    try {
      institute = await Institute.findById(instIdStr).select(
        "name subscriptionPlan subscriptionAmount trialDays subscriptionStart subscriptionEnd status tuitionType organization organization_id isHeadquarters is_headquarters branchCode branch_code parentInstitute city address quizFeatureEnabled testSeriesFeatureEnabled allowedTestSeriesCategories allowedTestSeries recordedLecturesFeatureEnabled releaseVideosFeatureEnabled brandingEnabled logoUrl themeColor allowedFeatures whatsappSettings studentCustomFields walletBalance perMessageCharge aiEnabled aiStudentEnabled aiWalletBalance aiCreditsPerRupee maxVideoStorageGb registrationSource isDirectRegistration createdByName"
      );
    } catch (_) {}
  }
  if (!institute && instIdStr) {
    try {
      institute = await Institute.findOne({
        $or: [{ _id: instIdStr }, { id: instIdStr }, { adminUser: instIdStr }]
      }).select(
        "name subscriptionPlan subscriptionAmount trialDays subscriptionStart subscriptionEnd status tuitionType organization organization_id isHeadquarters is_headquarters branchCode branch_code parentInstitute city address quizFeatureEnabled testSeriesFeatureEnabled allowedTestSeriesCategories allowedTestSeries recordedLecturesFeatureEnabled releaseVideosFeatureEnabled brandingEnabled logoUrl themeColor allowedFeatures whatsappSettings studentCustomFields walletBalance perMessageCharge aiEnabled aiStudentEnabled aiWalletBalance aiCreditsPerRupee maxVideoStorageGb registrationSource isDirectRegistration createdByName"
      );
    } catch (_) {}
  }

  // Fallback: search Institute by user.phone if not linked yet
  if (!institute && user.phone) {
    try {
      const cleanPhone = String(user.phone).replace(/\D/g, "").slice(-10);
      institute = await Institute.findOne({ adminPhone: cleanPhone }).select(
        "name subscriptionPlan subscriptionAmount trialDays subscriptionStart subscriptionEnd status tuitionType organization organization_id isHeadquarters is_headquarters branchCode branch_code parentInstitute city address quizFeatureEnabled testSeriesFeatureEnabled allowedTestSeriesCategories allowedTestSeries recordedLecturesFeatureEnabled releaseVideosFeatureEnabled brandingEnabled logoUrl themeColor allowedFeatures whatsappSettings studentCustomFields walletBalance perMessageCharge aiEnabled aiStudentEnabled aiWalletBalance aiCreditsPerRupee maxVideoStorageGb registrationSource isDirectRegistration createdByName"
      );
      if (institute) {
        user.institute = institute._id;
        user.institute_id = institute._id;
        await user.save().catch(() => {});
      }
    } catch (_) {}
  }

  const liveBalance = await getInstituteWalletBalance(instIdStr, institute?.walletBalance || 0);
  const liveRate = await getInstituteMessageCharge(instIdStr, institute?.perMessageCharge ?? 0.25);

  if (!institute && instIdStr) {
    try {
      const DirectRegistration = (await import("../models/DirectRegistration.js")).default;
      let reg = null;
      if (mongoose.Types.ObjectId.isValid(instIdStr) || instIdStr.length >= 8) {
        reg = await DirectRegistration.findById(instIdStr);
      }
      if (!reg && user.phone) {
        const cleanPhone = String(user.phone).replace(/\D/g, "").slice(-10);
        reg = await DirectRegistration.findOne({ phone: cleanPhone });
      }
      if (reg) {
        const now = Date.now();
        const trialEndMs = new Date(reg.trialEndsAt).getTime();
        const daysLeft = Math.max(0, Math.ceil((trialEndMs - now) / (1000 * 60 * 60 * 24)));
        return {
          id: String(reg._id || reg.id),
          _id: String(reg._id || reg.id),
          name: reg.instituteName || "My Academy",
          subscriptionPlan: "7-day-trial",
          subscriptionAmount: 0,
          trialDays: 7,
          subscriptionStart: reg.createdAt,
          subscriptionEnd: reg.trialEndsAt,
          status: reg.status || "trial_active",
          tuitionType: "solo",
          quizFeatureEnabled: reg.quizFeatureEnabled !== false && reg.quiz_feature_enabled !== false,
          testSeriesFeatureEnabled: Boolean(reg.testSeriesFeatureEnabled || reg.test_series_feature_enabled),
          recordedLecturesFeatureEnabled: reg.recordedLecturesFeatureEnabled !== false && reg.recorded_lectures_feature_enabled !== false,
          releaseVideosFeatureEnabled: reg.releaseVideosFeatureEnabled !== false && reg.release_videos_feature_enabled !== false,
          aiEnabled: reg.aiEnabled !== false && reg.ai_enabled !== false,
          aiStudentEnabled: Boolean(reg.aiStudentEnabled || reg.ai_student_enabled),
          brandingEnabled: reg.brandingEnabled !== false && reg.branding_enabled !== false,
          maxVideoStorageGb: Number(reg.maxVideoStorageGb ?? reg.max_video_storage_gb ?? 5),
          aiWalletBalance: Number(reg.aiBalance ?? reg.ai_balance ?? 50),
          logoUrl: null,
          themeColor: "#4C3FBE",
          allowedFeatures: reg.features || [
            "attendance",
            "notes",
            "marks",
            "tests",
            "whatsapp",
            "finances",
            "ai",
            "homework",
            "quizzes",
          ],
          whatsappSettings: { absentAlertsEnabled: false, feeRemindersEnabled: false, customMessageTemplate: "" },
          studentCustomFields: [],
          walletBalance: Number(reg.wpBalance || 0),
          perMessageCharge: Number(liveRate ?? 0.25),
          isDirectTrial: true,
          trialDaysLeft: daysLeft,
        };
      }
    } catch (_) {}
  }

  if (!institute) {
    return {
      id: instIdStr,
      name: "Tuition Desk",
      subscriptionPlan: "monthly",
      subscriptionAmount: 0,
      trialDays: 14,
      subscriptionStart: new Date(),
      subscriptionEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      status: "active",
      tuitionType: "solo",
      quizFeatureEnabled: true,
      testSeriesFeatureEnabled: false,
      allowedTestSeriesCategories: [],
      recordedLecturesFeatureEnabled: true,
      releaseVideosFeatureEnabled: true,
      brandingEnabled: true,
      logoUrl: null,
      themeColor: "#4C3FBE",
      allowedFeatures: ["attendance", "notes", "marks", "tests", "whatsapp", "finances"],
      whatsappSettings: { absentAlertsEnabled: false, feeRemindersEnabled: false, customMessageTemplate: "" },
      studentCustomFields: [],
      walletBalance: Number(liveBalance || 0),
      perMessageCharge: Number(liveRate ?? 0.25),
    };
  }

  return {
    id: institute._id,
    name: institute.name,
    subscriptionPlan: institute.subscriptionPlan,
    subscriptionAmount: institute.subscriptionAmount,
    trialDays: institute.trialDays,
    subscriptionStart: institute.subscriptionStart,
    subscriptionEnd: institute.subscriptionEnd,
    status: institute.status,
    tuitionType: institute.tuitionType || "solo",
    quizFeatureEnabled: institute.quizFeatureEnabled !== false,
    testSeriesFeatureEnabled: institute.testSeriesFeatureEnabled === true || (Array.isArray(institute.allowedFeatures) && institute.allowedFeatures.includes("test_series")),
    allowedTestSeriesCategories: institute.allowedTestSeriesCategories || [],
    allowedTestSeries: institute.allowedTestSeries || [],
    recordedLecturesFeatureEnabled: institute.recordedLecturesFeatureEnabled !== false,
    releaseVideosFeatureEnabled: institute.releaseVideosFeatureEnabled !== false,
    brandingEnabled: institute.brandingEnabled !== false,
    logoUrl: institute.logoUrl || null,
    themeColor: institute.themeColor || "#4C3FBE",
    allowedFeatures: institute.allowedFeatures || [
      "attendance", "notes", "marks", "tests", "whatsapp",
      "finances", "homework", "quizzes", "leads", "notices",
      "recorded_lectures", "release_videos", "test_series"
    ],
    whatsappSettings: institute.whatsappSettings || { absentAlertsEnabled: false, feeRemindersEnabled: false, customMessageTemplate: "" },
    studentCustomFields: institute.studentCustomFields || [],
    walletBalance: Number(liveBalance || 0),
    perMessageCharge: Number(liveRate ?? 0.25),
    aiEnabled: Boolean(institute.aiEnabled ?? institute.ai_enabled ?? false),
    aiStudentEnabled: Boolean(institute.aiStudentEnabled ?? institute.ai_student_enabled ?? false),
    aiWalletBalance: Number(institute.aiWalletBalance ?? institute.ai_wallet_balance ?? 0),
    aiCreditsPerRupee: Number(institute.aiCreditsPerRupee ?? institute.ai_credits_per_rupee ?? 10),
    maxVideoStorageGb: Number(institute.maxVideoStorageGb ?? institute.max_video_storage_gb ?? 50),
    registrationSource: institute.registrationSource || "admin",
    isDirectRegistration: Boolean(institute.isDirectRegistration),
    isDirectTrial: Boolean(
      institute.isDirectTrial ||
        institute.isDirectRegistration ||
        institute.registrationSource === "direct" ||
        institute.createdByName === "direct_registration"
    ),
  };
};

export const loginUser = async (req, res) => {
  try {
    const { email, phone, identifier, password } = req.body;
    const rawIdentifier = email || phone || identifier || "";

    if (!rawIdentifier || !password) {
      return res
        .status(400)
        .json({ message: "Email/Phone and password are required" });
    }

    const normalizedIdentifier = String(rawIdentifier).toLowerCase().trim();
    const cleanPhone = normalizedIdentifier.replace(/\D/g, "");

    if (
      SUPER_ADMIN_EMAIL &&
      SUPER_ADMIN_PASSWORD &&
      normalizedIdentifier === SUPER_ADMIN_EMAIL &&
      password === SUPER_ADMIN_PASSWORD
    ) {
      return res.json({
        token: generateToken({
          id: "super-admin",
          email: SUPER_ADMIN_EMAIL,
          role: "super_admin",
          isSuperAdmin: true,
        }),
        user: {
          id: "super-admin",
          email: SUPER_ADMIN_EMAIL,
          role: "super_admin",
          isSuperAdmin: true,
        },
      });
    }

    let user = null;
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
    try {
      const emailRegex = new RegExp(`^${normalizedIdentifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
      user = await User.findOne({
        $or: [
          { email: emailRegex },
          { email: normalizedIdentifier },
          { phone: normalizedIdentifier },
          ...(cleanPhone.length >= 7
            ? [
                { phone: cleanPhone },
                { phone: last10 },
                { phone: `+91${last10}` },
                { phone: `91${last10}` },
                { email: `teacher_${last10}@classtech.local` }
              ]
            : [])
        ]
      });
    } catch (err) {
      console.warn("User lookup $or query warning, falling back to email query:", err.message);
      user = await User.findOne({ email: normalizedIdentifier });
    }

    // Fallback: search Institute adminPhone if user not found directly by phone
    if (!user && cleanPhone.length >= 7) {
      try {
        const inst = await Institute.findOne({
          $or: [
            { adminPhone: normalizedIdentifier },
            { adminPhone: cleanPhone },
            { adminPhone: last10 },
            { adminPhone: `+91${last10}` },
            { adminPhone: `91${last10}` },
          ],
        });
        if (inst && inst.adminUser) {
          user = await User.findById(inst.adminUser);
        }
      } catch (e) {
        console.warn("Institute phone lookup fallback error:", e.message);
      }
    }

    // Fallback: search Student record if user account not found
    if (!user) {
      try {
        const studentDoc = await Student.findOne({
          $or: [
            { email: normalizedIdentifier },
            { phone: normalizedIdentifier },
            { enrollmentNumber: normalizedIdentifier },
            ...(cleanPhone.length >= 7 ? [{ phone: cleanPhone }, { phone: last10 }] : [])
          ]
        });
        if (studentDoc && studentDoc.password) {
          const isMatch = await bcrypt.compare(password, studentDoc.password);
          if (isMatch) {
            const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);
            return res.json({
              token: generateToken({
                id: studentDoc._id,
                studentId: studentDoc._id,
                email: studentDoc.email,
                name: studentDoc.name,
                role: "student",
                student_type: studentDoc.student_type || (studentDoc.user ? "institute_enrolled" : "independent_direct"),
                enrollmentNumber: studentDoc.enrollmentNumber,
                sessionId,
              }),
              user: {
                id: studentDoc._id,
                name: studentDoc.name,
                email: studentDoc.email,
                phone: studentDoc.phone,
                role: "student",
                student_type: studentDoc.student_type || (studentDoc.user ? "institute_enrolled" : "independent_direct"),
                enrollmentNumber: studentDoc.enrollmentNumber,
              },
              student: studentDoc,
            });
          }
        }
      } catch (err) {
        console.warn("Student fallback password check error:", err.message);
      }
    }

    if (!user) {
      return res.status(401).json({ message: "Invalid email/phone or password" });
    }

    const allowedAppRoles = [
      "institute_admin",
      "admin",
      "teacher",
      "receptionist",
      "super_admin",
      "tech_admin",
      "sales_admin",
      "sales_person",
      "marketing_admin",
      "marketing_person",
      "owner",
      "student",
    ];
    if (!allowedAppRoles.includes(user.role?.toLowerCase())) {
      return res.status(403).json({ message: "Access denied. Role not permitted to log in." });
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    if (user.role === "student") {
      const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);
      let student = await Student.findOne({ $or: [{ user: user._id }, { email: user.email }, { phone: user.phone }] });
      return res.json({
        token: generateToken({
          id: user._id,
          studentId: student?._id || user._id,
          email: user.email,
          name: user.name,
          role: "student",
          student_type: user.student_type || "independent_direct",
          enrollmentNumber: student?.enrollmentNumber || "",
          sessionId,
        }),
        user: {
          id: user._id,
          _id: user._id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          role: "student",
          student_type: user.student_type || "independent_direct",
          enrollmentNumber: student?.enrollmentNumber || "",
        },
        student: student || {
          id: user._id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          enrollmentNumber: "STU-D2C",
        },
      });
    }

    const institute = await buildInstituteState(user);

    const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);
    user.currentSessionId = sessionId;
    user.lastActiveAt = new Date();
    await user.save().catch(() => {});

    if (redisClient.isReady) {
      try {
        await redisClient.set(`active_session:user:${user._id}`, sessionId);
      } catch (redisError) {
        console.error("Redis set active session error:", redisError);
      }
    }

    return res.json({
      token: generateToken({
        id: user._id,
        email: user.email,
        name: user.name,
        role: user.role,
        staffRole: user.staffRole || (user.role === "receptionist" ? "Receptionist" : "Teacher"),
        institute: user.institute,
        isSuperAdmin: user.role === "super_admin",
        sessionId,
      }),
      user: {
        id: user._id,
        _id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        staffRole: user.staffRole || "Teacher",
        allowedFeatures: user.allowedFeatures || [],
        isSuperAdmin: user.role === "super_admin",
        isTrialRegistration: Boolean(user.isTrialRegistration || institute?.isDirectTrial),
        institute,
      },
    });
  } catch (error) {
    console.error("Login user error:", error);
    return res.status(500).json({ message: "Login failed: " + error.message });
  }
};

export const changeUserPassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: "Current and new passwords are required." });
    }

    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Incorrect current password." });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ message: "New password must be at least 6 characters long." });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();

    return res.json({ message: "Password updated successfully." });
  } catch (error) {
    console.error("Change user password error:", error);
    return res.status(500).json({ message: "Could not change password" });
  }
};

export const forgotUserPassword = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ message: "Email is required" });
    }

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) {
      return res.status(404).json({ message: "User with this email not found" });
    }

    // Generate JWT reset token valid for 30 minutes
    const resetToken = jwt.sign(
      { id: user._id, type: "user_reset", email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: "30m" }
    );

    const clientUrl = process.env.CLIENT_URL || "https://classtech.in";
    const resetLink = `${clientUrl}/teacher/reset-password?token=${resetToken}`;

    // Send email helper
    await sendResetEmail(user.email, user.name || "Educator", resetLink);

    return res.json({ message: "Password reset link has been sent to your email." });
  } catch (error) {
    console.error("Forgot password error:", error);
    return res.status(500).json({ message: "Could not initiate forgot password flow." });
  }
};

export const resetUserPassword = async (req, res) => {
  try {
    const { token, password } = req.body;
    if (!token || !password) {
      return res.status(400).json({ message: "Token and new password are required." });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(400).json({ message: "Reset link has expired or is invalid." });
    }

    if (decoded.type !== "user_reset") {
      return res.status(400).json({ message: "Invalid reset token." });
    }

    if (password.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters long." });
    }

    const user = await User.findById(decoded.id);
    if (!user) {
      return res.status(404).json({ message: "User not found." });
    }

    user.password = await bcrypt.hash(password, 10);
    await user.save();

    return res.json({ message: "Password has been reset successfully. You can now log in." });
  } catch (error) {
    console.error("Reset password error:", error);
    return res.status(500).json({ message: "Could not reset password." });
  }
};

export const bookDemo = async (req, res) => {
  try {
    const {
      name,
      phone,
      email,
      instituteName,
      tuitionType,
      studentCount,
      preferredTime,
      notes,
      consentAccepted,
      consentNoticeVersion,
    } = req.body;

    if (!name || !phone) {
      return res.status(400).json({ message: "Full Name and Phone Number are required." });
    }
    if (consentAccepted === false) {
      return res.status(400).json({ message: "Consent to process inquiry details is required." });
    }

    const cleanName = name.trim();
    const cleanPhone = phone.trim();
    const cleanEmail = email ? email.trim() : "";
    const cleanInstitute = instituteName ? instituteName.trim() : "";
    const cleanNotes = notes ? notes.trim() : "";

    // 1. Save in ContactMessage collection so it displays in Super Admin dashboard
    const demoDetailsMessage = `
🚀 DEMO REQUEST DETAILS:
- Full Name: ${cleanName}
- Phone Number: ${cleanPhone}
- Email: ${cleanEmail || "Not provided"}
- Institute / Coaching Name: ${cleanInstitute || "Not provided"}
- Institute Type: ${tuitionType || "Coaching Institute"}
- Estimated Student Capacity: ${studentCount || "50-200 Students"}
- Preferred Call Slot: ${preferredTime || "Morning (9 AM - 12 PM)"}
- Special Notes / Requirements: ${cleanNotes || "None"}
    `.trim();

    const createdMsg = await ContactMessage.create({
      name: cleanName,
      email: cleanEmail || `${cleanPhone}@demorequest.local`,
      phone: cleanPhone,
      subject: `🚀 Free Demo Request: ${cleanName} (${cleanInstitute || "Coaching"})`,
      message: demoDetailsMessage,
      status: "unread",
    });

    if (consentAccepted) {
      ConsentRecord.create({
        principalType: "contact",
        principalId: String(createdMsg?._id || cleanPhone),
        purpose: "lead_inquiry",
        granted: true,
        noticeVersion: consentNoticeVersion || DPDP_NOTICE_VERSION,
        method: "checkbox_web",
        ipMasked: maskIp(req.ip || ""),
      }).catch(() => {});
    }

    // 2. Dispatch email notification to priyanshugiri63@gmail.com
    try {
      await sendDemoRequestEmail({
        name: cleanName,
        phone: cleanPhone,
        email: cleanEmail,
        instituteName: cleanInstitute,
        tuitionType: tuitionType || "Coaching Institute",
        studentCount: studentCount || "50-200 Students",
        preferredTime: preferredTime || "Morning (9 AM - 12 PM)",
        notes: cleanNotes,
      });
    } catch (emailErr) {
      console.error("Demo email notification error:", emailErr);
    }

    return res.status(200).json({
      success: true,
      message: "Thank you for booking a free demo! Our team will contact you shortly.",
    });
  } catch (error) {
    console.error("Book demo error:", error);
    return res.status(500).json({ message: "Could not submit demo request. Please try again." });
  }
};

export const appForgotUserPassword = async (req, res) => {
  try {
    const rawIdentifier = (req.body.identifier || req.body.email || req.body.phone || "").toString().trim();
    if (!rawIdentifier) {
      return res.status(400).json({ message: "Email or Phone Number is required." });
    }

    const isEmail = rawIdentifier.includes("@");
    const cleanPhone = rawIdentifier.replace(/\D/g, "");
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;

    let user = null;
    if (isEmail) {
      user = await User.findOne({ email: rawIdentifier.toLowerCase() });
    } else if (cleanPhone.length >= 7) {
      user = await User.findOne({
        $or: [
          { phone: cleanPhone },
          { phone: last10 },
          { phone: `+91${last10}` },
          { phone: `91${last10}` },
          { email: `teacher_${last10}@classtech.local` },
        ],
      });
    }

    if (!user) {
      return res.status(404).json({ message: "Educator account not found for the provided email or phone number." });
    }

    // Generate random 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = crypto.createHash("sha256").update(otp).digest("hex");

    // Sign a temporary reset token valid for 10 minutes
    const otpToken = jwt.sign(
      { userId: user._id, email: user.email, phone: user.phone, otpHash },
      process.env.JWT_SECRET,
      { expiresIn: "10m" }
    );

    const recipientPhone = cleanPhone || user.phone?.trim();

    // 1. If user entered a Phone Number (or input is not email): send OTP via TextBee SMS Gateway
    if (!isEmail && recipientPhone) {
      try {
        await sendSMSOTP(recipientPhone, otp);
        return res.json({
          message: `A 6-digit verification OTP code has been sent via SMS to ${recipientPhone}.`,
          otpToken,
          method: "phone",
          phone: recipientPhone,
        });
      } catch (smsErr) {
        console.error("SMS OTP error:", smsErr.message);
        if (user.email && !user.email.endsWith("@classtech.local")) {
          await sendOTPEmail(user.email, user.name || "Educator", otp);
          return res.json({
            message: `SMS failed (${smsErr.message}). A 6-digit verification OTP code was sent to your email (${user.email}).`,
            otpToken,
            method: "email",
            email: user.email,
          });
        }
        throw smsErr;
      }
    }

    // 2. If user entered an Email address: send OTP via Email
    if (user.email && !user.email.endsWith("@classtech.local")) {
      await sendOTPEmail(user.email, user.name || "Educator", otp);
      return res.json({
        message: "A 6-digit OTP verification code has been sent to your email address.",
        otpToken,
        method: "email",
        email: user.email,
      });
    }

    // Fallback if email input was provided but user has no real email
    if (recipientPhone) {
      await sendSMSOTP(recipientPhone, otp);
      return res.json({
        message: `A 6-digit verification OTP code has been sent via SMS to ${recipientPhone}.`,
        otpToken,
        method: "phone",
        phone: recipientPhone,
      });
    }

    return res.status(400).json({ message: "No valid email or mobile phone number found for this account." });
  } catch (error) {
    console.error("App forgot password error:", error);
    return res.status(500).json({ message: error.message || "Could not send verification OTP. Please try again." });
  }
};

export const appResetUserPassword = async (req, res) => {
  try {
    const { email, identifier, phone, otp, otpToken, password } = req.body;
    const reqTarget = (email || identifier || phone || "").toString().trim().toLowerCase();

    if (!otp || !otpToken || !password) {
      return res.status(400).json({ message: "OTP code, otpToken, and new password are required." });
    }

    let decoded;
    try {
      decoded = jwt.verify(otpToken, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(400).json({ message: "Verification session has expired or is invalid." });
    }

    const inputHash = crypto.createHash("sha256").update(String(otp).trim()).digest("hex");
    if (decoded.otpHash !== inputHash) {
      return res.status(400).json({ message: "Incorrect or invalid OTP code." });
    }

    if (password.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters long." });
    }

    let user = null;
    if (decoded.userId) {
      user = await User.findById(decoded.userId);
    }
    if (!user && reqTarget) {
      const cleanPhone = reqTarget.replace(/\D/g, "");
      const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
      user = await User.findOne({
        $or: [
          { email: reqTarget },
          { phone: reqTarget },
          ...(cleanPhone.length >= 7 ? [{ phone: cleanPhone }, { phone: last10 }] : [])
        ]
      });
    }

    if (!user) {
      return res.status(404).json({ message: "User account not found." });
    }

    user.password = await bcrypt.hash(password, 10);
    await user.save();

    return res.json({ message: "Your password has been reset successfully! You can now log in." });
  } catch (error) {
    console.error("App reset password error:", error);
    return res.status(500).json({ message: error.message || "Could not reset password. Please try again." });
  }
};

const loginOtpIpTracker = new Map();
const loginOtpPhoneCooldown = new Map();

// Helper to create 7-day trial educator
async function createTrialEducatorDirect(cleanPhone, name = "Educator") {
  const defaults = await getGlobalTrialDefaults().catch(() => ({
    trialDays: 7,
    wpBalance: 10.0,
    perMessageCharge: 0.25,
    aiBalance: 50.0,
    aiEnabled: true,
  }));

  const instId = crypto.randomUUID();
  const trialEnds = new Date(Date.now() + (Number(defaults.trialDays) || 7) * 24 * 60 * 60 * 1000);
  const regInstName = (name ? `${name.trim()}'s Classes` : "My Coaching Institute").trim();
  const allFeatures = [
    "attendance", "notes", "marks", "tests", "notices", "whatsapp",
    "finances", "homework", "quizzes", "leads", "recorded_lectures", "release_videos", "test_series"
  ];

  const instPayload = {
    id: instId,
    name: regInstName,
    owner_name: name || "Educator",
    admin_email: `${cleanPhone}@direct.classtech.in`,
    admin_phone: cleanPhone,
    subscription_plan: "trial",
    subscription_amount: 0,
    trial_days: Number(defaults.trialDays || 7),
    subscription_start: new Date().toISOString(),
    subscription_end: trialEnds.toISOString(),
    status: "active",
    tuition_type: "solo",
    allowed_features: allFeatures,
    wallet_balance: Number(defaults.wpBalance ?? 10.0),
    per_message_charge: Number(defaults.perMessageCharge ?? 0.25),
    ai_wallet_balance: Number(defaults.aiBalance ?? 50.0),
    quiz_feature_enabled: true,
    ai_enabled: true,
    ai_student_enabled: false,
    recorded_lectures_feature_enabled: true,
    release_videos_feature_enabled: true,
    test_series_feature_enabled: true,
    branding_enabled: true,
    registration_source: "direct",
    is_direct_registration: true,
  };

  try {
    await supabase.from("institutes").upsert(instPayload, { onConflict: "id" });
  } catch (err) {
    console.warn("[UnifiedAuth] trial institute upsert warning:", err.message);
  }

  const dummyPassword = crypto.randomBytes(16).toString("hex");
  const hashedPassword = await bcrypt.hash(dummyPassword, 10);
  let user;
  try {
    user = await User.create({
      name: name || "Educator",
      phone: cleanPhone,
      email: `${cleanPhone}@direct.classtech.in`,
      password: hashedPassword,
      role: "institute_admin",
      institute: instId,
      institute_id: instId,
      isTrialRegistration: true,
    });
  } catch (_) {
    user = (await User.findOne({ phone: cleanPhone })) || {
      _id: crypto.randomUUID(),
      name: name || "Educator",
      phone: cleanPhone,
      email: `${cleanPhone}@direct.classtech.in`,
      role: "institute_admin",
      institute: instId,
      isTrialRegistration: true,
    };
  }

  return { user, instPayload };
}

// In-flight lock to prevent duplicate student creation from concurrent OTP verifies
const _d2cCreateLocks = new Map();

async function findExistingStudentDoc(phone, email) {
  const digits = String(phone || "").replace(/\D/g, "");
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  const cleanEmail = email ? String(email).toLowerCase().trim() : "";
  const orClauses = [];
  if (last10.length >= 7) {
    orClauses.push(
      { phone: last10 },
      { phone: `+91${last10}` },
      { phone: `91${last10}` },
      { phone: { $regex: `${last10}$`, $options: "i" } },
      { parentPhone: last10 },
      { parentPhone: `+91${last10}` },
      { parentPhone: { $regex: `${last10}$`, $options: "i" } }
    );
  }
  if (cleanEmail) {
    orClauses.push({ email: cleanEmail });
  }
  if (orClauses.length === 0) return null;
  return Student.findOne({ $or: orClauses }).sort({ createdAt: 1 });
}

// Helper to create independent D2C student (idempotent & concurrency-safe)
async function createIndependentStudentDirect(cleanPhone, name = "Self-Study Student") {
  const digits = String(cleanPhone || "").replace(/\D/g, "");
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  const lockKey = last10 || cleanPhone;

  if (_d2cCreateLocks.has(lockKey)) {
    return _d2cCreateLocks.get(lockKey);
  }

  const run = (async () => {
    // Do not assign synthetic/placeholder emails (e.g. @classtech.selfstudy) to new users
    let user = await User.findOne({
      $or: [
        { phone: last10 },
        { phone: `+91${last10}` },
        { phone: `91${last10}` },
        ...(last10.length >= 7 ? [{ phone: { $regex: `${last10}$`, $options: "i" } }] : []),
      ],
    });
    if (!user) {
      user = await User.create({
        name,
        email: null,
        phone: last10,
        role: "student",
        student_type: "independent_direct",
        password: crypto.randomBytes(16).toString("hex"),
      });
    } else {
      if (!user.student_type) {
        user.student_type = "independent_direct";
        await user.save().catch(() => {});
      }
    }

    const userEmail = (user.email || "").trim();
    let student = await findExistingStudentDoc(last10, userEmail);
    if (!student) {
      student = await Student.create({
        user: null,
        name: user.name || name,
        phone: last10,
        email: userEmail,
        parentName: "Parent",
        parentPhone: last10,
        parent_name: "Parent",
        parent_phone: last10,
        enrollmentNumber: `STU-D2C-${Date.now().toString().slice(-6)}`,
        targetExam: "Boards / JEE / NEET",
      });
    }

    const studentId = String(student._id || user._id);
    const entitlement = await getOrCreateStudentEntitlement(studentId, "independent_direct");

    return { user, student, entitlement };
  })().finally(() => _d2cCreateLocks.delete(lockKey));

  _d2cCreateLocks.set(lockKey, run);
  return run;
}

export const sendLoginOtp = async (req, res) => {
  try {
    const clientIp = (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || req.ip || "unknown").toString().split(",")[0].trim();
    const now = Date.now();

    // 1. IP-level Rate Limiting
    const ipRecord = loginOtpIpTracker.get(clientIp) || { count: 0, resetAt: now + 10 * 60 * 1000 };
    if (now > ipRecord.resetAt) {
      ipRecord.count = 0;
      ipRecord.resetAt = now + 10 * 60 * 1000;
    }
    if (ipRecord.count >= 15) {
      const waitSec = Math.ceil((ipRecord.resetAt - now) / 1000);
      return res.status(429).json({
        success: false,
        message: `Too many login attempts. Please wait ${waitSec} seconds before trying again.`,
      });
    }

    const rawIdentifier = (req.body.identifier || req.body.email || req.body.phone || "").toString().trim();
    if (!rawIdentifier) {
      return res.status(400).json({ success: false, message: "Mobile Number or Email is required." });
    }

    const isEmail = rawIdentifier.includes("@");
    const cleanPhone = rawIdentifier.replace(/\D/g, "");
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
    if (!isEmail && last10.length < 10) {
      return res.status(400).json({ success: false, message: "Please enter a valid 10-digit mobile number." });
    }
    if (!isEmail && isDummyPhoneNumber(last10)) {
      return res.status(400).json({ success: false, message: "Please enter a valid personal mobile number." });
    }

    // 2. Cooldown per identifier: 60 seconds interval (check before DB queries)
    const cleanCooldownKey = isEmail ? rawIdentifier.toLowerCase() : last10;
    const lastSentTime = loginOtpPhoneCooldown.get(cleanCooldownKey) || 0;
    if (now - lastSentTime < 60 * 1000) {
      const remainingSec = Math.ceil((60 * 1000 - (now - lastSentTime)) / 1000);
      return res.status(429).json({
        success: false,
        message: `Please wait ${remainingSec}s before requesting a new code.`,
      });
    }

    const isSuperAdminPhone = !isEmail && last10 === SUPER_ADMIN_PHONE;

    // Run ban check, user/institute/student lookups, and cached SMS/SMTP config in 1 parallel round-trip
    const [banStatus, directUser, instByAdminPhone, directStudentDoc, gatewayConfig] = await Promise.all([
      checkAccountBanStatus({
        phone: isEmail ? "" : last10,
        email: isEmail ? rawIdentifier.toLowerCase() : "",
      }),
      isSuperAdminPhone
        ? Promise.resolve(null)
        : isEmail
        ? User.findOne({ email: rawIdentifier.toLowerCase() }).catch(() => null)
        : User.findOne({
            $or: [
              { phone: last10 },
              { phone: `+91${last10}` },
              { phone: `91${last10}` },
              { email: `teacher_${last10}@classtech.local` },
              { email: `${last10}@direct.classtech.in` },
            ],
          }).catch(() => null),
      isSuperAdminPhone || isEmail
        ? Promise.resolve(null)
        : Institute.findOne({
            $or: [
              { adminPhone: last10 },
              { adminPhone: `+91${last10}` },
              { adminPhone: `91${last10}` },
            ],
          }).catch(() => null),
      isSuperAdminPhone
        ? Promise.resolve(null)
        : Student.findOne(
            isEmail
              ? { email: rawIdentifier.toLowerCase() }
              : {
                  $or: [
                    { phone: last10 },
                    { parentPhone: last10 },
                    { phone: `+91${last10}` },
                    { parentPhone: `+91${last10}` },
                  ],
                }
          )
            .skipRecords()
            .catch(() => null),
      isEmail ? getSmtpConfig().catch(() => null) : getTextBeeConfig().catch(() => null),
    ]);

    // Block login OTP immediately for banned/restricted users
    if (banStatus?.isBanned) {
      return res.status(403).json({
        success: false,
        accountBanned: true,
        supportEmail: banStatus.supportEmail || SUPPORT_EMAIL,
        banReason: banStatus.banReason || "",
        message: banStatus.message,
      });
    }

    if (!isEmail && gatewayConfig && gatewayConfig.enabled === false) {
      return res.status(503).json({
        success: false,
        message: "SMS Gateway dispatch is currently paused. Please try again shortly.",
      });
    }

    ipRecord.count += 1;
    loginOtpIpTracker.set(clientIp, ipRecord);
    loginOtpPhoneCooldown.set(cleanCooldownKey, now);

    let userType = "new_user";
    let studentType = null;
    let isNewUser = false;
    let existingUser = directUser;

    // A. Check if Super Admin
    if (isSuperAdminPhone) {
      userType = "super_admin";
      isNewUser = false;
    } else {
      // Fallback check Institute adminUser if user not found directly
      if (!existingUser && instByAdminPhone?.adminUser) {
        existingUser = await User.findById(instByAdminPhone.adminUser).catch(() => null);
      }

      if (existingUser) {
        isNewUser = false;
        const role = (existingUser.role || "").toLowerCase();
        if (role === "super_admin") {
          userType = "super_admin";
        } else if (["receptionist", "staff", "sales_admin", "sales_person", "marketing_admin", "marketing_person", "tech_admin"].includes(role)) {
          userType = "staff";
        } else if (role === "student") {
          userType = "student";
          const studentDoc = directStudentDoc || (await Student.findOne({ user: existingUser._id }).skipRecords().catch(() => null));
          studentType = await resolveEffectiveStudentType(studentDoc, existingUser.student_type || "independent_direct");
        } else {
          userType = "teacher";
        }
      } else if (directStudentDoc) {
        isNewUser = false;
        userType = "student";
        studentType = await resolveEffectiveStudentType(directStudentDoc, "independent_direct");
      } else {
        isNewUser = true;
        userType = "new_user";
      }
    }

    // Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = crypto.createHash("sha256").update(otp).digest("hex");

    const otpToken = jwt.sign(
      {
        phone: last10,
        email: isEmail ? rawIdentifier.toLowerCase() : existingUser?.email,
        userId: existingUser?._id,
        otpHash,
        userType,
        studentType,
        isNewUser,
        purpose: "unified_login_otp",
      },
      process.env.JWT_SECRET,
      { expiresIn: "10m" }
    );

    // Fire-and-forget OTP dispatch so the OTP screen opens in ~150-250ms while SMS/Email delivers in parallel
    const appSignature = (req.body.appSignature || "").toString().trim();
    if (isEmail) {
      sendOTPEmail(rawIdentifier.toLowerCase(), existingUser?.name || "User", otp).catch((mailErr) => {
        console.warn(`[UnifiedAuth] Email OTP warning for ${rawIdentifier}:`, mailErr.message);
      });
    } else {
      sendSMSOTP(last10, otp, { appSignature }).catch((smsErr) => {
        console.warn(`[UnifiedAuth] SMS OTP warning for ${last10}:`, smsErr.message);
      });
    }

    return res.json({
      success: true,
      message: `A 6-digit verification code has been sent ${isEmail ? "to " + rawIdentifier : "via SMS to " + last10}.`,
      otpToken,
      phone: last10,
      email: isEmail ? rawIdentifier.toLowerCase() : undefined,
      isNewUser,
      userType,
      studentType,
      ...(process.env.NODE_ENV !== "production" ? { debugOtp: otp } : {}),
    });
  } catch (error) {
    console.error("sendLoginOtp error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Could not send verification code. Please try again.",
    });
  }
};

export const verifyLoginOtp = async (req, res) => {
  try {
    const { otp, otpToken, chosenRole, name, fcmToken } = req.body;
    if (!otp || !otpToken) {
      return res.status(400).json({ success: false, message: "Verification code and session token are required." });
    }

    let decoded;
    try {
      decoded = jwt.verify(otpToken, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(400).json({
        success: false,
        message: "Verification session has expired or is invalid. Please request a new code.",
      });
    }

    const cleanOtpDigits = String(otp || "").replace(/\D/g, "");
    const inputHash = crypto.createHash("sha256").update(cleanOtpDigits).digest("hex");
    if (!cleanOtpDigits || decoded.otpHash !== inputHash) {
      return res.status(400).json({ success: false, message: "Incorrect verification code. Please check and try again." });
    }

    let phone = (decoded.phone || "").replace(/\D/g, "").slice(-10);
    if (!phone && decoded.userId) {
      const u = await User.findById(decoded.userId);
      if (u && u.phone) phone = u.phone.replace(/\D/g, "").slice(-10);
    }

    // =========================================================================
    // CASE 1: SUPER ADMIN (9310280167)
    // =========================================================================
    if (phone === SUPER_ADMIN_PHONE) {
      let superAdmin = await User.findOne({
        $or: [
          { phone: SUPER_ADMIN_PHONE },
          { email: SUPER_ADMIN_EMAIL || "superadmin@classtech.in" },
        ],
      });

      if (!superAdmin) {
        superAdmin = await User.create({
          name: "Super Admin",
          phone: SUPER_ADMIN_PHONE,
          email: SUPER_ADMIN_EMAIL || "superadmin@classtech.in",
          role: "super_admin",
          isSuperAdmin: true,
          password: crypto.randomBytes(16).toString("hex"),
        });
      } else {
        superAdmin.role = "super_admin";
        superAdmin.isSuperAdmin = true;
        superAdmin.phone = SUPER_ADMIN_PHONE;
        await superAdmin.save().catch(() => {});
      }

      const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);
      const token = generateToken({
        id: superAdmin._id,
        email: superAdmin.email,
        name: superAdmin.name,
        role: "super_admin",
        isSuperAdmin: true,
        phone: SUPER_ADMIN_PHONE,
        sessionId,
      });

      return res.json({
        success: true,
        token,
        role: "super_admin",
        userType: "super_admin",
        user: {
          id: superAdmin._id,
          _id: superAdmin._id,
          name: superAdmin.name,
          email: superAdmin.email,
          phone: SUPER_ADMIN_PHONE,
          role: "super_admin",
          isSuperAdmin: true,
        },
      });
    }

    // =========================================================================
    // CASE 2: EXISTING USER IN USER COLLECTION
    // =========================================================================
    const verifyBanStatus = await checkAccountBanStatus({ phone, email: decoded.email || "" });
    if (verifyBanStatus.isBanned) {
      return res.status(403).json({
        success: false,
        accountBanned: true,
        supportEmail: verifyBanStatus.supportEmail || SUPPORT_EMAIL,
        banReason: verifyBanStatus.banReason || "",
        message: verifyBanStatus.message,
      });
    }

    let user = await User.findOne({
      $or: [
        ...(phone ? [
          { phone },
          { phone: `+91${phone}` },
          { phone: `91${phone}` },
          { email: `teacher_${phone}@classtech.local` },
          { email: `${phone}@direct.classtech.in` },
        ] : []),
        ...(decoded.email ? [{ email: decoded.email.toLowerCase() }] : []),
        ...(decoded.userId ? [{ _id: decoded.userId }] : []),
      ],
    });

    if (!user && phone) {
      try {
        const inst = await Institute.findOne({
          $or: [
            { adminPhone: phone },
            { adminPhone: `+91${phone}` },
            { adminPhone: `91${phone}` },
          ],
        });
        if (inst && inst.adminUser) {
          user = await User.findById(inst.adminUser);
        }
      } catch (_) {}
    }

    if (user) {
      if (fcmToken) {
        try {
          const tokens = Array.isArray(user.fcmTokens) ? user.fcmTokens : [];
          if (!tokens.includes(fcmToken)) {
            tokens.push(fcmToken);
            user.fcmTokens = tokens;
            user.fcmToken = fcmToken;
          }
        } catch (_) {}
      }

      const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);
      user.currentSessionId = sessionId;
      user.lastActiveAt = new Date();
      await user.save().catch(() => {});

      const role = (user.role || "").toLowerCase();

      // Student Account in Users
      if (role === "student") {
        const cleanP = (user.phone || phone || "").replace(/\D/g, "");
        const last10 = cleanP.length >= 10 ? cleanP.slice(-10) : cleanP;
        let studentDoc = await findExistingStudentDoc(last10 || phone, user.email);

        if (!studentDoc) {
          try {
            studentDoc = await Student.create({
              user: null,
              name: user.name || "Self-Study Student",
              phone: last10 || user.phone || phone || cleanP,
              email: (user.email || "").trim(),
              parentName: "Parent",
              parentPhone: last10 || user.phone || phone || cleanP,
              parent_name: "Parent",
              parent_phone: last10 || user.phone || phone || cleanP,
              enrollmentNumber: `STU-D2C-${Date.now().toString().slice(-6)}`,
            });
          } catch (createErr) {
            console.warn("Auto-create Student row in verifyLoginOtp error:", createErr.message);
          }
        }

        const studentType = await resolveEffectiveStudentType(studentDoc, user.student_type || "independent_direct");
        const isDelinked = studentType === "independent_direct";
        const token = generateToken({
          id: user._id,
          studentId: studentDoc?._id || user._id,
          email: user.email || studentDoc?.email,
          phone: user.phone || studentDoc?.phone || phone,
          name: user.name || studentDoc?.name,
          enrollmentNumber: studentDoc?.enrollmentNumber || "",
          role: "student",
          student_type: studentType,
          sessionId,
        });

        // Already registered student — never show first-time student onboarding again
        const needsOnboardingDetails = false;

        return res.json({
          success: true,
          token,
          role: "student",
          userType: "student",
          studentType,
          isDirectStudent: isDelinked,
          isDelinked,
          dashboard_type: isDelinked ? "new" : (studentDoc?.dashboard_type || "new"),
          isNewUser: false,
          needsOnboardingDetails,
          student: isDelinked
            ? sanitizeDelinkedStudentDoc(studentDoc) || { id: user._id, name: user.name, phone, student_type: "independent_direct", isDirectStudent: true, dashboard_type: "new" }
            : (studentDoc || { id: user._id, name: user.name, phone }),
          user: {
            id: user._id,
            _id: user._id,
            name: user.name,
            phone: user.phone || phone,
            email: user.email,
            role: "student",
            student_type: studentType,
            isDirectStudent: isDelinked,
            dashboard_type: isDelinked ? "new" : (studentDoc?.dashboard_type || "new"),
            enrollmentNumber: studentDoc?.enrollmentNumber || "",
          },
        });
      }

      // Educator or Staff
      const institute = await buildInstituteState(user);
      const isStaff = ["receptionist", "staff", "sales_admin", "sales_person", "marketing_admin", "marketing_person", "tech_admin"].includes(role);
      const userType = isStaff ? "staff" : "teacher";

      const token = generateToken({
        id: user._id,
        email: user.email,
        name: user.name,
        role: user.role,
        userType,
        sessionId,
      });

      return res.json({
        success: true,
        token,
        role: user.role,
        userType,
        isTrial: Boolean(user.isTrialRegistration || institute?.isDirectTrial),
        user: {
          id: user._id,
          _id: user._id,
          name: user.name,
          email: user.email,
          phone: user.phone || phone,
          role: user.role,
          isTrialRegistration: Boolean(user.isTrialRegistration || institute?.isDirectTrial),
          institute,
        },
      });
    }

    // =========================================================================
    // CASE 3: EXISTING STUDENT IN STUDENT COLLECTION
    // =========================================================================
    if (phone || decoded.email) {
      const studentDoc = await findExistingStudentDoc(phone, decoded.email);

      if (studentDoc) {
        const studentType = await resolveEffectiveStudentType(studentDoc, "independent_direct");
        const isDelinked = studentType === "independent_direct";
        let studentUser = !isDelinked && studentDoc.user ? await User.findById(studentDoc.user) : null;
        if (!studentUser) {
          studentUser = await User.create({
            name: studentDoc.name,
            phone,
            email: (studentDoc.email || "").trim() || null,
            role: "student",
            student_type: studentType,
            password: crypto.randomBytes(16).toString("hex"),
          }).catch(() => null);
        }

        const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);
        const token = generateToken({
          id: studentUser?._id || studentDoc._id,
          studentId: studentDoc._id,
          email: studentDoc.email,
          phone: studentDoc.phone || phone,
          enrollmentNumber: studentDoc.enrollmentNumber || "",
          name: studentDoc.name,
          role: "student",
          student_type: studentType,
          sessionId,
        });

        // Already registered student — never show first-time student onboarding again
        const needsOnboardingDetails = false;

        return res.json({
          success: true,
          token,
          role: "student",
          userType: "student",
          studentType,
          isDirectStudent: isDelinked,
          isDelinked,
          dashboard_type: isDelinked ? "new" : (studentDoc.dashboard_type || "new"),
          isNewUser: false,
          needsOnboardingDetails,
          student: isDelinked ? sanitizeDelinkedStudentDoc(studentDoc) : studentDoc,
          user: {
            id: studentUser?._id || studentDoc._id,
            _id: studentUser?._id || studentDoc._id,
            name: studentDoc.name,
            phone: studentDoc.phone || phone,
            role: "student",
            student_type: studentType,
            isDirectStudent: isDelinked,
            dashboard_type: isDelinked ? "new" : (studentDoc.dashboard_type || "new"),
          },
        });
      }
    }

    // =========================================================================
    // CASE 4: NEW USER - ACCOUNT DOES NOT EXIST
    // =========================================================================
    if (!chosenRole) {
      return res.json({
        success: true,
        isNewUser: true,
        requiresRoleSelection: true,
        phone,
      });
    }

    if (chosenRole === "teacher") {
      const { user: newEducator, instPayload } = await createTrialEducatorDirect(phone, name);
      const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);
      const token = generateToken({
        id: newEducator._id,
        role: "institute_admin",
        userType: "teacher",
        sessionId,
      });

      return res.json({
        success: true,
        token,
        role: "institute_admin",
        userType: "teacher",
        isTrial: true,
        isNewUser: true,
        message: "Account created! Welcome to your 7-Day Free Trial.",
        user: {
          id: newEducator._id,
          _id: newEducator._id,
          name: newEducator.name,
          phone,
          role: "institute_admin",
          isTrialRegistration: true,
          institute: instPayload,
        },
      });
    }

    if (chosenRole === "student") {
      // Deferred student creation: DO NOT insert a ghost row into `users` or `students`
      // until the student completes the onboarding screen (/student-portal/complete-onboarding).
      const pendingToken = jwt.sign(
        {
          phone,
          email: (decoded.email || "").toLowerCase(),
          name: (name || "").trim(),
          role: "student",
          student_type: "independent_direct",
          onboardingPending: true,
          purpose: "student_onboarding",
        },
        process.env.JWT_SECRET,
        { expiresIn: "7d" }
      );

      return res.json({
        success: true,
        token: pendingToken,
        role: "student",
        userType: "student",
        studentType: "independent_direct",
        isDirectStudent: true,
        isNewUser: true,
        onboardingPending: true,
        needsOnboardingDetails: true,
        message: "Verified! Please complete your profile to get started.",
        user: {
          name: (name || "").trim(),
          phone,
          email: (decoded.email || "").toLowerCase(),
          role: "student",
          student_type: "independent_direct",
          isDirectStudent: true,
        },
      });
    }

    return res.status(400).json({ success: false, message: "Invalid role selected." });
  } catch (error) {
    console.error("verifyLoginOtp error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to complete login. Please try again.",
    });
  }
};

/**
 * Lightweight endpoint called on every app open to check whether the logged-in
 * user/student has been banned or restricted by Super Admin.
 */
// Account status & schema cache refresh trigger (2026-12-07)
export const getAccountStatus = async (req, res) => {
  try {
    const authHeader = req.headers.authorization || "";
    if (!authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, message: "Not authorized" });
    }
    const token = authHeader.substring(7).trim().replace(/^["']+|["']+$|\\"/g, "");
    const decoded = verifyJwtToken(token);
    if (!decoded || typeof decoded !== "object") {
      return res.status(401).json({ success: false, message: "Invalid token" });
    }
    if (decoded.role === "super_admin" || decoded.id === "super-admin") {
      return res.json({ success: true, isBanned: false, supportEmail: SUPPORT_EMAIL });
    }

    const status = await checkAccountBanStatus({
      userId: decoded.id || decoded._id || "",
      studentId: decoded.studentId || "",
      phone: decoded.phone || decoded.parentPhone || "",
      email: decoded.email || "",
    });

    if (status.isBanned) {
      return res.status(403).json({
        success: false,
        isBanned: true,
        accountBanned: true,
        banReason: status.banReason || "",
        supportEmail: status.supportEmail || SUPPORT_EMAIL,
        message: status.message,
      });
    }

    return res.json({
      success: true,
      isBanned: false,
      supportEmail: SUPPORT_EMAIL,
    });
  } catch (err) {
    console.warn("[getAccountStatus] warning:", err.message);
    return res.json({ success: true, isBanned: false, supportEmail: SUPPORT_EMAIL });
  }
};
