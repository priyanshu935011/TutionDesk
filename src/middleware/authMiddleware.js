import jwt from "jsonwebtoken";
import mongoose from "../utils/idValidator.js";
import Institute from "../models/Institute.js";
import User from "../models/User.js";
import Student from "../models/Student.js";
import UptimeEvent from "../models/UptimeEvent.js";
import { updateConcurrentPeak, recordActiveSession } from "../utils/activityTracker.js";
import { verifyJwtToken } from "../utils/jwtHelper.js";
import redisClient from "../config/redis.js";
import { checkAccountBanStatus, SUPPORT_EMAIL } from "../services/banService.js";

// Lightweight in-memory throttle/cache to drastically cut Supabase PostgREST log ingestion
const _lastActiveWriteMap = new Map(); // userId -> lastWriteMs
const LAST_ACTIVE_THROTTLE_MS = 5 * 60 * 1000; // Write lastActiveAt at most once per 5 mins per user
const _banStatusCache = new Map(); // key -> { status, expiresAt }
const BAN_CACHE_TTL_MS = 60 * 1000; // Cache ban check for 60s
const _authUserCache = new Map(); // key -> { user, expiresAt }
const _authInstituteCache = new Map(); // key -> { institute, expiresAt }
const AUTH_CACHE_TTL_MS = 45 * 1000; // Cache auth user & institute lookup for 45s

const getCachedBanStatus = async (params) => {
  const key = `${params.userId || ""}|${params.studentId || ""}|${params.phone || ""}|${params.email || ""}`;
  const now = Date.now();
  const cached = _banStatusCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.status;
  }
  const status = await checkAccountBanStatus(params);
  if (_banStatusCache.size > 1000) _banStatusCache.clear();
  _banStatusCache.set(key, { status, expiresAt: now + BAN_CACHE_TTL_MS });
  return status;
};

const protect = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Not authorized" });
  }

  try {
    let token = authHeader.substring(7).trim().replace(/^["']+|["']+$|\\"/g, "");

    if (!token || token === "null" || token === "undefined") {
      return res.status(401).json({ message: "Not authorized" });
    }

    const decoded = verifyJwtToken(token);

    if (!decoded || typeof decoded !== "object") {
      return res.status(401).json({ message: "Invalid token" });
    }

    if (decoded.role === "super_admin" || decoded.id === "super-admin") {
      req.user = {
        _id: null,
        email: decoded.email,
        role: "super_admin",
        isSuperAdmin: true,
        superAdminEmail: decoded.email,
        institute: null,
      };
      return next();
    }

    // Enforce Ban / Restriction across all protected routes immediately (60s cached)
    const banStatus = await getCachedBanStatus({
      userId: decoded.id || decoded._id || "",
      studentId: decoded.studentId || "",
      phone: decoded.phone || decoded.parentPhone || "",
      email: decoded.email || "",
    });
    if (banStatus.isBanned) {
      return res.status(403).json({
        success: false,
        accountBanned: true,
        isBanned: true,
        supportEmail: banStatus.supportEmail || SUPPORT_EMAIL,
        banReason: banStatus.banReason || "",
        message: banStatus.message,
      });
    }

    let user = null;
    const userId = decoded.id || decoded._id || decoded.userId || decoded.sub;
    const isStudentToken = decoded.role === "student" || Boolean(decoded.studentId);
    const requestedStudentId = isStudentToken
      ? (req.headers["x-student-id"] || req.query?.studentId || req.body?.studentId || "")
      : "";
    const authUserCacheKey = `${isStudentToken ? "s" : "u"}|${userId || ""}|${String(decoded.email || "").toLowerCase().trim()}|${requestedStudentId}`;
    const cachedUserEntry = _authUserCache.get(authUserCacheKey);
    if (cachedUserEntry && cachedUserEntry.expiresAt > Date.now()) {
      user = cachedUserEntry.user;
    }

    if (!user && isStudentToken) {
      try {
        if (requestedStudentId) {
          const targetStudent = await Student.findById(requestedStudentId).skipRecords().catch(() => null);
          if (targetStudent) {
            const decEmail = String(decoded.email || "").toLowerCase().trim();
            const tEmail = String(targetStudent.email || "").toLowerCase().trim();
            const decPhone = String(decoded.phone || decoded.parentPhone || "").replace(/\D/g, "").slice(-10);
            const tPhone = String(targetStudent.phone || "").replace(/\D/g, "").slice(-10);
            const tParentPhone = String(targetStudent.parentPhone || "").replace(/\D/g, "").slice(-10);
            const sameIdentity =
              String(targetStudent._id || targetStudent.id) === String(userId) ||
              (decoded.enrollmentNumber && String(targetStudent.enrollmentNumber) === String(decoded.enrollmentNumber)) ||
              (decEmail && tEmail && decEmail === tEmail) ||
              (decPhone && decPhone.length >= 7 && (tPhone === decPhone || tParentPhone === decPhone));

            if (sameIdentity) {
              user = {
                _id: targetStudent._id,
                id: targetStudent._id,
                name: targetStudent.name,
                email: targetStudent.email,
                role: "student",
                institute: targetStudent.user || targetStudent.institute,
              };
            }
          }
        }

        if (!user) {
          const studentQuery = [];
          if (userId && mongoose.Types.ObjectId.isValid(userId)) {
            studentQuery.push({ _id: userId });
          }
          if (decoded.email) {
            studentQuery.push({ email: decoded.email.toLowerCase().trim() });
          }
          if (decoded.enrollmentNumber) {
            studentQuery.push({ enrollmentNumber: String(decoded.enrollmentNumber).trim() });
          }
          if (studentQuery.length > 0) {
            const student = await Student.findOne({ $or: studentQuery }).skipRecords();
            if (student) {
              user = {
                _id: student._id,
                id: student._id,
                name: student.name,
                email: student.email,
                role: "student",
                institute: student.user || student.institute,
              };
            }
          }
        }
      } catch (_) {}

      if (!user) {
        user = {
          _id: userId || "00000000-0000-0000-0000-000000000000",
          id: userId || "00000000-0000-0000-0000-000000000000",
          email: decoded?.email || "",
          role: "student",
          institute: decoded?.institute || decoded?.instituteId || null,
        };
      }
    } else if (!user) {
      if (userId && mongoose.Types.ObjectId.isValid(userId)) {
        try {
          user = await User.findById(userId).select("-password");
        } catch (_) {}
      }

      if (!user && decoded.email) {
        try {
          user = await User.findOne({ email: decoded.email.toLowerCase().trim() }).select("-password");
        } catch (_) {}
      }

      if (!user && userId) {
        try {
          user = await User.findOne({ $or: [{ _id: userId }, { id: userId }] }).select("-password");
        } catch (_) {}
      }

      if (!user) {
        try {
          const studentQuery = [];
          if (userId && mongoose.Types.ObjectId.isValid(userId)) {
            studentQuery.push({ _id: userId });
          }
          if (decoded.email) {
            studentQuery.push({ email: decoded.email.toLowerCase().trim() });
          }
          if (studentQuery.length > 0) {
            const student = await Student.findOne({ $or: studentQuery }).skipRecords();
            if (student) {
              user = {
                _id: student._id,
                id: student._id,
                name: student.name,
                email: student.email,
                role: "student",
                institute: student.user || student.institute,
              };
            }
          }
        } catch (_) {}
      }
    }

    if (user && !cachedUserEntry) {
      if (_authUserCache.size > 1000) _authUserCache.clear();
      _authUserCache.set(authUserCacheKey, { user, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
    }

    // Fail closed if user no longer exists in DB (except verified super_admin JWTs)
    if (!user) {
      const isVerifiedSuperJwt =
        Boolean(decoded?.isSuperAdmin) ||
        decoded?.role === "super_admin" ||
        decoded?.role === "tech_admin";
      if (!isVerifiedSuperJwt) {
        return res.status(401).json({ message: "Account no longer exists or session invalid." });
      }
      user = {
        _id: userId || "00000000-0000-0000-0000-000000000000",
        id: userId || "00000000-0000-0000-0000-000000000000",
        email: decoded?.email || "",
        role: decoded?.role || "super_admin",
        isSuperAdmin: true,
        institute: decoded?.institute || decoded?.instituteId || null,
      };
    }

    req.user = user;
    if (decoded?.staffRole && !req.user.staffRole) {
      req.user.staffRole = decoded.staffRole;
    }
    if (decoded?.isSuperAdmin) {
      req.user.isSuperAdmin = true;
      req.user.superAdminEmail = decoded.superAdminEmail;
    }

    const skipSubscriptionCheck =
      isStudentToken ||
      req.user.isSuperAdmin ||
      decoded?.isSuperAdmin ||
      req.user.role === "super_admin" ||
      req.user.role === "tech_admin" ||
      req.user.role === "sales_admin" ||
      req.user.role === "sales_person" ||
      req.user.role === "marketing_admin" ||
      req.user.role === "marketing_person" ||
      req.user.role === "student" ||
      req.user.role === "student_parent";

    if (req.user && !skipSubscriptionCheck && (req.user.institute || req.user._id)) {
      const isPaymentRoute = req.originalUrl && (req.originalUrl.includes("/payments") || req.originalUrl.includes("/payment"));
      const branchHeader = req.headers["x-branch-id"] || req.headers["x-institute-id"] || decoded?.activeInstituteId;
      const rawInst = branchHeader || req.user.institute;
      const instIdStr = (rawInst && typeof rawInst === "object")
        ? String(rawInst._id || rawInst.id || "").trim()
        : String(rawInst || "").trim();

      try {
        const instCacheKey = `${instIdStr}|${req.user._id || ""}|${req.user.phone || ""}`;
        const cachedInstEntry = _authInstituteCache.get(instCacheKey);
        let institute = (cachedInstEntry && cachedInstEntry.expiresAt > Date.now())
          ? cachedInstEntry.institute
          : null;

        if (!cachedInstEntry || cachedInstEntry.expiresAt <= Date.now()) {
          if (instIdStr && instIdStr.length >= 8 && instIdStr !== "[object Object]") {
            institute = await Institute.findById(instIdStr);
            if (!institute) {
              institute = await Institute.findOne({ adminUser: instIdStr });
            }
          }
          if (!institute && req.user._id && String(req.user._id) !== "[object Object]") {
            institute = await Institute.findOne({ adminUser: req.user._id });
          }
          if (!institute && req.user.phone) {
            const cleanPhone = String(req.user.phone).replace(/\D/g, "").slice(-10);
            institute = await Institute.findOne({ adminPhone: cleanPhone });
            if (institute && !req.user.institute) {
              req.user.institute = institute._id;
            }
          }
          if (institute) {
            if (_authInstituteCache.size > 500) _authInstituteCache.clear();
            _authInstituteCache.set(instCacheKey, { institute, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
          }
        } else if (institute && !req.user.institute) {
          req.user.institute = institute._id;
        }

        // Check DirectRegistration table for trial accounts if not found in Institute table
        if (!institute) {
          try {
            const DirectRegistration = (await import("../models/DirectRegistration.js")).default;
            let reg = null;
            if (instIdStr && instIdStr.length >= 8 && instIdStr !== "[object Object]") {
              reg = await DirectRegistration.findById(instIdStr);
            }
            if (!reg && req.user.phone) {
              const cleanPhone = String(req.user.phone).replace(/\D/g, "").slice(-10);
              reg = await DirectRegistration.findOne({ phone: cleanPhone });
            }
            if (reg) {
              const isExpired =
                reg.status === "expired" ||
                (reg.trialEndsAt && new Date(reg.trialEndsAt).getTime() < Date.now());

              if (isExpired && !isPaymentRoute && !skipSubscriptionCheck) {
                return res.status(403).json({
                  message: "Your 7-day free trial has expired. Please contact support or upgrade to continue.",
                  trialExpired: true,
                  subscriptionExpired: true,
                });
              }

              req.user.isDirectTrial = true;
              req.user.institute = {
                id: String(reg._id || reg.id),
                _id: String(reg._id || reg.id),
                name: reg.instituteName || "My Academy",
                subscriptionPlan: "7-day-trial",
                trialDays: 7,
                subscriptionStart: reg.createdAt,
                subscriptionEnd: reg.trialEndsAt,
                status: reg.status || "trial_active",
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
                walletBalance: Number(reg.wpBalance || 0),
                aiBalance: Number(reg.aiBalance || 0),
                maxVideoStorageGb: Number(reg.maxVideoStorageGb || 5),
                isDirectTrial: true,
              };
            }
          } catch (_) {}
        }

        if (institute) {
          const isExpired =
            institute.status !== "active" ||
            (institute.subscriptionEnd && new Date(institute.subscriptionEnd).getTime() < Date.now());

          if (isExpired && !isPaymentRoute && !skipSubscriptionCheck) {
            return res.status(403).json({
              message:
                "Your subscription has expired. Please renew to access the institute features.",
              subscriptionExpired: true,
            });
          }

          // Preserve full institute details (including whatsappSettings and allowedFeatures)
          req.user.institute = typeof rawInst === "object"
            ? Object.assign({}, rawInst, institute._doc || institute)
            : institute;
        }
      } catch (_) {}
    }

    // SECURITY: Never trust client-supplied headers (x-is-super-admin / x-super-admin-email /
    // x-impersonated-by-admin) for privilege escalation. Derive super-admin status strictly
    // from verified JWT claims or DB user record.
    const isSuperAdminAccess =
      Boolean(req.user?.isSuperAdmin) ||
      Boolean(decoded?.isSuperAdmin) ||
      req.user?.role === "super_admin" ||
      decoded?.role === "super_admin" ||
      req.user?.role === "tech_admin" ||
      decoded?.role === "tech_admin" ||
      Boolean(req.user?.superAdminEmail) ||
      Boolean(decoded?.superAdminEmail) ||
      (req.user?.email && process.env.SUPER_ADMIN_EMAIL && req.user.email.toLowerCase() === process.env.SUPER_ADMIN_EMAIL.toLowerCase());

    if (isSuperAdminAccess && req.user) {
      req.user.isSuperAdmin = true;
    }

    next();
    
    // Do NOT count or log activity if dashboard is accessed via super admin ID or demo account
    const isDemoUser = Boolean(req.user?.isDemoAccount || req.user?.is_demo_account);
    if (!isSuperAdminAccess && !isDemoUser && req.user && req.user._id) {
      const uidStr = String(req.user._id);
      const userRole = String(req.user.role || "teacher").toLowerCase();
      const nowMs = Date.now();

      recordActiveSession(uidStr, userRole);

      const lastWritten = _lastActiveWriteMap.get(uidStr) || 0;
      if (nowMs - lastWritten >= LAST_ACTIVE_THROTTLE_MS) {
        if (_lastActiveWriteMap.size > 2000) _lastActiveWriteMap.clear();
        _lastActiveWriteMap.set(uidStr, nowMs);
        if (userRole === "student") {
          Student.updateOne({ _id: req.user._id }, { lastActiveAt: new Date() }).catch(() => {});
        } else {
          User.updateOne({ _id: req.user._id }, { lastActiveAt: new Date() }).catch(() => {});
        }
      }
      if (redisClient && redisClient.isReady) {
        redisClient.set(`active:user:${userRole}:${req.user._id}`, userRole, { EX: 300 }).catch(() => {});
      }
      updateConcurrentPeak().catch(() => {});
    }
  } catch (error) {
    console.error("Auth middleware verification error:", error.message);
    if (error.name === "TokenExpiredError") {
      return res.status(401).json({ message: "Session expired. Please log in again.", tokenExpired: true });
    }
    return res.status(401).json({ message: "Invalid token" });
  }
};

export const optionalAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    req.user = null;
    return next();
  }

  try {
    let token = authHeader.substring(7).trim().replace(/^["']+|["']+$|\\"/g, "");
    if (!token || token === "null" || token === "undefined") {
      req.user = null;
      return next();
    }

    const decoded = verifyJwtToken(token);
    if (!decoded || typeof decoded !== "object") {
      req.user = null;
      return next();
    }

    if (decoded.role === "super_admin" || decoded.id === "super-admin") {
      req.user = {
        _id: null,
        email: decoded.email,
        role: "super_admin",
        isSuperAdmin: true,
        superAdminEmail: decoded.email,
        institute: null,
      };
      return next();
    }

    // Enforce Ban / Restriction across all protected routes immediately (60s cached)
    const banStatus = await getCachedBanStatus({
      userId: decoded.id || decoded._id || "",
      studentId: decoded.studentId || "",
      phone: decoded.phone || decoded.parentPhone || "",
      email: decoded.email || "",
    });
    if (banStatus.isBanned) {
      return res.status(403).json({
        success: false,
        accountBanned: true,
        isBanned: true,
        supportEmail: banStatus.supportEmail || SUPPORT_EMAIL,
        banReason: banStatus.banReason || "",
        message: banStatus.message,
      });
    }

    const userId = decoded.id || decoded._id || decoded.userId || decoded.sub || decoded.studentId;
    const tokenStudentId = decoded.studentId || (decoded.role === "student" ? (decoded.id || decoded._id || userId) : null);
    let user = null;
    if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      user = await User.findById(userId).select("-password").lean().catch(() => null);
    }
    if (!user && decoded.email) {
      user = await User.findOne({ email: decoded.email.toLowerCase().trim() }).select("-password").lean().catch(() => null);
    }
    if (!user && (decoded.role === "student" || decoded.studentId)) {
      const sId = tokenStudentId || userId;
      user = {
        _id: sId,
        id: sId,
        studentId: sId,
        role: "student",
        ...decoded,
      };
    }
    if (tokenStudentId) {
      req.studentId = String(tokenStudentId);
      if (user && !user.studentId) {
        user.studentId = String(tokenStudentId);
      }
    }

    req.user = user || null;
    return next();
  } catch (_) {
    req.user = null;
    return next();
  }
};

export default protect;

let uptimeHandlersRegistered = false;

const getLatestOpenDowntime = async () =>
  UptimeEvent.findOne({ status: "down", endedAt: null }).sort({ startedAt: -1 });

const closeOpenDowntime = async () => {
  const openDownEvent = await getLatestOpenDowntime();

  if (openDownEvent) {
    openDownEvent.endedAt = new Date();
    await openDownEvent.save();
  }
};

const registerCrashHandlers = () => {
  if (uptimeHandlersRegistered) {
    return;
  }

  uptimeHandlersRegistered = true;

  const captureCrash = async (reason) => {
    try {
      await UptimeEvent.create({
        status: "down",
        reason,
        startedAt: new Date(),
        endedAt: null,
      });
    } catch (error) {
      // best-effort uptime tracking
    } finally {
      process.exit(1);
    }
  };

  process.on("uncaughtException", (error) => {
    captureCrash(error?.message || "Uncaught exception");
  });

  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason || "Unhandled rejection");
    console.error("[Server] Unhandled promise rejection (non-fatal):", message);
  });
};

export const initializeUptimeTracking = async () => {
  try {
    await closeOpenDowntime();

    await UptimeEvent.create({
      status: "up",
      reason: "Server started",
      startedAt: new Date(),
      endedAt: null,
    });

    registerCrashHandlers();
  } catch (error) {
    // best-effort uptime tracking
  }
};
