import crypto from "crypto";
import { Readable } from "stream";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import Institute from "../models/Institute.js";
import User from "../models/User.js";
import Student from "../models/Student.js";
import { getInitialPassword } from "./studentController.js";
import { sendResetEmail, sendOTPEmail } from "../utils/mailer.js";
import { sendSMSOTP } from "../utils/smsHelper.js";
import redisClient from "../config/redis.js";
import cloudinary from "../utils/cloudinary.js";
import { deleteCache } from "../utils/cache.js";
import { signSessionToken } from "../utils/jwtHelper.js";
import { isSubscriptionExpired } from "../utils/subscription.js";
import { supabase } from "../utils/supabase.js";
import { getOrCreateStudentEntitlement } from "../services/studentEntitlementService.js";

const isStudentArchivedFlag = (s) =>
  Boolean(
    s &&
      (s.isArchived === true ||
        s.is_archived === true ||
        String(s.isArchived).toLowerCase() === "true" ||
        String(s.is_archived).toLowerCase() === "true")
  );

const generateToken = (payload) => signSessionToken(payload, "30d");

const resolveInstituteForUserId = async (
  userId,
  selectFields = "status subscriptionEnd studentPortalEnabled name brandingEnabled logoUrl themeColor"
) => {
  if (!userId) return null;
  let inst = await Institute.findById(userId).select(selectFields);
  if (!inst) {
    inst = await Institute.findOne({ adminUser: userId }).select(selectFields);
  }
  if (!inst) {
    const uDoc = await User.findById(userId).select("institute");
    if (uDoc && uDoc.institute) {
      inst = await Institute.findById(uDoc.institute).select(selectFields);
    }
  }
  return inst;
};

export const studentLogin = async (req, res) => {
  try {
    const { email, password, enrollmentNumber } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const loginIdentifier = email.toLowerCase().trim();
    const cleanPhone = loginIdentifier.replace(/\D/g, "");

    const students = await Student.find({
      $or: [
        { email: loginIdentifier },
        { phone: loginIdentifier },
        { parentPhone: loginIdentifier },
        ...(cleanPhone.length >= 7 ? [{ phone: cleanPhone }, { parentPhone: cleanPhone }] : [])
      ]
    }).populate(
      "batch",
      "name scheduleDays startTime endTime"
    );

    if (!students || students.length === 0) {
      return res.status(401).json({ message: "Invalid email/phone or password" });
    }

    // Verify password against matching records
    let matchedStudents = [];
    for (const student of students) {
      let isMatch = false;
      if (student.password) {
        isMatch = await bcrypt.compare(password, student.password);
      } else {
        // Legacy fallback migration ONLY for per-student initial password (no hardcoded global "123456")
        const legacyPassword = ((name, phone) => {
          const namePart = (name || "").replace(/\s+/g, "").substring(0, 4).toLowerCase();
          const cleanPhone = (phone || "").replace(/\D/g, "");
          const phonePart = cleanPhone.length >= 4 ? cleanPhone.slice(-4) : "";
          return namePart && phonePart ? namePart + phonePart : null;
        })(student.name, student.phone);

        if (legacyPassword && password === legacyPassword) {
          isMatch = true;
          student.password = await bcrypt.hash(password, 10);
          await student.save();
        }
      }

      if (isMatch) {
        matchedStudents.push(student);
      }
    }

    if (matchedStudents.length === 0) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    // Evaluate institute & archive status for matched students.
    // Archived students and students whose institute subscription has expired are ALLOWED to log in
    // and are automatically delinked to the AI Student Dashboard (independent_direct) with no institute info.
    const Batch = (await import("../models/Batch.js")).default;
    const activeInstituteStudents = [];
    let portalDisabledForActive = false;

    for (const st of matchedStudents) {
      if (isStudentArchivedFlag(st)) {
        continue; // Delinked — allowed to login as independent_direct
      }
      const stBatchId = st.batch?._id || st.batch;
      if (stBatchId) {
        const stBatch = await Batch.findById(stBatchId).catch(() => null);
        if (stBatch && stBatch.status === "archived") {
          continue; // Delinked — allowed to login as independent_direct
        }
      }
      const inst = await resolveInstituteForUserId(
        st.user,
        "status subscriptionEnd studentPortalEnabled"
      );
      if (!inst || isSubscriptionExpired(inst)) {
        continue; // Delinked — expired institute or direct student
      }
      if (inst.studentPortalEnabled === false) {
        portalDisabledForActive = true;
        continue;
      }
      activeInstituteStudents.push(st);
    }

    const isDelinkedLogin = activeInstituteStudents.length === 0;
    if (portalDisabledForActive && isDelinkedLogin) {
      // Only block if ALL matched students belonged to an active, non-expired institute with portal disabled
      const hasAnyArchivedOrExpired = matchedStudents.some((s) => isStudentArchivedFlag(s)) || matchedStudents.length > 0;
      if (!hasAnyArchivedOrExpired) {
        return res.status(403).json({
          message: "Student portal is disabled for this institute",
        });
      }
    }

    const candidatesForLogin = isDelinkedLogin ? matchedStudents : activeInstituteStudents;

    // Check if there are multiple unique students (siblings/different kids)
    const uniqueEnrollmentNumbers = [...new Set(candidatesForLogin.map(s => s.enrollmentNumber))];

    if (uniqueEnrollmentNumbers.length > 1 && !enrollmentNumber) {
      const profilesMap = new Map();
      candidatesForLogin.forEach(student => {
        if (!profilesMap.has(student.enrollmentNumber)) {
          profilesMap.set(student.enrollmentNumber, {
            name: student.name,
            enrollmentNumber: student.enrollmentNumber,
            email: student.email,
            phone: student.phone
          });
        }
      });
      return res.json({
        requiresProfileSelection: true,
        profiles: Array.from(profilesMap.values())
      });
    }

    let finalMatchedStudents = candidatesForLogin;
    if (enrollmentNumber) {
      finalMatchedStudents = candidatesForLogin.filter(s => s.enrollmentNumber === enrollmentNumber);
      if (finalMatchedStudents.length === 0) {
        return res.status(401).json({ message: "Invalid profile selected" });
      }
    }

    const matchedStudent = finalMatchedStudents[0];
    const activeInstitute = isDelinkedLogin
      ? null
      : await resolveInstituteForUserId(matchedStudent.user, "name brandingEnabled logoUrl themeColor aiStudentEnabled aiWalletBalance aiCreditsPerRupee");
    const effectiveStudentType = isDelinkedLogin || !activeInstitute ? "independent_direct" : "institute_enrolled";

    const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);

    await Student.updateMany(
      { enrollmentNumber: matchedStudent.enrollmentNumber },
      { currentSessionId: sessionId }
    );

    if (redisClient.isReady) {
      try {
        await redisClient.set(`active_session:student:${matchedStudent.enrollmentNumber}`, sessionId);
      } catch (redisError) {
        console.error("Redis set student active session error:", redisError);
      }
    }

    return res.json({
      token: generateToken({
        id: matchedStudent._id,
        role: "student",
        studentId: matchedStudent._id,
        instituteId: isDelinkedLogin ? null : matchedStudent.user,
        email: matchedStudent.email,
        phone: matchedStudent.phone,
        enrollmentNumber: matchedStudent.enrollmentNumber,
        student_type: effectiveStudentType,
        sessionId,
      }),
      studentType: effectiveStudentType,
      student_type: effectiveStudentType,
      isDirectStudent: isDelinkedLogin || !activeInstitute,
      isDelinked: isDelinkedLogin,
      dashboard_type: isDelinkedLogin ? "new" : (matchedStudent.dashboard_type || "new"),
      student: {
        id: matchedStudent._id,
        name: matchedStudent.name,
        email: matchedStudent.email,
        phone: matchedStudent.phone,
        enrollmentNumber: matchedStudent.enrollmentNumber,
        student_type: effectiveStudentType,
        isDirectStudent: isDelinkedLogin || !activeInstitute,
        dashboard_type: isDelinkedLogin ? "new" : (matchedStudent.dashboard_type || "new"),
        batch: isDelinkedLogin ? null : matchedStudent.batch,
        institute: activeInstitute
          ? {
              id: activeInstitute._id,
              name: activeInstitute.name,
              brandingEnabled: activeInstitute.brandingEnabled !== false,
              logoUrl: (activeInstitute.brandingEnabled !== false) ? (activeInstitute.logoUrl || null) : null,
              themeColor: (activeInstitute.brandingEnabled !== false) ? (activeInstitute.themeColor || "#4C3FBE") : "#4C3FBE",
              aiStudentEnabled: activeInstitute.aiStudentEnabled === true,
              aiWalletBalance: activeInstitute.aiWalletBalance || 0,
              aiCreditsPerRupee: activeInstitute.aiCreditsPerRupee || 10,
              aiWalletCredits: Math.round((activeInstitute.aiWalletBalance || 0) * (activeInstitute.aiCreditsPerRupee || 10)),
            }
          : null,
      },
    });
  } catch (error) {
    return res.status(500).json({ message: "Student login failed" });
  }
};

export const forgotStudentPassword = async (req, res) => {
  try {
    const rawIdentifier = (req.body.identifier || req.body.email || req.body.phone || "").toString().trim();
    if (!rawIdentifier) {
      return res.status(400).json({ message: "Email or Phone Number is required" });
    }

    const isEmail = rawIdentifier.includes("@");
    const cleanPhone = rawIdentifier.replace(/\D/g, "");
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;

    let student = null;
    if (isEmail) {
      student = await Student.findOne({ email: rawIdentifier.toLowerCase() });
    } else if (cleanPhone.length >= 7) {
      student = await Student.findOne({
        $or: [
          { phone: cleanPhone },
          { parentPhone: cleanPhone },
          { phone: last10 },
          { parentPhone: last10 },
          { enrollmentNumber: rawIdentifier },
        ],
      });
    } else {
      student = await Student.findOne({ enrollmentNumber: rawIdentifier });
    }

    if (!student) {
      return res.status(404).json({ message: "Student record not found for the provided email or phone number." });
    }

    // Generate random 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = crypto.createHash("sha256").update(otp).digest("hex");

    const otpToken = jwt.sign(
      { studentId: student._id, phone: student.phone, email: student.email, otpHash, type: "student_otp_reset" },
      process.env.JWT_SECRET,
      { expiresIn: "15m" }
    );

    const recipientPhone = cleanPhone || student.phone?.trim() || student.parentPhone?.trim();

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
        // If SMS failed and student has a real email, attempt fallback to email
        if (student.email && !student.email.endsWith("@classtech.local")) {
          await sendOTPEmail(student.email, student.name, otp);
          return res.json({
            message: `SMS failed (${smsErr.message}). A 6-digit verification OTP code was sent to your email (${student.email}).`,
            otpToken,
            method: "email",
            email: student.email,
          });
        }
        throw smsErr;
      }
    }

    // 2. If user entered an Email address: send OTP via Email
    if (student.email && !student.email.endsWith("@classtech.local")) {
      await sendOTPEmail(student.email, student.name, otp);
      return res.json({
        message: "A 6-digit verification OTP code has been sent to your email address.",
        otpToken,
        method: "email",
        email: student.email,
      });
    }

    // Fallback if email input was provided but student has no real email
    if (recipientPhone) {
      await sendSMSOTP(recipientPhone, otp);
      return res.json({
        message: `A 6-digit verification OTP code has been sent via SMS to ${recipientPhone}.`,
        otpToken,
        method: "phone",
        phone: recipientPhone,
      });
    }

    return res.status(400).json({ message: "No valid email or mobile phone number found for this student account." });
  } catch (error) {
    console.error("Forgot student password error:", error);
    return res.status(500).json({ message: error.message || "Could not send verification OTP. Please try again." });
  }
};

export const resetStudentPassword = async (req, res) => {
  try {
    const { token, otpToken, otp, password } = req.body;

    // Support legacy reset link
    if (token && !otpToken) {
      let decodedLink;
      try {
        decodedLink = jwt.verify(token, process.env.JWT_SECRET);
      } catch (err) {
        return res.status(400).json({ message: "Reset link has expired or is invalid." });
      }
      if (password.length < 6) {
        return res.status(400).json({ message: "Password must be at least 6 characters long." });
      }
      const student = await Student.findById(decodedLink.id);
      if (!student) return res.status(404).json({ message: "Student not found." });
      const hashedPassword = await bcrypt.hash(password, 10);
      await Student.updateMany(
        { _id: student._id },
        { password: hashedPassword }
      );
      return res.json({ message: "Password has been reset successfully. You can now log in." });
    }

    const inputOtp = otp || req.body.otpCode;
    const sessionToken = otpToken || req.body.token;

    if (!sessionToken || !inputOtp || !password) {
      return res.status(400).json({ message: "OTP code, session token, and new password are required." });
    }

    let decoded;
    try {
      decoded = jwt.verify(sessionToken, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(400).json({ message: "Verification session has expired or is invalid." });
    }

    const inputHash = crypto.createHash("sha256").update(String(inputOtp).trim()).digest("hex");
    if (decoded.otpHash !== inputHash) {
      return res.status(400).json({ message: "Incorrect or invalid OTP code." });
    }

    if (password.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters long." });
    }

    const student = await Student.findById(decoded.studentId);
    if (!student) {
      return res.status(404).json({ message: "Student not found." });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    await Student.updateMany(
      { _id: student._id },
      { password: hashedPassword }
    );

    return res.json({ message: "Password has been reset successfully. You can now log in." });
  } catch (error) {
    console.error("Reset student password error:", error);
    return res.status(500).json({ message: "Could not reset password. Please try again." });
  }
};

export const changeStudentPassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: "Current and new password are required." });
    }

    const student = req.student; // Set by protectStudent middleware

    let isMatch = false;
    if (student.password) {
      isMatch = await bcrypt.compare(currentPassword, student.password);
    } else {
      // Backwards compatibility
      const initialPassword = getInitialPassword(student.name, student.phone);
      isMatch = (currentPassword === initialPassword);
    }

    if (!isMatch) {
      return res.status(400).json({ message: "Incorrect current password." });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ message: "New password must be at least 6 characters long." });
    }

    student.password = await bcrypt.hash(newPassword, 10);
    await student.save();

    return res.json({ message: "Password updated successfully." });
  } catch (error) {
    console.error("Change password error:", error);
    return res.status(500).json({ message: "Could not change password." });
  }
};

export const switchProfile = async (req, res) => {
  try {
    const { targetEnrollmentNumber } = req.body;
    if (!targetEnrollmentNumber) {
      return res.status(400).json({ message: "Target enrollment number is required" });
    }

    const currentEmail = req.studentEmail; // from protectStudent
    const currentPhone = req.student?.phone;
    const currentParentPhone = req.student?.parentPhone;

    // Find all student records matching targetEnrollmentNumber
    const siblingRecords = await Student.find({ enrollmentNumber: targetEnrollmentNumber });
    if (!siblingRecords || siblingRecords.length === 0) {
      return res.status(404).json({ message: "Profile not found" });
    }

    const firstSibling = siblingRecords[0];

    const phoneMatches = (p1, p2) => {
      if (!p1 || !p2) return false;
      if (p1.trim() === p2.trim()) return true;
      const c1 = p1.replace(/\D/g, "");
      const c2 = p2.replace(/\D/g, "");
      if (c1.length >= 7 && c2.length >= 7) {
        return c1.slice(-10) === c2.slice(-10);
      }
      return false;
    };

    const sharesContact =
      (currentEmail && currentEmail.trim() !== "" && firstSibling.email && firstSibling.email.toLowerCase().trim() === currentEmail.toLowerCase().trim()) ||
      phoneMatches(currentPhone, firstSibling.phone) ||
      phoneMatches(currentPhone, firstSibling.parentPhone) ||
      phoneMatches(currentParentPhone, firstSibling.phone) ||
      phoneMatches(currentParentPhone, firstSibling.parentPhone);

    if (!sharesContact) {
      return res.status(403).json({ message: "Access denied. You can only switch to sibling profiles sharing your contact info." });
    }

    // Verify subscription status of target profile's institution
    const inst = await resolveInstituteForUserId(firstSibling.user, "status subscriptionEnd name");
    if (inst) {
      const isExpired =
        inst.status !== "active" ||
        (inst.subscriptionEnd && new Date(inst.subscriptionEnd).getTime() < Date.now());
      if (isExpired) {
        return res.status(403).json({ message: "The target profile's institute subscription has expired." });
      }
    }

    // Issue new session ID and token
    const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);
    await Student.updateMany(
      { enrollmentNumber: firstSibling.enrollmentNumber },
      { currentSessionId: sessionId }
    );

    if (redisClient.isReady) {
      try {
        await redisClient.set(`active_session:student:${firstSibling.enrollmentNumber}`, sessionId);
      } catch (redisError) {
        console.error("Redis set student active session error:", redisError);
      }
    }

    return res.json({
      token: generateToken({
        id: firstSibling._id,
        role: "student",
        studentId: firstSibling._id,
        instituteId: firstSibling.user,
        email: firstSibling.email,
        phone: firstSibling.phone,
        parentPhone: firstSibling.parentPhone,
        enrollmentNumber: firstSibling.enrollmentNumber,
        sessionId,
      }),
      student: {
        id: firstSibling._id,
        name: firstSibling.name,
        email: firstSibling.email,
        phone: firstSibling.phone,
        parentPhone: firstSibling.parentPhone,
        role: "student",
        enrollmentNumber: firstSibling.enrollmentNumber,
      }
    });
  } catch (error) {
    return res.status(500).json({ message: "Could not switch profile", error: error.message });
  }
};

export const completeStudentOnboarding = async (req, res) => {
  try {
    const authHeader = String(req.headers.authorization || "");
    const rawToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!rawToken) {
      return res.status(401).json({ success: false, message: "Missing authentication token." });
    }

    let decoded;
    try {
      decoded = jwt.verify(rawToken, process.env.JWT_SECRET);
    } catch (_) {
      return res.status(401).json({ success: false, message: "Session expired. Please log in again." });
    }

    if (String(decoded?.role || "").toLowerCase() !== "student") {
      return res.status(403).json({ success: false, message: "Student session required." });
    }

    const {
      name,
      avatar,
      goal,
      targetGoal,
      targetExam,
      gender,
      dob,
      learningPreferences,
      dailyStudyGoal,
      customFields,
    } = req.body || {};

    const cleanName = String(name || "").trim();
    const cleanGoal = String(goal || targetGoal || targetExam || "").trim();
    if (cleanName.length < 2) {
      return res.status(400).json({ success: false, message: "Please enter your full name." });
    }
    if (!cleanGoal) {
      return res.status(400).json({ success: false, message: "Please select your target goal." });
    }

    const rawPhone = String(decoded.phone || req.body?.phone || "").replace(/\D/g, "");
    const last10 = rawPhone.length >= 10 ? rawPhone.slice(-10) : rawPhone;
    const cleanEmail = String(decoded.email || req.body?.email || "").trim().toLowerCase();

    if (!last10 && !cleanEmail && !decoded.studentId && !decoded.id) {
      return res.status(400).json({ success: false, message: "Unable to identify student account." });
    }

    // 1. Find or create User row
    let user = null;
    if (decoded.id && !decoded.onboardingPending) {
      user = await User.findById(decoded.id).catch(() => null);
    }
    if (!user && (last10 || cleanEmail)) {
      const orClauses = [];
      if (last10) {
        orClauses.push({ phone: last10 }, { phone: `+91${last10}` }, { phone: `91${last10}` });
      }
      if (cleanEmail) {
        orClauses.push({ email: cleanEmail });
      }
      user = await User.findOne({ $or: orClauses }).catch(() => null);
    }

    if (!user) {
      user = await User.create({
        name: cleanName,
        email: cleanEmail || null,
        phone: last10 || "",
        role: "student",
        student_type: "independent_direct",
        password: crypto.randomBytes(16).toString("hex"),
      });
    } else {
      user.name = cleanName;
      if (!user.student_type) user.student_type = "independent_direct";
      await user.save().catch(() => {});
    }

    // 2. Find or create Student row (NOW that onboarding is completed!)
    let student = null;
    if (decoded.studentId && !decoded.onboardingPending) {
      student = await Student.findById(decoded.studentId).skipRecords().catch(() => null);
    }
    if (!student && (last10 || cleanEmail)) {
      const sOr = [];
      if (last10) {
        sOr.push({ phone: last10 }, { parentPhone: last10 }, { phone: `+91${last10}` }, { parentPhone: `+91${last10}` });
      }
      if (cleanEmail) {
        sOr.push({ email: cleanEmail });
      }
      student = await Student.findOne({ $or: sOr }).skipRecords().catch(() => null);
    }

    const nowIso = new Date().toISOString();
    const mergedCustomFields = {
      ...(student?.customFields && typeof student.customFields === "object" ? student.customFields : {}),
      ...(customFields && typeof customFields === "object" ? customFields : {}),
      ...(avatar ? { avatar: String(avatar).trim() } : {}),
      goal: cleanGoal,
      targetGoal: cleanGoal,
      targetExam: cleanGoal,
      ...(gender ? { gender: String(gender).trim() } : {}),
      ...(dob ? { dob: String(dob).trim() } : {}),
      ...(Array.isArray(learningPreferences) ? { learningPreferences } : {}),
      ...(dailyStudyGoal ? { dailyStudyGoal: String(dailyStudyGoal).trim() } : {}),
      onboardingCompleted: true,
      onboardingCompletedAt: nowIso,
    };

    if (!student) {
      student = await Student.create({
        user: null,
        name: cleanName,
        phone: last10 || user.phone || "",
        email: cleanEmail || (user.email || "").trim(),
        parentName: "Parent",
        parentPhone: last10 || user.phone || "",
        parent_name: "Parent",
        parent_phone: last10 || user.phone || "",
        enrollmentNumber: `STU-D2C-${Date.now().toString().slice(-6)}`,
        goal: cleanGoal,
        targetGoal: cleanGoal,
        target_goal: cleanGoal,
        targetExam: cleanGoal,
        ...(avatar ? { avatar: String(avatar).trim() } : {}),
        ...(gender ? { gender: String(gender).trim() } : {}),
        ...(dob ? { dob: String(dob).trim() } : {}),
        customFields: mergedCustomFields,
      });
    } else {
      student.name = cleanName;
      student.goal = cleanGoal;
      student.targetGoal = cleanGoal;
      student.target_goal = cleanGoal;
      student.targetExam = cleanGoal;
      if (avatar) student.avatar = String(avatar).trim();
      if (gender) student.gender = String(gender).trim();
      if (dob) student.dob = String(dob).trim();
      student.customFields = mergedCustomFields;
      await student.save().catch(() => {});
    }

    const studentId = String(student._id || student.id);
    // Sync canonical Supabase columns directly so Admin & Portal see exact goal + onboardingCompleted immediately
    try {
      await supabase
        .from("students")
        .update({
          name: cleanName,
          goal: cleanGoal,
          target_goal: cleanGoal,
          target_exam: cleanGoal,
          custom_fields: mergedCustomFields,
          last_active_at: nowIso,
        })
        .eq("id", studentId);
    } catch (_) {}

    // Initialize student entitlement
    await getOrCreateStudentEntitlement(studentId, "independent_direct", [String(user._id)]).catch(() => {});

    const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);
    user.currentSessionId = sessionId;
    user.lastActiveAt = new Date();
    await user.save().catch(() => {});

    const fullToken = generateToken({
      id: user._id,
      studentId,
      name: cleanName,
      email: cleanEmail || user.email || student.email || "",
      phone: last10 || user.phone || student.phone || "",
      enrollmentNumber: student.enrollmentNumber || "",
      role: "student",
      student_type: "independent_direct",
      sessionId,
    });

    return res.json({
      success: true,
      message: "Onboarding completed successfully!",
      token: fullToken,
      role: "student",
      userType: "student",
      studentType: "independent_direct",
      isDirectStudent: true,
      student: {
        id: studentId,
        _id: studentId,
        name: cleanName,
        phone: last10 || student.phone || "",
        email: cleanEmail || student.email || "",
        goal: cleanGoal,
        targetGoal: cleanGoal,
        targetExam: cleanGoal,
        enrollmentNumber: student.enrollmentNumber || "",
        customFields: mergedCustomFields,
      },
      user: {
        id: String(user._id),
        _id: String(user._id),
        name: cleanName,
        phone: last10 || user.phone || "",
        email: cleanEmail || user.email || "",
        role: "student",
        student_type: "independent_direct",
        enrollmentNumber: student.enrollmentNumber || "",
      },
    });
  } catch (error) {
    console.error("completeStudentOnboarding error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Could not complete onboarding. Please try again.",
    });
  }
};

export const updateStudentProfile = async (req, res) => {
  try {
    const student = req.student;
    if (!student) {
      return res.status(401).json({ message: "Student not found" });
    }

    const {
      name,
      email,
      parentName,
      parentPhone,
      address,
      profilePicture,
      avatar,
      customFields,
      targetExam,
      gender,
      dob,
      goal,
      targetGoal,
    } = req.body;

    if (name !== undefined && String(name).trim() !== "") {
      student.name = String(name).trim();
      try {
        await User.updateMany(
          { $or: [{ phone: student.phone }, { email: student.email }] },
          { name: student.name }
        );
      } catch (_) {}
    }

    const effectiveGoal = goal || targetGoal;
    let cleanGoalToSync = null;
    if (effectiveGoal !== undefined && String(effectiveGoal).trim() !== "") {
      const cleanGoal = String(effectiveGoal).trim();
      cleanGoalToSync = cleanGoal;
      student.goal = cleanGoal;
      student.targetGoal = cleanGoal;
      student.target_goal = cleanGoal;
      student.targetExam = cleanGoal;
      student.customFields = {
        ...(student.customFields || {}),
        goal: cleanGoal,
        targetGoal: cleanGoal,
        targetExam: cleanGoal,
      };
    }

    if (targetExam !== undefined && String(targetExam).trim() !== "") {
      student.targetExam = String(targetExam).trim();
      student.customFields = { ...(student.customFields || {}), targetExam: student.targetExam };
    }

    if (gender !== undefined && String(gender).trim() !== "") {
      student.gender = String(gender).trim();
      student.customFields = { ...(student.customFields || {}), gender: student.gender };
    }

    if (dob !== undefined && String(dob).trim() !== "") {
      student.dob = String(dob).trim();
      student.customFields = { ...(student.customFields || {}), dob: student.dob };
    }

    if (email !== undefined) student.email = email.toLowerCase().trim();
    if (parentName !== undefined) student.parentName = parentName.trim();
    if (parentPhone !== undefined) student.parentPhone = parentPhone.trim();
    if (address !== undefined) student.address = address.trim();
    if (profilePicture !== undefined) student.profilePicture = profilePicture;
    if (avatar !== undefined && String(avatar).trim() !== "") {
      const cleanAvatar = String(avatar).trim();
      student.avatar = cleanAvatar;
      student.customFields = {
        ...(student.customFields || {}),
        avatar: cleanAvatar,
      };
    }
    if (customFields !== undefined && typeof customFields === "object") {
      student.customFields = { ...(student.customFields || {}), ...customFields };
    }

    await student.save();

    if (cleanGoalToSync) {
      try {
        const { supabase } = await import("../utils/supabase.js");
        const sId = String(student._id || student.id || "");
        if (supabase && sId) {
          await supabase
            .from("students")
            .update({
              goal: cleanGoalToSync,
              target_goal: cleanGoalToSync,
              target_exam: cleanGoalToSync,
            })
            .eq("id", sId);
        }
      } catch (_) {}
    }

    if (student.enrollmentNumber) {
      await deleteCache(`student:dashboard:${student.enrollmentNumber}`);
    }

    return res.json({
      message: "Profile updated successfully",
      student: {
        id: student._id,
        name: student.name,
        email: student.email,
        phone: student.phone,
        parentName: student.parentName,
        parentPhone: student.parentPhone,
        address: student.address,
        profilePicture: student.profilePicture,
        avatar: student.avatar || student.customFields?.avatar || "",
        targetExam: student.targetExam || student.customFields?.targetExam,
        gender: student.gender || student.customFields?.gender,
        dob: student.dob || student.customFields?.dob,
        goal: student.goal || student.customFields?.goal || student.targetExam || 'NEET',
        target_goal: student.target_goal || student.goal || student.customFields?.goal || 'NEET',
        customFields: student.customFields,
      },
    });
  } catch (error) {
    console.error("updateStudentProfile error:", error);
    return res.status(500).json({ message: "Could not update profile", error: error.message });
  }
};

export const uploadStudentProfilePicture = async (req, res) => {
  try {
    const student = req.student;
    if (!student) {
      return res.status(401).json({ message: "Student not found" });
    }

    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ message: "Image file is required" });
    }

    const result = await new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: "classtech/student_avatars",
          resource_type: "image",
          transformation: [{ width: 400, height: 400, crop: "fill", gravity: "face" }],
        },
        (error, result) => {
          if (error) reject(error);
          else resolve(result);
        }
      );
      Readable.from(req.file.buffer).pipe(uploadStream);
    });

    const imageUrl = result.secure_url || result.url;
    student.profilePicture = imageUrl;
    await student.save();

    if (student.enrollmentNumber) {
      try {
        const matchingStudents = await Student.find({ enrollmentNumber: student.enrollmentNumber });
        for (const st of matchingStudents) {
          st.profilePicture = imageUrl;
          await st.save();
        }
      } catch (e) {}
      await deleteCache(`student:dashboard:${student.enrollmentNumber}`);
    }

    return res.json({
      message: "Profile picture uploaded successfully",
      profilePicture: imageUrl,
      url: imageUrl,
    });
  } catch (error) {
    console.error("uploadStudentProfilePicture error:", error);
    return res.status(500).json({ message: "Could not upload profile picture", error: error.message });
  }
};
