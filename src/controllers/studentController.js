import mongoose from "../utils/idValidator.js";
import Student from "../models/Student.js";
import Batch from "../models/Batch.js";
import { calculatePendingAmount } from "../utils/feeHelper.js";
import { callGeminiApi, extractJsonFromText } from "../services/aiService.js";
import Institute from "../models/Institute.js";
import Note from "../models/Note.js";
import TestResult from "../models/TestResult.js";
import User from "../models/User.js";
import SystemSetting from "../models/SystemSetting.js";
import Notice from "../models/Notice.js";
import VideoLecture from "../models/VideoLecture.js";
import VideoRelease from "../models/VideoRelease.js";
import VideoReleaseStudent from "../models/VideoReleaseStudent.js";
import TestSeriesAttempt from "../models/TestSeriesAttempt.js";
import StudentStreak from "../models/StudentStreak.js";
import StudentPass from "../models/StudentPass.js";
import Order from "../models/Order.js";
import {
  getStudentPassAccessState,
  isNotePassLocked,
  normalizeStudentIds,
} from "../services/passAccessService.js";
import { supabase, readFallbackData, toValidUUID } from "../utils/supabaseModel.js";
import { isTeacherOfBatch, getTeacherAssignedBatchIds } from "../utils/batchTeacherHelper.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { getCache, setCache, deleteCache, clearCachePattern } from "../utils/cache.js";
import { sendMessage, sendDocument, sendTemplateMessage, getSessionStatus } from "../services/whatsappService.js";
import { getCredentialsTemplate, formatCredentialsMessage, getGlobalTemplates, getGlobalTemplateNames, formatAbsentMessage } from "../utils/whatsappTemplateHelper.js";
import cloudinary from "../utils/cloudinary.js";
import Notification from "../models/Notification.js";
import { sendStudentNotification } from "../services/notificationService.js";
import { logTeacherActivity } from "../utils/teacherActivityLogger.js";
import { logInstituteActivity } from "../utils/activityLogger.js";
import { parseFcmTokens, addFcmToken, removeFcmToken, serializeTokensForDb } from "../utils/fcmTokenHelper.js";
import { cascadeDeleteStudent } from "../utils/cascadeErasure.js";
import { isReceptionist, isReceptionistFeatureAllowed, isHiredTeacher } from "../utils/staffPermissionHelper.js";
import { isSubscriptionExpired } from "../utils/subscription.js";

const isStudentArchivedRecord = (s) =>
  Boolean(
    s &&
      (s.isArchived === true ||
        s.is_archived === true ||
        String(s.isArchived).toLowerCase() === "true" ||
        String(s.is_archived).toLowerCase() === "true")
  );

const buildDelinkedClassEntry = (student, studentStreakCount = 0, studentLongestStreak = 0) => {
  const fLimit = student.flashcards_limit ?? student.flashcardsLimit ?? 25;
  const fCreated = student.flashcards_created ?? student.flashcardsCreated ?? 0;
  const fRemaining = Math.max(0, fLimit - fCreated);
  const pTier = student.plan_tier || student.planTier || "free";
  return {
    studentId: String(student._id || student.id),
    id: String(student._id || student.id),
    _id: String(student._id || student.id),
    enrollmentNumber: student.enrollmentNumber || "STU-D2C",
    streak: studentStreakCount,
    streakDays: studentStreakCount,
    currentStreak: studentStreakCount,
    longestStreak: studentLongestStreak,
    dashboard_type: "new",
    dashboardType: "new",
    instituteName: "ClassTech",
    institute_name: "ClassTech",
    themeColor: "#4F46E5",
    brandingEnabled: true,
    logoUrl: "",
    isDirectStudent: true,
    is_direct_student: true,
    isDelinked: true,
    student_type: "independent_direct",
    studentType: "independent_direct",
    aiStudentEnabled: true,
    aiEnabled: true,
    batchName: "Self-Study",
    batch_name: "Self-Study",
    batches: [],
    batchIds: [],
    batch_ids: [],
    flashcards_limit: fLimit,
    flashcardsLimit: fLimit,
    flashcards_created: fCreated,
    flashcardsCreated: fCreated,
    flashcards_remaining: fRemaining,
    flashcardsRemaining: fRemaining,
    plan_tier: pTier,
    planTier: pTier,
    student: {
      id: String(student._id || student.id),
      _id: String(student._id || student.id),
      name: student.name || "Student",
      enrollmentNumber: student.enrollmentNumber || "STU-D2C",
      phone: student.phone || "",
      email: student.email || "",
      profilePicture: student.profilePicture || "",
      avatar: student.avatar || student.customFields?.avatar || "",
      streak: studentStreakCount,
      streakDays: studentStreakCount,
      currentStreak: studentStreakCount,
      longestStreak: studentLongestStreak,
      targetExam: student.targetExam || student.customFields?.targetExam || "Boards / JEE / NEET",
      goal: student.goal || student.target_goal || student.customFields?.goal || student.targetExam || "NEET",
      target_goal: student.target_goal || student.goal || student.customFields?.goal || "NEET",
      gender: student.gender || student.customFields?.gender || "",
      dob: student.dob || student.customFields?.dob || "",
      student_type: "independent_direct",
      studentType: "independent_direct",
      isDirectStudent: true,
      isDelinked: true,
      dashboard_type: "new",
      dashboardType: "new",
      flashcards_limit: fLimit,
      flashcardsLimit: fLimit,
      flashcards_created: fCreated,
      flashcardsCreated: fCreated,
      flashcards_remaining: fRemaining,
      flashcardsRemaining: fRemaining,
      plan_tier: pTier,
      planTier: pTier,
      paidAmount: 0,
      pendingAmount: 0,
      totalFees: 0,
      paymentHistory: [],
    },
    summary: {
      studyNotesCount: 0,
      testsCount: 0,
      attendance: { attendancePercentage: 0 },
      fees: { pendingFees: 0, paidFees: 0 },
    },
    attendance: [],
    notes: [],
    testResults: [],
    notices: [],
    timetable: null,
  };
};

const formatDate = (val) => (val ? new Date(val).toLocaleDateString("en-IN") : "-");

export const getInitialPassword = (name, phone) => {
  return "123456";
};
import {
  buildNoteDownloadFilename,
  buildAttachmentHeader,
  streamRemoteFileAsAttachment,
  addClassTechWatermark,
} from "../utils/noteDownload.js";
import { supabaseBucket } from "../utils/supabase.js";

const allowedFeeTypes = ["monthly", "full_course", "partial", "one_time", "yearly"];

const addOneMonth = (dateValue) => {
  if (!dateValue) return null;
  const date = new Date(dateValue);
  if (isNaN(date.getTime())) return null;
  date.setMonth(date.getMonth() + 1);
  return date;
};

const getUserIds = (req) => {
  if (!req || !req.user) return [];
  const rawInst = req.user.institute;
  const instIdStr = rawInst?._id ? String(rawInst._id) : (rawInst ? String(rawInst) : null);
  const ownerId = (req.user.role === "teacher" || isReceptionist(req.user))
    ? (req.user.institute?.adminUser || rawInst?.adminUser || instIdStr || req.user._id)
    : (instIdStr || req.user._id);

  return [
    ownerId,
    req.user._id,
    req.user.id,
    instIdStr,
    rawInst?.adminUser,
    req.user.institute?.adminUser
  ].filter(Boolean);
};

const isStudentInBatch = (s, batchObj, batchId) => {
  if (!s) return false;

  const rawBatchId = String(batchId || "").trim().toLowerCase();
  if (!rawBatchId || rawBatchId === "all" || rawBatchId === "all_batches" || rawBatchId === "undefined") {
    return true;
  }

  const targetKeys = new Set();
  if (rawBatchId) targetKeys.add(rawBatchId);

  if (batchObj) {
    if (batchObj._id) targetKeys.add(String(batchObj._id).trim().toLowerCase());
    if (batchObj.id) targetKeys.add(String(batchObj.id).trim().toLowerCase());
    if (batchObj.name) targetKeys.add(String(batchObj.name).trim().toLowerCase());
  }

  const studentBatchKeys = new Set();
  if (s.batchName) studentBatchKeys.add(String(s.batchName).trim().toLowerCase());
  if (s.batch_name) studentBatchKeys.add(String(s.batch_name).trim().toLowerCase());
  if (s.batch_id) studentBatchKeys.add(String(s.batch_id).trim().toLowerCase());

  if (s.batch) {
    if (typeof s.batch === "object" && s.batch !== null) {
      if (s.batch.name) studentBatchKeys.add(String(s.batch.name).trim().toLowerCase());
      if (s.batch._id || s.batch.id) studentBatchKeys.add(String(s.batch._id || s.batch.id).trim().toLowerCase());
    } else {
      studentBatchKeys.add(String(s.batch).trim().toLowerCase());
    }
  }

  if (Array.isArray(s.batches)) {
    for (const b of s.batches) {
      if (typeof b === "object" && b !== null) {
        if (b.name) studentBatchKeys.add(String(b.name).trim().toLowerCase());
        if (b._id || b.id) studentBatchKeys.add(String(b._id || b.id).trim().toLowerCase());
      } else if (b) {
        studentBatchKeys.add(String(b).trim().toLowerCase());
      }
    }
  }

  if (Array.isArray(s.enrolledBatchIds)) {
    for (const eb of s.enrolledBatchIds) {
      if (eb) studentBatchKeys.add(String(eb).trim().toLowerCase());
    }
  }

  if (Array.isArray(s.enrolled_batch_ids)) {
    for (const eb of s.enrolled_batch_ids) {
      if (eb) studentBatchKeys.add(String(eb).trim().toLowerCase());
    }
  }

  for (const k of studentBatchKeys) {
    if (targetKeys.has(k)) return true;
  }
  return false;
};

const getISTDateStr = (dateInput) => {
  if (!dateInput) {
    const nowIST = new Date(Date.now() + 5.5 * 3600 * 1000);
    return nowIST.toISOString().split("T")[0];
  }
  if (typeof dateInput === "string") {
    const match = dateInput.trim().match(/^\d{4}-\d{2}-\d{2}/);
    if (match) return match[0];
  }
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) {
    const nowIST = new Date(Date.now() + 5.5 * 3600 * 1000);
    return nowIST.toISOString().split("T")[0];
  }
  const istMs = d.getTime() + (5.5 * 3600 * 1000);
  return new Date(istMs).toISOString().split("T")[0];
};

const getPaidAmount = (paymentHistory = []) =>
  paymentHistory.reduce((sum, payment) => sum + Number(payment.amount || 0), 0);

const validatePayments = (totalFees, paymentHistory) => {
  const paidAmount = getPaidAmount(paymentHistory);

  if (paidAmount > totalFees) {
    return "Paid amount cannot be more than total fees";
  }

  const invalidPayment = paymentHistory.find(
    (payment) =>
      !payment.paymentDate ||
      !allowedFeeTypes.includes(payment.paymentType) ||
      Number(payment.amount) < 0
  );

  if (invalidPayment) {
    return "Each payment must have amount, payment date, and a valid payment type";
  }

  return null;
};

const validateAttendance = (attendanceRecords = []) => {
  const invalidAttendance = attendanceRecords.find(
    (record) =>
      !record.date || !["present", "absent"].includes(record.status)
  );

  if (invalidAttendance) {
    return "Attendance records must include date and valid status";
  }

  return null;
};

const populateStudent = (query) =>
  query.populate("batch", "name scheduleDays startTime endTime")
       .populate("batches", "name scheduleDays startTime endTime");

const resolveDueDate = ({ feePlanType, joinedOn, dueDate, feeStatus = "paid" }) => {
  if (dueDate) {
    const parsed = new Date(dueDate);
    if (!isNaN(parsed.getTime())) return parsed;
  }

  const baseDate = joinedOn ? new Date(joinedOn) : new Date();
  const validBase = isNaN(baseDate.getTime()) ? new Date() : baseDate;

  return new Date(validBase.getFullYear(), validBase.getMonth() + 1, 1);
};

const generateEnrollmentNumber = async (userId) => {
  // Unique enrollment number for institute-enrolled students: strictly <= 5 digits (10001..99999)
  const existingStudents = await Student.find(userId ? { user: userId } : {})
    .select("enrollmentNumber")
    .lean();

  const usedSet = new Set(
    (existingStudents || [])
      .map((s) => String(s?.enrollmentNumber || "").trim())
      .filter(Boolean)
  );

  let maxNum = 0;
  for (const enr of usedSet) {
    if (/^\d{1,5}$/.test(enr)) {
      const n = Number(enr);
      if (n > maxNum && n < 99999) maxNum = n;
    }
  }

  let candidate = maxNum > 0 ? maxNum + 1 : 10001;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (candidate > 99999) {
      candidate = Math.floor(10000 + Math.random() * 90000);
    }
    const code = String(candidate);
    if (!usedSet.has(code)) {
      const clash = await Student.findOne({ enrollmentNumber: code }).select("_id").lean();
      if (!clash) return code;
    }
    candidate = candidate < 99999 ? candidate + 1 : Math.floor(10000 + Math.random() * 90000);
  }
  return String(Math.floor(10000 + Math.random() * 90000));
};

export const getStudents = async (req, res) => {
  try {
    const userIds = getUserIds(req);
    const userIdForCache = req.user?._id || req.user?.id || "default";

    const cacheKey = `teacher:students:${userIdForCache}:${req.user?.role}:${req.query.includeArchived}:${req.query.archivedOnly}`;
    const isRefresh = req.query.refresh === "true" || req.query.nocache === "true" || req.query.skipCache === "true";
    if (!isRefresh && req.query.archivedOnly !== "true") {
      const cached = await getCache(cacheKey);
      if (cached) {
        return res.json(cached);
      }
    } else {
      await clearCachePattern("teacher:students:*");
    }

    const query = { user: { $in: userIds } };

    if (req.query.archivedOnly === "true") {
      // Allow in-memory filtering below to capture both explicitly archived students and batch-archived students
    } else if (req.query.includeArchived !== "true") {
      query.isArchived = { $ne: true };
    }

    // Fetch all batches for this institute and filter by status in-memory
    const allBatches = await Batch.find({ user: { $in: userIds } }).select("_id name status teacher teachers");
    const activeBatchIds = new Set(allBatches.filter((b) => b.status !== "archived").map((b) => String(b._id)));
    const archivedBatchIds = new Set(allBatches.filter((b) => b.status === "archived").map((b) => String(b._id)));

    const batchNameMap = new Map();
    allBatches.forEach((b) => {
      const bId = String(b._id || b.id || "");
      if (bId && b.name) batchNameMap.set(bId.toLowerCase(), b.name);
    });

// isTeacherOfBatch imported from batchTeacherHelper.js

    let teacherBatchIds = [];
    if (isReceptionist(req.user)) {
      if (!isReceptionistFeatureAllowed(req.user, "students")) {
        const emptyPayload = { students: [], total: 0 };
        await setCache(cacheKey, emptyPayload);
        return res.json(emptyPayload);
      }
      // Receptionist has institute-wide view of all active students
    } else if (isHiredTeacher(req.user)) {
      const rawInst = req.user?.institute;
      const instId = rawInst?._id ? String(rawInst._id) : (rawInst ? String(rawInst) : null);
      const ownerId = req.user?.institute?.adminUser || rawInst?.adminUser || instId || req.user?._id;

      teacherBatchIds = await getTeacherAssignedBatchIds(req.user, instId || ownerId);
      if (teacherBatchIds.length === 0) {
        const emptyPayload = { students: [], total: 0 };
        await setCache(cacheKey, emptyPayload);
        return res.json(emptyPayload);
      }
      const queryBatchIds = Array.from(new Set(
        teacherBatchIds.flatMap((id) => {
          const str = String(id || "").trim();
          const uuid = toValidUUID(str);
          return [str, uuid].filter(Boolean);
        })
      ));
      query.$or = [
        { batch: { $in: queryBatchIds } },
        { batches: { $in: queryBatchIds } },
        { enrolledBatchIds: { $in: queryBatchIds } },
      ];
    }

    const rawStudents = await Student.find(query).sort({
      createdAt: -1,
    });

    let students = rawStudents;
    if (isHiredTeacher(req.user)) {
      const teacherBatchSet = new Set(
        teacherBatchIds.flatMap((id) => {
          const str = String(id || "").trim().toLowerCase();
          const uuid = toValidUUID(str);
          return [str, uuid ? uuid.toLowerCase() : null].filter(Boolean);
        })
      );
      students = rawStudents.filter((student) => {
        if (student.isArchived === true || student.is_archived === true || String(student.isArchived) === "true") return false;
        const studentBatchIds = [];
        if (student.batch) studentBatchIds.push(String(student.batch._id || student.batch.id || student.batch));
        if (Array.isArray(student.batches)) student.batches.forEach((b) => studentBatchIds.push(String(b._id || b.id || b)));
        if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));
        if (Array.isArray(student.enrolled_batch_ids)) student.enrolled_batch_ids.forEach((b) => studentBatchIds.push(String(b)));
        return studentBatchIds.some((bId) => {
          const cleanId = String(bId || "").trim().toLowerCase();
          return teacherBatchSet.has(cleanId) || teacherBatchSet.has(toValidUUID(cleanId)?.toLowerCase());
        });
      });
    } else if (req.query.archivedOnly === "true") {
      students = rawStudents.filter((student) => {
        if (student.isArchived === true || String(student.isArchived) === "true") return true;
        // Check if student belongs exclusively to archived batches
        const studentBatchIds = [];
        if (student.batch) studentBatchIds.push(String(student.batch._id || student.batch));
        if (Array.isArray(student.batches)) student.batches.forEach((b) => studentBatchIds.push(String(b._id || b)));
        if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));
        if (studentBatchIds.length === 0) return false;
        return studentBatchIds.every((bId) => archivedBatchIds.has(bId));
      });
    } else if (req.query.includeArchived !== "true") {
      students = rawStudents.filter((student) => {
        if (student.isArchived === true || String(student.isArchived) === "true" || student.is_archived === true || String(student.is_archived) === "true") return false;
        const isExplicitlyUnarchived = student.isArchived === false || student.is_archived === false || String(student.isArchived) === "false" || String(student.is_archived) === "false";
        if (isExplicitlyUnarchived) return true;

        const studentBatchIds = [];
        if (student.batch) studentBatchIds.push(String(student.batch._id || student.batch.id || student.batch));
        if (Array.isArray(student.batches)) student.batches.forEach((b) => studentBatchIds.push(String(b._id || b.id || b)));
        if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));
        if (studentBatchIds.length === 0) return true;
        return studentBatchIds.some((bId) => activeBatchIds.has(bId));
      });
    }

    // Return lightweight list with enrollmentNumber, name, batches, pending fees without server joins or JS reduce loops
    const lightStudents = students.map((student) => {
      const sObj = student.toJSON ? student.toJSON() : student;
      const total = Number(sObj.totalFees || 0);
      const paid = (sObj.paymentHistory && Array.isArray(sObj.paymentHistory))
        ? sObj.paymentHistory.reduce((sum, p) => sum + Number(p.amount || 0), 0)
        : Number(
            sObj.paidAmount !== undefined && sObj.paidAmount !== null
              ? sObj.paidAmount
              : 0
          );
      const pendingAmount = Number(
        sObj.pendingAmount !== undefined && sObj.pendingAmount !== null
          ? sObj.pendingAmount
          : Math.max(0, total - paid)
      );

      const enrolledBatchIds = (sObj.batches && sObj.batches.length > 0)
        ? sObj.batches.map((b) => (b?._id || b?.id || b).toString())
        : (sObj.batch ? [(sObj.batch?._id || sObj.batch?.id || sObj.batch).toString()] : []);

      const isUuidStr = (v) => typeof v === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v.trim());
      let resolvedBatchName = "";
      if (sObj.batchName && !isUuidStr(sObj.batchName)) {
        resolvedBatchName = sObj.batchName;
      } else if (sObj.batch && typeof sObj.batch === "object" && sObj.batch.name) {
        resolvedBatchName = sObj.batch.name;
      } else {
        const bId = String(sObj.batch?._id || sObj.batch?.id || sObj.batch || sObj.batch_id || "").toLowerCase();
        resolvedBatchName = batchNameMap.get(bId) || "";
      }

      return {
        _id: sObj._id || sObj.id,
        id: sObj._id || sObj.id,
        name: sObj.name || "",
        enrollmentNumber: sObj.enrollmentNumber || "",
        batchName: resolvedBatchName,
        batch: sObj.batch,
        batches: sObj.batches || [],
        enrolledBatchIds,
        pendingAmount,
        totalFees: total,
        paidAmount: paid,
        feePlanType: sObj.feePlanType || "monthly",
        phone: sObj.phone || "",
        parentName: sObj.parentName || "",
        parentPhone: sObj.parentPhone || "",
        email: sObj.email || "",
        address: sObj.address || "",
        dueDate: sObj.dueDate || null,
        joinedOn: sObj.joinedOn || null,
        customFields: sObj.customFields || {},
        attendanceRecords: sObj.attendanceRecords || [],
        paymentHistory: sObj.paymentHistory || [],
        isArchived: Boolean(sObj.isArchived),
      };
    });

    const responsePayload = {
      students: lightStudents,
      total: lightStudents.length,
    };

    await setCache(cacheKey, responsePayload, 86400);
    return res.json(responsePayload);
  } catch (error) {
    console.error("getStudents catch block error:", error);
    return res.status(200).json({ students: [], total: 0 });
  }
};

export const invalidateStudentCache = async (studentId) => {
  try {
    if (studentId) {
      const sId = String(studentId);
      await deleteCache(`student:profile:${sId}`);
      await deleteCache(`student:basic:${sId}`);
      await deleteCache(`student:personal:${sId}`);
      await deleteCache(`student:payments:${sId}`);
      await deleteCache(`student:attendance:${sId}`);
      await deleteCache(`student:tests:${sId}`);
    }
    await clearCachePattern("attendance:batch:*");
    await clearCachePattern("teacher:students:*");
    await clearCachePattern("teacher:dashboard:*");
  } catch (err) {
    console.error("Error invalidating student cache:", err);
  }
};

export const getStudentPersonalInfoById = async (req, res) => {
  try {
    const studentId = req.params.id;
    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute) 
      : req.user._id;
    const cacheKey = `student:personal:${ownerId}:${studentId}`;
    const isRefresh = req.query.refresh === "true" || req.query.nocache === "true" || req.query.skipCache === "true";
    if (!isRefresh) {
      const cachedData = await getCache(cacheKey);
      if (cachedData) {
        return res.json(cachedData);
      }
    }

    const student = await Student.findOne({ _id: studentId, user: ownerId })
      .select("_id phone email parentName parentPhone address joinedOn customFields profilePicture avatar name enrollmentNumber batch batches");

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const payload = {
      _id: student._id,
      name: student.name || "",
      enrollmentNumber: student.enrollmentNumber || "",
      phone: student.phone || "",
      email: student.email || "",
      parentName: student.parentName || "",
      parentPhone: student.parentPhone || "",
      address: student.address || "",
      joinedOn: student.joinedOn,
      customFields: student.customFields || {},
      profilePicture: student.profilePicture || "",
      avatar: student.avatar || student.customFields?.avatar || "",
    };

    await setCache(cacheKey, payload, 3600);
    return res.json(payload);
  } catch (error) {
    return res.status(500).json({ message: "Could not fetch student personal info" });
  }
};

export const getStudentBasicById = async (req, res) => {
  try {
    const studentId = req.params.id;
    const ownerId = (req.user.role === "teacher" || isReceptionist(req.user))
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute) 
      : (req.user.institute?._id || req.user.institute || req.user._id);
    const cacheKey = `student:basic:${ownerId}:${req.user._id}:${studentId}`;
    const isRefresh = req.query.refresh === "true" || req.query.nocache === "true" || req.query.skipCache === "true";
    if (!isRefresh) {
      const cachedData = await getCache(cacheKey);
      if (cachedData) {
        return res.json(cachedData);
      }
    }

    const query = { _id: studentId, user: ownerId };

    if (isHiredTeacher(req.user)) {
      const batchIds = await getTeacherAssignedBatchIds(req.user, ownerId);
      query.$or = [{ batch: { $in: batchIds } }, { batches: { $in: batchIds } }, { enrolledBatchIds: { $in: batchIds } }];
    }

    const student = await Student.findOne(query)
      .select("_id name phone parentName parentPhone email address enrollmentNumber batch batches joinedOn dueDate feePlanType profilePicture customFields isArchived")
      .populate("batch", "name scheduleDays startTime endTime")
      .populate("batches", "name scheduleDays startTime endTime");

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const enrolledBatchIds = (student.batches && student.batches.length > 0)
      ? student.batches.map((b) => (b?._id || b).toString())
      : (student.batch ? [(student.batch?._id || student.batch).toString()] : []);

    const obj = student.toJSON ? student.toJSON() : student;
    obj.enrolledBatchIds = enrolledBatchIds;

    await setCache(cacheKey, obj, 3600);
    return res.json(obj);
  } catch (error) {
    return res.status(500).json({ message: "Could not fetch student basic info" });
  }
};

export const getStudentPaymentsById = async (req, res) => {
  try {
    const studentId = req.params.id;
    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute) 
      : req.user._id;
    const cacheKey = `student:payments:${ownerId}:${studentId}`;
    const isRefresh = req.query.refresh === "true" || req.query.nocache === "true" || req.query.skipCache === "true";
    if (!isRefresh) {
      const cachedData = await getCache(cacheKey);
      if (cachedData) {
        return res.json(cachedData);
      }
    }

    const student = await Student.findOne({ _id: studentId, user: ownerId })
      .select("_id totalFees feePlanType dueDate paymentHistory paidAmount pendingAmount feeStatus");

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const paymentHistory = student.paymentHistory || [];
    const paidAmount = paymentHistory.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const totalFees = Number(student.totalFees || 0);
    const pendingAmount = Math.max(0, totalFees - paidAmount);

    const payload = {
      _id: student._id,
      totalFees,
      feePlanType: student.feePlanType || "monthly",
      dueDate: student.dueDate,
      feeStatus: pendingAmount === 0 ? "paid" : "unpaid",
      paidAmount,
      pendingAmount,
      paymentHistory,
    };

    await setCache(cacheKey, payload, 3600);
    return res.json(payload);
  } catch (error) {
    return res.status(500).json({ message: "Could not fetch student payment info" });
  }
};

export const getStudentAttendanceById = async (req, res) => {
  try {
    const studentId = req.params.id;
    const userIds = getUserIds(req);
    const tenantScope = String(req.user?.institute?._id || req.user?.institute || req.user?._id || "anon");
    const cacheKey = `student:attendance:${tenantScope}:${studentId}`;
    const isRefresh = req.query.refresh === "true" || req.query.nocache === "true" || req.query.skipCache === "true";
    if (!isRefresh) {
      const cachedData = await getCache(cacheKey);
      if (cachedData) {
        return res.json(cachedData);
      }
    }

    const student = await Student.findOne({ _id: studentId, user: { $in: userIds } })
      .select("_id attendanceRecords");

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const records = student.attendanceRecords || [];
    const total = records.length;
    const present = records.filter((r) => r.status === "present").length;
    const absent = total - present;
    const attendancePercentage = total > 0 ? Number(((present / total) * 100).toFixed(1)) : 0.0;

    const payload = {
      _id: student._id,
      records,
      total,
      present,
      absent,
      attendancePercentage,
    };

    await setCache(cacheKey, payload, 3600);
    return res.json(payload);
  } catch (error) {
    return res.status(500).json({ message: "Could not fetch student attendance info" });
  }
};

export const getStudentById = async (req, res) => {
  try {
    const studentId = req.params.id;
    const ownerId = (req.user.role === "teacher" || isReceptionist(req.user))
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute) 
      : (req.user.institute?._id || req.user.institute || req.user._id);
    const cacheKey = `student:profile:${ownerId}:${req.user._id}:${studentId}`;
    const isRefresh = req.query.refresh === "true" || req.query.nocache === "true" || req.query.skipCache === "true";
    if (!isRefresh) {
      const cachedData = await getCache(cacheKey);
      if (cachedData) {
        return res.json(cachedData);
      }
    }
    const query = { _id: studentId, user: ownerId };

    if (isHiredTeacher(req.user)) {
      const batchIds = await getTeacherAssignedBatchIds(req.user, ownerId);
      query.$or = [{ batch: { $in: batchIds } }, { batches: { $in: batchIds } }, { enrolledBatchIds: { $in: batchIds } }];
    }

    if (isReceptionist(req.user)) {
      if (!isReceptionistFeatureAllowed(req.user, "students")) {
        return res.status(403).json({ message: "Access denied. Student management is not enabled for your account." });
      }
      delete req.body.paymentHistory;
      delete req.body.paidAmount;
    }

    const student = await populateStudent(
      Student.findOne(query)
    );

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    try {
      await student._model.populateStudentRecords([student], { includeAttendance: true });
    } catch (e) {}

    const enrolledBatchIds = (student.batches && student.batches.length > 0)
      ? student.batches.map((b) => (b?._id || b).toString())
      : (student.batch ? [(student.batch?._id || student.batch).toString()] : []);

    const obj = student.toJSON();
    obj.enrolledBatchIds = enrolledBatchIds;

    await setCache(cacheKey, obj, 3600);
    return res.json(obj);
  } catch (error) {
    return res.status(500).json({ message: "Could not fetch student" });
  }
};

export const createStudent = async (req, res) => {
  try {
    if (isHiredTeacher(req.user)) {
      return res.status(403).json({ message: "Access denied. Teachers cannot enroll students." });
    }
    if (isReceptionist(req.user) && !isReceptionistFeatureAllowed(req.user, "students")) {
      return res.status(403).json({ message: "Access denied. Student enrollment feature is not enabled for your account." });
    }

    const {
      name,
      phone,
      parentName = "",
      parentPhone = "",
      email = "",
      address = "",
      batch,
      batches = [],
      joinedOn,
      totalFees,
      feePlanType,
      dueDate,
      paymentHistory: initialPaymentHistory = [],
      attendanceRecords = [],
      feeStatus = "unpaid",
    } = req.body;

    let paymentHistory = Array.isArray(initialPaymentHistory) ? [...initialPaymentHistory] : [];
    const paidFeesInput = Number(req.body.paidFees || req.body.paid_fees || req.body.paidAmount || 0);
    const resolvedTotalFees = (totalFees !== undefined && totalFees !== null && totalFees !== "") ? Number(totalFees) : 0;
    if (paymentHistory.length === 0 && (paidFeesInput > 0 || feeStatus === "paid")) {
      const amountToRecord = paidFeesInput > 0 ? paidFeesInput : resolvedTotalFees;
      if (amountToRecord > 0) {
        paymentHistory.push({
          _id: crypto.randomUUID(),
          amount: amountToRecord,
          paymentDate: joinedOn ? new Date(joinedOn) : new Date(),
          paymentType: (feePlanType && allowedFeeTypes.includes(feePlanType)) ? feePlanType : "monthly",
          paymentMode: req.body.paymentMode || req.body.paymentMethod || "Cash",
          note: req.body.paymentNote || req.body.note || "Initial paid fees"
        });
      }
    }

    const rawTarget = Array.isArray(batches) && batches.length > 0 ? batches : (batch ? [batch] : []);
    const extractBatchId = (b) => {
      if (!b) return null;
      if (typeof b === "object") {
        return (b._id || b.id || b.value || "").toString().trim() || null;
      }
      return String(b).trim() || null;
    };
    const targetBatches = rawTarget.map(extractBatchId).filter(Boolean);

    if (!name || !name.trim() || !phone || !phone.trim() || targetBatches.length === 0) {
      return res.status(400).json({ message: "Name, phone number, and batch are required." });
    }

    const total = (totalFees !== undefined && totalFees !== null && totalFees !== "") ? Number(totalFees) : 0;
    const resolvedFeePlanType = (feePlanType && allowedFeeTypes.includes(feePlanType)) ? feePlanType : "monthly";
    const resolvedJoinedOn = joinedOn ? new Date(joinedOn) : new Date();

    const amountError = validatePayments(total, paymentHistory);
    const attendanceError = validateAttendance(attendanceRecords);

    if (amountError) {
      return res.status(400).json({ message: amountError });
    }

    if (attendanceError) {
      return res.status(400).json({ message: attendanceError });
    }

    const ownerId = req.user.role === "teacher"
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute)
      : (req.user.institute?._id || req.user.institute || req.user._id);

    // Verify all target batches exist by _id, id, or name
    const queryConditions = [
      { _id: { $in: targetBatches } },
      { id: { $in: targetBatches } },
      { name: { $in: targetBatches } }
    ];

    let verifiedBatches = [];
    try {
      verifiedBatches = await Batch.find({ $or: queryConditions });
    } catch (err) {
      console.error("Error verifying batches:", err);
    }

    const batchMap = new Map();
    for (const b of verifiedBatches) {
      const bId = String(b._id || b.id);
      batchMap.set(bId, bId);
      if (b.id) batchMap.set(String(b.id), bId);
      if (b._id) batchMap.set(String(b._id), bId);
      if (b.name) {
        batchMap.set(b.name, bId);
        batchMap.set(b.name.trim().toLowerCase(), bId);
      }
    }

    const resolvedIds = [];
    for (const tb of targetBatches) {
      const tbStr = String(tb).trim();
      if (batchMap.has(tbStr)) {
        resolvedIds.push(batchMap.get(tbStr));
      } else if (batchMap.has(tbStr.toLowerCase())) {
        resolvedIds.push(batchMap.get(tbStr.toLowerCase()));
      } else {
        resolvedIds.push(tbStr);
      }
    }

    let finalBatchIds = Array.from(new Set(resolvedIds));

    if (finalBatchIds.length === 0) {
      const fallbackBatch = await Batch.findOne({ user: ownerId }) || await Batch.findOne({});
      if (fallbackBatch) {
        finalBatchIds.push(String(fallbackBatch._id || fallbackBatch.id));
      }
    }

    const cleanEmail = email ? email.toLowerCase().trim() : "";
    const cleanPhone = phone ? phone.trim() : "";
    const cleanName = name.trim().toLowerCase();

    // Check if this exact student is already enrolled in any of the target batches
    for (const currentBatchId of finalBatchIds) {
      if (!mongoose.Types.ObjectId.isValid(currentBatchId)) continue;
      const alreadyEnrolled = await Student.findOne({
        user: ownerId,
        name: { $regex: new RegExp(`^${cleanName}$`, "i") },
        batch: currentBatchId,
        $or: [
          ...(cleanEmail ? [{ email: cleanEmail }] : []),
          ...(cleanPhone ? [{ phone: cleanPhone }] : []),
        ].filter(Boolean),
      });

      if (alreadyEnrolled) {
        const batchObj = verifiedBatches.find(b => String(b._id) === String(currentBatchId));
        return res.status(400).json({
          message: `Student "${name}" is already enrolled in batch "${batchObj ? batchObj.name : "selected batch"}"`
        });
      }
    }

    const inst = await Institute.findById(ownerId);
    const portalEnabled = inst?.studentPortalEnabled !== false;

    // Find existing student by email/phone to reuse password and enrollmentNumber
    let enrollmentNumberToUse;
    let hashedPasswordToUse;

    const existingStudent = await Student.findOne({
      user: ownerId,
      name: { $regex: new RegExp(`^${cleanName}$`, "i") },
      $or: [
        ...(cleanEmail ? [{ email: cleanEmail }] : []),
        ...(cleanPhone ? [{ phone: cleanPhone }] : []),
      ].filter(Boolean),
    }).select("enrollmentNumber password");

    if (existingStudent) {
      enrollmentNumberToUse = existingStudent.enrollmentNumber;
      hashedPasswordToUse = portalEnabled ? existingStudent.password : "";
    } else {
      enrollmentNumberToUse = await generateEnrollmentNumber(ownerId);
      if (portalEnabled) {
        const initialPassword = getInitialPassword(name, phone);
        hashedPasswordToUse = await bcrypt.hash(initialPassword, 10);
      } else {
        hashedPasswordToUse = "";
      }
    }

    const customFields = req.body.customFields || {};
    const customFieldConfigs = inst?.studentCustomFields || [];
    for (const field of customFieldConfigs) {
      if (req.body[field.name] !== undefined) {
        customFields[field.name] = req.body[field.name];
      }
    }

    const primaryBatch = finalBatchIds[0];
    const formattedPayments = paymentHistory.map(p => ({
      _id: p._id || crypto.randomUUID(),
      amount: Number(p.amount),
      paymentDate: p.paymentDate,
      paymentType: p.paymentType,
      note: p.note || ""
    }));

    const student = await Student.create({
      user: ownerId,
      name,
      phone,
      parentName,
      parentPhone,
      email: email ? email.toLowerCase() : "",
      address,
      enrollmentNumber: enrollmentNumberToUse,
      batch: primaryBatch,
      batches: finalBatchIds,
      joinedOn,
      totalFees: total,
      feePlanType,
      dueDate: resolveDueDate({ feePlanType, joinedOn, dueDate, feeStatus }),
      paymentHistory: formattedPayments,
      attendanceRecords,
      password: hashedPasswordToUse,
      customFields,
    });

    const populatedStudent = await populateStudent(Student.findById(student._id));
    
    try {
      if (enrollmentNumberToUse) {
        await deleteCache(`student:dashboard:${enrollmentNumberToUse}`);
      }
      await clearCachePattern("teacher:dashboard:*");
      await clearCachePattern("teacher:students:*");
    } catch (cacheErr) {
      console.warn("Cache eviction warning during student enrollment:", cacheErr);
    }

    // Send WhatsApp notifications (credentials & fee reminders) if globally enabled
    const plainPassword = req.body.password || getInitialPassword(name, phone);
    setImmediate(async () => {
      try {
        const instituteId = req.user.institute?._id || req.user.institute;
        const inst = await Institute.findById(instituteId);
        if (!inst) return;

        const recipientPhone = parentPhone?.trim() || phone?.trim();
        if (!recipientPhone) return;

        const instituteName = inst.name || "Classtech";

        // 1. Send Login Credentials if enabled
        const sendCredentialsEnabled = inst.whatsappSettings?.sendCredentialsEnabled ?? false;
        if (portalEnabled && sendCredentialsEnabled) {
          const loginUrl = `${process.env.FRONTEND_URL || "https://classtech.in"}/student/login`;
          await sendTemplateMessage(String(instituteId), recipientPhone, "student_credentials", [
            instituteName,
            name,
            enrollmentNumberToUse,
            plainPassword,
            loginUrl
          ]);
          console.log(`WhatsApp login credentials template sent successfully to ${name} (${recipientPhone})`);
        }

        // 2. Send Fee Reminder if enabled and due date matches criteria
        const feeRemindersEnabled = inst.whatsappSettings?.feeRemindersEnabled ?? false;
        const feesToUse = Number(totalFees || 0);
        
        if (feeRemindersEnabled && feesToUse > 0 && dueDate) {
          const daysBefore = inst.whatsappSettings?.feeReminderDaysBefore ?? 3;
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          const due = new Date(dueDate);
          due.setHours(0, 0, 0, 0);
          const diffDays = Math.ceil((due.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
          
          if (diffDays <= daysBefore) {
            const formattedDueDate = new Date(dueDate).toLocaleDateString("en-IN");
            await sendTemplateMessage(String(instituteId), recipientPhone, "fee_reminder", [
              parentName || "Parent",
              String(feesToUse),
              name,
              instituteName,
              formattedDueDate
            ]);
            console.log(`WhatsApp fee reminder template sent successfully to ${name} (${recipientPhone})`);
          }
        }
      } catch (wErr) {
        console.error(`Failed to send WhatsApp notifications for ${name}:`, wErr.message);
      }
    });

    logInstituteActivity({
      instituteId: ownerId,
      userId: req.user?._id,
      userName: req.user?.name || "Staff",
      userRole: req.user?.role || "teacher",
      action: "STUDENT_ADDED",
      category: "student",
      title: `Student Enrolled: ${student.name}`,
      details: `Enrolled ${student.name} (${student.phone || ""}) into ${verifiedBatches.map(b => b.name).join(", ") || "Batch"}`,
      studentId: student._id?.toString(),
      studentName: student.name,
      batchName: verifiedBatches.map(b => b.name).join(", "),
      amount: Number(student.totalFees || 0),
      ip: req.ip,
    });

    const obj = populatedStudent ? (populatedStudent.toJSON ? populatedStudent.toJSON() : populatedStudent) : student;
    const enrolledBatchIds = (obj.batches && obj.batches.length > 0)
      ? obj.batches.map((b) => (b?._id || b?.id || b).toString())
      : (obj.batch ? [(obj.batch?._id || obj.batch?.id || obj.batch).toString()] : []);
    obj.enrolledBatchIds = enrolledBatchIds;

    return res.status(201).json(obj);
  } catch (error) {
    console.error("Create student error details:", error);
    if (error?.code === 11000 && error?.keyPattern?.enrollmentNumber) {
      return res.status(409).json({
        message:
          "Enrollment number already exists. Please try again once to generate the next sequence.",
      });
    }

    return res.status(500).json({ message: error?.message || "Could not create student" });
  }
};

export const updateStudent = async (req, res) => {
  try {
    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute)
      : (req.user.institute?._id || req.user.institute || req.user._id);

    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    // Teacher ownership check
    if (req.user.role === "teacher") {
      const myBatchIds = await getTeacherAssignedBatchIds(req.user, ownerId);
      const studentBatchIds = (student.batches && student.batches.length > 0)
        ? student.batches.map(b => (b?._id || b?.id || b).toString())
        : (student.batch ? [(student.batch?._id || student.batch?.id || student.batch).toString()] : []);
      
      const hasMatch = studentBatchIds.some(bId => myBatchIds.includes(bId));
      if (myBatchIds.length > 0 && !hasMatch) {
        return res.status(403).json({ message: "Access denied. You can only modify students in your assigned batches." });
      }
    }

    const extractBatchId = (b) => {
      if (!b) return null;
      if (typeof b === "object") {
        return (b._id || b.id || b.value || "").toString().trim() || null;
      }
      return String(b).trim() || null;
    };

    const {
      name = student.name,
      phone = student.phone,
      parentName = student.parentName || "Parent",
      parentPhone = student.parentPhone || "",
      email = student.email || "",
      address = student.address || "",
      batch,
      batches,
      enrolledBatchIds,
      joinedOn = student.joinedOn || student.createdAt,
      totalFees = student.totalFees,
      feePlanType = student.feePlanType || "monthly",
      dueDate = student.dueDate,
      paymentHistory,
      attendanceRecords,
      customFields,
    } = req.body;

    const safeParseDate = (val) => {
      if (!val) return null;
      const d = new Date(val);
      return isNaN(d.getTime()) ? null : d;
    };

    let rawBatches = [];
    if (batches !== undefined && Array.isArray(batches) && batches.length > 0) {
      rawBatches = batches;
    } else if (enrolledBatchIds !== undefined && Array.isArray(enrolledBatchIds) && enrolledBatchIds.length > 0) {
      rawBatches = enrolledBatchIds;
    } else if (batch !== undefined && batch !== null && batch !== "") {
      rawBatches = [batch];
    } else {
      rawBatches = student.batches?.length ? student.batches : (student.batch ? [student.batch] : []);
    }

    const targetBatches = rawBatches.map(extractBatchId).filter(Boolean);
    if (targetBatches.length === 0) {
      return res.status(400).json({ message: "At least one batch must be assigned" });
    }

    const inputTotal = Number(totalFees !== undefined ? totalFees : student.totalFees);
    let finalPaymentHistory = paymentHistory !== undefined 
      ? paymentHistory 
      : [...(student.paymentHistory || [])];

    if (req.body.paidAmount !== undefined && paymentHistory === undefined) {
      const targetPaid = Math.max(0, Number(req.body.paidAmount) || 0);
      const currentPaid = getPaidAmount(finalPaymentHistory);
      if (targetPaid !== currentPaid) {
        if (finalPaymentHistory.length === 0) {
          if (targetPaid > 0) {
            finalPaymentHistory = [{
              _id: crypto.randomUUID(),
              amount: targetPaid,
              paymentDate: new Date(),
              paymentType: feePlanType || "partial",
              note: "Fee Payment"
            }];
          }
        } else {
          const diff = targetPaid - currentPaid;
          if (diff !== 0) {
            finalPaymentHistory.push({
              _id: crypto.randomUUID(),
              amount: diff,
              paymentDate: new Date(),
              paymentType: feePlanType || "partial",
              note: diff > 0 ? "Fee Payment Adjustment" : "Fee Refund / Adjustment"
            });
          }
        }
      }
    }

    const paid = getPaidAmount(finalPaymentHistory);
    const total = Math.max(inputTotal, paid);

    const amountError = validatePayments(total, finalPaymentHistory);
    if (amountError) {
      return res.status(400).json({ message: amountError });
    }

    if (attendanceRecords !== undefined) {
      const attendanceError = validateAttendance(attendanceRecords);
      if (attendanceError) {
        return res.status(400).json({ message: attendanceError });
      }
    }

    if (!allowedFeeTypes.includes(feePlanType)) {
      return res.status(400).json({ message: "Invalid fee plan type" });
    }

    // Verify target batches exist by _id, id, or name
    const queryConditions = [
      { _id: { $in: targetBatches } },
      { id: { $in: targetBatches } },
      { name: { $in: targetBatches } }
    ];

    let verifiedBatches = [];
    try {
      verifiedBatches = await Batch.find({ $or: queryConditions });
    } catch (err) {
      console.error("Error verifying batches in updateStudent:", err);
    }

    const batchMap = new Map();
    for (const b of verifiedBatches) {
      const bId = String(b._id || b.id);
      batchMap.set(bId, bId);
      if (b.id) batchMap.set(String(b.id), bId);
      if (b._id) batchMap.set(String(b._id), bId);
      if (b.name) {
        batchMap.set(b.name, bId);
        batchMap.set(b.name.trim().toLowerCase(), bId);
      }
    }

    const resolvedIds = [];
    for (const tb of targetBatches) {
      const tbStr = String(tb).trim();
      if (batchMap.has(tbStr)) {
        resolvedIds.push(batchMap.get(tbStr));
      } else if (batchMap.has(tbStr.toLowerCase())) {
        resolvedIds.push(batchMap.get(tbStr.toLowerCase()));
      } else {
        resolvedIds.push(tbStr);
      }
    }

    let finalBatchIds = Array.from(new Set(resolvedIds));
    if (finalBatchIds.length === 0) {
      if (student.batch) {
        finalBatchIds.push(String(student.batch._id || student.batch.id || student.batch));
      } else {
        const fallbackBatch = await Batch.findOne({ user: ownerId }) || await Batch.findOne({});
        if (fallbackBatch) {
          finalBatchIds.push(String(fallbackBatch._id || fallbackBatch.id));
        }
      }
    }

    const primaryBatchId = finalBatchIds[0];

    student.name = name;
    student.phone = phone;
    student.parentName = parentName;
    student.parentPhone = parentPhone || "";
    student.email = email ? email.toLowerCase().trim() : "";
    student.address = address || "";

    student.batch = primaryBatchId;
    student.batch_id = primaryBatchId;
    student.batches = finalBatchIds;
    student.batch_ids = finalBatchIds;

    const resolvedJoinedOn = safeParseDate(joinedOn) || student.joinedOn || student.createdAt || new Date();
    student.joinedOn = resolvedJoinedOn;
    student.feePlanType = feePlanType;
    student.totalFees = total;
    student.paymentHistory = finalPaymentHistory.map(p => ({
      _id: p._id || crypto.randomUUID(),
      amount: Number(p.amount || 0),
      paymentDate: safeParseDate(p.paymentDate) || new Date(),
      paymentType: p.paymentType || "monthly",
      note: p.note || ""
    }));
    
    student.paidAmount = student.paymentHistory.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    student.pendingAmount = calculatePendingAmount(student);

    const calculatedDueDate = resolveDueDate({ feePlanType, joinedOn: resolvedJoinedOn, dueDate: safeParseDate(dueDate) });
    student.dueDate = safeParseDate(calculatedDueDate) || calculatedDueDate;

    const inst = await Institute.findById(student.user) || await Institute.findById(ownerId);
    const customFieldsObj = customFields || student.customFields || {};
    const customFieldConfigs = inst?.studentCustomFields || [];
    for (const field of customFieldConfigs) {
      if (req.body[field.name] !== undefined) {
        customFieldsObj[field.name] = req.body[field.name];
      }
    }
    student.customFields = customFieldsObj;

    if (typeof student.markModified === "function") {
      student.markModified("batch");
      student.markModified("batches");
      student.markModified("customFields");
      student.markModified("paymentHistory");
    }

    await student.save();

    // Invalidate Redis and L1 RAM caches
    try {
      if (student.enrollmentNumber) {
        await deleteCache(`student:dashboard:${student.enrollmentNumber}`);
      }
      await invalidateStudentCache(student._id);
    } catch (_) {}

    // Fetch updated populated student from DB
    const populatedStudent = await Student.findById(student._id)
      .populate("batch", "name scheduleDays startTime endTime")
      .populate("batches", "name scheduleDays startTime endTime");

    const obj = populatedStudent ? (populatedStudent.toJSON ? populatedStudent.toJSON() : populatedStudent) : student.toJSON();
    const respEnrolledBatchIds = (obj.batches && obj.batches.length > 0)
      ? obj.batches.map((b) => (b?._id || b?.id || b).toString())
      : (obj.batch ? [(obj.batch?._id || obj.batch?.id || obj.batch).toString()] : []);
    obj.enrolledBatchIds = respEnrolledBatchIds;

    let batchName = "Unassigned";
    if (obj.batch) {
      if (typeof obj.batch === "object" && obj.batch.name) {
        batchName = obj.batch.name;
      } else {
        const found = verifiedBatches.find(b => String(b._id || b.id) === String(obj.batch));
        if (found) batchName = found.name;
      }
    }
    obj.batchName = batchName;

    logInstituteActivity({
      instituteId: ownerId,
      userId: req.user?._id,
      userName: req.user?.name || "Staff",
      userRole: req.user?.role || "teacher",
      action: "STUDENT_UPDATED",
      category: "student",
      title: `Student Updated: ${obj.name || student.name}`,
      details: `Updated student record for ${obj.name || student.name} (${obj.batchName})`,
      studentId: student._id?.toString(),
      studentName: obj.name || student.name,
      batchName: obj.batchName,
      ip: req.ip,
    });

    return res.json(obj);
  } catch (error) {
    console.error("updateStudent error:", error);
    if (error?.code === 11000 && error?.keyPattern?.enrollmentNumber) {
      return res.status(409).json({
        message: "Enrollment number already exists. Please try again once to generate the next sequence.",
      });
    }
    return res.status(500).json({ message: error?.message || "Could not update student" });
  }
};

export const deleteStudent = async (req, res) => {
  try {
    if (req.user.role === "teacher" || isReceptionist(req.user)) {
      return res.status(403).json({ message: "Access denied. Staff members cannot delete students." });
    }

    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute)
      : (req.user.institute?._id || req.user.institute || req.user._id);

    const student = await Student.findOne({
      _id: req.params.id,
      user: ownerId,
    });

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    await cascadeDeleteStudent({
      studentId: student._id || student.id,
      studentDoc: student,
      retainTaxLedger: true,
      actorId: req.user?._id || ownerId,
      actorRole: req.user?.role || "institute_admin",
      reason: "admin_deleted_student",
    });

    return res.json({ message: "Student and associated personal data erased successfully (anonymized tax ledger retained if applicable)" });
  } catch (error) {
    console.error("deleteStudent error:", error);
    return res.status(500).json({ message: "Could not delete student" });
  }
};

export const archiveStudent = async (req, res) => {
  try {
    if (req.user.role === "teacher" || isReceptionist(req.user)) {
      return res.status(403).json({ message: "Access denied. Staff members cannot archive students." });
    }

    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute)
      : (req.user.institute?._id || req.user.institute || req.user._id);

    const student = await Student.findOne({
      _id: req.params.id,
      user: ownerId,
    });

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const targetArchivedState = req.body.isArchived !== undefined ? Boolean(req.body.isArchived) : !student.isArchived;
    student.isArchived = targetArchivedState;
    student.is_archived = targetArchivedState;
    student.archivedIndividually = targetArchivedState;
    student.archivedByBatch = null;

    if (!targetArchivedState) {
      if (req.body.batchId) {
        student.batch = req.body.batchId;
        student.batches = [req.body.batchId];
      }

      // Reset student records to fresh state while keeping personal info
      student.attendanceRecords = [];
      student.paymentHistory = [];
      student.dueDate = null;
      student.joinedOn = new Date();

      try {
        await TestResult.deleteMany({ student: student._id });
      } catch (err) {
        console.error("Error clearing TestResult for student:", err);
      }

      try {
        await TestSeriesAttempt.deleteMany({ student: student._id });
      } catch (err) {
        console.error("Error clearing TestSeriesAttempt for student:", err);
      }

      try {
        await Note.updateMany(
          { students: student._id },
          { $pull: { students: student._id } }
        );
      } catch (err) {
        console.error("Error clearing Note assignments for student:", err);
      }

      try {
        await VideoReleaseStudent.deleteMany({ student: student._id });
      } catch (err) {
        console.error("Error clearing VideoReleaseStudent for student:", err);
      }
    }

    await student.save();

    if (!targetArchivedState && student.batch) {
      try {
        const bId = String(student.batch._id || student.batch.id || student.batch);
        const b = await Batch.findById(bId);
        if (b && b.status === "archived") {
          b.status = "active";
          await b.save();
        }
      } catch (_) {}
    }

    try {
      if (student.enrollmentNumber) {
        await deleteCache(`student:dashboard:${student.enrollmentNumber}`);
      }
      await clearCachePattern("teacher:dashboard:*");
      await clearCachePattern("teacher:students:*");
      await clearCachePattern("attendance:batch:*");
      await clearCachePattern("attendance:batch:statusmap:*");
      await invalidateStudentCache(student._id);
    } catch (_) {}

    const populatedStudent = await populateStudent(Student.findById(student._id));
    return res.json(populatedStudent);
  } catch (error) {
    console.error("archiveStudent error:", error);
    return res.status(500).json({ message: "Could not archive student" });
  }
};

export const addPayment = async (req, res) => {
  try {
    if (isHiredTeacher(req.user)) {
      return res.status(403).json({ message: "Access denied. Teachers cannot record payments." });
    }
    if (isReceptionist(req.user) && !isReceptionistFeatureAllowed(req.user, "fees")) {
      return res.status(403).json({ message: "Access denied. Fee collection feature is not enabled for your account." });
    }

    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute)
      : (req.user.institute?._id || req.user.institute || req.user._id);

    const { amount, paymentDate, paymentType, paymentMode, monthsPaid, note, remarks } = req.body;
    const paymentNote = note || remarks || "";
    const effectivePaymentType = (paymentType && allowedFeeTypes.includes(paymentType)) ? paymentType : "monthly";
    const validPaymentModes = ["Cash", "Online", "Cheque", "Card"];
    const effectivePaymentMode = validPaymentModes.includes(paymentMode) ? paymentMode : "Cash";
    const numMonths = Math.max(1, Number(monthsPaid) || 1);

    const student = await Student.findOne({
      _id: req.params.id,
      user: ownerId,
    });

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const numAmount = Number(amount);
    if (amount === undefined || isNaN(numAmount) || numAmount <= 0 || !paymentDate) {
      return res.status(400).json({ message: "Valid payment amount and payment date are required" });
    }

    const currentPaid = Number(student.paidAmount || 0);
    const totalFees = Number(student.totalFees || 0);
    const nextPaidAmount = currentPaid + numAmount;

    if (student.feePlanType !== "monthly" && totalFees > 0 && nextPaidAmount > totalFees) {
      return res.status(400).json({ message: "Paid amount cannot be more than total fees" });
    }

    student.paidAmount = nextPaidAmount;

    const paymentId = crypto.randomUUID();
    const newPaymentRecord = {
      _id: paymentId,
      id: paymentId,
      amount: numAmount,
      paymentDate,
      paymentType: effectivePaymentType,
      paymentMode: effectivePaymentMode,
      monthsPaid: numMonths,
      note: paymentNote,
    };

    if (!Array.isArray(student.paymentHistory)) {
      student.paymentHistory = [];
    }
    student.paymentHistory.unshift(newPaymentRecord);

    if (student.feePlanType === "monthly") {
      try {
        const instId = req.user.institute?._id || req.user.institute || student.user;
        const institute = await Institute.findById(instId).select("flexibleDueDate");
        const isFlexible = institute?.flexibleDueDate === true;

        let baseDate = isFlexible ? new Date(paymentDate) : new Date(student.dueDate || paymentDate);
        if (isNaN(baseDate.getTime())) baseDate = new Date();
        baseDate.setMonth(baseDate.getMonth() + numMonths);
        student.dueDate = baseDate;
      } catch (dErr) {}
    }

    student.pendingAmount = calculatePendingAmount(student);

    // Direct insert into Supabase payments table
    try {
      await supabase.from("payments").insert({
        id: paymentId,
        student_id: String(student._id || student.id),
        amount: numAmount,
        payment_date: paymentDate ? new Date(paymentDate).toISOString() : new Date().toISOString(),
        payment_type: effectivePaymentType,
        payment_mode: effectivePaymentMode,
        months_paid: numMonths,
        note: paymentNote
      });
    } catch (payErr) {
      console.error("Supabase payments insert error:", payErr);
    }

    await student.save();

    try {
      const remaining = student.pendingAmount;
      sendStudentNotification({
        studentIds: [student._id],
        instituteId: req.user.institute?._id || req.user.institute,
        title: "Fee Payment Received",
        message: `Payment of ₹${numAmount} received. Remaining balance: ₹${remaining}.`,
        type: "fee_paid",
        actionUrl: "/student/fees",
        data: { amount: numAmount, remaining },
      });
    } catch (nErr) {}

    try {
      if (student.enrollmentNumber) {
        await deleteCache(`student:dashboard:${student.enrollmentNumber}`);
      }
      await invalidateStudentCache(student._id);
    } catch (cErr) {}

    logInstituteActivity({
      instituteId: ownerId,
      userId: req.user?._id,
      userName: req.user?.name || "Staff",
      userRole: req.user?.role || "teacher",
      action: "PAYMENT_RECORDED",
      category: "payment",
      title: `Payment Recorded: ₹${numAmount}`,
      details: `Received ₹${numAmount} via ${effectivePaymentMode} from ${student.name}`,
      studentId: student._id?.toString(),
      studentName: student.name,
      amount: numAmount,
      metadata: { paymentId, paymentMode: effectivePaymentMode, paymentType: effectivePaymentType },
      ip: req.ip,
    });

    return res.json({
      success: true,
      message: "Payment recorded successfully",
      payment: newPaymentRecord,
      studentId: student._id,
      paidAmount: student.paidAmount,
      pendingAmount: student.pendingAmount,
      totalFees: student.totalFees,
      dueDate: student.dueDate,
    });
  } catch (error) {
    console.error("addPayment error:", error);
    return res.status(500).json({ message: "Could not add payment" });
  }
};

export const markAttendance = async (req, res) => {
  try {
    const { date, status, batchId } = req.body;
    const instituteId = req.user.institute?._id || req.user.institute;
    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute)
      : (req.user.institute?._id || req.user.institute || req.user._id);
    const query = { _id: req.params.id, user: ownerId };

    if (isHiredTeacher(req.user)) {
      const batchIds = await getTeacherAssignedBatchIds(req.user, ownerId);
      const strBatchIds = batchIds.map((b) => String(b));
      query.$or = [
        { batch: { $in: batchIds } },
        { batches: { $in: batchIds } },
        { enrolledBatchIds: { $in: strBatchIds } }
      ];
    } else if (isReceptionist(req.user)) {
      if (!isReceptionistFeatureAllowed(req.user, "attendance")) {
        return res.status(403).json({ message: "Access denied. Attendance feature is not enabled for your account." });
      }
    }

    const student = await Student.findOne(query);

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    if (!date || !["present", "absent", "holiday"].includes(status)) {
      return res.status(400).json({ message: "Date and valid attendance status are required" });
    }

    const targetDateStr = getISTDateStr(date);
    const todayISTStr = getISTDateStr(new Date());
    if (targetDateStr > todayISTStr) {
      return res.status(400).json({ message: "Future attendance marking is not allowed." });
    }
    const targetDay = targetDateStr;

    const targetBatchIdStr = batchId ? String(batchId) : (student.batch ? String(student.batch) : null);

    const existingRecord = (student.attendanceRecords || []).find((record) => {
      if (!record.date) return false;
      const rStr = typeof record.date === "string" ? record.date.substring(0, 10) : new Date(record.date).toISOString().substring(0, 10);
      const matchesDate = rStr === targetDateStr || new Date(record.date).toDateString() === targetDay;
      const matchesBatch = targetBatchIdStr && record.batchId ? String(record.batchId) === targetBatchIdStr : true;
      return matchesDate && matchesBatch;
    });

    if (existingRecord) {
      existingRecord.status = status;
      if (targetBatchIdStr) existingRecord.batchId = targetBatchIdStr;
    } else {
      if (!student.attendanceRecords) student.attendanceRecords = [];
      const newRec = { date: targetDateStr, status };
      if (targetBatchIdStr) newRec.batchId = targetBatchIdStr;
      student.attendanceRecords.unshift(newRec);
    }

    // Sync to Supabase
    try {
      let sbQuery = supabase
        .from("attendance")
        .select("id")
        .eq("student_id", student._id)
        .eq("date", targetDateStr);
      
      if (targetBatchIdStr) {
        sbQuery = sbQuery.eq("batch_id", targetBatchIdStr);
      }

      const { data: existingDbRec } = await sbQuery.maybeSingle();

      if (existingDbRec && existingDbRec.id) {
        await supabase
          .from("attendance")
          .update({ status, ...(targetBatchIdStr ? { batch_id: targetBatchIdStr } : {}) })
          .eq("id", existingDbRec.id);
      } else {
        await supabase
          .from("attendance")
          .insert({
            student_id: student._id,
            date: targetDateStr,
            status,
            ...(targetBatchIdStr ? { batch_id: targetBatchIdStr } : {})
          });
      }
    } catch (dbErr) {
      console.error("Direct attendance table sync error:", dbErr.message);
    }

    await student.save();

    try {
      const formattedStatus = status === "present" ? "Present" : (status === "holiday" ? "Holiday" : "Absent");
      sendStudentNotification({
        studentIds: [student._id],
        instituteId,
        title: status === "holiday" ? "Batch Holiday" : (status === "present" ? "Attendance Marked" : "Attendance Alert"),
        message: status === "holiday"
          ? `Class for ${targetDay} has been marked as a Holiday.`
          : `Your attendance for ${targetDay} has been marked as ${formattedStatus}.`,
        type: "attendance",
        actionUrl: "/student/attendance",
        data: { status, date: targetDay },
      });
    } catch (nErr) {}

    const populatedStudent = await populateStudent(Student.findById(student._id));

    try {
      if (student.enrollmentNumber) {
        await deleteCache(`student:dashboard:${student.enrollmentNumber}`);
      }
      await invalidateStudentCache(student._id);
    } catch (cErr) {}

    let whatsappStatus = { sent: false, reason: "Attendance status is not absent." };

    if (status === "absent") {
      try {
        const actualInstId = req.user.institute?._id ? String(req.user.institute._id) : String(req.user.institute || "");
        let settings = await getCache(`institute:whatsapp_settings:${actualInstId}`);
        if (!settings || Object.keys(settings).length === 0 || settings.absentAlertsEnabled === undefined) {
          const inst = await Institute.findById(actualInstId);
          settings = inst?.whatsappSettings || {};
        }

        const isAlertsEnabled = settings && (settings.absentAlertsEnabled === true || settings.absentAlertsEnabled === "true");

        if (isAlertsEnabled) {
          const dateObj = date ? new Date(date) : new Date();
          const formattedDate = dateObj.toLocaleDateString("en-IN", {
            day: "numeric",
            month: "short",
            year: "numeric",
          });
          const globalTemplates = await getGlobalTemplates();
          const configuredTemplateNames = await getGlobalTemplateNames();
          const absentTemplateName = configuredTemplateNames?.absent || "absent_alert";
          const inst = await Institute.findById(actualInstId);
          const absentContact = inst?.absentContactPhone || inst?.whatsappSettings?.absentContactPhone || inst?.phone || inst?.adminPhone || "";

          const messageText = formatAbsentMessage({
            template: globalTemplates.absent,
            studentName: student.name,
            date: formattedDate,
            instituteName: inst?.name || "Classtech",
            absentContactPhone: absentContact,
          });
          const recipientPhone = student.parentPhone?.trim() || student.phone?.trim();
          if (recipientPhone) {
            const isLegacy3Param = absentTemplateName === "absent_alert";
            const metaParams = isLegacy3Param
              ? [student.name, formattedDate, inst?.name || "Classtech"]
              : [student.name, formattedDate, inst?.name || "Classtech", absentContact];

            const result = await sendMessage(actualInstId, recipientPhone, messageText, "absent_alert", {
              templateName: absentTemplateName,
              parameters: metaParams,
            });
            if (result && result.success) {
              whatsappStatus = { sent: true, reason: "WhatsApp message sent successfully." };
            } else {
              whatsappStatus = { sent: false, reason: result?.message || "Failed to send message via WhatsApp gateway." };
            }
          } else {
            whatsappStatus = { sent: false, reason: "Student does not have parent phone or phone number." };
          }
        } else {
          whatsappStatus = { sent: false, reason: "WhatsApp absent alerts are disabled in settings." };
        }
      } catch (err) {
        console.error("Failed to send WhatsApp absent alert:", err.message);
        whatsappStatus = { sent: false, reason: `Error occurred: ${err.message}` };
      }
    }

    const resObj = {
      ...(typeof populatedStudent.toObject === "function" ? populatedStudent.toObject() : populatedStudent),
      whatsappStatus
    };
    res.json(resObj);
  } catch (error) {
    return res.status(500).json({ message: "Could not update attendance" });
  }
};

export const markBatchAttendance = async (req, res) => {
  try {
    const { batchId, date, records: rawRecords, isHoliday } = req.body;
    const isHolidayBatch = isHoliday === true;
    const records = Array.isArray(rawRecords) ? rawRecords : [];
    if (!batchId || !date || (!isHolidayBatch && records.length === 0)) {
      return res.status(400).json({ message: "Batch ID, date, and student attendance records are required." });
    }

    const rawInst = req.user.institute;
    const instIdStr = rawInst?._id ? String(rawInst._id) : (rawInst ? String(rawInst) : null);
    const instituteId = instIdStr || req.user._id;

    if (isReceptionist(req.user) && !isReceptionistFeatureAllowed(req.user, "attendance")) {
      return res.status(403).json({ message: "Access denied. Attendance feature is not enabled for your account." });
    }

    const ownerId = (req.user.role === "teacher" || isReceptionist(req.user))
      ? (req.user.institute?.adminUser || rawInst?.adminUser || instIdStr || req.user._id)
      : (instIdStr || req.user._id);

    const userIds = [
      ownerId,
      req.user._id,
      req.user.id,
      instIdStr,
      rawInst?.adminUser,
      req.user.institute?.adminUser
    ].filter(Boolean);

    let batchObj = null;
    const isValidIdStr = (str) => str && typeof str === "string" && str.trim().length > 0 && str !== "[object Object]";

    if (isValidIdStr(batchId)) {
      try {
        batchObj = await Batch.findById(batchId);
      } catch (_) {}
    }

    if (!batchObj && batchId) {
      const cleanName = String(batchId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim();
      batchObj = await Batch.findOne({
        user: { $in: userIds },
        name: { $regex: new RegExp(`^${cleanName}$`, "i") }
      });
    }

    const resolvedBatchIdStr = batchObj ? String(batchObj._id || batchObj.id) : String(batchId);
    const resolvedBatchName = batchObj ? batchObj.name : String(batchId);

    const isStrictUuid = (str) => /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(str || "").trim());

    let batchStudents = [];
    if (isStrictUuid(resolvedBatchIdStr)) {
      const queryOr = [
        { batch: resolvedBatchIdStr },
        { batches: resolvedBatchIdStr },
        { enrolledBatchIds: resolvedBatchIdStr }
      ];
      try {
        batchStudents = await Student.find({
          user: { $in: userIds },
          isArchived: { $ne: true },
          $or: queryOr
        });
      } catch (_) {}
    }

    if (!batchStudents || batchStudents.length === 0) {
      const allActive = await Student.find({ user: { $in: userIds }, isArchived: { $ne: true } });
      batchStudents = allActive.filter((s) => isStudentInBatch(s, batchObj, batchId));
    }

    const recordStudentIds = (Array.isArray(records) ? records : [])
      .map(r => String(r.studentId || r.id || r._id || "").trim())
      .filter(id => id.length > 0 && id !== "[object Object]");

    if (batchStudents.length === 0 && recordStudentIds.length > 0) {
      batchStudents = await Student.find({
        _id: { $in: recordStudentIds },
        isArchived: { $ne: true }
      });
    }

    batchStudents = (batchStudents || []).filter(
      (s) => s.isArchived !== true && s.is_archived !== true && String(s.isArchived) !== "true" && String(s.is_archived) !== "true"
    );

    if (batchStudents.length === 0) {
      return res.status(400).json({ message: "No students found in this batch." });
    }

    const targetDateStr = getISTDateStr(date);
    const todayISTStr = getISTDateStr(new Date());
    if (targetDateStr > todayISTStr) {
      return res.status(400).json({ message: "Future attendance marking is not allowed." });
    }

    let isUpdate = false;
    const absentStudents = [];
    const presentStudentIds = [];
    const absentStudentIds = [];
    const studentMap = new Map();
    for (const s of batchStudents) {
      studentMap.set(String(s._id), s);
      if (s.id) studentMap.set(String(s.id), s);
      if (s.enrollmentNumber) studentMap.set(String(s.enrollmentNumber), s);
    }

    const validBatchUuid = toValidUUID(resolvedBatchIdStr);
    const attendanceRowsToUpsert = [];
    const statusMap = {};
    let pCount = 0;
    let aCount = 0;
    let hCount = 0;
    const holidayStudentIds = [];

    const effectiveRecords = isHolidayBatch && records.length === 0
      ? batchStudents.map((s) => ({ studentId: String(s._id || s.id), status: "holiday" }))
      : records;

    for (const item of effectiveRecords) {
      const sIdKey = String(item.studentId || item.id || item._id || "");
      let student = studentMap.get(sIdKey);
      if (!student && mongoose.Types.ObjectId.isValid(sIdKey)) {
        student = await Student.findById(sIdKey);
      }
      if (!student) continue;

      const rawStatus = isHolidayBatch ? "holiday" : String(item.status || "").toLowerCase();
      const newStatus = rawStatus === "present" ? "present" : (rawStatus === "holiday" ? "holiday" : "absent");
      const validStudentUuid = toValidUUID(student._id || student.id);

      const existingRecord = (student.attendanceRecords || []).find((r) => {
        if (!r.date) return false;
        const rStr = typeof r.date === "string" ? r.date.substring(0, 10) : new Date(r.date).toISOString().substring(0, 10);
        const matchesDate = rStr === targetDateStr;
        const matchesBatch = r.batchId
          ? (String(r.batchId) === String(batchId) || String(r.batchId) === resolvedBatchIdStr || String(r.batchId) === resolvedBatchName)
          : true;
        return matchesDate && matchesBatch;
      });

      const wasAlreadyAbsent = existingRecord && existingRecord.status === "absent";
      if (newStatus === "absent" && !wasAlreadyAbsent) {
        absentStudents.push(student);
      }

      if (existingRecord) {
        isUpdate = true;
        existingRecord.status = newStatus;
        if (batchId) existingRecord.batchId = String(batchId);
      } else {
        if (!student.attendanceRecords) student.attendanceRecords = [];
        student.attendanceRecords.unshift({ date: targetDateStr, status: newStatus, batchId: String(batchId) });
      }

      attendanceRowsToUpsert.push({
        student_id: validStudentUuid,
        batch_id: validBatchUuid,
        date: targetDateStr,
        status: newStatus,
      });

      statusMap[validStudentUuid] = newStatus;
      statusMap[String(student._id || student.id)] = newStatus;
      if (newStatus === "present") {
        pCount++;
        presentStudentIds.push(student._id || student.id);
      } else if (newStatus === "holiday") {
        hCount++;
        holidayStudentIds.push(student._id || student.id);
      } else {
        aCount++;
        absentStudentIds.push(student._id || student.id);
      }
    }

    // 1. Bulk upsert all attendance rows in 1 single network call (<100ms)
    if (attendanceRowsToUpsert.length > 0) {
      try {
        const { error: attUpsertErr } = await supabase
          .from("attendance")
          .upsert(attendanceRowsToUpsert, { onConflict: "student_id,batch_id,date" });
        if (attUpsertErr) {
          console.error("Bulk attendance upsert error:", attUpsertErr.message);
        }
      } catch (dbErr) {
        console.error("Direct bulk attendance sync error:", dbErr.message);
      }
    }

    // 2. Sync single aggregated document to Supabase batch_attendance_records table in 1 call
    try {
      await supabase.from("batch_attendance_records").upsert({
        batch_id: validBatchUuid,
        date: targetDateStr,
        attendance_map: statusMap,
        total_count: effectiveRecords.length,
        present_count: pCount,
        absent_count: aCount,
        updated_at: new Date().toISOString()
      }, { onConflict: "batch_id, date" });
      await deleteCache(`attendance:batch:statusmap:${batchId}:${targetDateStr}`);
      await deleteCache(`attendance:batch:statusmap:${validBatchUuid}:${targetDateStr}`);
    } catch (upsertErr) {
      console.error("batch_attendance_records upsert error:", upsertErr.message);
    }

    // Notify students if batch was marked as Holiday
    if (holidayStudentIds.length > 0) {
      try {
        sendStudentNotification({
          studentIds: holidayStudentIds,
          instituteId,
          title: "Batch Holiday",
          message: `Class for ${resolvedBatchName} on ${targetDateStr} has been marked as a Holiday.`,
          type: "attendance",
          actionUrl: "/student/attendance",
          data: { status: "holiday", date: targetDateStr },
        });
      } catch (_) {}
    }

    // Clear dashboard & student cache
    try {
      await clearCachePattern("teacher:dashboard:*");
      await clearCachePattern("teacher:students:*");
      await clearCachePattern("attendance:batch:*");
    } catch (cErr) {}

    const updatedStudents = batchStudents;

    const allHoliday = hCount > 0 && pCount === 0 && aCount === 0;
    const message = allHoliday
      ? "Holiday marked for this batch!"
      : (isUpdate ? "Attendance updated successfully" : "Attendance marked successfully");

    if (req.user.role === "teacher") {
      logTeacherActivity(req.user._id, {
        type: "attendance",
        title: allHoliday ? `Marked Holiday for ${resolvedBatchName}` : `Marked Attendance for ${resolvedBatchName}`,
        details: allHoliday
          ? `Date: ${date} • Holiday (${hCount} Students)`
          : `Date: ${date} • ${effectiveRecords.length} Students (${pCount} Present, ${aCount} Absent${hCount > 0 ? `, ${hCount} Holiday` : ""})`,
        batchId: resolvedBatchIdStr,
        batchName: resolvedBatchName,
      });
    }

    const presCountAll = records.filter(r => r.status === "present").length;
    const absCountAll = records.filter(r => r.status === "absent").length;
    logInstituteActivity({
      instituteId,
      userId: req.user?._id,
      userName: req.user?.name || "Staff",
      userRole: req.user?.role || "teacher",
      action: "ATTENDANCE_MARKED",
      category: "attendance",
      title: `Attendance Marked: ${resolvedBatchName}`,
      details: `${date} • ${presCountAll} Present, ${absCountAll} Absent (${records.length} total) by ${req.user?.name || "Staff"}`,
      batchId: resolvedBatchIdStr,
      batchName: resolvedBatchName,
      metadata: { date, presentCount: presCountAll, absentCount: absCountAll, totalCount: records.length },
      ip: req.ip,
    });

    // Respond immediately to the client so UI is instant and never times out (<200ms)
    res.json({
      success: true,
      message,
      isUpdate,
      students: updatedStudents,
      whatsappStatus: [{ sent: true, reason: "WhatsApp absent alerts dispatched in background." }]
    });

    // Asynchronously dispatch student push notifications and WhatsApp absent alerts in background
    setImmediate(async () => {
      // 1. Bulk push notifications for present/absent students
      try {
        if (presentStudentIds.length > 0) {
          sendStudentNotification({
            studentIds: presentStudentIds,
            instituteId,
            title: "Attendance Marked",
            message: `Your attendance for ${targetDateStr} has been marked as Present.`,
            type: "attendance",
            actionUrl: "/student/attendance",
            data: { status: "present", date: targetDateStr, batchId: batchId ? String(batchId) : "" },
          });
        }
        if (absentStudentIds.length > 0) {
          sendStudentNotification({
            studentIds: absentStudentIds,
            instituteId,
            title: "Attendance Alert",
            message: `Your attendance for ${targetDateStr} has been marked as Absent.`,
            type: "attendance",
            actionUrl: "/student/attendance",
            data: { status: "absent", date: targetDateStr, batchId: batchId ? String(batchId) : "" },
          });
        }
      } catch (notifErr) {
        console.error("Attendance push notification error:", notifErr.message);
      }

      // 2. Invalidate individual student cache
      try {
        await Promise.all(
          batchStudents.map((s) =>
            Promise.all([
              invalidateStudentCache(s._id),
              s.enrollmentNumber ? deleteCache(`student:dashboard:${s.enrollmentNumber}`) : Promise.resolve(),
            ])
          )
        );
      } catch (_) {}
      try {
        const actualInstId = req.user.institute?._id ? String(req.user.institute._id) : String(req.user.institute || "");
        let settings = await getCache(`institute:whatsapp_settings:${actualInstId}`);
        if (!settings || Object.keys(settings).length === 0 || settings.absentAlertsEnabled === undefined) {
          const inst = await Institute.findById(actualInstId);
          settings = inst?.whatsappSettings || {};
        }

        const isAlertsEnabled = settings && (settings.absentAlertsEnabled === true || settings.absentAlertsEnabled === "true");

        if (isAlertsEnabled && absentStudents.length > 0) {
          const dateObj = date ? new Date(date) : new Date();
          const formattedDate = dateObj.toLocaleDateString("en-IN", {
            day: "numeric",
            month: "short",
            year: "numeric",
          });
          const globalTemplates = await getGlobalTemplates();
          const configuredTemplateNames = await getGlobalTemplateNames();
          const absentTemplateName = configuredTemplateNames?.absent || "absent_alert";
          const inst = await Institute.findById(actualInstId);
          const absentContact = inst?.absentContactPhone || inst?.whatsappSettings?.absentContactPhone || inst?.phone || inst?.adminPhone || "";

          for (const student of absentStudents) {
            const recipientPhone = student.parentPhone?.trim() || student.phone?.trim();
            if (!recipientPhone) continue;

            const messageText = formatAbsentMessage({
              template: globalTemplates.absent,
              studentName: student.name,
              date: formattedDate,
              instituteName: inst?.name || "Classtech",
              absentContactPhone: absentContact,
            });

            try {
              console.log(`[Background WhatsApp] Sending absent alert to ${student.name} at ${recipientPhone}...`);
              const isLegacy3Param = absentTemplateName === "absent_alert";
              const metaParams = isLegacy3Param
                ? [student.name, formattedDate, inst?.name || "Classtech"]
                : [student.name, formattedDate, inst?.name || "Classtech", absentContact];

              await sendMessage(actualInstId, recipientPhone, messageText, "absent_alert", {
                templateName: absentTemplateName,
                parameters: metaParams,
              });
              await new Promise((r) => setTimeout(r, 150));
            } catch (wErr) {
              console.error(`[Background WhatsApp Error] Failed sending to ${student.name}:`, wErr.message);
            }
          }
        }
      } catch (bgErr) {
        console.error("WhatsApp batch background dispatch error:", bgErr.message);
      }
    });

  } catch (error) {
    console.error("markBatchAttendance error:", error);
    return res.status(500).json({ message: "Could not submit attendance." });
  }
};

export const getStudentSyncData = async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("Surrogate-Control", "no-store");

    const studentEnrollment = req.student?.enrollmentNumber || req.students[0]?.enrollmentNumber || req.studentEmail;
    const cacheKey = `student:sync:${studentEnrollment}`;
    
    if (req.query.nocache !== "true" && req.query.refresh !== "true") {
      const cachedData = await getCache(cacheKey);
      if (cachedData) {
        return res.json(cachedData);
      }
    }

    const students = req.students || (req.student ? [req.student] : []);
    const siblings = [];
    const delinkedSiblings = [];
    const activeEnrollmentSet = new Set();

    for (const student of students) {
      let studentStreakCount = 0;
      let studentLongestStreak = 0;
      try {
        const sStreak = await StudentStreak.findOne({ studentId: student._id || student.id });
        if (sStreak) {
          studentStreakCount = sStreak.currentStreak || 0;
          studentLongestStreak = sStreak.longestStreak || studentStreakCount;
        }
      } catch (_) {}

      const isArchived = isStudentArchivedRecord(student);
      let institute = null;

      if (!isArchived && student.user) {
        institute = await Institute.findById(student.user).select(
          "_id name status subscriptionEnd brandingEnabled logoUrl themeColor allowedFeatures adminUser upiId aiEnabled aiStudentEnabled"
        );
        if (!institute) {
          institute = await Institute.findOne({ adminUser: student.user }).select(
            "_id name status subscriptionEnd brandingEnabled logoUrl themeColor allowedFeatures adminUser upiId aiEnabled aiStudentEnabled"
          );
        }
        if (!institute) {
          const uDoc = await User.findById(student.user).select("institute");
          if (uDoc && uDoc.institute) {
            institute = await Institute.findById(uDoc.institute).select(
              "_id name status subscriptionEnd brandingEnabled logoUrl themeColor allowedFeatures adminUser upiId aiEnabled aiStudentEnabled"
            );
          }
        }
      }

      const isExpired = !institute || isSubscriptionExpired(institute);

      if (isArchived || isExpired) {
        // Direct / Independent D2C Student, Archived student, or Student whose Institute subscription has expired:
        // Delink completely and show AI Student Dashboard with zero institute-related info.
        delinkedSiblings.push(buildDelinkedClassEntry(student, studentStreakCount, studentLongestStreak));
        continue;
      }

      if (student.enrollmentNumber) {
        activeEnrollmentSet.add(String(student.enrollmentNumber).trim());
      }

      const academyAdmin = institute.adminUser
        ? await User.findById(institute.adminUser).select("name email")
        : null;

      const instituteId = institute._id;

      let rawBatches = [];
      if (Array.isArray(student.batches) && student.batches.length > 0) {
        rawBatches.push(...student.batches);
      }
      if (student.batch) {
        rawBatches.push(student.batch);
      }
      if (rawBatches.length === 0) {
        rawBatches = [null];
      }

      const batchMap = new Map();
      for (const b of rawBatches) {
        const bKey = b ? String(b._id || b.id || b) : "unassigned";
        if (!batchMap.has(bKey)) {
          batchMap.set(bKey, b);
        }
      }
      const uniqueBatches = Array.from(batchMap.values());

      // Hoist institute notes fetch outside the per-batch loop (1 query instead of N queries)
      const allInstNotes = await Note.find({
        institute: instituteId,
      })
        .select("_id targetType target_type batch batch_id batches batch_ids students student_ids title subject createdAt fileUrl")
        .sort({ createdAt: -1 })
        .limit(100)
        .catch(() => []);

      for (const currentBatchItem of uniqueBatches) {
        let batch = typeof currentBatchItem === "object" ? currentBatchItem : null;
        if (!batch && currentBatchItem && currentBatchItem !== "unassigned") {
          batch = await Batch.findById(currentBatchItem).select("name scheduleDays startTime endTime teacher");
        }

        let teacherName = academyAdmin ? academyAdmin.name : institute.name;
        if (batch && batch.teacher) {
          if (batch.teacher.name) {
            teacherName = batch.teacher.name;
          } else {
            const teacherUser = await User.findById(batch.teacher).select("name");
            if (teacherUser) {
              teacherName = teacherUser.name;
            }
          }
        }

        const currentBatchIdVal = batch ? (batch._id || batch.id) : null;

        const studentBatchIds = [];
        if (student.batch) studentBatchIds.push(String(student.batch._id || student.batch.id || student.batch));
        if (student.batchId) studentBatchIds.push(String(student.batchId));
        if (student.batch_id) studentBatchIds.push(String(student.batch_id));
        if (Array.isArray(student.batches)) student.batches.forEach((b) => studentBatchIds.push(String(b._id || b.id || b)));
        if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));
        if (Array.isArray(student.batchIds)) student.batchIds.forEach((b) => studentBatchIds.push(String(b)));
        if (Array.isArray(student.batch_ids)) student.batch_ids.forEach((b) => studentBatchIds.push(String(b)));
        const activeStudentBatchIdsSet = new Set(studentBatchIds.filter(Boolean));
        const stIdStr = String(student._id || student.id || "").trim();

        const siblingNotesList = (allInstNotes || []).filter((n) => {
          if (!n) return false;
          const targetType = (n.targetType || n.target_type || "").toLowerCase();
          if (targetType === "student") {
            const stList = [...(n.students || []), ...(n.student_ids || [])].map((s) => String(s._id || s.id || s));
            return stList.includes(stIdStr);
          }
          if (targetType === "all" || !targetType) return true;

          const noteBatchIds = [];
          if (n.batch_id) noteBatchIds.push(String(n.batch_id));
          if (n.batch) noteBatchIds.push(String(n.batch._id || n.batch.id || n.batch));
          if (Array.isArray(n.batch_ids)) n.batch_ids.forEach((b) => noteBatchIds.push(String(b)));
          if (Array.isArray(n.batches)) n.batches.forEach((b) => noteBatchIds.push(String(b._id || b.id || b)));

          const cleanNoteBatchIds = Array.from(new Set(noteBatchIds.filter(Boolean)));
          if (cleanNoteBatchIds.length === 0) return true;
          if (activeStudentBatchIdsSet.size === 0) return true;

          return cleanNoteBatchIds.some((bId) => activeStudentBatchIdsSet.has(bId));
        });

        const totalNotesCount = siblingNotesList.length;
        const notes = siblingNotesList.slice(0, 3);

        const [notices, totalNoticesCount] = await Promise.all([
          Notice.find({
            institute: instituteId,
            $or: [
              { targetType: "all" },
              { targetType: "batch", batches: currentBatchIdVal },
              { targetType: "batch", batch: currentBatchIdVal },
              { targetType: "student", students: student._id },
              { targetType: null },
            ],
          })
            .select("_id title content noticeType createdAt holidayDate originalTime rescheduledDate rescheduledTime")
            .sort({ createdAt: -1 })
            .limit(3),
          Notice.countDocuments({
            institute: instituteId,
            $or: [
              { targetType: "all" },
              { targetType: "batch", batches: currentBatchIdVal },
              { targetType: "batch", batch: currentBatchIdVal },
              { targetType: "student", students: student._id },
              { targetType: null },
            ],
          }),
        ]);

        const rawAttendance = student.attendanceRecords || student.attendance || [];
        const batchAttendanceRecords = currentBatchIdVal
          ? rawAttendance.filter((a) => !a.batchId || String(a.batchId) === String(currentBatchIdVal))
          : rawAttendance;

        const totalClasses = batchAttendanceRecords.length;
        const presentCount = batchAttendanceRecords.filter((a) => a.status === "present").length;
        const absentCount = batchAttendanceRecords.filter((a) => a.status === "absent").length;
        const attendancePercentage = totalClasses > 0 ? Number(((presentCount / totalClasses) * 100).toFixed(1)) : 100;

        const totalFees = Number(student.totalFees || 0);
        const paidFees = (student.paymentHistory || []).reduce((sum, p) => sum + Number(p.amount || 0), 0);
        const pendingFees = Math.max(0, totalFees - paidFees);

        const timetable = batch
          ? {
              batchName: batch.name,
              scheduleDays: batch.scheduleDays || [],
              startTime: batch.startTime,
              endTime: batch.endTime,
            }
          : null;

        const sBatchId = currentBatchIdVal ? String(currentBatchIdVal) : (student.batch ? String(student.batch._id || student.batch.id || student.batch) : "");
        const sBatchIdsList = [];
        if (sBatchId) sBatchIdsList.push(sBatchId);
        if (Array.isArray(student.batches)) student.batches.forEach((b) => sBatchIdsList.push(String(b._id || b.id || b)));
        if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => sBatchIdsList.push(String(b)));
        const cleanSBatchIdsList = Array.from(new Set(sBatchIdsList.filter(Boolean)));

        const sDashType = student.dashboard_type || student.dashboardType || institute.student_dashboard_type || institute.studentDashboardType || "new";

        siblings.push({
          studentId: student._id,
          enrollmentNumber: student.enrollmentNumber,
          dashboard_type: sDashType,
          dashboardType: sDashType,
          batchId: sBatchId,
          batch_id: sBatchId,
          batchIds: cleanSBatchIdsList,
          batch_ids: cleanSBatchIdsList,
          student: {
            id: student._id,
            name: student.name,
            email: student.email,
            phone: student.phone,
            parentName: student.parentName || "",
            parentPhone: student.parentPhone || "",
            enrollmentNumber: student.enrollmentNumber,
            profilePicture: student.profilePicture || "",
            avatar: student.avatar || student.customFields?.avatar || "",
            dashboard_type: sDashType,
            dashboardType: sDashType,
            batchId: sBatchId,
            batch_id: sBatchId,
            batchIds: cleanSBatchIdsList,
            batch_ids: cleanSBatchIdsList,
            address: student.address || "",
            currentClass: student.currentClass || student.class || "",
            targetExam: student.targetExam || "",
            goal: student.goal || student.target_goal || student.customFields?.goal || student.targetExam || "NEET",
            target_goal: student.target_goal || student.goal || student.customFields?.goal || "NEET",
            totalFees: totalFees,
            paidFees: paidFees,
            pendingFees: pendingFees,
            feePlanType: student.feePlanType || "monthly",
            dueDate: student.dueDate || null,
            streak: studentStreakCount,
            streakDays: studentStreakCount,
            currentStreak: studentStreakCount,
            longestStreak: studentLongestStreak,
            flashcards_limit: student.flashcards_limit ?? student.flashcardsLimit ?? 25,
            flashcardsLimit: student.flashcards_limit ?? student.flashcardsLimit ?? 25,
            flashcards_created: student.flashcards_created ?? student.flashcardsCreated ?? 0,
            flashcardsCreated: student.flashcards_created ?? student.flashcardsCreated ?? 0,
            flashcards_remaining: Math.max(0, (student.flashcards_limit ?? student.flashcardsLimit ?? 25) - (student.flashcards_created ?? student.flashcardsCreated ?? 0)),
            flashcardsRemaining: Math.max(0, (student.flashcards_limit ?? student.flashcardsLimit ?? 25) - (student.flashcards_created ?? student.flashcardsCreated ?? 0)),
            plan_tier: student.plan_tier || student.planTier || "free",
            planTier: student.plan_tier || student.planTier || "free",
          },
          flashcards_limit: student.flashcards_limit ?? student.flashcardsLimit ?? 25,
          flashcardsLimit: student.flashcards_limit ?? student.flashcardsLimit ?? 25,
          flashcards_created: student.flashcards_created ?? student.flashcardsCreated ?? 0,
          flashcardsCreated: student.flashcards_created ?? student.flashcardsCreated ?? 0,
          flashcards_remaining: Math.max(0, (student.flashcards_limit ?? student.flashcardsLimit ?? 25) - (student.flashcards_created ?? student.flashcardsCreated ?? 0)),
          flashcardsRemaining: Math.max(0, (student.flashcards_limit ?? student.flashcardsLimit ?? 25) - (student.flashcards_created ?? student.flashcardsCreated ?? 0)),
          plan_tier: student.plan_tier || student.planTier || "free",
          planTier: student.plan_tier || student.planTier || "free",
          streak: studentStreakCount,
          streakDays: studentStreakCount,
          currentStreak: studentStreakCount,
          longestStreak: studentLongestStreak,
          teacherName,
          instituteName: institute.name,
          upiId: institute.upiId || "",
          upi_id: institute.upiId || "",
          batchName: batch ? batch.name : "Unassigned",
          brandingEnabled: institute.brandingEnabled !== false,
          logoUrl: (institute.brandingEnabled !== false) ? (institute.logoUrl || null) : null,
          themeColor: (institute.brandingEnabled !== false) ? (institute.themeColor || "#4C3FBE") : "#4C3FBE",
          allowedFeatures: institute.allowedFeatures || ["attendance", "notes", "marks", "tests", "whatsapp"],
          aiEnabled: institute.aiEnabled !== false,
          aiStudentEnabled: institute.aiStudentEnabled === true,

          // Clean Summary Section requested by user
          summary: {
            enrollmentNumber: student.enrollmentNumber,
            attendance: {
              totalClasses,
              presentCount,
              absentCount,
              attendancePercentage,
            },
            fees: {
              totalFees,
              paidFees,
              pendingFees,
              feePlanType: student.feePlanType || "monthly",
              dueDate: student.dueDate || null,
            },
            studyNotesCount: totalNotesCount,
            noticeBoardCount: totalNoticesCount,
            classSchedule: timetable,
          },

          notices: notices || [],
          timetable: timetable,
        });
      }
    }

    // Merge delinked entries when a student has no active institute enrollment
    const seenDelinkedIds = new Set();
    for (const dEntry of delinkedSiblings) {
      const enr = String(dEntry.enrollmentNumber || "").trim();
      const sid = String(dEntry.studentId || "").trim();
      if (enr && activeEnrollmentSet.has(enr)) continue;
      if (sid && seenDelinkedIds.has(sid)) continue;
      if (sid) seenDelinkedIds.add(sid);
      siblings.push(dEntry);
    }

    let siblingProfiles = [];
    try {
      const siblingProfilesQuery = [];
      const phonesSet = new Set();
      const emailsSet = new Set();
      const enrollmentsSet = new Set();

      const allRecords = [...(req.students || []), ...(req.student ? [req.student] : [])];
      allRecords.forEach((s) => {
        if (s && s.email && String(s.email).trim()) emailsSet.add(String(s.email).toLowerCase().trim());
        if (s && s.phone && String(s.phone).trim()) phonesSet.add(String(s.phone).trim());
        if (s && s.parentPhone && String(s.parentPhone).trim()) phonesSet.add(String(s.parentPhone).trim());
        if (s && s.enrollmentNumber) enrollmentsSet.add(String(s.enrollmentNumber).trim());
      });

      emailsSet.forEach((e) => siblingProfilesQuery.push({ email: e }));
      phonesSet.forEach((p) => {
        siblingProfilesQuery.push({ phone: p });
        siblingProfilesQuery.push({ parentPhone: p });
        const clean = String(p).replace(/\D/g, "");
        if (clean.length >= 7) {
          const last10 = clean.slice(-10);
          siblingProfilesQuery.push({ phone: { $regex: last10 + "$", $options: "i" } });
          siblingProfilesQuery.push({ parentPhone: { $regex: last10 + "$", $options: "i" } });
        }
      });
      enrollmentsSet.forEach((enr) => siblingProfilesQuery.push({ enrollmentNumber: enr }));

      if (siblingProfilesQuery.length > 0) {
        const allSiblingStudents = await Student.find({
          $or: siblingProfilesQuery
        }).select("name enrollmentNumber email phone parentPhone user batch batches enrolledBatchIds isArchived is_archived");

        const profilesMap = new Map();
        allSiblingStudents.forEach((s) => {
          if (s && s.enrollmentNumber && !profilesMap.has(s.enrollmentNumber)) {
            const isDelinkedSibling =
              isStudentArchivedRecord(s) || !activeEnrollmentSet.has(String(s.enrollmentNumber).trim());
            const sbId = isDelinkedSibling ? "" : String(s.batch?._id || s.batch?.id || s.batch || "");
            const sbIds = [];
            if (!isDelinkedSibling) {
              if (sbId) sbIds.push(sbId);
              if (Array.isArray(s.batches)) s.batches.forEach((b) => sbIds.push(String(b._id || b.id || b)));
              if (Array.isArray(s.enrolledBatchIds)) s.enrolledBatchIds.forEach((b) => sbIds.push(String(b)));
            }
            const cleanSbIds = Array.from(new Set(sbIds.filter(Boolean)));

            profilesMap.set(s.enrollmentNumber, {
              id: s._id || s.id,
              name: s.name,
              enrollmentNumber: s.enrollmentNumber,
              email: s.email || "",
              phone: s.phone || s.parentPhone || "",
              isDirectStudent: isDelinkedSibling,
              student_type: isDelinkedSibling ? "independent_direct" : "institute_enrolled",
              batchId: sbId,
              batch_id: sbId,
              batchIds: cleanSbIds,
              batch_ids: cleanSbIds,
            });
          }
        });
        siblingProfiles = Array.from(profilesMap.values());
      }
    } catch (siblingErr) {
      console.error("Error fetching sibling profiles in getStudentSyncData:", siblingErr);
    }

    const defaultDashType = (siblings && siblings[0] && (siblings[0].dashboard_type || siblings[0].dashboardType)) || "new";
    const primaryIsDirect = Boolean(siblings && siblings[0] && (siblings[0].isDirectStudent || siblings[0].is_direct_student));
    const primaryStudentType =
      (siblings && siblings[0] && (siblings[0].student_type || siblings[0].studentType)) ||
      (primaryIsDirect ? "independent_direct" : "institute_enrolled");
    const primaryStreak = (siblings && siblings[0] && (siblings[0].streakDays || siblings[0].currentStreak || siblings[0].streak)) || 0;
    const primaryLongest = (siblings && siblings[0] && (siblings[0].longestStreak || siblings[0].streakDays || siblings[0].currentStreak)) || 0;

    const responsePayload = {
      isSyncSummary: true,
      dashboard_type: defaultDashType,
      dashboardType: defaultDashType,
      student_type: primaryStudentType,
      studentType: primaryStudentType,
      isDirectStudent: primaryIsDirect,
      is_direct_student: primaryIsDirect,
      isDelinked: Boolean(siblings && siblings[0] && siblings[0].isDelinked),
      streak: primaryStreak,
      streakDays: primaryStreak,
      currentStreak: primaryStreak,
      longestStreak: primaryLongest,
      flashcards_limit: (siblings && siblings[0] && (siblings[0].student?.flashcards_limit ?? siblings[0].flashcards_limit)) ?? 25,
      flashcardsLimit: (siblings && siblings[0] && (siblings[0].student?.flashcards_limit ?? siblings[0].flashcards_limit)) ?? 25,
      flashcards_created: (siblings && siblings[0] && (siblings[0].student?.flashcards_created ?? siblings[0].flashcards_created)) ?? 0,
      flashcardsCreated: (siblings && siblings[0] && (siblings[0].student?.flashcards_created ?? siblings[0].flashcards_created)) ?? 0,
      flashcards_remaining: Math.max(0, ((siblings && siblings[0] && (siblings[0].student?.flashcards_limit ?? siblings[0].flashcards_limit)) ?? 25) - ((siblings && siblings[0] && (siblings[0].student?.flashcards_created ?? siblings[0].flashcards_created)) ?? 0)),
      flashcardsRemaining: Math.max(0, ((siblings && siblings[0] && (siblings[0].student?.flashcards_limit ?? siblings[0].flashcards_limit)) ?? 25) - ((siblings && siblings[0] && (siblings[0].student?.flashcards_created ?? siblings[0].flashcards_created)) ?? 0)),
      plan_tier: (siblings && siblings[0] && (siblings[0].student?.plan_tier ?? siblings[0].plan_tier)) ?? "free",
      planTier: (siblings && siblings[0] && (siblings[0].student?.plan_tier ?? siblings[0].plan_tier)) ?? "free",
      siblings: siblings,
      classes: siblings,
      siblingProfiles: siblingProfiles,
    };

    await setCache(cacheKey, responsePayload, 300);

    return res.json(responsePayload);
  } catch (error) {
    console.error("getStudentSyncData error:", error);
    return res.status(500).json({ message: "Server error fetching student sync summary data" });
  }
};

export const getStudentAttendance = async (req, res) => {
  try {
    const students = req.students || (req.student ? [req.student] : []);
    if (!students || students.length === 0) {
      return res.json({ success: true, attendanceMap: {} });
    }

    const attendanceMap = {};
    for (const student of students) {
      const stIdStr = String(student._id || student.id || "").trim();
      if (!stIdStr) continue;
      if (isStudentArchivedRecord(student) || !student.user) {
        attendanceMap[stIdStr] = [];
        continue;
      }
      let inst = await Institute.findById(student.user).select("status subscriptionEnd").catch(() => null);
      if (!inst) {
        inst = await Institute.findOne({ adminUser: student.user }).select("status subscriptionEnd").catch(() => null);
      }
      if (!inst || isSubscriptionExpired(inst)) {
        attendanceMap[stIdStr] = [];
        continue;
      }
      const rawAttendance = student.attendanceRecords || student.attendance || [];
      attendanceMap[stIdStr] = Array.isArray(rawAttendance) ? rawAttendance : [];
    }

    return res.json({ success: true, attendanceMap });
  } catch (error) {
    console.error("getStudentAttendance error:", error);
    return res.status(500).json({ message: "Error fetching attendance" });
  }
};

export const getStudentNotes = async (req, res) => {
  try {
    const students = req.students || (req.student ? [req.student] : []);
    if (!students || students.length === 0) {
      return res.json({ success: true, notesMap: {} });
    }

    const notesMap = {};

    for (const student of students) {
      const stIdStr = String(student._id || student.id || "").trim();
      if (isStudentArchivedRecord(student)) {
        notesMap[stIdStr] = [];
        continue;
      }

      const studentBatchIds = [];
      if (student.batch) studentBatchIds.push(String(student.batch._id || student.batch.id || student.batch));
      if (student.batchId) studentBatchIds.push(String(student.batchId));
      if (student.batch_id) studentBatchIds.push(String(student.batch_id));
      if (Array.isArray(student.batches)) student.batches.forEach((b) => studentBatchIds.push(String(b._id || b.id || b)));
      if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));
      if (Array.isArray(student.batchIds)) student.batchIds.forEach((b) => studentBatchIds.push(String(b)));
      if (Array.isArray(student.batch_ids)) student.batch_ids.forEach((b) => studentBatchIds.push(String(b)));
      const activeStudentBatchIds = Array.from(new Set(studentBatchIds.filter(Boolean)));
      const activeBatchIdsSet = new Set(activeStudentBatchIds);

      const instQueryIds = [];
      let canIncludeInstituteNotes = false;
      if (student.user) {
        instQueryIds.push(student.user);
        try {
          let institute = await Institute.findById(student.user).select("_id adminUser status subscriptionEnd");
          if (!institute) {
            institute = await Institute.findOne({ adminUser: student.user }).select("_id adminUser status subscriptionEnd");
          }
          if (!institute) {
            const uDoc = await User.findById(student.user).select("institute");
            if (uDoc && uDoc.institute) {
              institute = await Institute.findById(uDoc.institute).select("_id adminUser status subscriptionEnd");
            }
          }
          if (institute && !isSubscriptionExpired(institute)) {
            canIncludeInstituteNotes = true;
            instQueryIds.push(String(institute._id));
            if (institute.adminUser) instQueryIds.push(String(institute.adminUser));
          }
        } catch (_) {}
      }
      const cleanInstIds = canIncludeInstituteNotes
        ? Array.from(new Set(instQueryIds.filter(Boolean)))
        : [];

      const noteOrClauses = [
        { students: student._id || student.id },
        { student_ids: student._id || student.id },
      ];
      if (cleanInstIds.length > 0) {
        noteOrClauses.unshift({ institute: { $in: cleanInstIds } });
      }

      const studentNotes = await Note.find({ $or: noteOrClauses })
        .sort({ createdAt: -1 })
        .populate("batch", "name");

      const isNoteForStudent = (n) => {
        if (!n) return false;
        const targetType = (n.targetType || n.target_type || "").toLowerCase();
        if (targetType === "student") {
          const stList = [...(n.students || []), ...(n.student_ids || [])].map((s) => String(s._id || s.id || s));
          return stList.includes(stIdStr);
        }
        if (targetType === "all" || !targetType) return true;

        const noteBatchIds = [];
        if (n.batch_id) noteBatchIds.push(String(n.batch_id));
        if (n.batch) noteBatchIds.push(String(n.batch._id || n.batch.id || n.batch));
        if (Array.isArray(n.batch_ids)) n.batch_ids.forEach((b) => noteBatchIds.push(String(b)));
        if (Array.isArray(n.batches)) n.batches.forEach((b) => noteBatchIds.push(String(b._id || b.id || b)));

        const cleanNoteBatchIds = Array.from(new Set(noteBatchIds.filter(Boolean)));
        if (cleanNoteBatchIds.length === 0) return true;
        if (activeBatchIdsSet.size === 0) return true;

        return cleanNoteBatchIds.some((bId) => activeBatchIdsSet.has(bId));
      };

      // Check ClassTech Pass status & pass-claimed orders via shared passAccessService
      const sIdCandidates = normalizeStudentIds([student._id, student.id, stIdStr]);
      const passAccess = await getStudentPassAccessState(sIdCandidates);

      const filteredNotes = (studentNotes || []).filter(isNoteForStudent).map((n) => {
        const nObj = typeof n.toObject === "function" ? n.toObject() : { ...n };
        const isPassLocked = isNotePassLocked(passAccess, nObj);
        const pubId = String(nObj.pdfPublicId || nObj.pdf_public_id || "").trim();
        const url = String(nObj.pdfUrl || nObj.pdf_url || nObj.file_url || "").trim();
        const unlockedViaPass =
          pubId.startsWith("store_pass_") ||
          pubId.includes("PASS-") ||
          passAccess.passClaimedNoteOrderNumbers.some((oNum) => oNum && pubId.includes(oNum)) ||
          (Boolean(url) && passAccess.passClaimedNoteUrls.has(url));

        // Resolve Store metadata (subject, topic, notesType, goal) from Note columns or linked Order/Product
        let matchedMeta = null;
        if (url && passAccess.noteMetadataByUrl.has(url)) {
          matchedMeta = passAccess.noteMetadataByUrl.get(url);
        }
        if (!matchedMeta && pubId) {
          for (const [oNum, meta] of passAccess.noteMetadataByOrderNumber.entries()) {
            if (oNum && pubId.includes(oNum)) {
              matchedMeta = meta;
              break;
            }
          }
        }

        const isStoreNote =
          pubId.startsWith("store_") ||
          pubId.includes("PASS-") ||
          pubId.includes("ORD-") ||
          nObj.isPurchased === true ||
          nObj.is_purchased === true ||
          unlockedViaPass ||
          Boolean(matchedMeta);

        const isInstituteNote = !isStoreNote;
        const resolvedSubject = String(nObj.subject || matchedMeta?.subject || (isInstituteNote ? "Institute Notes" : "General")).trim() || "General";
        const resolvedTopic = String(nObj.topic || nObj.chapter || matchedMeta?.topic || "").trim();
        const resolvedNotesType = String(
          nObj.notesType || nObj.notes_type || matchedMeta?.notesType || nObj.type || "Chapter Notes"
        ).trim() || "Chapter Notes";
        const resolvedGoal = String(nObj.goal || matchedMeta?.goal || nObj.category || "").trim();

        return {
          ...nObj,
          subject: resolvedSubject,
          topic: resolvedTopic,
          chapter: resolvedTopic,
          notesType: resolvedNotesType,
          materialType: resolvedNotesType,
          goal: resolvedGoal,
          isInstituteNote,
          unlockedViaPass,
          isPassLocked,
          passExpired: isPassLocked,
        };
      });

      // Also synthesize any paid Store digital items (Notes, Mind Maps, PYQs, Formulas, custom)
      // directly from orders so direct students or orders where Note.create was skipped always see them in Notes.
      try {
        const existingUrls = new Set(
          filteredNotes
            .map((n) => String(n.pdfUrl || n.pdf_url || n.file_url || "").trim())
            .filter(Boolean)
        );
        const existingTitles = new Set(
          filteredNotes
            .map((n) => String(n.title || "").trim().toLowerCase())
            .filter(Boolean)
        );
        const { data: paidOrders } = await supabase
          .from("orders")
          .select("id, order_number, payment_method, items, created_at")
          .in("student_id", sIdCandidates)
          .eq("payment_status", "paid")
          .order("created_at", { ascending: false });

        for (const ord of paidOrders || []) {
          const isPassOrder =
            String(ord.payment_method || "").toLowerCase() === "classtech_pass" ||
            String(ord.order_number || "").startsWith("PASS-");
          const passLocked = isPassOrder && !passAccess.hasActivePass;
          const items = Array.isArray(ord.items) ? ord.items : [];
          items.forEach((it, idx) => {
            const pType = String(it?.productType || it?.product_type || "").toLowerCase();
            if (
              pType === "test_series" ||
              pType === "flashcards" ||
              pType === "flashcard" ||
              pType === "offline" ||
              pType === "classtech_pass" ||
              it?.isDigital === false
            ) {
              return;
            }
            const url = String(
              it?.notesPdfUrl || it?.notes_pdf_url || it?.digitalFileUrl || it?.digital_file_url || ""
            ).trim();
            if (!url) return;
            const title = String(it?.notesTitle || it?.title || "Study Material").trim();
            if (existingUrls.has(url) || existingTitles.has(title.toLowerCase())) return;
            existingUrls.add(url);
            existingTitles.add(title.toLowerCase());

            const metaFromPass =
              (url && passAccess.noteMetadataByUrl.get(url)) ||
              passAccess.noteMetadataByOrderNumber.get(ord.order_number) ||
              null;

            const matType =
              String(it?.notesType || it?.notes_type || metaFromPass?.notesType || "").trim() ||
              (pType === "mind_maps"
                ? "Mind Maps"
                : pType === "pyqs"
                ? "PYQs"
                : pType === "formulas"
                ? "Formulas"
                : "Chapter Notes");

            const resolvedSubject =
              String(it?.subject || metaFromPass?.subject || "General").trim() || "General";
            const resolvedTopic = String(it?.topic || metaFromPass?.topic || "").trim();

            filteredNotes.unshift({
              id: `order_${ord.id}_${idx}`,
              _id: `order_${ord.id}_${idx}`,
              title,
              pdfUrl: url,
              pdf_url: url,
              file_url: url,
              pdfPublicId: `store_${ord.order_number}`,
              subject: resolvedSubject,
              topic: resolvedTopic,
              chapter: resolvedTopic,
              notesType: matType,
              materialType: matType,
              type: matType,
              goal: String(it?.goal || metaFromPass?.goal || "").trim(),
              category: "Store Notes",
              isPurchased: true,
              isInstituteNote: false,
              unlockedViaPass: isPassOrder,
              isPassLocked: passLocked,
              passExpired: passLocked,
              createdAt: ord.created_at,
              created_at: ord.created_at,
            });
          });
        }
      } catch (ordSyncErr) {
        console.warn("getStudentNotes paid orders fallback notice:", ordSyncErr.message);
      }

      notesMap[stIdStr] = filteredNotes;
    }

    return res.json({
      success: true,
      notesMap,
    });
  } catch (error) {
    console.error("getStudentNotes error:", error);
    return res.status(500).json({ message: "Error fetching notes" });
  }
};

export const getStudentTestMarks = async (req, res) => {
  try {
    const students = req.students || (req.student ? [req.student] : []);
    if (!students || students.length === 0) {
      return res.json({ success: true, testResultsMap: {} });
    }

    const testResultsMap = {};

    for (const student of students) {
      const stIdStr = String(student._id || student.id || "").trim();

      const instQueryIds = [student.user];
      try {
        let institute = await Institute.findById(student.user).select("_id adminUser");
        if (!institute) {
          institute = await Institute.findOne({ adminUser: student.user }).select("_id adminUser");
        }
        if (institute) {
          instQueryIds.push(String(institute._id));
          if (institute.adminUser) instQueryIds.push(String(institute.adminUser));
        }
      } catch (_) {}
      const cleanInstIds = Array.from(new Set(instQueryIds.filter(Boolean)));

      let rawTestResults = [];
      try {
        rawTestResults = await TestResult.find({
          $or: [
            { student: student._id },
            { student: stIdStr },
            { student_id: stIdStr },
            { studentId: stIdStr }
          ]
        }).sort({ createdAt: -1 });
      } catch (_) {}

      const filteredTestResults = (rawTestResults || [])
        .filter((t) => {
          if (!t) return false;
          const tStId = String(t.student?._id || t.student?.id || t.student || t.student_id || t.studentId || "").trim();
          return tStId && stIdStr && tStId.toLowerCase() === stIdStr.toLowerCase();
        })
        .map((t) => {
          const doc = typeof t.toObject === "function" ? t.toObject() : (typeof t.toJSON === "function" ? t.toJSON() : { ...t });
          const sc = doc.score ?? doc.marksObtained;
          const isAbsent = doc.isAbsent === true || sc === -1 || Number(sc) === -1 || String(sc).toLowerCase() === "absent" || String(sc).toLowerCase() === "a";
          if (isAbsent) {
            doc.score = "Absent";
            doc.marksObtained = "Absent";
            doc.isAbsent = true;
          }
          return doc;
        });

      let sbResults = [];
      try {
        const { supabase: sb } = await import("../utils/supabase.js");
        const { readTestsMetadata } = await import("../utils/supabaseModel.js");
        const testsMeta = readTestsMetadata() || {};

        const { data: supabaseRows } = await sb
          .from("test_marks")
          .select("*")
          .in("institute_id", cleanInstIds.map(String));

        if (Array.isArray(supabaseRows)) {
          const stEnrStr = String(student.enrollmentNumber || "").trim().toLowerCase();
          const targetIdLower = stIdStr.toLowerCase();

          for (const row of supabaseRows) {
            const marksObj = row.marks && typeof row.marks === "object" ? row.marks : {};
            const meta = testsMeta[row.id] || {};

            for (const [k, val] of Object.entries(marksObj)) {
              const kLower = String(k).trim().toLowerCase();
              if (kLower === targetIdLower || (stEnrStr && kLower === stEnrStr)) {
                const isAbsent = val === -1 || Number(val) === -1 || String(val).toLowerCase() === "absent" || String(val).toLowerCase() === "a";
                const scoreVal = isAbsent ? "Absent" : Number(val || 0);

                sbResults.push({
                  _id: `${row.id}_${stIdStr}`,
                  id: `${row.id}_${stIdStr}`,
                  testId: row.id,
                  title: row.test_name,
                  testName: row.test_name,
                  subject: meta.subject || "General",
                  testType: meta.testType || "Unit Test",
                  chapter: meta.chapter || "",
                  totalMarks: Number(row.max_marks || 100),
                  maxMarks: Number(row.max_marks || 100),
                  examDate: row.test_date,
                  date: row.test_date,
                  score: scoreVal,
                  marksObtained: scoreVal,
                  isAbsent,
                  student: stIdStr,
                  studentId: stIdStr,
                  batch: row.batch_id,
                  batch_id: row.batch_id,
                  createdAt: row.created_at || row.test_date,
                });
                break;
              }
            }
          }
        }
      } catch (_) {}

      testResultsMap[stIdStr] = [...filteredTestResults, ...sbResults];
    }

    return res.json({
      success: true,
      testResultsMap,
    });
  } catch (error) {
    console.error("getStudentTestMarks error:", error);
    return res.status(500).json({ message: "Error fetching test marks" });
  }
};

export const getStudentVideos = async (req, res) => {
  try {
    const students = req.students || (req.student ? [req.student] : []);
    if (!students || students.length === 0) {
      return res.json({ success: true, videosMap: {} });
    }

    const videosMap = {};
    const now = new Date();

    for (const student of students) {
      const stIdStr = String(student._id || student.id || "").trim();
      const stUuid = toValidUUID(stIdStr);
      const studentId = student._id;

      const studentBatchIds = [];
      if (student.batch) studentBatchIds.push(String(student.batch._id || student.batch.id || student.batch));
      if (student.batchId) studentBatchIds.push(String(student.batchId));
      if (student.batch_id) studentBatchIds.push(String(student.batch_id));
      if (Array.isArray(student.batches)) student.batches.forEach((b) => studentBatchIds.push(String(b._id || b.id || b)));
      if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));
      if (Array.isArray(student.batchIds)) student.batchIds.forEach((b) => studentBatchIds.push(String(b)));
      if (Array.isArray(student.batch_ids)) student.batch_ids.forEach((b) => studentBatchIds.push(String(b)));
      const activeStudentBatchIds = Array.from(new Set(studentBatchIds.filter(Boolean)));
      const activeBatchIdsSet = new Set(activeStudentBatchIds);

      const instQueryIds = [student.user];
      try {
        let institute = await Institute.findById(student.user).select("_id adminUser");
        if (!institute) {
          institute = await Institute.findOne({ adminUser: student.user }).select("_id adminUser");
        }
        if (institute) {
          instQueryIds.push(String(institute._id));
          if (institute.adminUser) instQueryIds.push(String(institute.adminUser));
        }
      } catch (_) {}
      const cleanInstIds = Array.from(new Set(instQueryIds.filter(Boolean)));

      // 1. Gather all student release mappings: { releaseId, videoId }
      const studentReleaseMappings = [];

      try {
        const releaseMappings = await VideoReleaseStudent.find({
          $or: [
            { student: studentId },
            { student_id: stIdStr },
            { student: stIdStr },
            { student_id: stUuid },
          ],
        });

        for (const m of releaseMappings || []) {
          const rId = String(m.release_id || m.release || "").trim();
          const vId = String(m.video_id || m.video || "").trim();
          if (rId && vId) {
            studentReleaseMappings.push({ releaseId: rId, videoId: vId });
          }
        }
      } catch (_) {}

      try {
        if (supabase) {
          const { data: sbVrs } = await supabase
            .from("video_release_students")
            .select("release_id, video_id, student_id")
            .or(`student_id.eq.${stIdStr},student_id.eq.${stUuid}`);

          if (Array.isArray(sbVrs)) {
            for (const r of sbVrs) {
              const rId = String(r.release_id || r.release || "").trim();
              const vId = String(r.video_id || r.video || "").trim();
              if (rId && vId) {
                studentReleaseMappings.push({ releaseId: rId, videoId: vId });
              }
            }
          }
        }
      } catch (_) {}

      try {
        const fallbackRelStudents = readFallbackData("video_release_students");
        for (const rs of fallbackRelStudents || []) {
          const sId = String(rs.student || rs.student_id || "");
          if (sId === stIdStr || sId === stUuid) {
            const rId = String(rs.release_id || rs.release || "").trim();
            const vId = String(rs.video_id || rs.video || "").trim();
            if (rId && vId) {
              studentReleaseMappings.push({ releaseId: rId, videoId: vId });
            }
          }
        }
      } catch (_) {}

      // 2. Query unique VideoRelease records by clean release IDs
      const cleanRelIds = Array.from(new Set(studentReleaseMappings.map((m) => m.releaseId))).filter(Boolean);
      const releaseRecordsMap = new Map();

      if (supabase && cleanRelIds.length > 0) {
        try {
          const { data: sbRels } = await supabase
            .from("video_releases")
            .select("*")
            .in("id", cleanRelIds);

          if (Array.isArray(sbRels)) {
            for (const sbr of sbRels) {
              const sbrId = String(sbr.id || sbr._id || "").trim();
              if (sbrId) releaseRecordsMap.set(sbrId, sbr);
            }
          }
        } catch (_) {}
      }

      if (cleanRelIds.length > 0) {
        try {
          const mongoRels = await VideoRelease.find({
            _id: { $in: cleanRelIds },
          });
          for (const mr of mongoRels || []) {
            const mrId = String(mr._id || mr.id || "").trim();
            if (mrId && !releaseRecordsMap.has(mrId)) {
              releaseRecordsMap.set(mrId, typeof mr.toObject === "function" ? mr.toObject() : mr);
            }
          }
        } catch (_) {}
      }

      try {
        const fallbackRels = readFallbackData("video_releases");
        for (const fbr of fallbackRels) {
          const fbrId = String(fbr._id || fbr.id || "").trim();
          if (fbrId && cleanRelIds.includes(fbrId) && !releaseRecordsMap.has(fbrId)) {
            releaseRecordsMap.set(fbrId, fbr);
          }
        }
      } catch (_) {}

      // 3. Evaluate release status per video for this student
      const releaseExpiryMap = new Map();
      const videoHasReleaseMap = new Map();
      const videoHasValidReleaseMap = new Map();
      const directVideoIds = new Set(studentReleaseMappings.map((m) => m.videoId).filter(Boolean));

      for (const mapping of studentReleaseMappings) {
        const vId = mapping.videoId;
        const rId = mapping.releaseId;
        if (!vId) continue;

        videoHasReleaseMap.set(vId, true);

        const r = releaseRecordsMap.get(rId);
        if (!r) continue;

        const statusStr = (r.status || "").toUpperCase();
        const isRevoked = statusStr === "REVOKED" || r.revokedAt != null || r.revoked_at != null;
        if (isRevoked) continue;

        const start = r.startsAt || r.starts_at || r.startsat;
        if (start && new Date(start) > now) continue;

        const neverExp = r.neverExpires === true || r.never_expires === true;
        const expVal = neverExp ? null : (r.expiresAt || r.expires_at || r.expiresat || null);

        if (expVal) {
          const expDt = new Date(expVal);
          if (!isNaN(expDt.getTime())) {
            if (expDt <= now) {
              // Expired release!
              continue;
            } else {
              // Valid future release
              videoHasValidReleaseMap.set(vId, true);
              const isoExp = expDt.toISOString();
              const existing = releaseExpiryMap.get(vId);
              if (!existing || new Date(isoExp) > new Date(existing)) {
                releaseExpiryMap.set(vId, isoExp);
              }
            }
          }
        } else if (neverExp || !expVal) {
          // Valid release that never expires
          videoHasValidReleaseMap.set(vId, true);
          releaseExpiryMap.set(vId, null);
        }
      }

      // 3. Direct target audience videos
      const videosList = [];
      const rawVideos = await VideoLecture.find({
        $or: [
          { institute: { $in: cleanInstIds } },
          { user: { $in: cleanInstIds } },
          { createdBy: { $in: cleanInstIds } }
        ],
        isArchived: { $ne: true },
      }).sort({ createdAt: -1 });

      videosList.push(...rawVideos);

      // 4. Educator released videos by directVideoIds or releaseExpiryMap
      const additionalVideoIds = Array.from(new Set([...directVideoIds, ...videoHasReleaseMap.keys()])).filter(Boolean);
      if (additionalVideoIds.length > 0) {
        try {
          const relVideos = await VideoLecture.find({
            _id: { $in: additionalVideoIds },
            isArchived: { $ne: true },
          });
          const existingVideoIds = new Set(videosList.map((v) => String(v._id || v.id || v.bunnyVideoId)));
          for (const rv of relVideos || []) {
            const rvId = String(rv._id || rv.id || rv.bunnyVideoId);
            if (!existingVideoIds.has(rvId)) {
              videosList.push(rv);
              existingVideoIds.add(rvId);
            }
          }
        } catch (_) {}
      }

      try {
        const fallbackVideos = readFallbackData("video_lectures");
        const existingVideoIds = new Set(videosList.map((v) => String(v._id || v.id || v.bunnyVideoId)));
        for (const fbv of fallbackVideos || []) {
          const fbvId = String(fbv._id || fbv.id || fbv.bunnyVideoId);
          if (additionalVideoIds.includes(fbvId) && !existingVideoIds.has(fbvId) && !fbv.isArchived && fbv.status !== "ARCHIVED") {
            videosList.push(fbv);
            existingVideoIds.add(fbvId);
          }
        }
      } catch (_) {}

      // 5. Construct recordedLecturesMap
      const recordedLecturesMap = new Map();

      for (const v of videosList) {
        if (!v) continue;
        const vObj = typeof v.toObject === "function" ? v.toObject() : { ...v };
        const st = (vObj.status || "").toLowerCase();
        const isActiveOrReady = st === "active" || st === "ready" || st === "";
        if (!isActiveOrReady || vObj.isArchived || vObj.status === "ARCHIVED") continue;

        const vIdStr = String(vObj._id || vObj.id || vObj.bunnyVideoId || "").trim();
        if (!vIdStr) continue;

        // FILTER OUT EXPIRED RELEASES:
        // If this video was assigned via a release to this student, and its release has EXPIRED
        // (or no valid active release exists for it), filter it out on backend!
        if (videoHasReleaseMap.has(vIdStr) && !videoHasValidReleaseMap.has(vIdStr)) {
          continue;
        }

        if (vObj.expiryDate || vObj.expiresAt || vObj.expires_at) {
          const exp = vObj.expiryDate || vObj.expiresAt || vObj.expires_at;
          if (exp && new Date(exp) <= now) {
            continue;
          }
        }

        let resolvedExpiry = null;
        if (releaseExpiryMap.has(vIdStr)) {
          resolvedExpiry = releaseExpiryMap.get(vIdStr);
        } else if (vObj.expiryDate || vObj.expiresAt || vObj.expires_at) {
          const exp = vObj.expiryDate || vObj.expiresAt || vObj.expires_at;
          resolvedExpiry = exp ? new Date(exp).toISOString() : null;
        }

        // Parse targetAudienceMetadata safely
        let meta = vObj.targetAudienceMetadata || vObj.target_audience_metadata || vObj.metadata || {};
        if (typeof meta === "string") {
          try {
            meta = JSON.parse(meta);
          } catch (_) {
            meta = {};
          }
        }
        if (!meta || typeof meta !== "object") meta = {};

        // Prioritize target_audience_type over legacy target_type column (which has Postgres default 'batch')
        const targetType = String(
          vObj.targetAudienceType ||
          vObj.target_audience_type ||
          vObj.targetType ||
          vObj.target_type ||
          ""
        ).toLowerCase().trim();

        // Target audience check if not explicitly released
        if (!videoHasValidReleaseMap.has(vIdStr) && !directVideoIds.has(vIdStr)) {
          // CRITICAL: If no target audience was selected (e.g. 'none' or empty string),
          // the video has no audience and MUST NOT be visible to any student.
          if (targetType === "none" || !targetType) {
            continue;
          }

          if (targetType === "student") {
            const stList = [
              ...(Array.isArray(vObj.students) ? vObj.students : vObj.students ? [vObj.students] : []),
              ...(Array.isArray(vObj.student_ids) ? vObj.student_ids : vObj.student_ids ? [vObj.student_ids] : []),
              ...(Array.isArray(meta.studentIds) ? meta.studentIds : []),
              ...(Array.isArray(meta.selectedStudentIds) ? meta.selectedStudentIds : []),
              ...(meta.studentId ? [meta.studentId] : [])
            ].map((s) => String(s?._id || s?.id || s).trim()).filter(Boolean);

            // If target is student, but no students were selected, do not show to any student
            if (stList.length === 0) {
              continue;
            }

            const isTargetStudent = stList.some((sId) => sId === stIdStr || (stUuid && sId === stUuid));
            if (!isTargetStudent) {
              continue;
            }
          } else if (targetType === "batch") {
            const videoBatchIds = [];
            if (vObj.batch_id) videoBatchIds.push(String(vObj.batch_id));
            if (vObj.batch) videoBatchIds.push(String(vObj.batch._id || vObj.batch.id || vObj.batch));
            if (Array.isArray(vObj.batch_ids)) vObj.batch_ids.forEach((b) => videoBatchIds.push(String(b)));
            if (Array.isArray(vObj.batches)) vObj.batches.forEach((b) => videoBatchIds.push(String(b._id || b.id || b)));
            if (Array.isArray(meta.batchIds)) meta.batchIds.forEach((b) => videoBatchIds.push(String(b)));
            if (Array.isArray(meta.selectedBatchIds)) meta.selectedBatchIds.forEach((b) => videoBatchIds.push(String(b)));
            if (meta.batchId) videoBatchIds.push(String(meta.batchId));
            if (meta.selectedBatchId) videoBatchIds.push(String(meta.selectedBatchId));

            const cleanVideoBatchIds = Array.from(new Set(videoBatchIds.map((b) => String(b).trim()).filter(Boolean)));
            // If target is batch, but no batches were selected, do not show to any student
            if (cleanVideoBatchIds.length === 0) {
              continue;
            }

            // Check if student belongs to ANY of the targeted batches
            const matchesBatch = cleanVideoBatchIds.some((bId) => {
              const bUuid = toValidUUID(bId);
              return (
                activeBatchIdsSet.has(bId) ||
                (bUuid && activeBatchIdsSet.has(bUuid)) ||
                activeStudentBatchIds.some((sBId) => sBId === bId || (bUuid && sBId === bUuid))
              );
            });
            if (!matchesBatch) {
              continue;
            }
          } else if (targetType === "all") {
            // Accessible to all students in this institute
          } else {
            // Unknown target type; hide by default
            continue;
          }
        }

        const videoObj = {
          _id: vObj._id || vObj.id,
          title: vObj.title,
          description: vObj.description || "",
          playlist: vObj.playlist || "",
          bunnyVideoId: vObj.bunnyVideoId,
          videoUrl: vObj.videoUrl,
          hlsUrl: vObj.hlsUrl,
          thumbnailUrl: vObj.thumbnailUrl,
          durationSeconds: vObj.durationSeconds || 0,
          fileSizeBytes: vObj.fileSizeBytes || 0,
          createdAt: vObj.createdAt,
          expiryDate: resolvedExpiry,
          targetAudienceType: targetType,
        };

        if (!recordedLecturesMap.has(vIdStr)) {
          recordedLecturesMap.set(vIdStr, videoObj);
        } else {
          const existingObj = recordedLecturesMap.get(vIdStr);
          if (!existingObj.expiryDate && videoObj.expiryDate) {
            existingObj.expiryDate = videoObj.expiryDate;
          }
        }
      }

      videosMap[stIdStr] = Array.from(recordedLecturesMap.values());
    }

    return res.json({
      success: true,
      videosMap,
    });
  } catch (error) {
    console.error("getStudentVideos error:", error);
    return res.status(500).json({ message: "Error fetching video lectures" });
  }
};

export const getStudentFeePayment = async (req, res) => {
  try {
    const studentEnrollment =
      req.student?.enrollmentNumber ||
      req.students?.[0]?.enrollmentNumber ||
      req.studentEmail ||
      req.user?._id;
    const cacheKey = `student:fee_payment:${studentEnrollment}`;
    const isRefresh = req.query.nocache === "true" || req.query.refresh === "true";

    if (isRefresh) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.setHeader("Surrogate-Control", "no-store");
    } else if (studentEnrollment) {
      try {
        const cached = await getCache(cacheKey);
        if (cached) {
          return res.json(cached);
        }
      } catch (_) {}
    }

    // Fetch fresh student records from database so latest payments and receipts are included
    const students = req.students || (req.student ? [req.student] : []);
    const studentIds = students.map((s) => s._id || s.id).filter(Boolean);
    const freshStudents = studentIds.length > 0
      ? await Student.find({ _id: { $in: studentIds } })
      : students;
    const studentsToUse = freshStudents.length > 0 ? freshStudents : students;

    const feesMap = {};

    for (const student of studentsToUse) {
      const totalFees = Number(student.totalFees || 0);
      const paymentHistory = student.paymentHistory || [];
      const paidAmount = paymentHistory.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      const pendingAmount = Math.max(0, totalFees - paidAmount);

      feesMap[String(student._id)] = {
        studentId: student._id,
        enrollmentNumber: student.enrollmentNumber,
        totalFees,
        paidAmount,
        pendingAmount,
        paymentHistory,
        feePlanType: student.feePlanType,
        dueDate: student.dueDate,
      };
    }

    const payload = { success: true, fees: feesMap };
    if (studentEnrollment) {
      try {
        await setCache(cacheKey, payload, 7200);
      } catch (_) {}
    }

    return res.json(payload);
  } catch (error) {
    console.error("getStudentFeePayment error:", error);
    return res.status(500).json({ message: "Error fetching fee payment details" });
  }
};

export const getStudentPortalData = async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("Surrogate-Control", "no-store");

    const studentEnrollment = req.student?.enrollmentNumber || req.students[0]?.enrollmentNumber || req.studentEmail;
    const cacheKey = `student:dashboard:${studentEnrollment}`;
    
    if (req.query.nocache !== "true" && req.query.refresh !== "true") {
      const cachedData = await getCache(cacheKey);
      if (cachedData) {
        return res.json(cachedData);
      }
    }

    const adsSetting = await SystemSetting.findOne({ key: "ads_settings" });
    let adsConfig = { enableAds: false, adsenseClientId: "", adsenseCodeSnippet: "", adTuitions: [] };
    if (adsSetting) {
      let val = adsSetting.value;
      if (typeof val === "string") {
        try { val = JSON.parse(val); } catch (e) { val = {}; }
      }
      adsConfig = {
        enableAds: !!val.enableAds,
        adsenseClientId: val.adsenseClientId || "",
        adsenseCodeSnippet: val.adsenseCodeSnippet || "",
        adTuitions: val.adTuitions || [],
      };
    }

    const students = req.students; // all student records from protectStudent middleware
    const classes = [];
    const delinkedClasses = [];
    const activeEnrollmentSet = new Set();

    // Group all student records by institute owner user ID (student.user) to compute collective fees
    const instituteFeesMap = {};

    for (const s of students) {
      const instUser = String(s.user);
      if (!instituteFeesMap[instUser]) {
        instituteFeesMap[instUser] = {
          totalFees: 0,
          paymentHistory: [],
          dueDates: [],
        };
      }
      instituteFeesMap[instUser].totalFees += Number(s.totalFees || 0);
      if (s.paymentHistory && s.paymentHistory.length > 0) {
        instituteFeesMap[instUser].paymentHistory.push(...s.paymentHistory);
      }
      if (s.dueDate) {
        instituteFeesMap[instUser].dueDates.push(s.dueDate);
      }
    }

    // Process collective fees for each institute
    for (const instUser of Object.keys(instituteFeesMap)) {
      const feeInfo = instituteFeesMap[instUser];
      // Sort payment history by date descending
      feeInfo.paymentHistory.sort((a, b) => new Date(b.paymentDate) - new Date(a.paymentDate));
      
      const paidAmount = feeInfo.paymentHistory.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      feeInfo.paidAmount = paidAmount;
      feeInfo.pendingAmount = Math.max(0, feeInfo.totalFees - paidAmount);
      
      const dates = feeInfo.dueDates.map((d) => new Date(d)).filter((d) => !isNaN(d.getTime()));
      feeInfo.dueDate = dates.length > 0 ? new Date(Math.min(...dates)) : null;
    }

    for (const student of students) {
      let studentStreakCount = 0;
      let studentLongestStreak = 0;
      try {
        const sStreak = await StudentStreak.findOne({ studentId: student._id || student.id });
        if (sStreak) {
          studentStreakCount = sStreak.currentStreak || 0;
          studentLongestStreak = sStreak.longestStreak || studentStreakCount;
        }
      } catch (_) {}

      const isArchived = isStudentArchivedRecord(student);
      const instFields = "_id name status subscriptionEnd quizFeatureEnabled recordedLecturesFeatureEnabled testSeriesFeatureEnabled aiEnabled aiStudentEnabled brandingEnabled logoUrl themeColor adminUser allowedFeatures studentCustomFields";
      let institute = null;
      if (!isArchived && student.user) {
        institute = await Institute.findById(student.user).select(instFields);
        if (!institute) {
          institute = await Institute.findOne({ adminUser: student.user }).select(instFields);
        }
        if (!institute) {
          const uDoc = await User.findById(student.user).select("institute");
          if (uDoc && uDoc.institute) {
            institute = await Institute.findById(uDoc.institute).select(instFields);
          }
        }
      }

      const isExpired = !institute || isSubscriptionExpired(institute);

      if (isArchived || isExpired) {
        // Direct / Independent D2C Student, Archived student, or Student whose Institute subscription has expired:
        // Delink completely and show AI Student Dashboard with zero institute-related info.
        delinkedClasses.push(buildDelinkedClassEntry(student, studentStreakCount, studentLongestStreak));
        continue;
      }

      if (student.enrollmentNumber) {
        activeEnrollmentSet.add(String(student.enrollmentNumber).trim());
      }

      const academyAdmin = institute.adminUser
        ? await User.findById(institute.adminUser).select("name email")
        : null;

      const instituteId = institute._id;

      // Extract all assigned batch objects/IDs for this student record
      let rawBatches = [];
      if (Array.isArray(student.batches) && student.batches.length > 0) {
        rawBatches.push(...student.batches);
      }
      if (student.batch) {
        rawBatches.push(student.batch);
      }
      if (rawBatches.length === 0) {
        rawBatches = [null];
      }

      // Deduplicate assigned batches by batch ID
      const batchMap = new Map();
      for (const b of rawBatches) {
        const bKey = b ? String(b._id || b.id || b) : "unassigned";
        if (!batchMap.has(bKey)) {
          batchMap.set(bKey, b);
        }
      }
      const uniqueBatches = Array.from(batchMap.values());

      for (const currentBatchItem of uniqueBatches) {
        let batch = typeof currentBatchItem === "object" ? currentBatchItem : null;
        if (!batch && currentBatchItem && currentBatchItem !== "unassigned") {
          batch = await Batch.findById(currentBatchItem).populate("teacher", "name email");
        }

        let teacherName = academyAdmin ? academyAdmin.name : institute.name;

        if (batch && batch.teacher) {
          if (batch.teacher.name) {
            teacherName = batch.teacher.name;
          } else {
            const teacherUser = await User.findById(batch.teacher).select("name");
            if (teacherUser) {
              teacherName = teacherUser.name;
            }
          }
        }

        const isQuizEnabled = institute.quizFeatureEnabled !== false;
        const isVideosEnabled = institute.recordedLecturesFeatureEnabled !== false;

        const currentBatchIdVal = batch ? (batch._id || batch.id) : null;

        const [notes, testResults, liveQuiz, rawQuizzes, rawVideos, notices] = await Promise.all([
          Note.find({
            institute: instituteId,
          })
            .sort({ createdAt: -1 })
            .populate("batch", "name"),
          TestResult.find({ institute: instituteId, student: student._id }).sort({
            createdAt: -1,
          }),
          Promise.resolve(null),
          Promise.resolve([]),
          isVideosEnabled
            ? VideoLecture.find({
                institute: instituteId,
                status: "active",
                $or: [
                  { targetType: "all" },
                  { targetType: "batch", batches: currentBatchIdVal },
                  { targetType: "batch", batches: { $size: 0 } },
                  { targetType: "student", students: student._id },
                  { targetType: null },
                ],
              }).sort({ createdAt: -1 })
            : Promise.resolve([]),
          Notice.find({
            institute: instituteId,
            $or: [
              { targetType: "all" },
              { targetType: "batch", batches: currentBatchIdVal },
              { targetType: "batch", batch: currentBatchIdVal },
              { targetType: "student", students: student._id },
              { targetType: null },
            ],
          }).sort({ createdAt: -1 }),
        ]);

        const rawAttendance = student.attendanceRecords || student.attendance || [];
        const batchAttendanceRecords = currentBatchIdVal
          ? rawAttendance.filter((a) => !a.batchId || String(a.batchId) === String(currentBatchIdVal))
          : rawAttendance;

        const currentStudentIdStr = String(student._id || student.id || "").toLowerCase();
        const activeStudentBatchIds = [];
        if (currentBatchIdVal) activeStudentBatchIds.push(String(currentBatchIdVal));
        if (student.batch) activeStudentBatchIds.push(String(student.batch._id || student.batch.id || student.batch));
        if (Array.isArray(student.batches)) student.batches.forEach((b) => activeStudentBatchIds.push(String(b._id || b.id || b)));
        if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => activeStudentBatchIds.push(String(b)));
        const activeStudentBatchIdsSet = new Set(activeStudentBatchIds.filter(Boolean));

        const batchNotes = (notes || []).filter((n) => {
          if (!n) return false;
          const targetType = (n.targetType || n.target_type || "").toLowerCase();
          if (targetType === "student") {
            const stList = [...(n.students || []), ...(n.student_ids || [])].map((s) => String(s._id || s.id || s).toLowerCase());
            return stList.includes(currentStudentIdStr);
          }
          const noteBatchIds = [];
          if (n.batch_id) noteBatchIds.push(String(n.batch_id));
          if (n.batch) noteBatchIds.push(String(n.batch._id || n.batch.id || n.batch));
          if (Array.isArray(n.batch_ids)) n.batch_ids.forEach((b) => noteBatchIds.push(String(b)));
          if (Array.isArray(n.batches)) n.batches.forEach((b) => noteBatchIds.push(String(b._id || b.id || b)));

          const cleanNoteBatchIds = Array.from(new Set(noteBatchIds.filter(Boolean)));
          if (cleanNoteBatchIds.length === 0) return true;
          if (activeStudentBatchIdsSet.size === 0) return true;

          return cleanNoteBatchIds.some((bId) => activeStudentBatchIdsSet.has(bId));
        });
        const batchTestResults = (testResults || [])
          .filter((t) => {
            if (!t) return false;
            const tStId = String(t.student?._id || t.student?.id || t.student || t.student_id || t.studentId || "").trim().toLowerCase();
            return !tStId || tStId === currentStudentIdStr;
          })
          .map((t) => {
            const doc = typeof t.toObject === "function" ? t.toObject() : (typeof t.toJSON === "function" ? t.toJSON() : { ...t });
            const sc = doc.score ?? doc.marksObtained;
            const isAbsent = doc.isAbsent === true || sc === -1 || Number(sc) === -1 || String(sc).toLowerCase() === "absent" || String(sc).toLowerCase() === "a";
            if (isAbsent) {
              doc.score = "Absent";
              doc.marksObtained = "Absent";
              doc.isAbsent = true;
            }
            return doc;
          });

        try {
          const { supabase: sb } = await import("../utils/supabase.js");
          const { readTestsMetadata } = await import("../utils/supabaseModel.js");
          const testsMeta = readTestsMetadata() || {};

          const { data: supabaseRows } = await sb
            .from("test_marks")
            .select("*")
            .eq("institute_id", String(instituteId));

          if (Array.isArray(supabaseRows)) {
            const stEnrStr = String(student.enrollmentNumber || "").trim().toLowerCase();

            for (const row of supabaseRows) {
              const marksObj = row.marks && typeof row.marks === "object" ? row.marks : {};
              const meta = testsMeta[row.id] || {};

              for (const [k, val] of Object.entries(marksObj)) {
                const kLower = String(k).trim().toLowerCase();
                if (kLower === currentStudentIdStr || (stEnrStr && kLower === stEnrStr)) {
                  const isAbsent = val === -1 || Number(val) === -1 || String(val).toLowerCase() === "absent" || String(val).toLowerCase() === "a";
                  const scoreVal = isAbsent ? "Absent" : Number(val || 0);

                  batchTestResults.push({
                    _id: `${row.id}_${currentStudentIdStr}`,
                    id: `${row.id}_${currentStudentIdStr}`,
                    testId: row.id,
                    title: row.test_name,
                    testName: row.test_name,
                    subject: meta.subject || "General",
                    testType: meta.testType || "Unit Test",
                    chapter: meta.chapter || "",
                    totalMarks: Number(row.max_marks || 100),
                    maxMarks: Number(row.max_marks || 100),
                    examDate: row.test_date,
                    date: row.test_date,
                    score: scoreVal,
                    marksObtained: scoreVal,
                    isAbsent,
                    student: currentStudentIdStr,
                    studentId: currentStudentIdStr,
                    batch: row.batch_id,
                    batch_id: row.batch_id,
                    createdAt: row.created_at || row.test_date,
                  });
                  break;
                }
              }
            }
          }
        } catch (_) {}
        const studentNotices = notices || [];

        const now = new Date();
        const recordedLectures = (rawVideos || [])
          .filter((v) => !v.expiryDate || new Date(v.expiryDate).getTime() >= now.getTime())
          .map((v) => ({
            _id: v._id,
            title: v.title,
            description: v.description,
            bunnyVideoId: v.bunnyVideoId,
            videoUrl: v.videoUrl,
            hlsUrl: v.hlsUrl,
            thumbnailUrl: v.thumbnailUrl,
            durationSeconds: v.durationSeconds,
            fileSizeBytes: v.fileSizeBytes,
            createdAt: v.createdAt,
            expiryDate: v.expiryDate,
          }));

        const quizzes = rawQuizzes.map((q) => ({
          _id: q._id,
          title: q.title,
          status: q.status,
          durationSeconds: q.durationSeconds,
          restSeconds: q.restSeconds,
          liveSessionId: q.liveSessionId,
          questionsCount: q.questions?.length || 0,
        }));

        classes.push({
          studentId: student._id,
          student: {
            id: student._id,
            name: student.name,
            email: student.email,
            phone: student.phone,
            parentName: student.parentName,
            parentPhone: student.parentPhone,
            address: student.address,
            profilePicture: student.profilePicture || "",
            avatar: student.avatar || student.customFields?.avatar || "",
            customFields: student.customFields || {},
            enrollmentNumber: student.enrollmentNumber,
            batch: batch || student.batch,
            paidAmount: student.paidAmount || 0,
            pendingAmount: student.pendingAmount || 0,
            totalFees: student.totalFees || 0,
            feePlanType: student.feePlanType,
            paymentHistory: student.paymentHistory || [],
            dueDate: student.dueDate,
          },
          teacherName,
          instituteName: institute.name,
          batchName: batch ? batch.name : "Unassigned",
          timetable: batch
            ? {
                batchName: batch.name,
                scheduleDays: batch.scheduleDays || [],
                startTime: batch.startTime,
                endTime: batch.endTime,
              }
            : null,
          feesHistory: student.paymentHistory || [],
          attendance: batchAttendanceRecords,
          notes: batchNotes,
          testResults: batchTestResults,
          studentCustomFields: institute.studentCustomFields || [],
          notices: studentNotices.map((n) => ({
            _id: n._id,
            title: n.title,
            content: n.content,
            noticeType: n.noticeType || "general",
            targetType: n.targetType,
            createdAt: n.createdAt,
            holidayDate: n.holidayDate,
            originalTime: n.originalTime,
            rescheduledDate: n.rescheduledDate,
            rescheduledTime: n.rescheduledTime,
          })),
          liveQuiz,
          quizzes,
          quizFeatureEnabled: isQuizEnabled,
          recordedLectures,
          recordedLecturesFeatureEnabled: isVideosEnabled,
          testSeriesFeatureEnabled: institute.testSeriesFeatureEnabled === true || (Array.isArray(institute.allowedFeatures) && institute.allowedFeatures.includes("test_series")),
          aiEnabled: institute.aiEnabled === true,
          aiStudentEnabled: institute.aiStudentEnabled === true,
          brandingEnabled: institute.brandingEnabled !== false,
          logoUrl: (institute.brandingEnabled !== false) ? (institute.logoUrl || null) : null,
          themeColor: (institute.brandingEnabled !== false) ? (institute.themeColor || "#4C3FBE") : "#4C3FBE",
          allowedFeatures: institute.allowedFeatures || ["attendance", "notes", "marks", "tests", "whatsapp"],
          showAds: adsConfig.enableAds && adsConfig.adTuitions.includes(String(instituteId)),
          adsenseClientId: (adsConfig.enableAds && adsConfig.adTuitions.includes(String(instituteId))) ? adsConfig.adsenseClientId : "",
          adsenseCodeSnippet: (adsConfig.enableAds && adsConfig.adTuitions.includes(String(instituteId))) ? adsConfig.adsenseCodeSnippet : "",
        });
      }
    }

    // Query all sibling profiles sharing same email, phone, parentPhone, or enrollmentNumber
    // Merge delinked entries when a student has no active institute enrollment
    const seenDelinkedPortalIds = new Set();
    for (const dEntry of delinkedClasses) {
      const enr = String(dEntry.enrollmentNumber || "").trim();
      const sid = String(dEntry.studentId || "").trim();
      if (enr && activeEnrollmentSet.has(enr)) continue;
      if (sid && seenDelinkedPortalIds.has(sid)) continue;
      if (sid) seenDelinkedPortalIds.add(sid);
      classes.push(dEntry);
    }

    let siblingProfiles = [];
    try {
      const siblingProfilesQuery = [];
      const phonesSet = new Set();
      const emailsSet = new Set();
      const enrollmentsSet = new Set();

      const allRecords = [...(req.students || []), ...(req.student ? [req.student] : [])];
      allRecords.forEach((s) => {
        if (s && s.email && String(s.email).trim()) emailsSet.add(String(s.email).toLowerCase().trim());
        if (s && s.phone && String(s.phone).trim()) phonesSet.add(String(s.phone).trim());
        if (s && s.parentPhone && String(s.parentPhone).trim()) phonesSet.add(String(s.parentPhone).trim());
        if (s && s.enrollmentNumber) enrollmentsSet.add(String(s.enrollmentNumber).trim());
      });

      emailsSet.forEach((e) => siblingProfilesQuery.push({ email: e }));
      phonesSet.forEach((p) => {
        siblingProfilesQuery.push({ phone: p });
        siblingProfilesQuery.push({ parentPhone: p });
        const clean = String(p).replace(/\D/g, "");
        if (clean.length >= 7) {
          const last10 = clean.slice(-10);
          siblingProfilesQuery.push({ phone: { $regex: last10 + "$", $options: "i" } });
          siblingProfilesQuery.push({ parentPhone: { $regex: last10 + "$", $options: "i" } });
        }
      });
      enrollmentsSet.forEach((enr) => siblingProfilesQuery.push({ enrollmentNumber: enr }));

      if (siblingProfilesQuery.length > 0) {
        const allSiblingStudents = await Student.find({
          $or: siblingProfilesQuery
        }).populate("batch", "name").select("name enrollmentNumber email phone parentPhone user batch batches enrolledBatchIds");

        const batchIdsSet = new Set();
        allSiblingStudents.forEach((s) => {
          if (s.batch) batchIdsSet.add(String(s.batch._id || s.batch.id || s.batch));
          if (Array.isArray(s.batches)) s.batches.forEach((b) => batchIdsSet.add(String(b._id || b.id || b)));
          if (Array.isArray(s.enrolledBatchIds)) s.enrolledBatchIds.forEach((b) => batchIdsSet.add(String(b)));
        });

        const batchesList = batchIdsSet.size > 0 ? await Batch.find({ _id: { $in: Array.from(batchIdsSet) } }).select("_id name") : [];
        const batchNameMap = new Map();
        batchesList.forEach((b) => {
          if (b) batchNameMap.set(String(b._id || b.id), b.name);
        });

        const profilesMap = new Map();
        allSiblingStudents.forEach((s) => {
          if (s && s.enrollmentNumber && !profilesMap.has(s.enrollmentNumber)) {
            let resolvedBatchName = "";
            if (s.batch) {
              resolvedBatchName = typeof s.batch === "object" && s.batch.name ? s.batch.name : (batchNameMap.get(String(s.batch._id || s.batch.id || s.batch)) || "");
            }
            if (!resolvedBatchName && Array.isArray(s.batches) && s.batches.length > 0) {
              const b0 = s.batches[0];
              resolvedBatchName = typeof b0 === "object" && b0.name ? b0.name : (batchNameMap.get(String(b0._id || b0.id || b0)) || "");
            }
            if (!resolvedBatchName && Array.isArray(s.enrolledBatchIds) && s.enrolledBatchIds.length > 0) {
              resolvedBatchName = batchNameMap.get(String(s.enrolledBatchIds[0])) || "";
            }

            profilesMap.set(s.enrollmentNumber, {
              name: s.name,
              enrollmentNumber: s.enrollmentNumber,
              email: s.email || "",
              phone: s.phone || s.parentPhone || "",
              batch: resolvedBatchName ? { name: resolvedBatchName } : null,
              batchName: resolvedBatchName || "General",
            });
          }
        });
        siblingProfiles = Array.from(profilesMap.values());
      }
    } catch (siblingErr) {
      console.error("Error fetching sibling profiles in getStudentPortalData:", siblingErr);
    }

    if (classes.length === 0 && students.length > 0) {
      classes.push(buildDelinkedClassEntry(students[0], 0, 0));
    }

    const portalPrimary = classes[0] || {};
    const portalIsDirect = Boolean(portalPrimary.isDirectStudent || portalPrimary.is_direct_student);
    const responsePayload = {
      dashboard_type: portalPrimary.dashboard_type || portalPrimary.dashboardType || "new",
      dashboardType: portalPrimary.dashboard_type || portalPrimary.dashboardType || "new",
      student_type: portalPrimary.student_type || (portalIsDirect ? "independent_direct" : "institute_enrolled"),
      studentType: portalPrimary.student_type || (portalIsDirect ? "independent_direct" : "institute_enrolled"),
      isDirectStudent: portalIsDirect,
      is_direct_student: portalIsDirect,
      isDelinked: Boolean(portalPrimary.isDelinked),
      classes,
      siblingProfiles,
    };
    await setCache(cacheKey, responsePayload, 300); // Cache for 5 minutes

    return res.json(responsePayload);
  } catch (error) {
    console.error("getStudentPortalData error:", error);
    return res.status(500).json({ message: "Could not load student dashboard" });
  }
};

export const downloadStudentNote = async (req, res) => {
  try {
    const noteId = req.params.id;
    const { supabase: sb } = await import("../utils/supabase.js");

    let note = null;
    try {
      const { data } = await sb.from("notes").select("*").eq("id", noteId).maybeSingle();
      note = data;
    } catch (_) {}

    if (!note) {
      note = await Note.findById(noteId).catch(() => null);
    }

    if (!note) {
      const student = req.student;
      const instituteId = String(student?.user?._id || student?.user || "");
      const studentBatchId = student?.batch?._id || student?.batch?.id || student?.batch || null;
      if (instituteId) {
        note = await Note.findOne({
          _id: noteId,
          institute: instituteId,
          $or: [{ batch: studentBatchId }, { batch: null }],
        }).catch(() => null);
      }
    }

    if (!note && req.query.url) {
      note = {
        title: req.query.title || "Study Notes",
        file_url: req.query.url,
      };
    }

    if (!note) {
      return res.status(404).json({ message: "Note document not found" });
    }

    // Enforce ClassTech Pass lock on direct note downloads/views
    try {
      const reqStudentIds = normalizeStudentIds([
        req.student?._id,
        req.student?.id,
        ...(Array.isArray(req.students) ? req.students.flatMap((s) => [s?._id, s?.id]) : []),
      ]);
      if (reqStudentIds.length > 0) {
        const passAccess = await getStudentPassAccessState(reqStudentIds);
        if (isNotePassLocked(passAccess, note)) {
          return res.status(403).json({
            success: false,
            passLocked: true,
            message: "Your ClassTech Pass has expired or been cancelled. Renew your Pass to access these notes.",
          });
        }
      }
    } catch (_) {}

    const fileUrl = note.pdf_url || note.file_url || note.pdfUrl;
    const publicId = note.pdf_public_id || note.pdfPublicId;

    if (fileUrl && fileUrl.startsWith("http")) {
      let downloadUrl = fileUrl;
      if (fileUrl.includes("/raw/private/")) {
        let targetPublicId = publicId || "";
        if (!targetPublicId.includes("classtech/notes/") && fileUrl.includes("classtech/notes/")) {
          targetPublicId = `classtech/notes/${fileUrl.split("classtech/notes/")[1].split("?")[0]}`;
        }
        if (targetPublicId) {
          downloadUrl = cloudinary.utils.private_download_url(targetPublicId, "", {
            resource_type: "raw",
            type: "private",
          });
        }
      }

      await streamRemoteFileAsAttachment({
        res,
        url: downloadUrl,
        filename: buildNoteDownloadFilename(note),
      });
    } else if (fileUrl && fileUrl.startsWith("data:")) {
      const matches = fileUrl.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
      if (matches && matches.length === 3) {
        const buffer = Buffer.from(matches[2], "base64");
        const watermarked = await addClassTechWatermark(buffer);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", buildAttachmentHeader(buildNoteDownloadFilename(note)));
        res.setHeader("Content-Length", watermarked.length);
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
        return res.send(watermarked);
      }
      return res.status(400).json({ message: "Invalid data URL format" });
    } else {
      // Fetch from Supabase storage bucket
      const storageKey = publicId || fileUrl;
      if (!storageKey) {
        return res.status(404).json({ message: "Note file URL not found" });
      }

      const { data, error } = await supabase.storage
        .from(supabaseBucket)
        .download(storageKey);

      if (error || !data) {
        return res.status(404).json({ message: "Note file not found in storage bucket" });
      }

      const arrayBuffer = await data.arrayBuffer();
      const watermarked = await addClassTechWatermark(Buffer.from(arrayBuffer));
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", buildAttachmentHeader(buildNoteDownloadFilename(note)));
      res.setHeader("Content-Length", watermarked.length);
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
      return res.send(watermarked);
    }
  } catch (error) {
    console.error("downloadStudentNote error:", error);
    if (res.headersSent) {
      return;
    }
    return res.status(500).json({ message: "Could not download note document" });
  }
};

export const bulkCreateStudents = async (req, res) => {
  try {
    if (req.user.role === "teacher") {
      return res.status(403).json({ message: "Access denied. Teachers cannot enroll students." });
    }

    const { students } = req.body;
    if (!Array.isArray(students) || students.length === 0) {
      return res.status(400).json({ message: "Invalid students array" });
    }

    const results = {
      successCount: 0,
      failCount: 0,
      errors: [],
      created: []
    };

    const ownerId = req.user.institute?._id || req.user.institute || req.user._id;
    const inst = await Institute.findById(ownerId);
    const portalEnabled = inst?.studentPortalEnabled !== false;
    const customFieldConfigs = inst?.studentCustomFields || [];

    // Cache batches for this user to avoid excessive DB queries
    const userBatches = await Batch.find({ user: ownerId });
    const batchMap = new Map();
    userBatches.forEach(b => {
      batchMap.set(b.name.toLowerCase().trim(), b._id);
    });

    for (let index = 0; index < students.length; index++) {
      const row = students[index];
      const rowNum = index + 2; // Row 1 is header

      try {
        const name = row.name ? String(row.name).trim() : "";
        const phone = row.phone ? String(row.phone).trim() : "";
        const parentName = row.parentName ? String(row.parentName).trim() : "";
        const parentPhone = row.parentPhone ? String(row.parentPhone).trim() : "";
        const email = row.email ? String(row.email).toLowerCase().trim() : "";
        const address = row.address ? String(row.address).trim() : "";
        const batchName = row.batchName ? String(row.batchName).toLowerCase().trim() : "";
        const joinedOn = row.joinedOn ? String(row.joinedOn).trim() : new Date().toISOString().split('T')[0];
        const totalFees = row.totalFees !== undefined && row.totalFees !== "" ? Number(row.totalFees) : 0;
        const feePlanType = row.feePlanType ? String(row.feePlanType).toLowerCase().trim() : "full_course";
        const dueDate = row.dueDate ? String(row.dueDate).trim() : null;

        // Validate required fields
        if (!name) throw new Error("Name is required");
        if (!batchName) throw new Error("Batch Name is required");

        // Resolve batch ID
        const batchId = batchMap.get(batchName);
        if (!batchId) {
          throw new Error(`Batch "${row.batchName}" not found. Create the batch first.`);
        }

        if (Number.isNaN(totalFees) || totalFees < 0) {
          throw new Error("Total Fees must be a positive number");
        }

        if (!["monthly", "full_course", "partial"].includes(feePlanType)) {
          throw new Error("Fee Plan Type must be 'monthly', 'full_course', or 'partial'");
        }

        const cleanEmail = email ? email.toLowerCase().trim() : "";
        const cleanPhone = phone ? phone.trim() : "";
        const cleanName = name.trim().toLowerCase();

        // Check if student is already enrolled in this exact batch at this institute
        const alreadyEnrolled = await Student.findOne({
          user: ownerId,
          name: { $regex: new RegExp(`^${cleanName}$`, "i") },
          batch: batchId,
          $or: [
            ...(cleanEmail ? [{ email: cleanEmail }] : []),
            ...(cleanPhone ? [{ phone: cleanPhone }] : [])
          ].filter(Boolean)
        });
        if (alreadyEnrolled) {
          throw new Error(`Student "${name}" is already enrolled in batch "${row.batchName}"`);
        }

        // Find existing student by email/phone to reuse credentials
        let enrollmentNumberToUse;
        let hashedPasswordToUse;

        const existingStudent = await Student.findOne({
          name: { $regex: new RegExp(`^${cleanName}$`, "i") },
          $or: [
            ...(cleanEmail ? [{ email: cleanEmail }] : []),
            ...(cleanPhone ? [{ phone: cleanPhone }] : []),
          ].filter(Boolean),
        }).select("enrollmentNumber password");

        if (existingStudent) {
          enrollmentNumberToUse = existingStudent.enrollmentNumber;
          hashedPasswordToUse = portalEnabled ? existingStudent.password : "";
        } else {
          enrollmentNumberToUse = await generateEnrollmentNumber(ownerId);
          if (portalEnabled) {
            const initialPassword = getInitialPassword(name, phone);
            hashedPasswordToUse = await bcrypt.hash(initialPassword, 10);
          } else {
            hashedPasswordToUse = "";
          }
        }

        // Extract custom fields values
        const customFields = {};
        for (const field of customFieldConfigs) {
          let val = row[field.name] ?? row[field.label] ?? undefined;
          if (val !== undefined) {
            customFields[field.name] = String(val).trim();
          }
        }

        // Determine if fees are paid or unpaid (defaults to unpaid)
        const rawFeeStatus = row.feeStatus ? String(row.feeStatus).toLowerCase().trim() : "unpaid";
        const cleanFeeStatus = (rawFeeStatus === "paid" || rawFeeStatus === "yes" || rawFeeStatus === "true" || rawFeeStatus === "1") ? "paid" : "unpaid";
        const paidFeesInput = Number(row.paidFees || row.paid_fees || row.paidAmount || 0);

        const paymentHistory = [];
        if (paidFeesInput > 0) {
          paymentHistory.push({
            _id: crypto.randomUUID(),
            amount: paidFeesInput,
            paymentDate: new Date(joinedOn),
            paymentType: feePlanType,
            paymentMode: row.paymentMode || "Cash",
            note: "Auto-collected on bulk import"
          });
        } else if (cleanFeeStatus === "paid" && totalFees > 0) {
          paymentHistory.push({
            _id: crypto.randomUUID(),
            amount: totalFees,
            paymentDate: new Date(joinedOn),
            paymentType: feePlanType,
            paymentMode: row.paymentMode || "Cash",
            note: "Auto-collected on bulk import"
          });
        }

        const student = await Student.create({
          user: ownerId,
          name,
          phone,
          parentName,
          parentPhone,
          email: email ? email.toLowerCase() : "",
          address,
          enrollmentNumber: enrollmentNumberToUse,
          batch: batchId,
          joinedOn,
          totalFees,
          feePlanType,
          dueDate: resolveDueDate({ feePlanType, joinedOn, dueDate, feeStatus: cleanFeeStatus }),
          paymentHistory,
          attendanceRecords: [],
          password: hashedPasswordToUse,
          customFields,
        });

        results.successCount++;
        results.created.push({
          id: student._id,
          name: student.name,
          phone: student.phone,
          parentPhone: student.parentPhone,
          parentName: student.parentName,
          enrollmentNumber: student.enrollmentNumber,
          plainPassword: portalEnabled ? getInitialPassword(name, phone) : "",
          totalFees: student.totalFees,
          dueDate: student.dueDate,
        });
      } catch (err) {
        results.failCount++;
        results.errors.push({
          row: rowNum,
          studentName: row.name || "Unknown",
          message: err.message
        });
      }
    }

    if (results.successCount > 0) {
      await clearCachePattern("student:dashboard:*");
      await clearCachePattern("teacher:dashboard:*");
      await clearCachePattern("teacher:students:*");

      const instituteId = req.user.institute?._id || req.user.institute || req.user._id;
      const inst = await Institute.findById(instituteId);
      const sendCredentialsEnabled = inst?.whatsappSettings?.sendCredentialsEnabled ?? false;
      const feeRemindersEnabled = inst?.whatsappSettings?.feeRemindersEnabled ?? false;

      if (sendCredentialsEnabled || feeRemindersEnabled) {
        const createdItems = [...results.created];
        setImmediate(async () => {
          try {
            const instituteName = inst?.name || "Classtech";
            const loginUrl = `${process.env.FRONTEND_URL || "https://classtech.in"}/student/login`;
            const daysBefore = inst?.whatsappSettings?.feeReminderDaysBefore ?? 3;

            for (const item of createdItems) {
              const recipientPhone = item.parentPhone?.trim() || item.phone?.trim();
              if (!recipientPhone) continue;

              // 1. Send Login Credentials if enabled
              if (sendCredentialsEnabled && item.plainPassword) {
                try {
                  console.log(`Sending bulk WhatsApp login credentials to ${item.name} (${recipientPhone})...`);
                  await sendTemplateMessage(String(instituteId), recipientPhone, "student_credentials", [
                    instituteName,
                    item.name,
                    item.enrollmentNumber,
                    item.plainPassword,
                    loginUrl
                  ]);
                  await new Promise((r) => setTimeout(r, 600));
                } catch (wErr) {
                  console.error(`Failed sending bulk WhatsApp credentials to ${item.name}:`, wErr.message);
                }
              }

              // 2. Send Fee Reminder if enabled and due date matches criteria
              const feesToUse = Number(item.totalFees || 0);
              if (feeRemindersEnabled && feesToUse > 0 && item.dueDate) {
                const today = new Date();
                today.setHours(0, 0, 0, 0);
                const due = new Date(item.dueDate);
                due.setHours(0, 0, 0, 0);
                const diffDays = Math.ceil((due.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
                
                if (diffDays <= daysBefore) {
                  try {
                    console.log(`Sending bulk WhatsApp fee reminder to ${item.name} (${recipientPhone})...`);
                    const formattedDueDate = new Date(item.dueDate).toLocaleDateString("en-IN");
                    await sendTemplateMessage(String(instituteId), recipientPhone, "fee_reminder", [
                      item.parentName || "Parent",
                      String(feesToUse),
                      item.name,
                      instituteName,
                      formattedDueDate
                    ]);
                    await new Promise((r) => setTimeout(r, 600));
                  } catch (wErr) {
                    console.error(`Failed sending bulk WhatsApp fee reminder to ${item.name}:`, wErr.message);
                  }
                }
              }
            }
          } catch (bgErr) {
            console.error("Bulk WhatsApp dispatch error:", bgErr.message);
          }
        });
      }
    }

    if (results.created.length > 0) {
      logInstituteActivity({
        instituteId,
        userId: req.user?._id,
        userName: req.user?.name || "Staff",
        userRole: req.user?.role || "teacher",
        action: "STUDENTS_BULK_IMPORTED",
        category: "student",
        title: `Bulk Imported ${results.created.length} Students`,
        details: `Successfully imported ${results.created.length} student records from CSV file`,
        metadata: { count: results.created.length, skipped: results.errors?.length || 0 },
        ip: req.ip,
      });
    }

    return res.status(200).json(results);
  } catch (error) {
    console.error("bulkCreateStudents error:", error);
    return res.status(500).json({ message: "Could not bulk import students" });
  }
};

export const sendStudentCredentialsWhatsApp = async (req, res) => {
  try {
    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute)
      : (req.user.institute?._id || req.user.institute || req.user._id);

    const student = await Student.findOne({ _id: req.params.id, user: ownerId });
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const instituteId = req.user.institute?._id || req.user.institute || req.user._id;
    const inst = await Institute.findById(instituteId);
    const instituteName = inst?.name || "Classtech";
    const recipientPhone = student.parentPhone?.trim() || student.phone?.trim();

    if (!recipientPhone) {
      return res.status(400).json({ message: "Student or parent phone number is missing" });
    }

    const plainPassword = getInitialPassword(student.name, student.phone);
    const loginUrl = `${process.env.FRONTEND_URL || "https://classtech.in"}/student/login`;

    const targetTemplate = await getCredentialsTemplate();
    const messageText = formatCredentialsMessage({
      template: targetTemplate,
      studentName: student.name,
      enrollmentNumber: student.enrollmentNumber,
      password: plainPassword,
      phone: recipientPhone,
      instituteName,
      loginUrl,
    });

    const result = await sendMessage(String(instituteId), recipientPhone, messageText, "credentials", {
      templateName: "student_credentials",
      parameters: [
        instituteName,
        student.name,
        student.enrollmentNumber,
        plainPassword,
        loginUrl
      ]
    });

    if (!result || !result.success) {
      return res.status(400).json({ message: result?.message || "Failed to send credentials via WhatsApp" });
    }

    return res.json({
      success: true,
      message: `WhatsApp credentials sent to ${student.name} (${recipientPhone}) successfully!`,
    });
  } catch (error) {
    console.error("sendStudentCredentialsWhatsApp error:", error);
    return res.status(500).json({ message: error.message || "Could not send WhatsApp message. Please verify WhatsApp connection." });
  }
};

export const getQuizLeaderboard = async (req, res) => res.json([]);

export const sendPaymentReceiptWhatsApp = async (req, res) => {
  try {
    const { id, paymentId } = req.params;
    const instituteId = req.user.institute?._id || req.user.institute;

    if (!req.file) {
      return res.status(400).json({ message: "PDF document file is required" });
    }

    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute)
      : (req.user.institute?._id || req.user.institute || req.user._id);

    const student = await Student.findOne({ _id: id, user: ownerId });
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const targetPhone = (student.parentPhone && student.parentPhone.trim()) ? student.parentPhone.trim() : student.phone;
    if (!targetPhone) {
      return res.status(400).json({ message: "Student has no phone number configured" });
    }

    const inst = await Institute.findById(instituteId);
    const instName = inst?.name || "Classtech";

    const fileName = `Fee_Receipt_${paymentId.substring(0, 8)}.pdf`;
    const caption = `📄 *Fee Receipt Sent - ${instName}*\nDear Parent/Student, please find attached the fee receipt for your recorded payment.\n\nThank you!`;

    await sendDocument(String(instituteId), targetPhone, req.file.buffer, fileName, caption);

    return res.json({ success: true, message: "Receipt PDF sent successfully via WhatsApp!" });
  } catch (error) {
    console.error("sendPaymentReceiptWhatsApp error:", error);
    return res.status(500).json({ message: error.message || "Could not send receipt PDF via WhatsApp" });
  }
};

export const sendFeeReminderWhatsApp = async (req, res) => {
  try {
    const instituteId = req.user.institute?._id || req.user.institute;
    if (!instituteId) {
      return res.status(400).json({ message: "No institute associated with account." });
    }

    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const inst = await Institute.findById(instituteId);
    const instName = inst?.name || "Classtech";

    const recipientPhone = student.parentPhone && student.parentPhone.trim()
      ? student.parentPhone.trim()
      : student.phone;

    if (!recipientPhone) {
      return res.status(400).json({ message: "No phone number available for this student or parent." });
    }

    const pendingAmount = calculatePendingAmount(student);
    if (pendingAmount <= 0) {
      return res.status(400).json({ message: "This student has no pending fee amount." });
    }

    const dueDate = student.dueDate ? formatDate(student.dueDate) : "-";

    try {
      await sendTemplateMessage(String(instituteId), recipientPhone, "fee_reminder", [
        (student.parentName && student.parentName.trim()) ? student.parentName.trim() : student.name,
        pendingAmount.toString(),
        student.name,
        dueDate,
        inst.name || "Classtech"
      ]);
    } catch (wErr) {
      console.error("WhatsApp fee reminder send failed, triggering in-app notification:", wErr.message);
    }

    try {
      sendStudentNotification({
        studentIds: [student._id],
        instituteId,
        title: "Fee Payment Reminder",
        message: `Fee Reminder: Pending dues of ₹${pendingAmount}. Please pay at your earliest convenience.`,
        type: "fee_reminder",
        actionUrl: "/student/fees",
        data: { pendingAmount, dueDate },
      });
    } catch (nErr) {}

    return res.json({ message: "Fee reminder sent via WhatsApp successfully!" });
  } catch (error) {
    console.error("sendFeeReminderWhatsApp error:", error);
    return res.status(500).json({ message: error.message || "Failed to send fee reminder" });
  }
};

export const getStudentNotifications = async (req, res) => {
  try {
    let students = req.students || (req.student ? [req.student] : []);
    if ((!students || students.length === 0) && req.user) {
      students = [{ _id: req.user._id || req.user.id, id: req.user._id || req.user.id }];
    }

    if (!students || students.length === 0) {
      return res.json({ success: true, notifications: [], notificationsMap: {} });
    }

    const { supabase: sb } = await import("../utils/supabase.js");
    const notificationsMap = {};
    const allNotifications = [];

    for (const student of students) {
      const stIdStr = String(student._id || student.id || "").trim();
      if (!stIdStr) continue;

      let studentNotifications = [];

      const { data: rows, error } = await sb
        .from("notifications")
        .select("*")
        .or(`student_id.eq.${stIdStr},student_id.is.null`)
        .order("created_at", { ascending: false })
        .limit(50);

      if (!error && rows) {
        const seenKeys = new Set();
        for (const r of rows) {
          const key = `${(r.title || "").trim()}|${(r.message || "").trim()}|${r.type || ""}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            studentNotifications.push({
              id: r.id,
              _id: r.id,
              title: r.title,
              message: r.message,
              type: r.type || "general",
              data: r.data ? (typeof r.data === "string" ? JSON.parse(r.data) : r.data) : {},
              isRead: r.is_read || false,
              createdAt: r.created_at,
              studentId: stIdStr,
            });
          }
        }
      } else {
        const docs = await Notification.find({
          $or: [{ student: student._id || student.id }, { student: null }],
        })
          .sort({ createdAt: -1 })
          .limit(50);
        const seenKeys = new Set();
        for (const d of docs) {
          const key = `${(d.title || "").trim()}|${(d.message || "").trim()}|${d.type || ""}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            studentNotifications.push({
              id: d._id,
              _id: d._id,
              title: d.title,
              message: d.message,
              type: d.type,
              data: d.data,
              isRead: d.isRead,
              createdAt: d.createdAt,
              studentId: stIdStr,
            });
          }
        }
      }

      notificationsMap[stIdStr] = studentNotifications;
      allNotifications.push(...studentNotifications);
    }

    allNotifications.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    return res.json({
      success: true,
      notifications: allNotifications,
      notificationsMap,
    });
  } catch (error) {
    console.error("getStudentNotifications error:", error.message);
    return res.status(500).json({ message: "Could not fetch notifications" });
  }
};

export const markNotificationRead = async (req, res) => {
  try {
    const students = req.students || (req.student ? [req.student] : []);
    const studentIds = students.map((s) => String(s._id || s.id || "")).filter(Boolean);
    const notificationId = req.params.id;
    const { supabase: sb } = await import("../utils/supabase.js");

    if (notificationId === "read-all") {
      if (studentIds.length > 0) {
        await sb
          .from("notifications")
          .update({ is_read: true })
          .in("student_id", studentIds);
        await Notification.updateMany({ student: { $in: studentIds } }, { isRead: true });
      }
    } else {
      await sb
        .from("notifications")
        .update({ is_read: true })
        .eq("id", notificationId);
      await Notification.updateOne({ _id: notificationId }, { isRead: true });
    }

    return res.json({ success: true });
  } catch (error) {
    console.error("markNotificationRead error:", error.message);
    return res.status(500).json({ message: "Could not update notification" });
  }
};

export const updateStudentFcmToken = async (req, res) => {
  try {
    const isSuperAdmin =
      req.user?.role === "super_admin" ||
      req.user?.isSuperAdmin === true ||
      req.user?.id === "super-admin" ||
      req.user?._id === "super-admin";

    if (isSuperAdmin) {
      return res.status(200).json({
        success: true,
        message: "Super admin FCM token update skipped",
        deviceCount: 0,
      });
    }

    const studentId = req.student?._id || req.student?.id || req.user?._id || req.user?.id;
    const { fcmToken } = req.body;
    if (!fcmToken || !String(fcmToken).trim()) {
      return res.status(400).json({ message: "fcmToken is required" });
    }

    if (!studentId) {
      return res.status(401).json({ message: "Unauthorized: student context missing" });
    }

    const cleanToken = String(fcmToken).trim();
    const studentIds = Array.isArray(req.students) && req.students.length > 0
      ? req.students.map((s) => String(s._id || s.id))
      : [String(studentId)];

    // 1. Fetch existing tokens from first student record
    let existingTokens = [];
    const stDoc = await Student.findById(studentIds[0]).select("fcmToken fcmTokens").lean();
    if (stDoc) {
      existingTokens = parseFcmTokens(stDoc.fcmTokens).concat(parseFcmTokens(stDoc.fcmToken));
    }

    const { supabase: sb } = await import("../utils/supabase.js");
    if (sb) {
      try {
        const { data: sbStudent } = await sb.from("students").select("fcm_token").eq("id", studentIds[0]).maybeSingle();
        if (sbStudent && sbStudent.fcm_token) {
          existingTokens = existingTokens.concat(parseFcmTokens(sbStudent.fcm_token));
        }
      } catch (_) {}
    }

    const updatedTokens = addFcmToken(existingTokens, cleanToken);
    const serialized = serializeTokensForDb(updatedTokens);

    // 2. Update Supabase
    if (sb) {
      try {
        await sb
          .from("students")
          .update({ fcm_token: serialized })
          .in("id", studentIds);
      } catch (_) {}
    }

    // 3. Update Mongo / metadata
    for (const sId of studentIds) {
      await Student.findByIdAndUpdate(sId, {
        fcmToken: cleanToken,
        fcmTokens: updatedTokens,
      }).catch(() => {});
    }

    return res.json({ success: true, message: "FCM token registered successfully!", deviceCount: updatedTokens.length });
  } catch (error) {
    console.error("updateStudentFcmToken error:", error);
    return res.status(500).json({ success: false, message: "Could not register FCM token" });
  }
};

/**
 * Unregister FCM Token on device logout for Student
 */
export const unregisterStudentFcmToken = async (req, res) => {
  try {
    const isSuperAdmin =
      req.user?.role === "super_admin" ||
      req.user?.isSuperAdmin === true ||
      req.user?.id === "super-admin" ||
      req.user?._id === "super-admin";

    if (isSuperAdmin) {
      return res.status(200).json({
        success: true,
        message: "Super admin FCM token unregister skipped",
        deviceCount: 0,
      });
    }

    const studentId = req.student?._id || req.student?.id || req.user?._id || req.user?.id;
    const { fcmToken } = req.body;
    const cleanToken = fcmToken ? String(fcmToken).trim() : "";

    if (!studentId) {
      return res.status(401).json({ message: "Unauthorized: student context missing" });
    }

    const studentIds = Array.isArray(req.students) && req.students.length > 0
      ? req.students.map((s) => String(s._id || s.id))
      : [String(studentId)];

    let existingTokens = [];
    const stDoc = await Student.findById(studentIds[0]).select("fcmToken fcmTokens").lean();
    if (stDoc) {
      existingTokens = parseFcmTokens(stDoc.fcmTokens).concat(parseFcmTokens(stDoc.fcmToken));
    }

    const { supabase: sb } = await import("../utils/supabase.js");
    if (sb) {
      try {
        const { data: sbStudent } = await sb.from("students").select("fcm_token").eq("id", studentIds[0]).maybeSingle();
        if (sbStudent && sbStudent.fcm_token) {
          existingTokens = existingTokens.concat(parseFcmTokens(sbStudent.fcm_token));
        }
      } catch (_) {}
    }

    const remainingTokens = removeFcmToken(existingTokens, cleanToken);
    const serialized = serializeTokensForDb(remainingTokens);

    if (sb) {
      try {
        await sb
          .from("students")
          .update({ fcm_token: serialized })
          .in("id", studentIds);
      } catch (_) {}
    }

    for (const sId of studentIds) {
      await Student.findByIdAndUpdate(sId, {
        fcmToken: remainingTokens[0] || null,
        fcmTokens: remainingTokens,
      }).catch(() => {});
    }

    return res.json({ success: true, message: "Device FCM token removed successfully on logout.", deviceCount: remainingTokens.length });
  } catch (error) {
    console.error("unregisterStudentFcmToken error:", error);
    return res.status(500).json({ success: false, message: "Could not unregister FCM token" });
  }
};

export const getBatchAttendanceByDate = async (req, res) => {
  try {
    const { batchId, date } = req.query;
    if (!batchId || !date) {
      return res.status(400).json({ message: "Batch ID and date query parameters are required." });
    }

    const targetDateStr = getISTDateStr(date);
    const cacheKey = `attendance:batch:${batchId}:${targetDateStr}`;
    const isRefresh = req.query.refresh === "true" || req.query.nocache === "true" || req.query.skipCache === "true";
    if (!isRefresh) {
      const cachedPayload = await getCache(cacheKey);
      if (cachedPayload) {
        return res.status(200).json(cachedPayload);
      }
    }

    const userIds = getUserIds(req);

    let batchObj = null;
    const cleanBatchIdStr = String(batchId || "").trim();
    const isUUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(cleanBatchIdStr);

    if (isUUID) {
      try {
        batchObj = await Batch.findById(cleanBatchIdStr);
      } catch (_) {}
    }

    if ((!batchObj || !batchObj.name) && cleanBatchIdStr) {
      try {
        const allBatches = await Batch.find({ user: { $in: userIds } });
        const match = (allBatches || []).find(b => 
          String(b.name || "").trim().toLowerCase() === cleanBatchIdStr.toLowerCase() || 
          String(b._id || b.id || "").trim().toLowerCase() === cleanBatchIdStr.toLowerCase()
        );
        if (match) batchObj = match;
      } catch (_) {}
    }

    const bIdStr = batchObj ? String(batchObj._id || batchObj.id) : String(batchId);

    const allStudents = await Student.find({
      user: { $in: userIds },
      isArchived: { $ne: true }
    });

    const batchStudents = (allStudents || []).filter((s) => {
      if (s.isArchived === true || s.is_archived === true || String(s.isArchived) === "true" || String(s.is_archived) === "true") {
        return false;
      }
      return isStudentInBatch(s, batchObj, batchId);
    });

    const responseStudents = batchStudents.map((s) => {
      const sObj = s.toObject ? s.toObject() : (s.toJSON ? s.toJSON() : s);
      const records = sObj.attendanceRecords || sObj.attendance_records || [];
      const record = Array.isArray(records) ? records.find((r) => {
        if (!r || !r.date) return false;
        const rDateKey = getISTDateStr(r.date);
        return rDateKey === targetDateStr;
      }) : null;

      return {
        id: sObj._id || sObj.id,
        _id: sObj._id || sObj.id,
        name: sObj.name || "",
        enrollmentNumber: sObj.enrollmentNumber || "",
        phone: sObj.phone || "",
        parentPhone: sObj.parentPhone || "",
        batchName: sObj.batchName || (batchObj ? batchObj.name : ""),
        batch: sObj.batch,
        batches: sObj.batches || [],
        enrolledBatchIds: sObj.enrolledBatchIds || [],
        status: record ? (record.status ? record.status.toLowerCase() : "unmarked") : "unmarked",
      };
    });

    const responsePayload = {
      success: true,
      batchId: bIdStr,
      batchName: batchObj ? batchObj.name : batchId,
      date: targetDateStr,
      totalCount: responseStudents.length,
      students: responseStudents,
    };

    await setCache(cacheKey, responsePayload, 1800);
    return res.status(200).json(responsePayload);
  } catch (error) {
    console.error("getBatchAttendanceByDate error:", error);
    return res.status(200).json({
      success: true,
      batchId: req.query.batchId || "",
      date: req.query.date || "",
      totalCount: 0,
      students: []
    });
  }
};

export const getBatchAttendanceStatusMap = async (req, res) => {
  try {
    const { batchId, date } = req.query;
    if (!batchId || !date) {
      return res.status(400).json({ message: "Batch ID and date query parameters are required." });
    }

    const targetDateStr = getISTDateStr(date);
    const todayISTStr = getISTDateStr(new Date());
    const isPastDate = targetDateStr < todayISTStr;

    // Tenant-scoped cache key prevents cross-institute BOLA on cached attendance
    const tenantScope = String(req.user?.institute?._id || req.user?.institute || req.user?._id || "anon");
    const cacheKey = `attendance:batch:statusmap:${tenantScope}:${batchId}:${targetDateStr}`;
    const isRefresh = req.query.refresh === "true" || req.query.nocache === "true" || req.query.skipCache === "true";

    if (isPastDate && !isRefresh) {
      res.setHeader("Cache-Control", "private, max-age=300");
    } else {
      res.setHeader("Cache-Control", "private, no-cache");
    }

    let cachedPayload = null;
    if (!isRefresh) {
      try {
        cachedPayload = await getCache(cacheKey);
      } catch (_) {}
    }

    if (cachedPayload && !isRefresh) {
      return res.status(200).json(cachedPayload);
    }

    const userIds = getUserIds(req);

    // 1. Try fetching single aggregated document from Supabase batch_attendance_records table using compound index (batch_id, date)
    let statusMap = {};
    let summary = { total: 0, present: 0, absent: 0 };
    let foundRecord = false;

    try {
      const { data: dbRec, error: dbErr } = await supabase
        .from("batch_attendance_records")
        .select("attendance_map, total_count, present_count, absent_count")
        .eq("batch_id", toValidUUID(batchId))
        .eq("date", targetDateStr)
        .maybeSingle();

      if (!dbErr && dbRec && dbRec.attendance_map) {
        statusMap = dbRec.attendance_map;
        summary = {
          total: dbRec.total_count || Object.keys(statusMap).length,
          present: dbRec.present_count || Object.values(statusMap).filter(v => v === "present").length,
          absent: dbRec.absent_count || Object.values(statusMap).filter(v => v === "absent").length,
        };
        foundRecord = true;
      }
    } catch (_) {}

    // 2. Fallback if single document record not created yet: Query batch students & build minimal status map
    if (!foundRecord) {
      let batchObj = null;
      try {
        batchObj = await Batch.findById(batchId);
      } catch (_) {}

      if (!batchObj && batchId) {
        const cleanName = String(batchId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim();
        batchObj = await Batch.findOne({ user: { $in: userIds }, name: { $regex: new RegExp(`^${cleanName}$`, "i") } });
      }

      const allStudents = await Student.find({ user: { $in: userIds }, isArchived: { $ne: true } });
      const batchStudents = allStudents.filter((s) => {
        if (s.isArchived === true || s.is_archived === true || String(s.isArchived) === "true" || String(s.is_archived) === "true") {
          return false;
        }
        return isStudentInBatch(s, batchObj, batchId);
      });

      let presentCount = 0;
      let absentCount = 0;

      for (const s of batchStudents) {
        const sId = String(s._id || s.id);
        const records = s.attendanceRecords || [];
        const record = records.find((r) => r.date && getISTDateStr(r.date) === targetDateStr);
        const st = record ? (record.status ? record.status.toLowerCase() : "unmarked") : "unmarked";
        statusMap[sId] = st;
        if (st === "present") presentCount++;
        else if (st === "absent") absentCount++;
      }

      summary = {
        total: batchStudents.length,
        present: presentCount,
        absent: absentCount,
      };

      // Upsert single document into Supabase batch_attendance_records table asynchronously
      try {
        await supabase.from("batch_attendance_records").upsert({
          batch_id: String(batchId),
          date: targetDateStr,
          attendance_map: statusMap,
          total_count: summary.total,
          present_count: summary.present,
          absent_count: summary.absent,
          updated_at: new Date().toISOString()
        }, { onConflict: "batch_id, date" });
      } catch (_) {}
    }

    const responsePayload = {
      success: true,
      batchId: String(batchId),
      date: targetDateStr,
      statusMap,
      summary,
      isPastDate,
    };

    // Strategic TTL: 30 days for past dates, 300 seconds for today
    const ttlSeconds = isPastDate ? (30 * 24 * 3600) : 300;
    await setCache(cacheKey, responsePayload, ttlSeconds);

    return res.status(200).json(responsePayload);
  } catch (error) {
    console.error("getBatchAttendanceStatusMap error:", error);
    return res.status(500).json({ message: "Could not fetch batch attendance status map." });
  }
};

export const getBatchMonthlyAttendance = async (req, res) => {
  try {
    const { batchId, month } = req.query;
    if (!batchId) {
      return res.status(400).json({ message: "Batch ID parameter is required." });
    }

    const todayIST = getISTDateStr(new Date());
    let targetMonth = month ? String(month).trim().substring(0, 7) : todayIST.substring(0, 7);
    if (!/^\d{4}-\d{2}$/.test(targetMonth)) {
      targetMonth = todayIST.substring(0, 7);
    }

    const [yearStr, monthStr] = targetMonth.split("-");
    const year = parseInt(yearStr, 10);
    const mNum = parseInt(monthStr, 10);
    const daysInMonth = new Date(year, mNum, 0).getDate();
    const startDateStr = `${targetMonth}-01`;
    const endDateStr = `${targetMonth}-${String(daysInMonth).padStart(2, "0")}`;

    const cacheKey = `attendance:batch:monthly:${batchId}:${targetMonth}`;
    const isRefresh = req.query.refresh === "true" || req.query.nocache === "true" || req.query.skipCache === "true";
    if (!isRefresh) {
      const cachedPayload = await getCache(cacheKey);
      if (cachedPayload) {
        return res.status(200).json(cachedPayload);
      }
    }

    const userIds = getUserIds(req);

    let batchObj = null;
    const cleanBatchIdStr = String(batchId || "").trim();
    const isUUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(cleanBatchIdStr);

    if (isUUID) {
      try {
        batchObj = await Batch.findById(cleanBatchIdStr);
      } catch (_) {}
    }

    if ((!batchObj || !batchObj.name) && cleanBatchIdStr) {
      try {
        const allBatches = await Batch.find({ user: { $in: userIds } });
        const match = (allBatches || []).find(b => 
          String(b.name || "").trim().toLowerCase() === cleanBatchIdStr.toLowerCase() || 
          String(b._id || b.id || "").trim().toLowerCase() === cleanBatchIdStr.toLowerCase()
        );
        if (match) batchObj = match;
      } catch (_) {}
    }

    const resolvedBatchIdStr = batchObj ? String(batchObj._id || batchObj.id) : String(batchId);
    const resolvedBatchName = batchObj ? batchObj.name : String(batchId);

    const allStudents = await Student.find({
      user: { $in: userIds },
      isArchived: { $ne: true }
    });

    const batchStudents = (allStudents || []).filter((s) => {
      if (s.isArchived === true || s.is_archived === true || String(s.isArchived) === "true" || String(s.is_archived) === "true") {
        return false;
      }
      return isStudentInBatch(s, batchObj, batchId);
    });

    const studentInfoMap = new Map();
    for (const s of batchStudents) {
      const sObj = s.toObject ? s.toObject() : (s.toJSON ? s.toJSON() : s);
      const sId = String(sObj._id || sObj.id);
      studentInfoMap.set(sId, {
        id: sId,
        _id: sId,
        name: sObj.name || "",
        enrollmentNumber: sObj.enrollmentNumber || "",
        phone: sObj.phone || "",
        parentPhone: sObj.parentPhone || "",
      });
    }

    const dayMap = {};
    const validBatchUuid = toValidUUID(resolvedBatchIdStr);

    try {
      const { data: dbRecords, error: dbErr } = await supabase
        .from("batch_attendance_records")
        .select("date, total_count, present_count, absent_count, attendance_map")
        .eq("batch_id", validBatchUuid)
        .gte("date", startDateStr)
        .lte("date", endDateStr)
        .order("date", { ascending: true });

      if (!dbErr && Array.isArray(dbRecords)) {
        for (const rec of dbRecords) {
          const dStr = rec.date;
          const attMap = rec.attendance_map || {};
          const studentList = [];

          for (const [sId, st] of Object.entries(attMap)) {
            const sInfo = studentInfoMap.get(sId) || { id: sId, name: "Student", enrollmentNumber: "", phone: "" };
            studentList.push({
              ...sInfo,
              status: st === "present" ? "present" : "absent"
            });
          }

          dayMap[dStr] = {
            date: dStr,
            marked: true,
            total: rec.total_count || studentList.length || batchStudents.length,
            present: rec.present_count !== undefined && rec.present_count !== null ? rec.present_count : studentList.filter(s => s.status === "present").length,
            absent: rec.absent_count !== undefined && rec.absent_count !== null ? rec.absent_count : studentList.filter(s => s.status === "absent").length,
            students: studentList,
          };
        }
      }
    } catch (_) {}

    for (const s of batchStudents) {
      const sObj = s.toObject ? s.toObject() : (s.toJSON ? s.toJSON() : s);
      const records = sObj.attendanceRecords || sObj.attendance_records || [];
      const sId = String(sObj._id || sObj.id);
      const sInfo = studentInfoMap.get(sId) || { id: sId, name: sObj.name || "", enrollmentNumber: sObj.enrollmentNumber || "", phone: sObj.phone || "" };

      for (const r of records) {
        if (!r || !r.date) continue;
        const rDate = getISTDateStr(r.date);
        if (rDate >= startDateStr && rDate <= endDateStr) {
          if (!dayMap[rDate]) {
            dayMap[rDate] = {
              date: rDate,
              marked: true,
              total: batchStudents.length,
              present: 0,
              absent: 0,
              students: [],
            };
          }
          const exists = dayMap[rDate].students.some(item => item.id === sId);
          if (!exists) {
            const st = (r.status || "unmarked").toLowerCase();
            dayMap[rDate].students.push({
              ...sInfo,
              status: st === "present" ? "present" : (st === "absent" ? "absent" : "unmarked"),
            });
            if (st === "present") dayMap[rDate].present++;
            else if (st === "absent") dayMap[rDate].absent++;
          }
        }
      }
    }

    const allDays = {};
    let totalPresentMarks = 0;
    let totalAbsentMarks = 0;
    let markedDaysCount = 0;

    for (let day = 1; day <= daysInMonth; day++) {
      const dayStr = `${targetMonth}-${String(day).padStart(2, "0")}`;
      const isToday = dayStr === todayIST;
      const isFuture = dayStr > todayIST;

      if (dayMap[dayStr]) {
        markedDaysCount++;
        totalPresentMarks += dayMap[dayStr].present;
        totalAbsentMarks += dayMap[dayStr].absent;
        allDays[dayStr] = {
          ...dayMap[dayStr],
          dayNumber: day,
          isToday,
          isFuture,
        };
      } else {
        allDays[dayStr] = {
          date: dayStr,
          dayNumber: day,
          marked: false,
          total: batchStudents.length,
          present: 0,
          absent: 0,
          isToday,
          isFuture,
          students: [],
        };
      }
    }

    const pastDaysInMonth = Math.min(
      targetMonth === todayIST.substring(0, 7) ? parseInt(todayIST.substring(8, 10), 10) : daysInMonth,
      daysInMonth
    );
    const unmarkedDaysCount = Math.max(0, pastDaysInMonth - markedDaysCount);
    const totalMarkedRecords = totalPresentMarks + totalAbsentMarks;
    const avgAttendancePercent = totalMarkedRecords > 0 
      ? Math.round((totalPresentMarks / totalMarkedRecords) * 1000) / 10 
      : 0;

    const responsePayload = {
      success: true,
      batchId: resolvedBatchIdStr,
      batchName: resolvedBatchName,
      month: targetMonth,
      totalStudents: batchStudents.length,
      daysInMonth,
      days: allDays,
      summary: {
        totalStudents: batchStudents.length,
        markedDaysCount,
        unmarkedDaysCount,
        totalPresentMarks,
        totalAbsentMarks,
        avgAttendancePercent,
      },
    };

    const isPastMonth = targetMonth < todayIST.substring(0, 7);
    const ttlSeconds = isPastMonth ? (30 * 24 * 3600) : 300;
    await setCache(cacheKey, responsePayload, ttlSeconds);

    return res.status(200).json(responsePayload);
  } catch (error) {
    console.error("getBatchMonthlyAttendance error:", error);
    return res.status(500).json({ message: "Could not fetch batch monthly attendance." });
  }
};

// ==============================================================================
// AI Field Detection for Bulk Student Import
// ==============================================================================
export const aiDetectBulkStudentFields = async (req, res) => {
  try {
    const { headers = [], sampleRows = [], customFields = [] } = req.body;
    if (!Array.isArray(headers) || headers.length === 0) {
      return res.status(400).json({ message: "CSV headers are required." });
    }

    const customFieldsDesc = Array.isArray(customFields) && customFields.length > 0
      ? `\nCustom Institute Fields:\n${customFields.map(f => `- "${f.label || f.name}": ${(f.type || "text")}`).join("\n")}`
      : "";

    const prompt = `You are an AI assistant specialized in CRM student data ingestion.
A teacher/institute admin uploaded a CSV spreadsheet with custom column headers. Analyze the column headers and sample data rows to map each CSV header to the best matching CRM accepted field.

CSV Column Headers:
${JSON.stringify(headers)}

Sample Data Rows:
${JSON.stringify(sampleRows.slice(0, 5))}

CRM Accepted Fields:
- "name": Student's full name, candidate name, student name
- "phone": Student's 10-digit mobile number, WhatsApp number, contact
- "parentName": Father's name, mother's name, guardian name, parent name
- "parentPhone": Father/mother/guardian contact, parent phone number
- "email": Student or parent email address
- "address": Address, city, location, locality, residence
- "batchName": Batch, class, grade, standard, course, section
- "joinedOn": Admission date, joining date, enrollment date, registration date (YYYY-MM-DD)
- "totalFees": Total fee, course fees, annual fees, tuition fee amount (numeric)
- "paidFees": Amount paid, fees paid, advance payment, initial fee (numeric)
- "feePlanType": Fee structure or plan type ('monthly', 'full_course', or 'partial')
- "feeStatus": Fee payment status ('paid', 'unpaid', or 'partial')
- "dueDate": Fee due date or next due date
- "ignore": If a column is irrelevant (e.g. S.No, ID, Timestamp, Comments, Remarks, etc.)${customFieldsDesc}

Instructions:
1. Return a JSON object with:
   - "mapping": key-value map where key is the EXACT CSV header from CSV Column Headers, and value is one of the CRM Accepted Fields (or exact custom field name if applicable).
   - "explanation": a concise 1-sentence explanation of what fields were detected.
2. Only return valid JSON inside a code block.`;

    let aiResult = null;
    try {
      const rawResponse = await callGeminiApi({
        prompt,
        systemInstruction: "You are an accurate CSV schema detector. Always return clean JSON mapping exact CSV headers to CRM fields.",
        temperature: 0.1
      });
      aiResult = extractJsonFromText(rawResponse);
    } catch (aiErr) {
      console.warn("AI bulk mapping error, falling back to heuristic:", aiErr?.message);
    }

    // Heuristic mapping fallback
    const fallbackMapping = {};
    for (const h of headers) {
      const norm = String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (norm.includes("studentname") || norm === "name" || norm.includes("candidatename") || norm === "fullname" || norm === "student") {
        fallbackMapping[h] = "name";
      } else if (norm.includes("studentphone") || norm.includes("studentmobile") || norm === "phone" || norm === "mobile" || norm === "contact" || norm === "whatsapp") {
        fallbackMapping[h] = "phone";
      } else if (norm.includes("parentname") || norm.includes("fathername") || norm.includes("mothername") || norm.includes("guardianname")) {
        fallbackMapping[h] = "parentName";
      } else if (norm.includes("parentphone") || norm.includes("parentmobile") || norm.includes("fathermobile") || norm.includes("guardianphone") || norm.includes("guardiancontact")) {
        fallbackMapping[h] = "parentPhone";
      } else if (norm.includes("email")) {
        fallbackMapping[h] = "email";
      } else if (norm.includes("address") || norm.includes("city") || norm.includes("location") || norm.includes("residence")) {
        fallbackMapping[h] = "address";
      } else if (norm.includes("batch") || norm.includes("class") || norm.includes("course") || norm.includes("grade") || norm.includes("standard") || norm.includes("section")) {
        fallbackMapping[h] = "batchName";
      } else if (norm.includes("join") || norm.includes("admission") || norm.includes("enroll") || norm.includes("registrationdate") || norm.includes("regdate")) {
        fallbackMapping[h] = "joinedOn";
      } else if (norm.includes("paidfee") || norm.includes("amountpaid") || norm.includes("paidamount") || norm.includes("feespaid") || norm.includes("advance")) {
        fallbackMapping[h] = "paidFees";
      } else if (norm.includes("totalfee") || norm.includes("coursefee") || norm.includes("fees") || norm.includes("fee") || norm.includes("amount")) {
        fallbackMapping[h] = "totalFees";
      } else if (norm.includes("plan") || norm.includes("structure")) {
        fallbackMapping[h] = "feePlanType";
      } else if (norm.includes("feestatus") || norm.includes("paymentstatus") || norm.includes("status")) {
        fallbackMapping[h] = "feeStatus";
      } else if (norm.includes("due")) {
        fallbackMapping[h] = "dueDate";
      } else {
        fallbackMapping[h] = "ignore";
      }
    }

    const mapping = (aiResult && typeof aiResult.mapping === "object")
      ? { ...fallbackMapping, ...aiResult.mapping }
      : fallbackMapping;

    return res.status(200).json({
      success: true,
      mapping,
      explanation: aiResult?.explanation || "Auto-detected CSV column mapping for student enrollment."
    });
  } catch (error) {
    console.error("aiDetectBulkStudentFields error:", error);
    return res.status(500).json({ message: "Could not detect CSV fields." });
  }
};

// ==============================================================================
// Daily Attendance Status Overview for All Batches
// ==============================================================================
export const getAllBatchesDailyAttendanceStatus = async (req, res) => {
  try {
    const userIds = getUserIds(req);
    const targetDateStr = req.query.date ? getISTDateStr(req.query.date) : getISTDateStr(new Date());

    // 1. Fetch active batches
    const batches = await Batch.find({
      user: { $in: userIds },
      isArchived: { $ne: true }
    }).select("_id id name startTime endTime scheduleDays days timing");

    // 2. Fetch active students
    const students = await Student.find({
      user: { $in: userIds },
      isArchived: { $ne: true }
    }).select("_id id name batch batches enrolledBatchIds batchName attendanceRecords");

    // 3. Try to fetch Supabase batch_attendance_records for this date
    const dbRecordsByBatchId = new Map();
    try {
      const { data: dbRecords, error: dbErr } = await supabase
        .from("batch_attendance_records")
        .select("batch_id, attendance_map, total_count, present_count, absent_count")
        .eq("date", targetDateStr);
      if (!dbErr && Array.isArray(dbRecords)) {
        for (const rec of dbRecords) {
          if (rec.batch_id) {
            dbRecordsByBatchId.set(String(rec.batch_id).toLowerCase(), rec);
          }
        }
      }
    } catch (_) {}

    const batchStatusList = batches.map(batch => {
      const bIdStr = String(batch._id || batch.id || "");
      const bIdLower = bIdStr.toLowerCase();
      const dbRec = dbRecordsByBatchId.get(bIdLower);

      // Filter students in this batch using standardized helper
      const batchStudents = students.filter(s => isStudentInBatch(s, batch, bIdStr));
      const totalStudents = batchStudents.length;

      let isTaken = false;
      let presentCount = 0;
      let absentCount = 0;
      let markedCount = 0;

      if (dbRec && dbRec.attendance_map && Object.keys(dbRec.attendance_map).length > 0) {
        isTaken = true;
        const map = dbRec.attendance_map;
        markedCount = Object.keys(map).length;
        presentCount = dbRec.present_count !== undefined ? Number(dbRec.present_count) : Object.values(map).filter(v => v === "present").length;
        absentCount = dbRec.absent_count !== undefined ? Number(dbRec.absent_count) : Object.values(map).filter(v => v === "absent").length;
      } else {
        // Fallback: check students' attendanceRecords for targetDateStr
        for (const s of batchStudents) {
          const recs = Array.isArray(s.attendanceRecords) ? s.attendanceRecords : [];
          const recToday = recs.find(r => {
            if (!r) return false;
            const rDate = r.date ? getISTDateStr(r.date) : (r.createdAt ? getISTDateStr(r.createdAt) : null);
            return rDate === targetDateStr;
          });
          if (recToday) {
            markedCount++;
            const st = String(recToday.status || "").toLowerCase();
            if (st === "present") presentCount++;
            else if (st === "absent") absentCount++;
          }
        }
        isTaken = totalStudents > 0 ? (markedCount > 0) : false;
      }

      const timing = (batch.startTime && batch.endTime)
        ? `${batch.startTime} - ${batch.endTime}`
        : (batch.timing || "04:00 PM - 05:30 PM");

      return {
        batchId: bIdStr,
        batchName: batch.name || "Batch",
        timing,
        totalStudents,
        markedCount,
        isTaken,
        presentCount,
        absentCount
      };
    });

    const takenCount = batchStatusList.filter(b => b.isTaken).length;
    const pendingCount = batchStatusList.filter(b => !b.isTaken).length;

    return res.status(200).json({
      date: targetDateStr,
      summary: {
        totalBatches: batchStatusList.length,
        takenCount,
        pendingCount
      },
      batches: batchStatusList
    });
  } catch (error) {
    console.error("getAllBatchesDailyAttendanceStatus error:", error);
    return res.status(500).json({ message: "Could not fetch batch daily attendance status." });
  }
};

export const updatePaymentMode = async (req, res) => {
  try {
    const { id: studentId, paymentId } = req.params;
    const { paymentMode } = req.body;
    if (!paymentMode) {
      return res.status(400).json({ message: "paymentMode is required" });
    }

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const history = Array.isArray(student.paymentHistory) ? [...student.paymentHistory] : [];
    let updated = false;

    for (let i = 0; i < history.length; i++) {
      const p = history[i];
      const pId = (p.id || p._id || p.paymentId || "").toString();
      if (pId === String(paymentId) || String(i) === String(paymentId)) {
        history[i].paymentMode = paymentMode;
        history[i].payment_mode = paymentMode;
        history[i].mode = paymentMode;
        history[i].paymentType = paymentMode;
        updated = true;
        break;
      }
    }

    if (!updated && history.length > 0) {
      // Fallback matching
      for (let i = 0; i < history.length; i++) {
        if (history[i]._id?.toString() === paymentId || history[i].id?.toString() === paymentId) {
          history[i].paymentMode = paymentMode;
          history[i].payment_mode = paymentMode;
          history[i].mode = paymentMode;
          updated = true;
          break;
        }
      }
    }

    student.paymentHistory = history;
    if (student.markModified) student.markModified("paymentHistory");
    await student.save();

    // Also update supabase payments table
    try {
      await supabase.from("payments").update({ payment_mode: paymentMode, payment_type: paymentMode }).eq("id", paymentId);
    } catch (_) {}

    const ownerId = req.user.role === "teacher"
      ? (req.user.institute?.adminUser || req.user.institute)
      : (req.user.institute?._id || req.user.institute || student.user || req.user._id);

    logInstituteActivity({
      instituteId: ownerId,
      userId: req.user?._id,
      userName: req.user?.name || "Staff",
      userRole: req.user?.role || "teacher",
      action: "PAYMENT_MODE_UPDATED",
      category: "payment",
      title: `Payment Mode Updated: ${paymentMode}`,
      details: `Updated payment mode to ${paymentMode} for ${student.name}`,
      studentId: student._id?.toString(),
      studentName: student.name,
      metadata: { paymentId, paymentMode },
      ip: req.ip,
    });

    return res.json({ success: true, message: "Payment mode updated successfully", paymentMode });
  } catch (error) {
    console.error("updatePaymentMode error:", error);
    return res.status(500).json({ message: "Failed to update payment mode" });
  }
};

