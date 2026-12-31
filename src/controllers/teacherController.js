import mongoose from "../utils/idValidator.js";
import bcrypt from "bcryptjs";
import { Readable } from "stream";
import { calculatePendingAmount } from "../utils/feeHelper.js";
import Batch from "../models/Batch.js";
import Institute from "../models/Institute.js";
import Note from "../models/Note.js";
import Student from "../models/Student.js";
import User from "../models/User.js";
import TestResult from "../models/TestResult.js";
import StaffAttendance from "../models/StaffAttendance.js";
import StaffSalary from "../models/StaffSalary.js";
import ActivityLog from "../models/ActivityLog.js";
import { isReceptionist, isReceptionistFeatureAllowed, isHiredTeacher, isInstituteAdmin, getTodayISTDateString } from "../utils/staffPermissionHelper.js";
import WhatsappLog from "../models/WhatsappLog.js";
import cloudinary from "../utils/cloudinary.js";
import {
  buildNoteDownloadFilename,
  buildAttachmentHeader,
  streamRemoteFileAsAttachment,
  streamRemoteFileInline,
  addClassTechWatermark,
} from "../utils/noteDownload.js";
import { supabase, supabaseBucket } from "../utils/supabase.js";
import { toValidUUID, readUserMetadata, writeUserMetadata, readBatchesMetadata, writeBatchesMetadata } from "../utils/supabaseModel.js";
import { isTeacherOfBatch, getTeacherAssignedBatchIds } from "../utils/batchTeacherHelper.js";
import { logTeacherActivity } from "../utils/teacherActivityLogger.js";
import { logInstituteActivity } from "../utils/activityLogger.js";
import { sendStudentNotification } from "../services/notificationService.js";
import { getCache, setCache, deleteCache, clearCachePattern } from "../utils/cache.js";
import { syncInstituteStorage } from "./videoController.js";
import { sendMessage, getSessionStatus, sendTemplateMessage, getInstituteWalletBalance, getInstituteMessageCharge } from "../services/whatsappService.js";
import { getGlobalTemplates, formatTestMarksMessage } from "../utils/whatsappTemplateHelper.js";

const isValidEntityId = (id) => {
  if (!id) return false;
  const s = String(id).trim();
  if (s === "[object Object]" || s === "null" || s === "undefined") return false;
  const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s);
  const isMongoId = /^[0-9a-fA-F]{24}$/.test(s);
  return isUuid || isMongoId;
};

const uploadBufferToCloudinary = (buffer, options = {}) =>
  new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        resource_type: "raw",
        folder: "classtech/notes",
        ...options,
      },
      (error, result) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(result);
      },
    );

    Readable.from(buffer).pipe(uploadStream);
  });

export { isTeacherOfBatch, getTeacherAssignedBatchIds };

const invalidateUserDashboard = async (req) => {
  try {
    await deleteCache(`teacher:dashboard:${req.user._id}`);
    const adminId = req.user.institute?.adminUser;
    if (adminId) {
      await deleteCache(`teacher:dashboard:${adminId}`);
    }
    await clearCachePattern("teacher:quick-summary:*");
    await clearCachePattern("teacher:tests:*");
  } catch (e) {
    console.error("Cache invalidation error:", e);
  }
};

// ─── Direct DB feature read — no cache, no Redis ──────────────────────────
// Reads allowedFeatures straight from MongoDB every time so admin changes
// are reflected instantly on the next app launch.
export const getInstituteFeatures = async (req, res) => {
  try {
    const rawInst = req.user.institute;
    let instIdStr = "";
    if (rawInst) {
      if (typeof rawInst === "object") {
        instIdStr = String(rawInst._id || rawInst.id || "").trim();
      } else {
        instIdStr = String(rawInst).trim();
      }
    }
    if ((!instIdStr || instIdStr === "[object Object]") && req.user._id) {
      instIdStr = String(req.user._id).trim();
    }

    let institute = null;
    if (isValidEntityId(instIdStr)) {
      institute = await Institute.findById(instIdStr);
      if (!institute) {
        institute = await Institute.findOne({ adminUser: instIdStr });
      }
    }
    if (!institute && req.user._id && isValidEntityId(req.user._id)) {
      institute = await Institute.findOne({ adminUser: req.user._id });
    }

    const feats = (institute && Array.isArray(institute.allowedFeatures) && institute.allowedFeatures.length > 0)
      ? institute.allowedFeatures
      : (rawInst && Array.isArray(rawInst.allowedFeatures) && rawInst.allowedFeatures.length > 0
          ? rawInst.allowedFeatures
          : [
              "attendance", "notes", "marks", "tests", "notices", "whatsapp",
              "finances", "homework", "quizzes", "leads",
              "recorded_lectures", "release_videos", "test_series"
            ]);

    return res.json({ allowedFeatures: feats, allowed_features: feats });
  } catch (error) {
    console.error("getInstituteFeatures error:", error);
    return res.status(500).json({ message: "Could not load features" });
  }
};

export const getTeacherDashboard = async (req, res) => {
  const steps = {};
  try {
    const rawInst = req.user.institute;
    let instIdStr = "";
    if (rawInst) {
      if (typeof rawInst === "object") {
        instIdStr = String(rawInst._id || rawInst.id || "").trim();
      } else {
        instIdStr = String(rawInst).trim();
      }
    }
    if ((!instIdStr || instIdStr === "[object Object]") && req.user._id) {
      instIdStr = String(req.user._id).trim();
    }

    let instituteId = instIdStr;
    let institute = null;
    try {
      if (isValidEntityId(instIdStr)) {
        institute = await Institute.findById(instIdStr);
        if (!institute) {
          institute = await Institute.findOne({ adminUser: instIdStr });
        }
      }
      if (!institute && req.user._id && isValidEntityId(req.user._id)) {
        institute = await Institute.findOne({ adminUser: req.user._id });
      }

      if (institute) {
        instIdStr = String(institute._id || institute.id);
        instituteId = instIdStr;
      }

      const { getInstituteAiDetails } = await import("../services/aiService.js");
      const [liveBal, liveRate, aiDetails, savedSettings] = await Promise.all([
        getInstituteWalletBalance(instIdStr, institute?.walletBalance || 0),
        getInstituteMessageCharge(instIdStr, institute?.perMessageCharge ?? 0.25),
        getInstituteAiDetails(instIdStr).catch(() => null),
        getCache(`institute:whatsapp_settings:${instIdStr}`).catch(() => null),
      ]);

      if (institute) {
        if (typeof institute.toObject === "function") {
          institute = institute.toObject();
        }
      } else {
        institute = { walletBalance: liveBal, perMessageCharge: liveRate };
      }
      institute.walletBalance = liveBal;
      institute.perMessageCharge = liveRate;

      if (aiDetails) {
        institute.aiEnabled = aiDetails.aiEnabled;
        institute.aiStudentEnabled = aiDetails.aiStudentEnabled;
        institute.aiWalletBalance = aiDetails.aiWalletBalance;
        institute.aiCreditsPerRupee = aiDetails.aiCreditsPerRupee;
        institute.aiWalletCredits = aiDetails.aiWalletCredits;
        institute.aiRates = aiDetails.rates;
        institute.aiQueryRate = aiDetails.rates.query;
        institute.aiVisionRate = aiDetails.rates.vision;
        institute.aiQuizRate = aiDetails.rates.quiz;
        institute.aiDoubtRate = aiDetails.rates.doubt;
      }

      if (savedSettings && Object.keys(savedSettings).length > 0) {
        institute.whatsappSettings = savedSettings;
      }

      // Guarantee allowedFeatures & flags are never empty for active institutes & trials
      const rawFeats = (institute && (institute.allowedFeatures || institute.allowed_features)) ||
        (rawInst && (rawInst.allowedFeatures || rawInst.allowed_features));
      const defaultFeatures = [
        "attendance", "notes", "marks", "tests", "notices", "whatsapp",
        "finances", "homework", "quizzes", "leads",
        "recorded_lectures", "release_videos", "test_series"
      ];
      const finalFeatures = Array.isArray(rawFeats) && rawFeats.length > 0 ? rawFeats : defaultFeatures;
      institute.allowedFeatures = finalFeatures;
      institute.allowed_features = finalFeatures;
      if (institute.testSeriesFeatureEnabled === undefined) {
        institute.testSeriesFeatureEnabled = institute.test_series_feature_enabled !== false;
      }
      if (institute.recordedLecturesFeatureEnabled === undefined) {
        institute.recordedLecturesFeatureEnabled = institute.recorded_lectures_feature_enabled !== false;
      }
      if (institute.quizFeatureEnabled === undefined) {
        institute.quizFeatureEnabled = institute.quiz_feature_enabled !== false;
      }
      if (institute.brandingEnabled === undefined) {
        institute.brandingEnabled = institute.branding_enabled !== false;
      }

      steps["step1_institute"] = "ok";
    } catch (e1) {
      steps["step1_institute"] = { error: e1.message };
    }

    const cacheKey = `teacher:dashboard:${req.user._id}`;
    const forceRefresh =
      req.query.nocache === "true" ||
      req.query.refresh === "true" ||
      req.query.skipCache === "true" ||
      req.query.skipCache === true;

    if (!forceRefresh) {
      try {
        const cachedData = await getCache(cacheKey);
        if (cachedData) {
          const cachedBatches = Array.isArray(cachedData.batches) ? cachedData.batches : [];
          const cachedTotalBatches = Number(cachedData.summary?.totalBatches || 0);
          const hasAssignedBatches = Array.isArray(req.user.assignedBatches) && req.user.assignedBatches.length > 0;

          // If cached payload has 0 batches, but user is a hired teacher or has assigned batches, don't serve stale empty cache
          const isStaleEmpty = cachedBatches.length === 0 && cachedTotalBatches === 0 && (isHiredTeacher(req.user) || hasAssignedBatches);

          if (!isStaleEmpty) {
            if (institute) {
              cachedData.institute = institute;
            }
            return res.json(cachedData);
          }
        }
      } catch (_) {}
    }

    const ownerId = (req.user.role === "teacher" || isReceptionist(req.user)) ? (institute?.adminUser || rawInst?.adminUser || req.user._id) : req.user._id;
    const rawUserIds = [
      ownerId,
      req.user._id,
      req.user.id,
      institute?._id,
      institute?.id,
      institute?.adminUser,
      instIdStr,
      rawInst?.adminUser,
      rawInst?._id,
      rawInst,
    ];
    const userIds = Array.from(new Set(
      rawUserIds
        .map(id => (typeof id === "object" && id !== null ? (id._id || id.id) : id))
        .map(id => String(id || "").trim())
        .filter(id => isValidEntityId(id))
    ));

    let studentQuery = { user: { $in: userIds }, isArchived: { $ne: true } };
    let batchQuery = { user: { $in: userIds } };
    if (req.query.status) {
      batchQuery.status = req.query.status;
    }
    let quizQuery = { institute: instituteId };
    let noteQuery = { institute: instituteId };
    let testQuery = { institute: instituteId };

    let allInstBatches = [];
    try {
      allInstBatches = await Batch.find({ user: { $in: userIds } })
        .select("_id id name className scheduleDays startTime endTime teacher teachers status")
        .populate("teacher", "name email")
        .lean();
      steps["step2_batches"] = `found ${allInstBatches.length} batches`;
    } catch (e2) {
      steps["step2_batches"] = { error: e2.message };
    }

    const activeBatchIds = new Set(allInstBatches.filter((b) => b.status !== "archived").map((b) => String(b._id || b.id)));
    let myActiveBatches = [];
    let batchIds = [];

    if (isReceptionist(req.user)) {
      const canViewStudents = isReceptionistFeatureAllowed(req.user, "students");
      const canViewBatches = isReceptionistFeatureAllowed(req.user, "batches");
      if (!canViewStudents) {
        studentQuery.batch = null;
      }
      if (!canViewBatches) {
        batchQuery.user = null;
      }
    } else if (isHiredTeacher(req.user)) {
      const assignedBatchIds = await getTeacherAssignedBatchIds(req.user, instituteId);
      const assignedBatchSet = new Set(assignedBatchIds.map((id) => String(id).toLowerCase().trim()));

      myActiveBatches = allInstBatches.filter((b) => {
        const bId = String(b._id || b.id || "").toLowerCase().trim();
        return (assignedBatchSet.has(bId) || isTeacherOfBatch(b, req.user)) && b.status !== "archived";
      });

      batchIds = Array.from(new Set([
        ...myActiveBatches.map((b) => String(b._id || b.id || b)).filter(Boolean),
        ...assignedBatchIds,
      ]));

      const queryBatchIds = Array.from(new Set(
        batchIds.flatMap((id) => {
          const str = String(id || "").trim();
          const uuid = toValidUUID(str);
          return [str, uuid].filter(Boolean);
        })
      ));

      const myBatchObjectIds = queryBatchIds;
      batchQuery.$or = [
        ...(myBatchObjectIds.length > 0 ? [{ _id: { $in: myBatchObjectIds } }] : []),
        { teacher: req.user._id },
        { teacher: toValidUUID(req.user._id) },
        { teachers: req.user._id },
        { teachers: toValidUUID(req.user._id) },
        ...(req.user.phone ? [{ teacher: req.user.phone }] : []),
        ...(req.user.email ? [{ teacher: req.user.email }] : []),
      ];

      const teacherUuid = toValidUUID(req.user._id);

      testQuery = {
        institute: instituteId,
        createdBy: req.user._id,
      };

      noteQuery = {
        institute: instituteId,
        $or: [
          { createdBy: req.user._id },
          { created_by: teacherUuid },
        ],
      };

      if (queryBatchIds.length > 0) {
        studentQuery.$or = [
          { batch: { $in: queryBatchIds } },
          { batches: { $in: queryBatchIds } },
          { enrolledBatchIds: { $in: queryBatchIds } },
        ];
        quizQuery.batches = { $in: queryBatchIds };
      } else {
        studentQuery.batch = null;
        quizQuery.batches = null;
      }
    }

    let totalNotesCount = 0;
    try {
      if (req.user.role === "teacher") {
        const { supabase: sb } = await import("../utils/supabase.js");
        const isUUID = (str) => typeof str === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(str);
        const rawValidIds = Array.from(new Set([instituteId, ownerId, String(req.user._id || "")])).filter((id) => id && id.length > 5 && id !== "[object Object]");
        const validIds = Array.from(new Set(rawValidIds.flatMap((id) => [toValidUUID(id), ...(isUUID(String(id)) ? [String(id)] : [])])));
        const { count, error } = await sb
          .from("notes")
          .select("id", { count: "exact", head: true })
          .in("institute_id", validIds);
        if (!error && count !== null && count !== undefined) {
          totalNotesCount = count;
        } else {
          totalNotesCount = await Note.countDocuments(noteQuery);
        }
      } else {
        totalNotesCount = await Note.countDocuments(noteQuery);
      }
      steps["step3_notes_count"] = totalNotesCount;
    } catch (e3) {
      steps["step3_notes_count"] = { error: e3.message };
    }

    let rawStudents = [];
    let batches = [];
    let quizzes = [];
    let totalTestResultsCount = 0;

    try {
      rawStudents = await Student.find(studentQuery)
        .select("_id name enrollmentNumber phone parentPhone batch batches enrolledBatchIds pendingAmount totalFees paidAmount paymentHistory isArchived attendanceRecords")
        .populate("batch", "name scheduleDays startTime endTime")
        .populate("batches", "name scheduleDays startTime endTime")
        .lean();
      steps["step4_students"] = `found ${rawStudents.length} raw students`;
    } catch (e4) {
      steps["step4_students"] = { error: e4.message };
    }

    try {
      if (isHiredTeacher(req.user)) {
        const assignedBatchSet = new Set(batchIds.map((id) => String(id).toLowerCase().trim()));
        batches = allInstBatches.filter((b) => {
          const bId = String(b._id || b.id || "").toLowerCase().trim();
          return assignedBatchSet.has(bId) || isTeacherOfBatch(b, req.user);
        });

        const foundBatchIds = new Set(batches.map(b => String(b._id || b.id)));
        const missingIds = batchIds.filter(id => !foundBatchIds.has(String(id)));
        if (missingIds.length > 0) {
          try {
            const extraBatches = await Batch.find({ _id: { $in: missingIds } })
              .select("_id id name className scheduleDays startTime endTime teacher teachers status")
              .populate("teacher", "name email")
              .lean();
            batches.push(...extraBatches);
            myActiveBatches.push(...extraBatches.filter(b => b.status !== "archived"));
          } catch (_) {}
        }
      } else {
        batches = await Batch.find(batchQuery)
          .select("_id id name className scheduleDays startTime endTime teacher teachers status")
          .sort({ createdAt: -1 })
          .populate("teacher", "name email")
          .lean();
      }
      steps["step5_batches_query"] = `found ${batches.length} batches`;
    } catch (e5) {
      steps["step5_batches_query"] = { error: e5.message };
    }

    try {
      if (isHiredTeacher(req.user)) {
        const allResults = await TestResult.find({ institute: instituteId }).lean();
        const myBatchIds = new Set();
        myActiveBatches.forEach((b) => {
          const bIdStr = String(b._id || b.id || "");
          if (bIdStr) {
            myBatchIds.add(bIdStr);
            myBatchIds.add(bIdStr.toLowerCase());
            const uuidForm = toValidUUID(bIdStr);
            if (uuidForm) {
              myBatchIds.add(uuidForm);
              myBatchIds.add(uuidForm.toLowerCase());
            }
          }
        });
        const teacherUuid = toValidUUID(req.user._id);
        const teacherIdStr = String(req.user._id);
        const filteredResults = allResults.filter((item) => {
          const rawBatchId = item.batch_id || item.batchId || (typeof item.batch === "object" ? item.batch?._id || item.batch?.id : item.batch);
          const itemBatchId = String(rawBatchId || "").trim();
          const itemCreatedBy = String(item.created_by || item.createdBy || "").trim();

          if (itemBatchId) {
            return myBatchIds.has(itemBatchId) || myBatchIds.has(itemBatchId.toLowerCase()) || myBatchIds.has(toValidUUID(itemBatchId));
          } else {
            return itemCreatedBy === teacherUuid || itemCreatedBy === teacherIdStr;
          }
        });
        totalTestResultsCount = filteredResults.length;
      } else {
        totalTestResultsCount = await TestResult.countDocuments(testQuery);
      }
      steps["step7_test_results"] = totalTestResultsCount;
    } catch (e7) {
      steps["step7_test_results"] = { error: e7.message };
    }

    const students = (rawStudents || []).filter((student) => {
      if (student.isArchived === true || student.is_archived === true || String(student.isArchived) === "true" || String(student.is_archived) === "true") return false;
      const studentBatchIds = [];
      if (student.batch) studentBatchIds.push(String(student.batch._id || student.batch.id || student.batch));
      if (Array.isArray(student.batches)) student.batches.forEach((b) => studentBatchIds.push(String(b._id || b.id || b)));
      if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));
      if (Array.isArray(student.enrolled_batch_ids)) student.enrolled_batch_ids.forEach((b) => studentBatchIds.push(String(b)));

      if (isHiredTeacher(req.user)) {
        const teacherBatchSet = new Set(
          batchIds.flatMap((id) => {
            const str = String(id || "").trim().toLowerCase();
            const uuid = toValidUUID(str);
            return [str, uuid ? uuid.toLowerCase() : null].filter(Boolean);
          })
        );
        return studentBatchIds.some((bId) => {
          const cleanId = String(bId || "").trim().toLowerCase();
          return teacherBatchSet.has(cleanId) || teacherBatchSet.has(toValidUUID(cleanId)?.toLowerCase());
        });
      }

      if (studentBatchIds.length === 0) return true;
      return studentBatchIds.some((bId) => activeBatchIds.has(bId));
    });

    let totalCollectedFees = 0;
    let totalPendingFees = 0;
    if (isInstituteAdmin(req.user)) {
      for (const student of students) {
        const sObj = student.toJSON ? student.toJSON() : student;
        const total = Number(sObj.totalFees ?? sObj.total_fees ?? sObj.fees ?? 0);
        const history = sObj.paymentHistory || [];
        const paidFromHistory = history.reduce((sum, p) => sum + Number(p?.amount || 0), 0);
        const paid = (sObj.paidAmount !== undefined && sObj.paidAmount !== null && !isNaN(Number(sObj.paidAmount)))
          ? Math.max(Number(sObj.paidAmount), paidFromHistory)
          : paidFromHistory;
        const pending = (sObj.pendingAmount !== undefined && sObj.pendingAmount !== null && !isNaN(Number(sObj.pendingAmount)))
          ? Number(sObj.pendingAmount)
          : Math.max(0, total > 0 ? (total - paid) : 0);

        totalCollectedFees += paid;
        if (pending > 0) {
          totalPendingFees += pending;
        }
      }
    }

    const processedBatches = (batches || []).map((batch) => {
      const bIdStr = String(batch._id || batch.id);
      const bNameStr = String(batch.name || "").trim().toLowerCase();

      const count = students.filter((s) => {
        if (s.batch) {
          const sBId = String(s.batch._id || s.batch.id || s.batch);
          const sBName = String(s.batch.name || s.batchName || "").trim().toLowerCase();
          if (sBId === bIdStr || (bNameStr.length > 0 && sBName === bNameStr)) return true;
        }
        if (Array.isArray(s.batches)) {
          if (s.batches.some(b => {
            const bId = String(b._id || b.id || b);
            const bName = String(b.name || b).trim().toLowerCase();
            return bId === bIdStr || (bNameStr.length > 0 && bName === bNameStr);
          })) return true;
        }
        if (Array.isArray(s.enrolledBatchIds)) {
          if (s.enrolledBatchIds.some(b => String(b) === bIdStr)) return true;
        }
        return false;
      }).length;

      const bObj = typeof batch?.toJSON === "function" ? batch.toJSON() : (typeof batch?.toObject === "function" ? batch.toObject() : { ...batch });
      return {
        ...bObj,
        studentCount: count,
      };
    });

    const activeProcessedBatches = processedBatches.filter((b) => b.status !== "archived");
    const activeBatchCount = activeProcessedBatches.length > 0
      ? activeProcessedBatches.length
      : (Array.isArray(myActiveBatches) && myActiveBatches.length > 0
          ? myActiveBatches.length
          : (batches || []).filter((b) => b.status !== "archived").length);

    const summary = {
      totalStudents: students.length,
      totalBatches: isHiredTeacher(req.user)
        ? activeBatchCount
        : (batches || []).filter((b) => b.status !== "archived").length,
      totalQuizzes: 0,
      totalNotes: totalNotesCount,
      totalTestResults: totalTestResultsCount,
      liveQuiz: null,
      totalCollectedFees: isInstituteAdmin(req.user) ? totalCollectedFees : undefined,
      totalPendingFees: isInstituteAdmin(req.user) ? totalPendingFees : undefined,
    };

    const responsePayload = {
      summary,
      students: [],
      batches: processedBatches,
      quizzes: quizzes || [],
      notes: [],
      testResults: [],
      institute,
      user: {
        id: req.user._id,
        role: req.user.role,
        name: req.user.name,
        email: req.user.email,
      },
      diagnostics: req.query.debug === "true" ? steps : undefined,
    };

    await setCache(cacheKey, responsePayload, 300).catch(() => {});

    return res.json(responsePayload);
  } catch (error) {
    console.error("getTeacherDashboard error stack:", error);
    if (req.query.debug === "true") {
      return res.status(200).json({
        diagnostics: steps,
        error: error.message,
      });
    }
    return res.json({
      summary: { totalStudents: 0, totalBatches: 0, totalQuizzes: 0, totalNotes: 0, totalTestResults: 0, liveQuiz: null },
      students: [],
      batches: [],
      quizzes: [],
      notes: [],
      testResults: [],
      institute: null,
      user: { id: req.user._id, role: req.user.role, name: req.user.name, email: req.user.email },
      diagnostics: steps,
    });
  }
};



export const getQuizzes = async (req, res) => res.json([]);
export const createQuiz = async (req, res) => res.status(400).json({ message: "Quiz feature is disabled" });
export const updateQuiz = async (req, res) => res.status(400).json({ message: "Quiz feature is disabled" });
export const deleteQuiz = async (req, res) => res.status(400).json({ message: "Quiz feature is disabled" });
export const startQuizLive = async (req, res) => res.status(400).json({ message: "Quiz feature is disabled" });
export const getQuizLeaderboard = async (req, res) => res.json([]);

export const getNotes = async (req, res) => {
  try {
    const rawInst = req.user.institute;
    let instId = "";
    if (rawInst) {
      if (typeof rawInst === "object") {
        instId = String(rawInst._id || rawInst.id || "");
      } else {
        instId = String(rawInst);
      }
    }
    if (!instId && req.user.institute_id) {
      instId = String(req.user.institute_id);
    }

    const ownerId = req.user.role === "teacher" && rawInst?.adminUser
      ? String(rawInst.adminUser)
      : String(req.user._id || req.user.id || "");

    const { supabase: sb } = await import("../utils/supabase.js");

    const isUUID = (str) => typeof str === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(str);
    const rawValidIds = Array.from(new Set([instId, ownerId, String(req.user._id || "")])).filter((id) => id && id.length > 5 && id !== "[object Object]");
    const validIds = Array.from(new Set(rawValidIds.flatMap((id) => [toValidUUID(id), ...(isUUID(String(id)) ? [String(id)] : [])])));

    let query = sb.from("notes").select("*");
    if (validIds.length > 0 && req.user.role !== "super_admin") {
      query = query.in("institute_id", validIds);
    }

    let rawRows = [];
    const { data, error } = await query.order("created_at", { ascending: false });

    if (error) {
      console.error("getNotes Supabase error:", error.message);
    } else {
      rawRows = data || [];
    }

    // Map hired teachers to attach teacher attribution if uploaded by hired teacher
    const instituteId = instId || (req.user?.institute?._id || req.user?.institute?.id || req.user?.institute);
    let hiredTeacherMap = {};
    try {
      const teachers = await User.find({ institute: instituteId, role: "teacher" }).select("name _id id");
      for (const t of teachers) {
        const tId = String(t._id || t.id);
        const tUuid = toValidUUID(tId);
        if (t.name) {
          hiredTeacherMap[tId] = t.name;
          if (tUuid) hiredTeacherMap[tUuid] = t.name;
        }
      }
    } catch (_) {}

    // Filter notes for hired teachers: strictly show only notes for their assigned batches or uploaded by them
    let rows = rawRows;
    if (req.user.role === "teacher") {
      const userIds = [ownerId, req.user._id, rawInst?._id, rawInst, instId].filter(Boolean);
      const allInstBatches = await Batch.find({ user: { $in: userIds } }).select("_id status teacher teachers");
      const myActiveBatches = allInstBatches.filter((b) => isTeacherOfBatch(b, req.user));
      const myBatchIds = new Set();
      myActiveBatches.forEach((b) => {
        const bIdStr = String(b._id || b.id || "");
        if (bIdStr) {
          myBatchIds.add(bIdStr);
          myBatchIds.add(bIdStr.toLowerCase());
          const uuid = toValidUUID(bIdStr);
          if (uuid) myBatchIds.add(uuid);
        }
      });
      const teacherUuid = toValidUUID(req.user._id);
      const teacherIdStr = String(req.user._id);

      rows = rawRows.filter((r) => {
        const rCreatedBy = String(r.created_by || r.createdBy || "").trim();
        // If uploaded by this teacher, always allow
        if (rCreatedBy && (rCreatedBy === teacherUuid || rCreatedBy === teacherIdStr)) {
          return true;
        }

        // Check if note is assigned to teacher's batches
        const rBatchId = r.batch_id ? String(r.batch_id).trim() : "";
        let rBatchIds = [];
        if (Array.isArray(r.batch_ids)) {
          rBatchIds = r.batch_ids.map((id) => String(id).trim());
        } else if (typeof r.batch_ids === "string" && r.batch_ids.startsWith("[")) {
          try {
            rBatchIds = JSON.parse(r.batch_ids).map((id) => String(id).trim());
          } catch (_) {}
        }
        if (rBatchId) rBatchIds.push(rBatchId);

        if (rBatchIds.length > 0) {
          return rBatchIds.some((id) => myBatchIds.has(id) || myBatchIds.has(id.toLowerCase()) || myBatchIds.has(toValidUUID(id)));
        }

        // If target_type is 'all' with no specific batches, allow
        if (r.target_type === "all") {
          return true;
        }

        return false;
      });
    }

    // Deduplicate notes by file_url: if a note with valid batch/file_size exists for a file_url, omit the 0-byte empty duplicate!
    const validFileUrls = new Set(
      rows
        .filter((r) => (Number(r.file_size_bytes || 0) > 0 || r.batch_id || (Array.isArray(r.batch_ids) && r.batch_ids.length > 0)))
        .map((r) => r.file_url)
        .filter(Boolean)
    );

    const filteredRows = rows.filter((r) => {
      if (validFileUrls.has(r.file_url)) {
        const is0ByteEmpty = (!r.file_size_bytes || Number(r.file_size_bytes) === 0) && (!r.batch_id) && (!r.batch_ids || r.batch_ids.length === 0);
        if (is0ByteEmpty) return false;
      }
      return true;
    });

    // Collect all unique batch IDs from both batch_id and batch_ids array
    const allBatchIds = new Set();
    filteredRows.forEach((r) => {
      if (r.batch_id) allBatchIds.add(String(r.batch_id));
      if (Array.isArray(r.batch_ids)) {
        r.batch_ids.forEach((id) => id && allBatchIds.add(String(id)));
      } else if (typeof r.batch_ids === "string" && r.batch_ids.startsWith("[")) {
        try {
          JSON.parse(r.batch_ids).forEach((id) => id && allBatchIds.add(String(id)));
        } catch (_) {}
      }
    });

    let batchMap = {};
    if (allBatchIds.size > 0) {
      try {
        const isUUIDStr = (s) => typeof s === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s);
        const cleanBatchIds = Array.from(allBatchIds).map((id) => isUUIDStr(id) ? id : toValidUUID(id));
        const { data: batches } = await sb
          .from("batches")
          .select("id, name")
          .in("id", cleanBatchIds);
        if (batches) {
          batches.forEach((b) => {
            batchMap[String(b.id)] = b.name;
          });
        }
      } catch (_) {}
    }

    const notes = filteredRows.map((row) => {
      const rowBatchIds = [];
      if (Array.isArray(row.batch_ids)) {
        row.batch_ids.forEach((id) => id && rowBatchIds.push(String(id)));
      } else if (typeof row.batch_ids === "string" && row.batch_ids.startsWith("[")) {
        try {
          JSON.parse(row.batch_ids).forEach((id) => id && rowBatchIds.push(String(id)));
        } catch (_) {}
      }
      if (row.batch_id && !rowBatchIds.includes(String(row.batch_id))) {
        rowBatchIds.push(String(row.batch_id));
      }

      const batchNames = rowBatchIds
        .map((bId) => batchMap[bId] || "")
        .filter((n) => n && n !== "null");
      const formattedBatchName = batchNames.length > 0 ? batchNames.join(", ") : "All Batches";

      const rCreatedBy = String(row.created_by || row.createdBy || "").trim();
      const teacherAuthorName = hiredTeacherMap[rCreatedBy] || null;

      return {
        _id: row.id,
        id: row.id,
        title: row.title,
        pdfUrl: row.file_url,
        pdfPublicId: row.pdf_public_id,
        targetType: row.target_type || "batch",
        category: row.category || row.type || "Chapter Notes",
        fileSizeBytes: Number(row.file_size_bytes || row.file_size || row.fileSizeBytes || 0),
        batch: row.batch_id ? { _id: row.batch_id, name: batchMap[String(row.batch_id)] || row.batch_id } : null,
        batchIds: rowBatchIds,
        batchName: formattedBatchName,
        students: row.student_ids || [],
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        uploadedByTeacherName: teacherAuthorName,
        isCreatedByHiredTeacher: Boolean(teacherAuthorName),
      };
    });

    return res.json(notes);
  } catch (error) {
    console.error("getNotes error stack:", error);
    return res.json([]);
  }
};


export const downloadNote = async (req, res) => {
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
      const instituteId = req.user?.institute?._id || req.user?.institute;
      if (instituteId) {
        note = await Note.findOne({ _id: noteId, institute: instituteId }).catch(() => null);
      }
    }

    if (!note && req.query.url) {
      // SSRF protection: only permit trusted HTTPS CDN/storage hosts for query URL fallback
      try {
        const u = new URL(String(req.query.url));
        const h = u.hostname.toLowerCase();
        const trusted =
          u.protocol === "https:" &&
          (h === "res.cloudinary.com" ||
            h.endsWith(".cloudinary.com") ||
            h.endsWith(".supabase.co") ||
            h === "classtech.in" ||
            h.endsWith(".classtech.in"));
        if (!trusted) {
          return res.status(403).json({ message: "Untrusted document host" });
        }
        note = {
          title: req.query.title || "Study Notes",
          file_url: u.toString(),
        };
      } catch (_) {
        return res.status(400).json({ message: "Invalid document URL" });
      }
    }

    if (!note) {
      return res.status(404).json({ message: "Note document not found" });
    }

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
    console.error("downloadNote error:", error);
    if (res.headersSent) {
      return;
    }
    return res.status(500).json({ message: "Could not download note document" });
  }
};

export const viewNote = async (req, res) => {
  try {
    const noteId = req.params.id;
    const isRaw = req.query.raw === "true";

    const { supabase: sb } = await import("../utils/supabase.js");

    let note = null;
    try {
      const { data } = await sb.from("notes").select("*").eq("id", noteId).maybeSingle();
      note = data;
    } catch (_) {}

    if (!note) {
      note = await Note.findById(noteId).catch(() => null);
    }

    if (!note && req.query.url) {
      // SSRF protection: only permit trusted HTTPS CDN/storage hosts for query URL fallback
      try {
        const u = new URL(String(req.query.url));
        const h = u.hostname.toLowerCase();
        const trusted =
          u.protocol === "https:" &&
          (h === "res.cloudinary.com" ||
            h.endsWith(".cloudinary.com") ||
            h.endsWith(".supabase.co") ||
            h === "classtech.in" ||
            h.endsWith(".classtech.in"));
        if (!trusted) {
          return res.status(403).json({ message: "Untrusted document host" });
        }
        note = {
          title: req.query.title || "Study Notes",
          file_url: u.toString(),
        };
      } catch (_) {
        return res.status(400).json({ message: "Invalid document URL" });
      }
    }

    if (!note) {
      return res.status(404).send("Note not found");
    }

    const fileUrl = note.pdf_url || note.file_url || note.pdfUrl;
    const publicId = note.pdf_public_id || note.pdfPublicId;

    if (isRaw) {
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

        await streamRemoteFileInline({
          res,
          url: downloadUrl,
          filename: buildNoteDownloadFilename(note),
        });
      } else if (fileUrl && fileUrl.startsWith("data:")) {
        const matches = fileUrl.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
        if (matches && matches.length === 3) {
          const buffer = Buffer.from(matches[2], "base64");
          res.setHeader("Content-Type", "application/pdf");
          res.setHeader("Content-Disposition", "inline; filename=\"note.pdf\"");
          res.setHeader("Access-Control-Allow-Origin", "*");
          return res.send(buffer);
        }
        return res.status(400).json({ message: "Invalid data URL format" });
      } else {
        const { data, error } = await supabase.storage
          .from(supabaseBucket)
          .download(publicId || fileUrl);

        if (error || !data) {
          return res.status(404).json({ message: "Note file not found in storage" });
        }

        const arrayBuffer = await data.arrayBuffer();
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", "inline; filename=\"note.pdf\"");
        res.setHeader("Access-Control-Allow-Origin", "*");
        return res.send(Buffer.from(arrayBuffer));
      }
      return;
    }

    // Serve custom PDF.js HTML viewer: completely eliminates browser PDF headers & provides 100% native smooth scrolling
    const host = req.get("host") || "localhost:5000";
    const protocol = req.headers["x-forwarded-proto"] || req.protocol || "http";
    const origin = `${protocol}://${host}`;
    const rawPdfUrl = req.query.url
      ? `${origin}/teacher/notes/${noteId}/view?raw=true&url=${encodeURIComponent(req.query.url)}&title=${encodeURIComponent(req.query.title || '')}`
      : `${origin}/teacher/notes/${noteId}/view?raw=true`;
    const isDark = req.query.theme === "dark" || req.query.isDark === "true";
    const bgCol = isDark ? "#090D16" : "#F8FAFC";
    const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=3.0, user-scalable=yes">
  <title>View Note</title>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%;
      min-height: 100vh;
      background-color: ${bgCol};
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      overflow-y: auto !important;
      overflow-x: hidden;
      -webkit-overflow-scrolling: touch;
    }
    ${!isDark ? `@media (prefers-color-scheme: dark) {
      html, body {
        background-color: #090D16;
      }
    }` : ""}`.trim() + `
    #loading {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 60px 20px;
      color: #4C3FBE;
      font-weight: 600;
      font-size: 15px;
    }
    .spinner {
      width: 36px;
      height: 36px;
      border: 3.5px solid #E2E8F0;
      border-top-color: #4C3FBE;
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
      margin-bottom: 16px;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    #pdf-container {
      display: flex;
      flex-direction: column;
      align-items: center;
      width: 100%;
      padding: 12px 8px 40px 8px;
      gap: 16px;
    }
    .pdf-page-wrap {
      position: relative;
      max-width: 98%;
      border-radius: 6px;
      overflow: hidden;
      box-shadow: 0 4px 12px rgba(15, 23, 42, 0.08);
      background: white;
    }
    .pdf-page {
      background: white;
      width: 100%;
      height: auto !important;
      display: block;
    }
    .pdf-hl-layer {
      position: absolute;
      inset: 0;
      pointer-events: none;
      overflow: hidden;
    }
    .ct-hl-box {
      position: absolute;
      background: rgba(250, 204, 21, 0.45);
      border-radius: 2px;
      transition: background 140ms ease, box-shadow 140ms ease;
    }
    .ct-hl-box.active {
      background: rgba(245, 158, 11, 0.72);
      box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.9);
    }
    .error-msg {
      color: #E11D48;
      text-align: center;
      padding: 40px 20px;
      font-size: 14px;
    }
  </style>
</head>
<body>
  <div id="loading">
    <div class="spinner"></div>
    <span>Loading Document...</span>
  </div>
  <div id="pdf-container"></div>

  <script>
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const pdfUrl = '${rawPdfUrl}';
    window.__ctPages = [];
    window.__ctMatches = [];
    window.__ctMatchIdx = -1;

    window.__ctPdfClear = function() {
      document.querySelectorAll('.pdf-hl-layer').forEach(function(l) { l.innerHTML = ''; });
      window.__ctMatches = [];
      window.__ctMatchIdx = -1;
      return '0:0';
    };

    window.__ctPdfHighlightAt = function(idx) {
      var list = window.__ctMatches || [];
      if (!list.length) return '0:0';
      idx = ((idx % list.length) + list.length) % list.length;
      window.__ctMatchIdx = idx;
      list.forEach(function(el, i) {
        if (i === idx) el.classList.add('active');
        else el.classList.remove('active');
      });
      try { list[idx].scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch(e) {}
      return (idx + 1) + ':' + list.length;
    };

    window.__ctPdfSearch = function(query) {
      window.__ctPdfClear();
      var needle = String(query || '').trim().toLowerCase();
      if (!needle) return '0:0';
      var matches = [];
      (window.__ctPages || []).forEach(function(p) {
        var vw = p.viewport.width;
        var vh = p.viewport.height;
        (p.items || []).forEach(function(item) {
          var str = String(item.str || '');
          if (!str) return;
          var lower = str.toLowerCase();
          var pos = lower.indexOf(needle);
          while (pos !== -1) {
            var tx = pdfjsLib.Util.transform(p.viewport.transform, item.transform);
            var fontH = Math.hypot(tx[2], tx[3]) || (item.height * p.scale) || 12;
            var totalW = (item.width || 0) * p.scale;
            var fracStart = str.length > 0 ? pos / str.length : 0;
            var fracLen = str.length > 0 ? needle.length / str.length : 1;
            var x = tx[4] + totalW * fracStart;
            var y = tx[5] - fontH;
            var w = Math.max(totalW * fracLen, fontH * 0.6);
            var box = document.createElement('div');
            box.className = 'ct-hl-box';
            box.style.left = ((x / vw) * 100) + '%';
            box.style.top = ((y / vh) * 100) + '%';
            box.style.width = ((w / vw) * 100) + '%';
            box.style.height = (((fontH * 1.18) / vh) * 100) + '%';
            p.hlLayer.appendChild(box);
            matches.push(box);
            pos = lower.indexOf(needle, pos + needle.length);
          }
        });
      });
      window.__ctMatches = matches;
      return matches.length > 0 ? window.__ctPdfHighlightAt(0) : '0:0';
    };

    window.__ctPdfNext = function() {
      return window.__ctPdfHighlightAt((window.__ctMatchIdx || 0) + 1);
    };

    window.__ctPdfPrev = function() {
      return window.__ctPdfHighlightAt((window.__ctMatchIdx || 0) - 1);
    };

    window.addEventListener('message', function(ev) {
      var d = ev.data || {};
      if (!d || !d.type) return;
      var res = null;
      if (d.type === 'CT_PDF_SEARCH') res = window.__ctPdfSearch(d.query || '');
      else if (d.type === 'CT_PDF_NEXT') res = window.__ctPdfNext();
      else if (d.type === 'CT_PDF_PREV') res = window.__ctPdfPrev();
      else if (d.type === 'CT_PDF_CLEAR') res = window.__ctPdfClear();
      if (res !== null && window.parent) {
        var parts = String(res).split(':');
        window.parent.postMessage({
          type: 'CT_PDF_SEARCH_RESULT',
          current: parseInt(parts[0] || '0', 10) || 0,
          total: parseInt(parts[1] || '0', 10) || 0
        }, '*');
      }
    });

    async function renderPDF() {
      try {
        const loadingTask = pdfjsLib.getDocument(pdfUrl);
        const pdf = await loadingTask.promise;
        document.getElementById('loading').style.display = 'none';
        const container = document.getElementById('pdf-container');

        const windowWidth = window.innerWidth || document.documentElement.clientWidth || 360;
        const targetWidth = Math.min(windowWidth - 16, 900);

        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
          const page = await pdf.getPage(pageNum);
          const unscaledViewport = page.getViewport({ scale: 1.0 });
          const scale = targetWidth / unscaledViewport.width;
          const dpr = window.devicePixelRatio || 1.5;
          const totalScale = scale * dpr;
          const viewport = page.getViewport({ scale: totalScale });

          const wrap = document.createElement('div');
          wrap.className = 'pdf-page-wrap';
          wrap.style.width = (viewport.width / dpr) + 'px';

          const canvas = document.createElement('canvas');
          canvas.className = 'pdf-page';
          canvas.height = viewport.height;
          canvas.width = viewport.width;

          const hlLayer = document.createElement('div');
          hlLayer.className = 'pdf-hl-layer';

          wrap.appendChild(canvas);
          wrap.appendChild(hlLayer);
          container.appendChild(wrap);

          const context = canvas.getContext('2d');
          await page.render({
            canvasContext: context,
            viewport: viewport
          }).promise;

          try {
            const textContent = await page.getTextContent();
            window.__ctPages.push({
              pageNum: pageNum,
              viewport: viewport,
              scale: totalScale,
              hlLayer: hlLayer,
              items: textContent.items || []
            });
          } catch (_) {}
        }
      } catch (err) {
        console.error('PDF render error:', err);
        document.getElementById('loading').innerHTML = '<div class="error-msg">Could not display PDF document.<br>' + (err.message || '') + '</div>';
      }
    }

    renderPDF();
  </script>
</body>
</html>`;

    res.removeHeader("X-Frame-Options");
    res.setHeader("Content-Security-Policy", "frame-ancestors *;");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Content-Type", "text/html");
    return res.send(htmlContent);
  } catch (error) {
    if (res.headersSent) return;
    return res.status(500).json({ message: "Could not view note" });
  }
};


export const uploadNote = async (req, res) => {
  try {
    const rawInst = req.user.institute;
    let instituteId = "";
    if (rawInst) {
      if (typeof rawInst === "object") {
        instituteId = String(rawInst._id || rawInst.id || "");
      } else {
        instituteId = String(rawInst);
      }
    }
    if (!instituteId && req.user.institute_id) {
      instituteId = String(req.user.institute_id);
    }
    if (!instituteId) {
      instituteId = String(req.user._id || req.user.id || "");
    }
    const { title, batchId, batchIds, targetType, studentIds, category, noteType } = req.body;
    const noteCategory = category || noteType || "Chapter Notes";

    if (!title || !req.file) {
      return res
        .status(400)
        .json({ message: "Title and PDF file are required" });
    }

    // Check available storage for institute
    const newFileSizeBytes = req.file ? req.file.buffer.length : Number(req.body.fileSizeBytes || 0);
    if (instituteId) {
      const storageAcc = await syncInstituteStorage(instituteId);
      const currentUsed = Number(storageAcc?.usedBytes || 0);
      const maxStorageGb = Number(storageAcc?.maxGb || 50);
      const maxBytes = maxStorageGb * 1024 * 1024 * 1024;
      if (currentUsed + newFileSizeBytes > maxBytes) {
        const freeBytes = Math.max(0, maxBytes - currentUsed);
        const freeMb = (freeBytes / (1024 * 1024)).toFixed(1);
        return res.status(400).json({
          message: `Note upload exceeds storage limit. Free storage remaining: ${freeMb} MB out of ${maxStorageGb} GB. Please delete existing files or contact Admin to upgrade storage.`
        });
      }
    }

    const sanitizeFilename = (value) =>
      String(value || "note")
        .trim()
        .replace(/[^\w.-]+/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_+|_+$/g, "");

    const fileExt = req.file.originalname ? (req.file.originalname.split('.').pop() || 'pdf') : 'pdf';
    const cleanBaseName = sanitizeFilename(req.file.originalname ? req.file.originalname.replace(/\.[^/.]+$/, "") : "note");
    const uniquePublicId = `note_${Date.now()}_${cleanBaseName}.${fileExt}`;

    let secure_url = "";
    let public_id = uniquePublicId;

    // Try Cloudinary first
    try {
      if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_CLOUD_NAME !== "your_cloud_name") {
        const result = await uploadBufferToCloudinary(req.file.buffer, {
          public_id: uniquePublicId,
          type: "private",
        });
        if (result && result.secure_url) {
          secure_url = result.secure_url;
          public_id = result.public_id;
          console.log("Note uploaded to Cloudinary:", secure_url);
        }
      }
    } catch (cErr) {
      console.error("Cloudinary upload error:", cErr.message);
    }

    // Fallback to Supabase Storage
    if (!secure_url) {
      try {
        const { data: sData, error: sError } = await supabase.storage
          .from(supabaseBucket)
          .upload(uniquePublicId, req.file.buffer, {
            contentType: req.file.mimetype || "application/pdf",
            upsert: true,
          });

        if (!sError && sData) {
          const { data: pData } = supabase.storage
            .from(supabaseBucket)
            .getPublicUrl(uniquePublicId);
          secure_url = pData?.publicUrl || "";
          console.log("Note uploaded to Supabase Storage:", secure_url);
        } else if (sError) {
          console.error("Supabase storage error:", sError.message);
        }
      } catch (sErr) {
        console.error("Supabase upload error:", sErr.message);
      }
    }

    // Last resort: store as base64 data URL
    if (!secure_url) {
      const base64Str = req.file.buffer.toString("base64");
      secure_url = `data:${req.file.mimetype || "application/pdf"};base64,${base64Str}`;
      console.log("Note stored as base64 data URL");
    }

    let resolvedStudentIds = [];
    if (targetType === "student" && studentIds) {
      if (Array.isArray(studentIds)) {
        resolvedStudentIds = studentIds;
      } else if (typeof studentIds === "string") {
        try {
          resolvedStudentIds = JSON.parse(studentIds);
        } catch (e) {
          resolvedStudentIds = studentIds.split(",").map(id => id.trim()).filter(Boolean);
        }
      }
    }

    let resolvedBatchIds = [];
    if (batchIds) {
      if (Array.isArray(batchIds)) {
        resolvedBatchIds = batchIds;
      } else if (typeof batchIds === "string") {
        try {
          resolvedBatchIds = JSON.parse(batchIds);
        } catch (e) {
          resolvedBatchIds = batchIds.split(",").map((id) => id.trim()).filter(Boolean);
        }
      }
    } else if (batchId && batchId !== "All batches" && batchId !== "null") {
      resolvedBatchIds = [String(batchId)];
    }

    const primaryBatchId = resolvedBatchIds.length > 0 ? resolvedBatchIds[0] : null;

    const fileSizeVal = req.file?.size || req.file?.buffer?.length || Number(req.body.fileSizeBytes) || Number(req.body.fileSize) || 0;

    // Use Supabase client directly to insert note — avoids .populate() issue
    const { supabase: sb } = await import("../utils/supabase.js");

    // Resolve batch names for response
    let batchMap = {};
    if (resolvedBatchIds.length > 0) {
      try {
        const { data: batches } = await sb
          .from("batches")
          .select("id, name")
          .in("id", resolvedBatchIds);
        if (batches) {
          batches.forEach((b) => {
            batchMap[String(b.id)] = b.name;
          });
        }
      } catch (_) {}
    }
    const resolvedBatchNames = resolvedBatchIds
      .map((id) => batchMap[id] || "")
      .filter((n) => n && n !== "null");
    const formattedBatchName = resolvedBatchNames.length > 0 ? resolvedBatchNames.join(", ") : "All Batches";

    let formattedSize = "PDF";
    if (fileSizeVal > 0) {
      if (fileSizeVal >= 1024 * 1024 * 1024) {
        formattedSize = `${(fileSizeVal / (1024 * 1024 * 1024)).toFixed(1)} GB`;
      } else if (fileSizeVal >= 1024 * 1024) {
        formattedSize = `${(fileSizeVal / (1024 * 1024)).toFixed(1)} MB`;
      } else if (fileSizeVal >= 1024) {
        formattedSize = `${(fileSizeVal / 1024).toFixed(0)} KB`;
      } else {
        formattedSize = `${fileSizeVal} Bytes`;
      }
    }

    let targetInstUuid = toValidUUID(instituteId);
    try {
      const { data: instRow } = await sb
        .from("institutes")
        .select("id")
        .or(`id.eq.${instituteId},admin_user.eq.${instituteId},id.eq.${targetInstUuid}`)
        .maybeSingle();
      if (instRow?.id) {
        targetInstUuid = instRow.id;
      }
    } catch (_) {}

    let targetBatchUuid = null;
    if (targetType !== "student" && primaryBatchId) {
      const candidateBatchUuid = toValidUUID(primaryBatchId);
      try {
        const { data: batchRow } = await sb
          .from("batches")
          .select("id")
          .or(`id.eq.${primaryBatchId},id.eq.${candidateBatchUuid}`)
          .maybeSingle();
        if (batchRow?.id) {
          targetBatchUuid = batchRow.id;
        }
      } catch (_) {}
    }

    const validStudentUuids = (resolvedStudentIds || []).map((s) => toValidUUID(s));
    const validBatchUuids = (resolvedBatchIds || []).map((b) => toValidUUID(b));

    const notePayload = {
      institute_id: targetInstUuid,
      title: title.trim(),
      file_url: secure_url,
      pdf_public_id: public_id,
      target_type: targetType || "batch",
      batch_id: targetBatchUuid,
      batch_ids: targetType === "student" ? [] : validBatchUuids,
      student_ids: targetType === "student" ? validStudentUuids : [],
      file_size_bytes: fileSizeVal,
      created_by: toValidUUID(req.user._id || req.user.id),
    };

    let noteData = null;
    let finalError = null;
    try {
      const { data: nData, error: noteError } = await sb
        .from("notes")
        .insert(notePayload)
        .select()
        .maybeSingle();

      if (noteError) {
        console.error("Supabase notes insert error:", noteError.message);
        // Retry with batch_id = null and stripped created_by if schema mismatch
        const fallbackPayload = { ...notePayload, batch_id: null };
        const { data: retryData, error: retryErr } = await sb
          .from("notes")
          .insert(fallbackPayload)
          .select()
          .maybeSingle();

        if (retryErr) {
          console.error("Supabase notes retry insert error:", retryErr.message);
          // Try without created_by if column doesn't exist yet
          const noCreatedByPayload = { ...fallbackPayload };
          delete noCreatedByPayload.created_by;
          const { data: retry2Data, error: retry2Err } = await sb
            .from("notes")
            .insert(noCreatedByPayload)
            .select()
            .maybeSingle();
          if (retry2Err) {
            finalError = retry2Err;
          } else {
            noteData = retry2Data;
          }
        } else {
          noteData = retryData;
        }
      } else {
        noteData = nData;
      }
    } catch (e) {
      console.error("Supabase insert exception:", e.message);
      finalError = e;
    }

    if (!noteData) {
      return res.status(500).json({
        message: "Failed to insert record into notes table: " + (finalError?.message || "Unknown DB error")
      });
    }

    // Log teacher activity if uploaded by hired teacher
    if (req.user.role === "teacher") {
      logTeacherActivity(req.user._id, {
        type: "notes",
        title: `Uploaded Study Material: ${title.trim()}`,
        details: `Category: ${noteCategory} • Batch: ${formattedBatchName}`,
        batchId: primaryBatchId,
        batchName: formattedBatchName,
      });
    }

    // Update institute used storage directly in DB for uploaded note
    if (fileSizeVal > 0 && instituteId) {
      try {
        await Institute.findByIdAndUpdate(instituteId, {
          $inc: { usedVideoStorageBytes: fileSizeVal },
        });
      } catch (stErr) {
        console.error("Error updating institute storage for note upload:", stErr.message);
      }
    }

    try {
      let targetStudentIds = resolvedStudentIds;
      if (targetType !== "student") {
        if (resolvedBatchIds && resolvedBatchIds.length > 0) {
          const batchStudents = await Student.find({
            $or: [
              { batch: { $in: resolvedBatchIds } },
              { batches: { $in: resolvedBatchIds } },
              { enrolledBatchIds: { $in: resolvedBatchIds } },
            ],
            isArchived: { $ne: true },
          }).select("_id");
          targetStudentIds = batchStudents.map((s) => s._id);
        } else {
          const instDoc = await Institute.findById(instituteId).select("adminUser");
          const ownerIds = [instituteId, instDoc?.adminUser, req.user._id].filter(Boolean);
          const allStudents = await Student.find({
            user: { $in: ownerIds },
            isArchived: { $ne: true },
          }).select("_id");
          targetStudentIds = allStudents.map((s) => s._id);
        }
      }
      sendStudentNotification({
        studentIds: targetStudentIds,
        batchIds: resolvedBatchIds,
        instituteId,
        title: "New Study Material",
        message: `New study material uploaded: ${title.trim()} (${noteCategory || "Notes"}).`,
        type: "notes",
        data: { title: title.trim(), noteCategory: noteCategory || "Notes" },
        actionUrl: "/student/notes",
      });
    } catch (nErr) {
      console.warn("Notes notification error:", nErr.message);
    }

    if (req.body.sendWhatsApp === "true" || req.body.sendWhatsApp === true) {
      setImmediate(async () => {
        try {
          let studentsForWp = [];
          if (targetType === "student" && resolvedStudentIds.length > 0) {
            studentsForWp = await Student.find({ _id: { $in: resolvedStudentIds } });
          } else if (resolvedBatchIds.length > 0) {
            studentsForWp = await Student.find({ $or: [{ batch: { $in: resolvedBatchIds } }, { batches: { $in: resolvedBatchIds } }] });
          } else {
            studentsForWp = await Student.find({ user: instituteId });
          }
          const inst = await Institute.findById(instituteId);
          const instituteName = inst?.name || "Classtech";
          const loginUrl = `${process.env.FRONTEND_URL || "https://classtech.in"}/student/login`;
          for (const s of studentsForWp) {
            const recipientPhone = s.parentPhone?.trim() || s.phone?.trim();
            if (!recipientPhone) continue;
            try {
              await sendTemplateMessage(String(instituteId), recipientPhone, "note_upload_notification", [
                s.name,
                title.trim(),
                noteCategory,
                formattedBatchName,
                instituteName,
                loginUrl,
              ]);
            } catch (_) {}
          }
        } catch (wpErr) {
          console.error("WhatsApp notification on upload note error:", wpErr.message);
        }
      });
    }

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.status(201).json({
      _id: noteData?.id || noteData?.note_id || `note_${Date.now()}`,
      id: noteData?.id || noteData?.note_id || `note_${Date.now()}`,
      title: noteData?.title || title.trim(),
      pdfUrl: noteData?.file_url || secure_url,
      pdfPublicId: noteData?.pdf_public_id || public_id,
      targetType: noteData?.target_type || targetType || "batch",
      batch: primaryBatchId ? { _id: primaryBatchId, name: batchMap[primaryBatchId] || primaryBatchId } : null,
      batchIds: resolvedBatchIds,
      batchName: formattedBatchName,
      category: noteCategory,
      type: noteCategory,
      fileSizeBytes: fileSizeVal,
      fileSize: formattedSize,
      students: noteData?.student_ids || resolvedStudentIds,
      createdAt: noteData?.created_at || new Date().toISOString(),
    });
  } catch (error) {
    console.error("uploadNote error:", error);
    return res.status(500).json({ message: error.message || "Failed to upload note" });
  }
};

export const deleteNote = async (req, res) => {
  try {
    const instituteId = req.user.institute?._id || req.user.institute;
    const note = await Note.findOne({
      _id: req.params.id,
      institute: instituteId,
    });

    if (!note) {
      return res.status(404).json({ message: "Note not found" });
    }

    if (note.pdfPublicId) {
      if (note.pdfUrl.startsWith("http")) {
        // Delete from Cloudinary
        try {
          await cloudinary.uploader.destroy(note.pdfPublicId, { resource_type: "raw" });
        } catch (cloudinaryErr) {
          console.error(`Failed to delete file from Cloudinary: ${cloudinaryErr.message || cloudinaryErr}`);
        }
      } else {
        // Fallback for legacy Supabase files
        const { error: deleteStorageError } = await supabase.storage
          .from(supabaseBucket)
          .remove([note.pdfPublicId]);

        if (deleteStorageError) {
          console.error(`Failed to delete file from Supabase storage: ${deleteStorageError.message}`);
        }
      }
    }

    const freedBytes = Number(note.fileSizeBytes || note.file_size_bytes || 0);

    await Note.findByIdAndDelete(note._id);

    // Also delete from Supabase if stored there
    try {
      const { supabase: sb } = await import("../utils/supabase.js");
      await sb.from("notes").delete().eq("id", req.params.id);
    } catch (_) {}

    // Update institute used storage directly in DB for deleted note
    if (freedBytes > 0 && instituteId) {
      try {
        const inst = await Institute.findById(instituteId);
        if (inst) {
          inst.usedVideoStorageBytes = Math.max(0, (Number(inst.usedVideoStorageBytes) || 0) - freedBytes);
          await inst.save();
        }
      } catch (stErr) {
        console.error("Error updating institute storage for note delete:", stErr.message);
      }
    }

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.json({ message: "Note deleted successfully" });
  } catch (error) {
    return res.status(500).json({ message: error.message || error });
  }
};

export const updateNote = async (req, res) => {
  try {
    const instituteId = req.user.institute?._id || req.user.institute;
    const { id } = req.params;
    const { title, category, shareType, targetType, batchIds, studentIds } = req.body;

    const resolvedTargetType = targetType || (shareType === "Student-wise" ? "student" : "batch");

    let resolvedBatchIds = [];
    if (batchIds) {
      if (Array.isArray(batchIds)) {
        resolvedBatchIds = batchIds;
      } else if (typeof batchIds === "string") {
        try {
          resolvedBatchIds = JSON.parse(batchIds);
        } catch (_) {
          resolvedBatchIds = batchIds.split(",").map((b) => b.trim()).filter(Boolean);
        }
      }
    }

    let resolvedStudentIds = [];
    if (studentIds) {
      if (Array.isArray(studentIds)) {
        resolvedStudentIds = studentIds;
      } else if (typeof studentIds === "string") {
        try {
          resolvedStudentIds = JSON.parse(studentIds);
        } catch (_) {
          resolvedStudentIds = studentIds.split(",").map((s) => s.trim()).filter(Boolean);
        }
      }
    }

    const { supabase: sb } = await import("../utils/supabase.js");

    let batchMap = {};
    if (resolvedBatchIds.length > 0) {
      try {
        const { data: batches } = await sb
          .from("batches")
          .select("id, name")
          .in("id", resolvedBatchIds);
        if (batches) {
          batches.forEach((b) => {
            batchMap[String(b.id)] = b.name;
          });
        }
      } catch (_) {}
    }

    const resolvedBatchNames = resolvedBatchIds
      .map((bId) => batchMap[bId] || "")
      .filter((n) => n && n !== "null");
    const formattedBatchName = resolvedTargetType === "student"
      ? "Student-wise"
      : (resolvedBatchNames.length > 0 ? resolvedBatchNames.join(", ") : "All Batches");

    const validStudentUuids = resolvedStudentIds.map((s) => toValidUUID(s));
    const validBatchUuids = resolvedBatchIds.map((b) => toValidUUID(b));
    const primaryBatchId = resolvedBatchIds.length > 0 ? resolvedBatchIds[0] : null;
    const targetBatchUuid = primaryBatchId ? toValidUUID(primaryBatchId) : null;

    const updatePayload = {};
    if (title) updatePayload.title = title.trim();
    updatePayload.target_type = resolvedTargetType;
    updatePayload.batch_id = resolvedTargetType === "student" ? null : targetBatchUuid;
    updatePayload.batch_ids = resolvedTargetType === "student" ? [] : validBatchUuids;
    updatePayload.student_ids = resolvedTargetType === "student" ? validStudentUuids : [];

    const { data: updatedData, error: updateError } = await sb
      .from("notes")
      .update(updatePayload)
      .eq("id", id)
      .select()
      .maybeSingle();

    if (updateError) {
      console.error("Supabase updateNote error:", updateError.message);
    }

    // Mongoose fallback
    try {
      const note = await Note.findOne({ _id: id, institute: instituteId });
      if (note) {
        if (title) note.title = title.trim();
        if (category) note.category = category;
        note.targetType = resolvedTargetType;
        note.batchIds = resolvedBatchIds;
        note.studentIds = resolvedStudentIds;
        note.batchName = formattedBatchName;
        await note.save();
      }
    } catch (_) {}

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.json({
      message: "Note updated successfully",
      note: {
        _id: id,
        id,
        title: title ? title.trim() : (updatedData?.title || "Note"),
        category: category || "Chapter Notes",
        targetType: resolvedTargetType,
        batchIds: resolvedBatchIds,
        studentIds: resolvedStudentIds,
        batchName: formattedBatchName,
      },
    });
  } catch (error) {
    console.error("updateNote error:", error);
    return res.status(500).json({ message: error.message || "Failed to update note" });
  }
};


export const getTestResults = async (req, res) => {
  try {
    const rawInst = req.user.institute;
    let instId = "";
    if (rawInst) {
      if (typeof rawInst === "object") {
        instId = String(rawInst._id || rawInst.id || "");
      } else {
        instId = String(rawInst);
      }
    }
    if (!instId && req.user.institute_id) {
      instId = String(req.user.institute_id);
    }
    const instituteId = instId || req.user.institute?._id || req.user.institute;
    const query = { institute: instituteId };

    if (req.query.studentId) {
      query.student = req.query.studentId;
    }

    // Map hired teachers for teacher attribution
    let hiredTeacherMap = {};
    try {
      const teachers = await User.find({ institute: instituteId, role: "teacher" }).select("name _id id");
      for (const t of teachers) {
        const tId = String(t._id || t.id);
        const tUuid = toValidUUID(tId);
        if (t.name) {
          hiredTeacherMap[tId] = t.name;
          if (tUuid) hiredTeacherMap[tUuid] = t.name;
        }
      }
    } catch (_) {}

    let results = [];
    try {
      results = await TestResult.find(query)
        .sort({ createdAt: -1 })
        .populate("student", "name enrollmentNumber email");
    } catch (dbErr) {
      console.warn("MongoDB TestResult.find warning:", dbErr.message);
    }

    // Format MongoDB results so absent scores and teacher author are consistent
    const formattedMongoResults = (results || []).map((item) => {
      const doc = typeof item.toObject === "function" ? item.toObject() : (typeof item.toJSON === "function" ? item.toJSON() : { ...item });
      const sc = doc.score ?? doc.marksObtained;
      const isAbsent = doc.isAbsent === true || sc === -1 || Number(sc) === -1 || String(sc).toLowerCase() === "absent" || String(sc).toLowerCase() === "a";
      const creatorIdStr = String(doc.createdBy || doc.created_by || (typeof doc.createdBy === "object" ? doc.createdBy?._id || doc.createdBy?.id : "")).trim();
      const teacherName = hiredTeacherMap[creatorIdStr] || null;

      return {
        ...doc,
        score: isAbsent ? "Absent" : Number(sc || 0),
        marksObtained: isAbsent ? "Absent" : Number(sc || 0),
        isAbsent,
        uploadedByTeacherName: teacherName,
        isCreatedByHiredTeacher: Boolean(teacherName),
      };
    });

    // Also fetch from Supabase test_marks table
    let supabaseResults = [];
    try {
      const { supabase: sb } = await import("../utils/supabase.js");
      const { readTestsMetadata } = await import("../utils/supabaseModel.js");
      const testsMeta = readTestsMetadata() || {};

      const { data: supabaseRows, error: sbErr } = await sb
        .from("test_marks")
        .select("*")
        .eq("institute_id", String(instituteId));

      if (!sbErr && Array.isArray(supabaseRows)) {
        const targetStudentId = req.query.studentId ? String(req.query.studentId).trim().toLowerCase() : null;

        for (const row of supabaseRows) {
          const marksObj = row.marks && typeof row.marks === "object" ? row.marks : {};
          const meta = testsMeta[row.id] || {};
          const rowCreator = String(row.created_by || meta.createdBy || "").trim();
          const teacherName = meta.createdByName || hiredTeacherMap[rowCreator] || null;

          if (targetStudentId) {
            let matchedKey = null;
            for (const k of Object.keys(marksObj)) {
              if (k.trim().toLowerCase() === targetStudentId) {
                matchedKey = k;
                break;
              }
            }

            if (matchedKey !== null) {
              const val = marksObj[matchedKey];
              const isAbsent = val === -1 || Number(val) === -1 || String(val).toLowerCase() === "absent" || String(val).toLowerCase() === "a";
              const scoreVal = isAbsent ? -1 : Number(val || 0);

              supabaseResults.push({
                _id: `${row.id}_${matchedKey}`,
                id: `${row.id}_${matchedKey}`,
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
                student: matchedKey,
                studentId: matchedKey,
                batch: row.batch_id,
                batch_id: row.batch_id,
                created_by: rowCreator,
                createdAt: row.created_at || row.test_date,
                uploadedByTeacherName: teacherName,
                isCreatedByHiredTeacher: Boolean(teacherName),
              });
            }
          } else {
            for (const [stKey, val] of Object.entries(marksObj)) {
              const isAbsent = val === -1 || Number(val) === -1 || String(val).toLowerCase() === "absent" || String(val).toLowerCase() === "a";
              const scoreVal = isAbsent ? -1 : Number(val || 0);

              supabaseResults.push({
                _id: `${row.id}_${stKey}`,
                id: `${row.id}_${stKey}`,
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
                student: stKey,
                studentId: stKey,
                batch: row.batch_id,
                batch_id: row.batch_id,
                created_by: rowCreator,
                createdAt: row.created_at || row.test_date,
                uploadedByTeacherName: teacherName,
                isCreatedByHiredTeacher: Boolean(teacherName),
              });
            }
          }
        }
      }
    } catch (sbEx) {
      console.warn("Supabase test_marks fetch warning:", sbEx.message);
    }

    const rawCombined = [...formattedMongoResults, ...supabaseResults];
    const combined = [];
    const seenMapKeys = new Set();

    for (const item of rawCombined) {
      if (!item) continue;
      const stId = String(item.student?._id || item.student?.id || item.studentId || item.student || "").trim().toLowerCase();
      const rawTitle = String(item.title || item.testName || item.test_name || "").trim().toLowerCase();
      const cleanTitle = rawTitle.replace(/\s*\([^)]*\)/g, "").trim();
      const rawBatchId = item.batch_id || item.batchId || (typeof item.batch === "object" ? item.batch?._id || item.batch?.id : item.batch);
      const bId = String(rawBatchId || "").trim().toLowerCase();
      const dateStr = item.examDate ? String(item.examDate).substring(0, 10) : (item.test_date || "");

      const key = `${stId}_${cleanTitle}_${bId}_${dateStr}`;
      if (stId && key && !seenMapKeys.has(key)) {
        seenMapKeys.add(key);
        combined.push(item);
      } else if (!stId) {
        combined.push(item);
      }
    }

    // STRICT BATCH ISOLATION FOR HIRED TEACHERS:
    // Teachers must ONLY see marks for batches assigned to them or created by them!
    let finalCombined = combined;
    if (req.user.role === "teacher") {
      const ownerId = rawInst?.adminUser ? String(rawInst.adminUser) : String(req.user._id || req.user.id || "");
      const userIds = [ownerId, req.user._id, rawInst?._id, rawInst, instituteId].filter(Boolean);
      const allInstBatches = await Batch.find({ user: { $in: userIds } }).select("_id status teacher teachers name");
      const myActiveBatches = allInstBatches.filter((b) => isTeacherOfBatch(b, req.user));
      const myBatchIds = new Set();
      myActiveBatches.forEach((b) => {
        const bIdStr = String(b._id || b.id || "");
        if (bIdStr) {
          myBatchIds.add(bIdStr);
          myBatchIds.add(bIdStr.toLowerCase());
          const uuidForm = toValidUUID(bIdStr);
          if (uuidForm) {
            myBatchIds.add(uuidForm);
            myBatchIds.add(uuidForm.toLowerCase());
          }
        }
        if (b.name) {
          myBatchIds.add(String(b.name).toLowerCase().trim());
        }
      });

      const teacherUuid = toValidUUID(req.user._id);
      const teacherIdStr = String(req.user._id);

      finalCombined = combined.filter((item) => {
        const rawBatchId = item.batch_id || item.batchId || (typeof item.batch === "object" ? item.batch?._id || item.batch?.id : item.batch);
        const itemBatchId = String(rawBatchId || "").trim();
        const itemCreatedBy = String(item.created_by || item.createdBy || "").trim();
        const itemBatchName = String(item.batchName || (typeof item.batch === "object" ? item.batch?.name : "") || "").trim().toLowerCase();

        if (itemBatchId) {
          const isAllowed = myBatchIds.has(itemBatchId) ||
                            myBatchIds.has(itemBatchId.toLowerCase()) ||
                            myBatchIds.has(toValidUUID(itemBatchId)) ||
                            (itemBatchName && myBatchIds.has(itemBatchName));
          if (!isAllowed) return false;
        } else {
          if (itemCreatedBy !== teacherUuid && itemCreatedBy !== teacherIdStr) {
            return false;
          }
        }
        return true;
      });
    }

    return res.json(finalCombined);
  } catch (error) {
    console.error("getTestResults error:", error);
    return res.status(500).json({ message: "Could not fetch test results" });
  }
};

export const createTestResult = async (req, res) => {
  try {
    const instituteId = req.user.institute?._id || req.user.institute;
    const { studentId, title, score, totalMarks, examDate, remarks, subject, testType, category, chapter, isAbsent: bodyIsAbsent } = req.body;

    if (
      !studentId ||
      !title ||
      score === undefined ||
      totalMarks === undefined ||
      !examDate ||
      !subject
    ) {
      return res
        .status(400)
        .json({ message: "All test result fields are required, including subject" });
    }

    const isAbsent = bodyIsAbsent === true || Number(score) === -1 || String(score).toLowerCase() === "absent" || String(score).toLowerCase() === "a";

    const result = await TestResult.create({
      institute: instituteId,
      createdBy: req.user._id,
      student: studentId,
      batch: req.body.batchId || req.body.batch || null,
      title,
      score: isAbsent ? -1 : Number(score),
      totalMarks: Number(totalMarks),
      examDate,
      remarks: remarks || "",
      subject: subject.trim(),
      testType: testType || category || "Unit Test",
      chapter: chapter || "",
    });

    if (req.user.role === "teacher") {
      logTeacherActivity(req.user._id, {
        type: "test_marks",
        title: `Recorded Test Marks: ${title.trim()}`,
        details: `Subject: ${subject.trim()} • Score: ${isAbsent ? 'Absent' : score}/${totalMarks}`,
        batchId: req.body.batchId || req.body.batch || null,
      });
    }

    try {
      const totalNum = Number(totalMarks || 100);
      const scoreNum = isAbsent ? "Absent" : Number(score);
      const percentage = !isAbsent && totalNum > 0 ? Math.round((Number(score) / totalNum) * 100) : null;
      sendStudentNotification({
        studentIds: [studentId],
        instituteId,
        title: "New Test Result",
        message: isAbsent
          ? `You were marked absent for test: ${title.trim()} (${subject.trim()}).`
          : `Your score for ${title.trim()} (${subject.trim()}): ${scoreNum}/${totalNum}${percentage !== null ? ` (${percentage}%)` : ""}.`,
        type: "marks",
        data: { title: title.trim(), score: scoreNum, totalMarks: totalNum, percentage, subject: subject.trim() },
        actionUrl: "/student/marks",
      });
    } catch (nErr) {}

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res
      .status(201)
      .json(await result.populate("student", "name enrollmentNumber email"));
  } catch (error) {
    return res.status(500).json({ message: "Could not create test result" });
  }
};

export const createTestResultsBulk = async (req, res) => {
  try {
    const instituteId = req.user.institute?._id || req.user.institute;
    const { batchId, title, examDate, totalMarks, entries = [], sendWhatsApp = false, subject } = req.body;

    if (
      !batchId ||
      !title ||
      !examDate ||
      totalMarks === undefined ||
      !Array.isArray(entries) ||
      !entries.length ||
      !subject
    ) {
      return res.status(400).json({
        message:
          "Batch, title, date, total marks, subject, and at least one student mark are required",
      });
    }

    const ownerId = req.user.role === "teacher" ? req.user.institute?.adminUser : req.user._id;

    const batch = await Batch.findOne({
      _id: batchId,
      $or: [{ institute: instituteId }, { user: ownerId }],
    }).select("_id name");
    if (!batch) {
      return res.status(404).json({ message: "Batch not found" });
    }

    const studentIds = entries.map((entry) => entry.studentId).filter(Boolean);

    // Build marks JSONB map: { studentId: score }
    const marksMap = {};
    for (const entry of entries) {
      if (entry.studentId) {
        const isAbsent = entry.isAbsent === true || Number(entry.score) === -1 || String(entry.score).toLowerCase() === "absent" || String(entry.score).toLowerCase() === "a";
        marksMap[String(entry.studentId)] = isAbsent ? -1 : Number(entry.score || 0);
      }
    }

    // Directly upsert into the test_marks table using Supabase client
    const { supabase: sb } = await import("../utils/supabase.js");
    const { readTestsMetadata, writeTestsMetadata } = await import("../utils/supabaseModel.js");

    const resolvedSubject = subject ? subject.trim() : "General";
    const resolvedTestType = req.body.testType || req.body.category || "Unit Test";
    const resolvedChapter = req.body.chapter || "";
    const formattedTestTitle = resolvedSubject !== "General" && !title.includes(`(${resolvedSubject})`)
        ? `${title.trim()} (${resolvedSubject})`
        : title.trim();

    const testMarksPayload = {
      institute_id: String(instituteId),
      batch_id: String(batchId),
      test_name: formattedTestTitle,
      max_marks: Number(totalMarks),
      test_date: new Date(examDate).toISOString().substring(0, 10),
      marks: marksMap,
      created_by: toValidUUID(req.user._id || req.user.id),
    };

    let insertedRow = null;
    let insertError = null;
    const { data: rowData, error: errData } = await sb
      .from("test_marks")
      .insert(testMarksPayload)
      .select()
      .maybeSingle();

    if (errData) {
      // Retry without created_by if column does not exist yet
      const fallbackPayload = { ...testMarksPayload };
      delete fallbackPayload.created_by;
      const { data: retryRow, error: retryErr } = await sb
        .from("test_marks")
        .insert(fallbackPayload)
        .select()
        .maybeSingle();
      if (retryErr) {
        insertError = retryErr;
      } else {
        insertedRow = retryRow;
      }
    } else {
      insertedRow = rowData;
    }

    if (insertError) {
      console.error("Supabase test_marks insert error:", insertError);
      return res.status(500).json({ message: insertError.message || "Could not save test marks" });
    }

    if (insertedRow && insertedRow.id) {
      const testMetadata = readTestsMetadata();
      testMetadata[insertedRow.id] = {
        subject: resolvedSubject,
        testType: resolvedTestType,
        chapter: resolvedChapter,
        createdBy: req.user._id,
        createdByName: req.user.role === "teacher" ? req.user.name : null,
        isCreatedByHiredTeacher: req.user.role === "teacher",
      };
      writeTestsMetadata(testMetadata);
    }

    if (req.user.role === "teacher") {
      logTeacherActivity(req.user._id, {
        type: "test_marks",
        title: `Recorded Test Marks: ${title.trim()}`,
        details: `Subject: ${resolvedSubject} • Total: ${totalMarks} Marks • ${entries.length} Students`,
        batchId: String(batchId),
        batchName: batch.name || "Batch",
      });
    }

    // Also persist TestResult records for student portal
    for (const entry of entries) {
      if (entry.studentId) {
        try {
          const isAbsent = entry.isAbsent === true || Number(entry.score) === -1 || String(entry.score).toLowerCase() === "absent" || String(entry.score).toLowerCase() === "a";
          await TestResult.create({
            institute: instituteId,
            createdBy: req.user._id,
            student: entry.studentId,
            batch: batchId,
            title: title.trim(),
            score: isAbsent ? -1 : Number(entry.score || 0),
            totalMarks: Number(totalMarks),
            examDate,
            remarks: entry.remarks || "",
            subject: subject.trim(),
            testType: resolvedTestType,
            chapter: resolvedChapter,
          });
        } catch (_) {}
      }
    }

    // Build a response shaped like the website expects (array of per-student results)
    const populatedResults = studentIds.map((sid) => {
      const rawSc = marksMap[sid];
      const isAbsent = rawSc === -1 || Number(rawSc) === -1 || String(rawSc).toLowerCase() === "absent";
      return {
        _id: `${insertedRow?.id || "new"}_${sid}`,
        student: { _id: sid, name: "", enrollmentNumber: "" },
        title: title.trim(),
        subject: subject.trim(),
        testType: resolvedTestType,
        chapter: resolvedChapter,
        score: isAbsent ? -1 : Number(rawSc ?? 0),
        marksObtained: isAbsent ? -1 : Number(rawSc ?? 0),
        isAbsent,
        totalMarks: Number(totalMarks),
        examDate,
      };
    });

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    // Asynchronous background WhatsApp test mark alerts
    if (sendWhatsApp) {
      setImmediate(async () => {
        try {
          const inst = await Institute.findById(instituteId);
          const allowed = inst?.allowedFeatures || ["attendance", "whatsapp", "quizzes"];
          if (!allowed.includes("whatsapp")) {
            console.warn(`WhatsApp feature disabled for institute ${instituteId}. Skipping test mark alerts.`);
            return;
          }

          const statusObj = await getSessionStatus(String(instituteId));
          if (statusObj.status !== "connected") {
            console.warn(`WhatsApp session not connected for institute ${instituteId}.`);
            return;
          }

          const fullStudents = await Student.find({ _id: { $in: studentIds } });
          const studentMap = (fullStudents || []).reduce((map, s) => {
            map[String(s._id)] = s;
            return map;
          }, {});

          const formattedDate = new Date(examDate).toLocaleDateString("en-IN");
          const totalNum = Number(totalMarks);
          const globalTemplates = await getGlobalTemplates();

          for (const entry of entries) {
            const student = studentMap[String(entry.studentId)];
            if (!student) continue;

            const targetPhone = (student.parentPhone && student.parentPhone.trim()) ? student.parentPhone.trim() : student.phone;
            if (!targetPhone) continue;

            const scoreNum = Number(entry.score || 0);
            const percentage = totalNum > 0 ? Math.round((scoreNum / totalNum) * 100) : 0;

            const messageText = formatTestMarksMessage({
              template: globalTemplates.testMarks,
              studentName: student.name,
              testName: title,
              marksObtained: String(scoreNum),
              totalMarks: String(totalNum),
              percentage: String(percentage),
              remarks: entry.remarks || "-",
              instituteName: inst?.name || "Classtech",
            });

            try {
              await sendMessage(String(instituteId), targetPhone, messageText, "test_mark", {
                templateName: "test_marks",
                parameters: [
                  student.name,
                  title,
                  inst?.name || "Classtech",
                  String(scoreNum),
                  String(totalNum),
                  String(percentage),
                  entry.remarks || "-"
                ]
              });
              await new Promise((r) => setTimeout(r, 500));
            } catch (wErr) {
              console.error(`Failed to send test marks WhatsApp alert for ${student.name}:`, wErr.message);
            }
          }
        } catch (bgErr) {
          console.error("Background test marks WhatsApp alert error:", bgErr);
        }
      });
    }

    try {
      const totalNum = Number(totalMarks || 100);
      for (const entry of entries) {
        if (!entry.studentId) continue;
        const isAbsentEntry = entry.isAbsent === true || entry.status === "absent" || entry.score === "Absent" || entry.score === -1;
        const scoreNum = isAbsentEntry ? "Absent" : Number(entry.score || 0);
        const percentage = !isAbsentEntry && totalNum > 0 ? Math.round((Number(entry.score || 0) / totalNum) * 100) : null;
        sendStudentNotification({
          studentIds: [entry.studentId],
          instituteId,
          title: "New Test Result",
          message: isAbsentEntry
            ? `You were marked absent for test: ${formattedTestTitle}.`
            : `Your score for ${formattedTestTitle}: ${scoreNum}/${totalNum}${percentage !== null ? ` (${percentage}%)` : ""}.`,
          type: "marks",
          actionUrl: "/student/marks",
          data: {
            title: formattedTestTitle,
            score: scoreNum,
            totalMarks: totalNum,
            percentage,
            subject: subject || "",
            batchId: batchId ? String(batchId) : "",
          },
        });
      }
    } catch (nErr) {
      console.warn("createTestResultsBulk notification error:", nErr.message);
    }

    try {
      const activeInstId = req.instituteId || req.user?.institute || req.user?._id;
      logInstituteActivity({
        instituteId: activeInstId,
        user: req.user,
        action: "TEST_MARKS_RECORDED",
        category: "ACADEMICS",
        title: `Test Marks Recorded: ${formattedTestTitle}`,
        details: `${req.user?.name || "Teacher"} recorded test marks for ${populatedResults.length} students in "${formattedTestTitle}".`,
        batchId: batchId ? String(batchId) : null,
        batchName: batch?.name || "",
        metadata: {
          testTitle: formattedTestTitle,
          subject: subject || "",
          studentCount: populatedResults.length,
        },
      }).catch(() => null);
    } catch (_) {}

    return res.status(201).json(populatedResults);
  } catch (error) {
    console.error("createTestResultsBulk error:", error);
    return res.status(500).json({ message: error.message || "Could not save test marks" });
  }
};

export const createHiredTeacher = async (req, res) => {
  try {
    const { name, email, phone, password, salary, staffRole, assignedBatches, allowedFeatures } = req.body;

    if (req.user.role !== "institute_admin") {
      return res.status(403).json({ message: "Access denied. Only institute admins can add staff." });
    }

    const rawInst = req.user.institute;
    let instituteId = (rawInst && typeof rawInst === "object") ? (rawInst._id || rawInst.id) : rawInst;
    if (!instituteId || instituteId === "[object Object]") {
      instituteId = req.user._id;
    }
    let institute = null;
    if (instituteId && isValidEntityId(String(instituteId))) {
      institute = await Institute.findById(instituteId);
      if (!institute) {
        institute = await Institute.findOne({ adminUser: instituteId });
      }
    }

    if (institute && institute.tuitionType !== "institution") {
      institute.tuitionType = "institution";
      await institute.save();
    }

    const cleanEmail = email ? email.toLowerCase().trim() : "";
    const cleanPhone = phone ? phone.trim().replace(/\D/g, "") : "";

    if (!name || !password || (!cleanEmail && !cleanPhone)) {
      return res.status(400).json({ message: "Name, password, and at least an email or phone number are required" });
    }

    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;

    // Global duplicate checks to guarantee unique login identities
    if (cleanEmail) {
      const duplicateUser = await User.findOne({ email: cleanEmail });
      if (duplicateUser) {
        return res.status(400).json({ message: "A user with this email already exists." });
      }
    }

    if (cleanPhone && last10.length >= 10) {
      const duplicatePhoneUser = await User.findOne({
        $or: [
          { phone: cleanPhone },
          { phone: last10 },
          { phone: `+91${last10}` },
          { phone: `91${last10}` },
        ]
      });
      if (duplicatePhoneUser) {
        return res.status(400).json({ message: "A user with this phone number already exists." });
      }
    }

    let finalEmail = cleanEmail;
    if (!finalEmail) {
      const base = cleanPhone ? `teacher_${last10 || cleanPhone}` : `teacher_${Date.now()}`;
      finalEmail = `${base}@classtech.local`;
      const duplicateUser = await User.findOne({ email: finalEmail });
      if (duplicateUser) {
        finalEmail = `${base}_${Date.now()}@classtech.local`;
      }
    }

    const batchIdList = Array.isArray(assignedBatches)
      ? assignedBatches.map(b => String(b._id || b)).filter(Boolean)
      : [];

    // Verify batches belong to this institute (prevent cross-tenant IDOR)
    const validBatches = batchIdList.length > 0
      ? await Batch.find({
          _id: { $in: batchIdList },
          user: { $in: [instituteId, req.user._id, institute?.adminUser].filter(Boolean) }
        }).select("_id teacher")
      : [];
    const validBatchIds = validBatches.map(b => String(b._id));

    // Multi-teacher support: preserve previous teachers, don't overwrite assignments

    const isRec = staffRole && String(staffRole).toLowerCase().trim() === "receptionist";
    const assignedRole = isRec ? "receptionist" : "teacher";
    const assignedStaffRole = isRec ? "Receptionist" : (staffRole ? String(staffRole).trim() : "Teacher");

    const hashedPassword = await bcrypt.hash(password, 10);
    const isAiAccess = req.body.aiAccessEnabled === true || req.body.aiAccessEnabled === "true";
    const newTeacher = await User.create({
      name: name.trim(),
      email: finalEmail,
      phone: cleanPhone,
      password: hashedPassword,
      role: assignedRole,
      institute: instituteId,
      salary: Number(salary || 0),
      staffRole: assignedStaffRole,
      allowedFeatures: Array.isArray(allowedFeatures) ? allowedFeatures : [],
      assignedBatches: validBatchIds,
      aiAccessEnabled: isAiAccess,
    });

    const tId = String(newTeacher._id || newTeacher.id);
    const userMeta = readUserMetadata();
    userMeta[tId] = {
      ...(userMeta[tId] || {}),
      salary: Number(salary || 0),
      staffRole: assignedStaffRole,
      allowedFeatures: Array.isArray(allowedFeatures) ? allowedFeatures : [],
      assignedBatches: validBatchIds,
      aiAccessEnabled: isAiAccess,
    };
    writeUserMetadata(userMeta);

    // Sync batches: append new teacher to batch.teachers and set primary teacher if empty
    if (validBatchIds.length > 0) {
      try {
        const bMeta = readBatchesMetadata();
        const batchesToSync = await Batch.find({ _id: { $in: validBatchIds } });
        for (const b of batchesToSync) {
          const bId = String(b._id || b.id);
          const currentTeachers = Array.isArray(b.teachers) ? b.teachers.map(t => String(t._id || t.id || t)) : (bMeta[bId]?.teachers || []);
          if (!currentTeachers.includes(tId)) {
            currentTeachers.push(tId);
          }
          b.teachers = currentTeachers;
          if (!b.teacher) {
            b.teacher = newTeacher._id;
          }
          bMeta[bId] = { ...(bMeta[bId] || {}), teachers: currentTeachers };
          await b.save();
        }
        writeBatchesMetadata(bMeta);
        await clearCachePattern("teacher:batches:*");
      } catch (_) {}
    }

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.status(201).json({
      _id: tId,
      id: tId,
      name: newTeacher.name,
      email: newTeacher.email,
      phone: newTeacher.phone,
      role: newTeacher.role,
      staffRole: newTeacher.staffRole || "Teacher",
      allowedFeatures: newTeacher.allowedFeatures || [],
      salary: Number(newTeacher.salary || 0),
      assignedBatches: batchIdList,
      aiAccessEnabled: isAiAccess,
    });
  } catch (error) {
    console.error("addHiredTeacher error:", error);
    return res.status(500).json({ message: error.message || "Could not create staff member" });
  }
};

export const getHiredTeachers = async (req, res) => {
  try {
    if (req.user.role === "teacher" || isReceptionist(req.user)) {
      return res.json([]);
    }
    if (req.user.role !== "institute_admin") {
      return res.status(403).json({ message: "Access denied. Only institute admins can view staff." });
    }

    const instituteId = req.user.institute?._id || req.user.institute;
    const teachers = await User.find({
      institute: instituteId,
      role: { $in: ["teacher", "receptionist"] },
    }).select("name email phone role createdAt aiAccessEnabled activity salary staffRole assignedBatches allowedFeatures");

    const userMeta = readUserMetadata();

    // Fetch batches to resolve assigned batches
    const batches = await Batch.find({
      $or: [{ user: instituteId }, { user: req.user._id }],
    }).select("name teacher teachers");

    // Fetch today's attendance for these staff members using IST timezone
    const todayStr = getTodayISTDateString();
    const todayAttendances = await StaffAttendance.find({
      institute: instituteId,
      date: todayStr,
    });
    const attendanceMap = new Map();
    for (const att of todayAttendances) {
      const aObj = att.toObject ? att.toObject() : att;
      attendanceMap.set(String(aObj.staff), aObj);
    }

    const formatted = teachers.map((t) => {
      const tId = String(t._id || t.id);
      const meta = userMeta[tId] || {};
      const aiEnabled = t.aiAccessEnabled !== undefined
        ? (t.aiAccessEnabled === true || t.aiAccessEnabled === "true" || t.aiAccessEnabled === 1)
        : (meta.aiAccessEnabled !== undefined ? (meta.aiAccessEnabled === true || meta.aiAccessEnabled === "true" || meta.aiAccessEnabled === 1) : false);
      const act = Array.isArray(t.activity) && t.activity.length > 0 ? t.activity : (meta.activity || []);

      const salaryVal = Number(t.salary !== undefined ? t.salary : (meta.salary || 0));
      const roleVal = t.staffRole || meta.staffRole || "Teacher";

      // Resolve assigned batches
      const rawAssigned = Array.isArray(t.assignedBatches) && t.assignedBatches.length > 0
        ? t.assignedBatches
        : (Array.isArray(meta.assignedBatches) ? meta.assignedBatches : []);
      const assignedIds = new Set(rawAssigned.map((b) => String(b._id || b)));

      const teacherBatches = batches.filter((b) => {
        const bId = String(b._id || b.id);
        const bTeacherId = String(b.teacher?._id || b.teacher || "");
        const bTeachers = Array.isArray(b.teachers) ? b.teachers.map(t => String(t?._id || t?.id || t)) : [];
        return bTeacherId === tId || bTeachers.includes(tId) || assignedIds.has(bId);
      }).map((b) => ({
        _id: String(b._id || b.id),
        id: String(b._id || b.id),
        name: b.name,
      }));

      const todayAtt = attendanceMap.get(tId);

      return {
        _id: tId,
        id: tId,
        name: t.name,
        email: t.email,
        phone: t.phone,
        role: t.role,
        staffRole: roleVal,
        salary: salaryVal,
        allowedFeatures: t.allowedFeatures || meta.allowedFeatures || [],
        assignedBatches: teacherBatches,
        assignedBatchIds: teacherBatches.map(b => b._id),
        todayAttendance: todayAtt ? todayAtt.status : "unmarked",
        todayAttendanceNotes: todayAtt ? todayAtt.notes : "",
        createdAt: t.createdAt,
        aiAccessEnabled: aiEnabled,
        activity: act,
      };
    });

    return res.json(formatted);
  } catch (error) {
    console.error("getHiredTeachers error:", error);
    return res.status(500).json({ message: "Could not fetch staff" });
  }
};

export const getHiredTeacherActivity = async (req, res) => {
  try {
    const teacherId = req.params.id;
    const instituteId = req.user.institute?._id || req.user.institute;
    let teacher = await User.findOne({
      _id: teacherId,
      institute: instituteId,
      role: { $in: ["teacher", "receptionist"] },
    });
    if (!teacher) {
      teacher = await User.findOne({ id: teacherId, institute: instituteId, role: { $in: ["teacher", "receptionist"] } });
    }
    if (!teacher) {
      return res.status(404).json({ message: "Teacher not found" });
    }

    const meta = readUserMetadata()[String(teacher._id || teacher.id)] || {};
    const activities = Array.isArray(teacher.activity) && teacher.activity.length > 0
      ? teacher.activity
      : (meta.activity || []);

    return res.json({
      teacherId,
      teacherName: teacher.name,
      activity: activities,
    });
  } catch (error) {
    console.error("getHiredTeacherActivity error:", error);
    return res.status(500).json({ message: "Could not fetch teacher activity" });
  }
};

export const toggleTeacherAiAccess = async (req, res) => {
  try {
    if (req.user.role !== "institute_admin") {
      return res.status(403).json({ message: "Access denied. Only institute admins can modify teacher AI permissions." });
    }
    const teacherId = req.params.id;
    const instituteId = req.user.institute?._id || req.user.institute;
    let teacher = await User.findOne({
      _id: teacherId,
      institute: instituteId,
      role: { $in: ["teacher", "receptionist"] },
    });
    if (!teacher) {
      teacher = await User.findOne({ id: teacherId, institute: instituteId, role: { $in: ["teacher", "receptionist"] } });
    }
    if (!teacher) {
      return res.status(404).json({ message: "Teacher not found" });
    }

    const { aiAccessEnabled } = req.body;
    teacher.aiAccessEnabled = aiAccessEnabled === true || aiAccessEnabled === "true";
    await teacher.save();

    try {
      const meta = readUserMetadata();
      const tId = String(teacher._id || teacher.id);
      meta[tId] = { ...(meta[tId] || {}), aiAccessEnabled: teacher.aiAccessEnabled };
      writeUserMetadata(meta);

      const { supabase: sb } = await import("../utils/supabase.js");
      const uUuid = toValidUUID(tId);
      await sb.from("users").update({ ai_access_enabled: teacher.aiAccessEnabled }).or(`id.eq.${tId},id.eq.${uUuid}`);
    } catch (_) {}

    await invalidateUserDashboard(req);

    return res.json({
      message: `AI access ${teacher.aiAccessEnabled ? "enabled" : "disabled"} successfully`,
      teacherId,
      aiAccessEnabled: teacher.aiAccessEnabled,
    });
  } catch (error) {
    console.error("toggleTeacherAiAccess error:", error);
    return res.status(500).json({ message: "Could not update AI permission" });
  }
};

export const deleteHiredTeacher = async (req, res) => {
  try {
    if (req.user.role !== "institute_admin") {
      return res.status(403).json({ message: "Access denied. Only institute admins can delete staff." });
    }

    const instituteId = req.user.institute?._id || req.user.institute;
    const teacherId = req.params.id;

    let teacher = await User.findOneAndDelete({
      _id: teacherId,
      institute: instituteId,
      role: { $in: ["teacher", "receptionist"] },
    });

    if (!teacher) {
      teacher = await User.findOneAndDelete({
        id: teacherId,
        institute: instituteId,
        role: { $in: ["teacher", "receptionist"] },
      });
    }

    if (!teacher) {
      return res.status(404).json({ message: "Staff member not found" });
    }

    // Unassign from all batches
    try {
      await Batch.updateMany(
        { teacher: teacherId },
        { teacher: null }
      );
      await clearCachePattern("teacher:batches:*");
    } catch (_) {}

    // Cascade clean attendance and salary records
    try {
      await StaffAttendance.deleteMany({ staff: teacherId });
      await StaffSalary.deleteMany({ staff: teacherId });
    } catch (_) {}

    // Remove deleted teacher from batch assignments
    try {
      const bMeta = readBatchesMetadata();
      const batches = await Batch.find({
        $or: [{ teacher: teacherId }, { teachers: teacherId }]
      });
      for (const b of batches) {
        const bId = String(b._id || b.id);
        let currentTeachers = Array.isArray(b.teachers) ? b.teachers.map(t => String(t._id || t.id || t)) : (bMeta[bId]?.teachers || []);
        currentTeachers = currentTeachers.filter(id => id !== teacherId);
        b.teachers = currentTeachers;
        if (String(b.teacher?._id || b.teacher) === teacherId) {
          b.teacher = currentTeachers.length > 0 ? currentTeachers[0] : null;
        }
        bMeta[bId] = { ...(bMeta[bId] || {}), teachers: currentTeachers };
        await b.save();
      }
      writeBatchesMetadata(bMeta);
    } catch (_) {}

    // Clean user metadata
    try {
      const userMeta = readUserMetadata();
      if (userMeta[teacherId]) {
        delete userMeta[teacherId];
        writeUserMetadata(userMeta);
      }
    } catch (_) {}

    try {
      const { supabase: sb } = await import("../utils/supabase.js");
      await sb.from("users").delete().or(`id.eq.${teacherId},_id.eq.${teacherId}`);
    } catch (_) {}

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern(`teacher:dashboard:${teacherId}`);
    await clearCachePattern(`teacher:students:${teacherId}*`);

    return res.json({ message: "Staff member and associated records deleted successfully" });
  } catch (error) {
    return res.status(500).json({ message: "Could not delete staff member" });
  }
};

export const updateHiredTeacher = async (req, res) => {
  try {
    if (req.user.role !== "institute_admin") {
      return res.status(403).json({ message: "Access denied. Only institute admins can edit staff." });
    }

    const { name, email, phone, password, aiAccessEnabled, salary, staffRole, assignedBatches, allowedFeatures } = req.body;
    const instituteId = req.user.institute?._id || req.user.institute;

    const teacher = await User.findOne({
      _id: req.params.id,
      institute: instituteId,
      role: { $in: ["teacher", "receptionist"] },
    });

    if (!teacher) {
      return res.status(404).json({ message: "Staff member not found" });
    }

    if (name) {
      teacher.name = name.trim();
    }
    if (email !== undefined) {
      const cleanEmail = email.toLowerCase().trim();
      if (cleanEmail && cleanEmail !== teacher.email) {
        const existingUser = await User.findOne({ email: cleanEmail });
        if (existingUser && String(existingUser._id) !== String(teacher._id)) {
          return res.status(400).json({ message: "Email already exists" });
        }
        teacher.email = cleanEmail;
      }
    }
    if (phone !== undefined) {
      const cleanPhone = phone.trim().replace(/\D/g, "");
      const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
      if (cleanPhone && cleanPhone !== teacher.phone) {
        const existingPhoneUser = await User.findOne({
          $or: [
            { phone: cleanPhone },
            { phone: last10 },
            { phone: `+91${last10}` },
            { phone: `91${last10}` },
          ]
        });
        if (existingPhoneUser && String(existingPhoneUser._id) !== String(teacher._id)) {
          return res.status(400).json({ message: "Phone number already exists" });
        }
        teacher.phone = cleanPhone;

        // If teacher was using a synthetic email, keep it in sync with the new phone
        if (teacher.email && teacher.email.includes("@classtech.local")) {
          teacher.email = `teacher_${last10 || cleanPhone}@classtech.local`;
        }
      }
    }
    if (password && password.trim() !== "") {
      teacher.password = await bcrypt.hash(password.trim(), 10);
    }
    if (aiAccessEnabled !== undefined) {
      teacher.aiAccessEnabled = Boolean(aiAccessEnabled);
    }
    if (salary !== undefined) {
      teacher.salary = Number(salary || 0);
    }
    if (staffRole !== undefined) {
      const cleanRole = String(staffRole).trim();
      teacher.staffRole = cleanRole;
      if (cleanRole.toLowerCase() === "receptionist") {
        teacher.role = "receptionist";
      } else {
        teacher.role = "teacher";
      }
    }
    if (allowedFeatures !== undefined && Array.isArray(allowedFeatures)) {
      teacher.allowedFeatures = allowedFeatures;
    }

    const tId = String(teacher._id || teacher.id);
    const meta = readUserMetadata();
    meta[tId] = {
      ...(meta[tId] || {}),
      salary: teacher.salary !== undefined ? teacher.salary : (meta[tId]?.salary || 0),
      staffRole: teacher.staffRole || meta[tId]?.staffRole || "Teacher",
      allowedFeatures: teacher.allowedFeatures || meta[tId]?.allowedFeatures || [],
      aiAccessEnabled: teacher.aiAccessEnabled,
    };

    if (assignedBatches !== undefined && Array.isArray(assignedBatches)) {
      const rawNewBatchIds = assignedBatches.map(b => String(b._id || b)).filter(Boolean);
      // Validate batches belong to this institute
      const validBatches = rawNewBatchIds.length > 0
        ? await Batch.find({
            _id: { $in: rawNewBatchIds },
            user: { $in: [instituteId, req.user._id].filter(Boolean) }
          }).select("_id teacher")
        : [];
      const newBatchIds = validBatches.map(b => String(b._id));

      teacher.assignedBatches = newBatchIds;
      meta[tId].assignedBatches = newBatchIds;

      // Multi-teacher assignment logic (non-destructive)
      const prevAssigned = Array.isArray(teacher.assignedBatches)
        ? teacher.assignedBatches.map(b => String(b._id || b))
        : (meta[tId]?.assignedBatches || []);
      const removedBatchIds = prevAssigned.filter(bId => !newBatchIds.includes(bId));
      const addedBatchIds = newBatchIds.filter(bId => !prevAssigned.includes(bId));

      const bMeta = readBatchesMetadata();

      // Handle unassigned batches for THIS teacher
      if (removedBatchIds.length > 0) {
        const removedBatches = await Batch.find({ _id: { $in: removedBatchIds } });
        for (const b of removedBatches) {
          const bId = String(b._id || b.id);
          let currentTeachers = Array.isArray(b.teachers) ? b.teachers.map(t => String(t._id || t.id || t)) : (bMeta[bId]?.teachers || []);
          currentTeachers = currentTeachers.filter(id => id !== tId);
          b.teachers = currentTeachers;
          if (String(b.teacher?._id || b.teacher) === tId) {
            b.teacher = currentTeachers.length > 0 ? currentTeachers[0] : null;
          }
          bMeta[bId] = { ...(bMeta[bId] || {}), teachers: currentTeachers };
          await b.save();
        }
      }

      // Handle newly assigned batches for THIS teacher
      if (addedBatchIds.length > 0) {
        const addedBatches = await Batch.find({ _id: { $in: addedBatchIds } });
        for (const b of addedBatches) {
          const bId = String(b._id || b.id);
          let currentTeachers = Array.isArray(b.teachers) ? b.teachers.map(t => String(t._id || t.id || t)) : (bMeta[bId]?.teachers || []);
          if (!currentTeachers.includes(tId)) {
            currentTeachers.push(tId);
          }
          b.teachers = currentTeachers;
          if (!b.teacher) {
            b.teacher = tId;
          }
          bMeta[bId] = { ...(bMeta[bId] || {}), teachers: currentTeachers };
          await b.save();
        }
      }

      writeBatchesMetadata(bMeta);
      await clearCachePattern("teacher:batches:*");
    }

    writeUserMetadata(meta);
    await teacher.save();

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.json({
      _id: teacher._id,
      id: teacher._id,
      name: teacher.name,
      email: teacher.email,
      phone: teacher.phone,
      role: teacher.role,
      staffRole: teacher.staffRole || meta[tId]?.staffRole || "Teacher",
      allowedFeatures: teacher.allowedFeatures || meta[tId]?.allowedFeatures || [],
      salary: Number(teacher.salary !== undefined ? teacher.salary : (meta[tId]?.salary || 0)),
      assignedBatches: teacher.assignedBatches || meta[tId]?.assignedBatches || [],
      aiAccessEnabled: teacher.aiAccessEnabled,
    });
  } catch (error) {
    console.error("updateHiredTeacher error:", error);
    return res.status(500).json({ message: error.message || "Could not update staff member" });
  }
};



export const uploadBrandingLogo = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: "No file uploaded" });
    }

    if (req.user?.role !== "institute_admin") {
      return res.status(403).json({ message: "Only institute admins can update branding settings" });
    }

    const result = await uploadBufferToCloudinary(req.file.buffer, {
      resource_type: "image",
      folder: "classtech/logos",
    });

    return res.json({ logoUrl: result.secure_url });
  } catch (error) {
    console.error("uploadBrandingLogo error:", error);
    return res.status(500).json({ message: "Could not upload logo" });
  }
};

export const updateBrandingSettings = async (req, res) => {
  try {
    if (req.user?.role !== "institute_admin") {
      return res.status(403).json({ message: "Only institute admins can update branding settings" });
    }

    const { brandingEnabled, name, themeColor, logoUrl } = req.body;
    const rawInst = req.user.institute;
    const instituteId = rawInst?._id || rawInst || req.user._id;

    const updateFields = {
      brandingEnabled: brandingEnabled !== false,
      branding_enabled: brandingEnabled !== false,
      name: name ? name.trim() : "Classtech",
      themeColor: themeColor || "#4C3FBE",
      theme_color: themeColor || "#4C3FBE",
      logoUrl: logoUrl || null,
      logo_url: logoUrl || null,
    };

    let institute = null;
    if (instituteId && isValidEntityId(String(instituteId))) {
      institute = await Institute.findByIdAndUpdate(instituteId, updateFields, { new: true });
    }
    if (!institute && req.user._id && isValidEntityId(String(req.user._id))) {
      institute = await Institute.findOneAndUpdate({ adminUser: req.user._id }, updateFields, { new: true });
    }
    if (!institute && req.user._id && isValidEntityId(String(req.user._id))) {
      institute = await Institute.findByIdAndUpdate(req.user._id, updateFields, { new: true });
    }

    // Also update any other institute document matching adminUser
    if (req.user._id) {
      await Institute.updateMany({ adminUser: req.user._id }, updateFields).catch(() => {});
    }

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.json({
      message: "Branding settings updated successfully",
      institute: {
        id: institute ? institute._id : instituteId,
        name: institute ? institute.name : (name ? name.trim() : "Classtech"),
        brandingEnabled: institute ? (institute.brandingEnabled !== false) : (brandingEnabled !== false),
        logoUrl: institute ? (institute.logoUrl || null) : (logoUrl || null),
        themeColor: institute ? (institute.themeColor || "#4C3FBE") : (themeColor || "#4C3FBE"),
      }
    });
  } catch (error) {
    console.error("updateBrandingSettings error:", error);
    return res.status(500).json({ message: "Could not update branding settings" });
  }
};

export const updateInstituteUpi = async (req, res) => {
  try {
    if (req.user?.role === "teacher") {
      return res.status(403).json({ message: "Hired teachers are not allowed to update institute UPI ID" });
    }

    const rawInst = req.user.institute;
    let instId = "";
    if (rawInst) {
      if (typeof rawInst === "object") {
        instId = String(rawInst._id || rawInst.id || "");
      } else {
        instId = String(rawInst);
      }
    }
    if (!instId && req.user.institute_id) {
      instId = String(req.user.institute_id);
    }
    const instituteId = instId || req.user.institute?._id || req.user.institute;

    const { upiId } = req.body;
    let cleanUpiId = (upiId || "").trim();
    const paMatch = cleanUpiId.match(/pa=([^&\s]+)/i);
    if (paMatch && paMatch[1]) {
      cleanUpiId = decodeURIComponent(paMatch[1]).trim();
    }
    const updateFields = { upiId: cleanUpiId };

    let institute = null;
    if (instituteId && isValidEntityId(String(instituteId))) {
      institute = await Institute.findByIdAndUpdate(instituteId, updateFields, { new: true });
    }
    if (!institute && req.user._id && isValidEntityId(String(req.user._id))) {
      institute = await Institute.findOneAndUpdate({ adminUser: req.user._id }, updateFields, { new: true });
    }
    if (!institute && req.user._id && isValidEntityId(String(req.user._id))) {
      institute = await Institute.findByIdAndUpdate(req.user._id, updateFields, { new: true });
    }

    if (req.user._id) {
      await Institute.updateMany({ adminUser: req.user._id }, updateFields).catch(() => {});
    }

    await invalidateUserDashboard(req);
    await clearCachePattern("student:*");

    return res.json({
      message: "UPI ID updated successfully",
      upiId: institute ? (institute.upiId || cleanUpiId) : cleanUpiId,
    });
  } catch (error) {
    console.error("updateInstituteUpi error:", error);
    return res.status(500).json({ message: "Could not update UPI ID" });
  }
};

export const parseUpiQr = async (req, res) => {
  try {
    if (req.user?.role === "teacher") {
      return res.status(403).json({ message: "Hired teachers are not allowed to update institute UPI ID" });
    }

    let rawText = "";
    if (req.body && req.body.text) {
      rawText = String(req.body.text);
    } else if (req.file && req.file.buffer) {
      rawText = req.file.buffer.toString("utf8");
    }

    const paMatch = rawText.match(/pa=([^&\s]+)/i);
    let extractedUpi = "";
    if (paMatch && paMatch[1]) {
      extractedUpi = decodeURIComponent(paMatch[1]).trim();
    } else {
      const vpaMatch = rawText.match(/([a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64})/i);
      if (vpaMatch && vpaMatch[1]) {
        extractedUpi = vpaMatch[1].trim();
      }
    }

    return res.json({
      upiId: extractedUpi,
      rawText: rawText.length > 200 ? rawText.substring(0, 200) + "..." : rawText,
    });
  } catch (error) {
    console.error("parseUpiQr error:", error);
    return res.status(500).json({ message: "Could not parse UPI ID from QR image/data" });
  }
};

export const updateTestResult = async (req, res) => {
  try {
    const id = req.params.id;
    const { score, totalMarks, remarks, marks, title, examDate } = req.body;

    const { supabase: sb } = await import("../utils/supabase.js");

    if (!id.includes("_")) {
      const updateData = {};
      if (marks !== undefined && typeof marks === "object" && marks !== null) {
        const sanitizedMarks = {};
        for (const [sKey, sVal] of Object.entries(marks)) {
          const isAbsent = sVal === -1 || Number(sVal) === -1 || String(sVal).toLowerCase() === "absent" || String(sVal).toLowerCase() === "a";
          sanitizedMarks[sKey] = isAbsent ? -1 : Number(sVal || 0);
        }
        updateData.marks = sanitizedMarks;
      }
      if (title !== undefined) updateData.test_name = title.trim();
      if (totalMarks !== undefined) updateData.max_marks = Number(totalMarks);
      if (examDate !== undefined) updateData.test_date = new Date(examDate).toISOString().substring(0, 10);

      const { data, error } = await sb
        .from("test_marks")
        .update(updateData)
        .eq("id", id)
        .select()
        .maybeSingle();

      if (error) {
        console.error("Supabase update error:", error);
        return res.status(500).json({ message: error.message || "Could not update test marks" });
      }

      await invalidateUserDashboard(req);
      await clearCachePattern("student:dashboard:*");

      return res.json({ message: "Test marks updated successfully", result: data });
    }

    const result = await TestResult.findById(id);
    if (!result) {
      return res.status(404).json({ message: "Test result not found" });
    }

    if (score !== undefined) {
      const isAbsent = score === -1 || Number(score) === -1 || String(score).toLowerCase() === "absent" || String(score).toLowerCase() === "a";
      result.score = isAbsent ? -1 : Number(score);
    }
    if (totalMarks !== undefined) result.totalMarks = Number(totalMarks);
    if (remarks !== undefined) result.remarks = remarks;

    await result.save();

    try {
      const isAbsent = result.score === -1;
      const totalNum = Number(result.totalMarks || 100);
      const scoreNum = isAbsent ? "Absent" : Number(result.score);
      const percentage = !isAbsent && totalNum > 0 ? Math.round((Number(result.score) / totalNum) * 100) : null;
      sendStudentNotification({
        studentIds: [result.student],
        instituteId: result.institute,
        title: "Test Result Updated",
        message: isAbsent
          ? `Your result for test: ${result.title} (${result.subject}) was updated to Absent.`
          : `Your score for ${result.title} (${result.subject}) was updated to ${scoreNum}/${totalNum}${percentage !== null ? ` (${percentage}%)` : ""}.`,
        type: "marks",
        data: { title: result.title, score: scoreNum, totalMarks: totalNum, percentage, subject: result.subject },
        actionUrl: "/student/marks",
      });
    } catch (nErr) {}

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.json({ message: "Test result updated successfully", result });
  } catch (error) {
    console.error("updateTestResult error:", error);
    return res.status(500).json({ message: "Could not update test result" });
  }
};

export const deleteTestResult = async (req, res) => {
  try {
    const id = req.params.id;
    const realId = id.includes("_") ? id.split("_")[0] : id;

    const { supabase: sb } = await import("../utils/supabase.js");
    if (sb) {
      try {
        await sb.from("test_marks").delete().eq("id", realId);
      } catch (sbErr) {
        console.error("Supabase test_marks delete error:", sbErr);
      }
    }

    try {
      await TestResult.deleteMany({
        $or: [
          { _id: id },
          { _id: realId },
          { testId: id },
          { testId: realId }
        ]
      });
    } catch (mErr) {
      console.error("Mongoose TestResult delete error:", mErr);
    }

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.json({ message: "Test deleted successfully" });
  } catch (error) {
    console.error("deleteTestResult error:", error);
    return res.status(500).json({ message: "Could not delete test result" });
  }
};

export const updateGroupedTestResults = async (req, res) => {
  try {
    const { batchId, oldTitle, oldExamDate, title, examDate, totalMarks } = req.body;
    const instituteId = req.user.institute?._id || req.user.institute;
    
    const results = await TestResult.find({
      institute: instituteId,
      batch: batchId,
      title: oldTitle,
      examDate: oldExamDate
    });

    for (const r of results) {
      if (title !== undefined) r.title = title.trim();
      if (examDate !== undefined) r.examDate = examDate;
      if (totalMarks !== undefined) r.totalMarks = Number(totalMarks);
      await r.save();
    }

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.json({ message: "Grouped test details updated successfully" });
  } catch (error) {
    return res.status(500).json({ message: "Could not update grouped test details" });
  }
};

export const deleteGroupedTestResults = async (req, res) => {
  try {
    const { batchId, title, examDate, testId, ids } = req.body;
    const instituteId = req.user.institute?._id || req.user.institute;

    const { supabase: sb } = await import("../utils/supabase.js");

    // Delete from Supabase test_marks table
    if (ids && Array.isArray(ids) && ids.length > 0) {
      const realIds = ids.map(id => String(id).includes("_") ? String(id).split("_")[0] : String(id));
      await sb.from("test_marks").delete().in("id", realIds);
    }
    if (testId) {
      const realId = String(testId).includes("_") ? String(testId).split("_")[0] : String(testId);
      await sb.from("test_marks").delete().eq("id", realId);
    }
    if (title) {
      const trimmedTitle = title.trim();
      await sb.from("test_marks").delete().eq("institute_id", String(instituteId)).ilike("test_name", `%${trimmedTitle}%`);
    }

    // Delete from MongoDB TestResult collection
    const mongoQuery = { institute: instituteId };
    if (title) mongoQuery.title = title;
    if (batchId) mongoQuery.batch = batchId;
    if (examDate) mongoQuery.examDate = examDate;

    await TestResult.deleteMany(mongoQuery);

    await invalidateUserDashboard(req);
    await clearCachePattern("student:dashboard:*");

    return res.json({ message: "Grouped test results deleted successfully" });
  } catch (error) {
    console.error("deleteGroupedTestResults error:", error);
    return res.status(500).json({ message: "Could not delete grouped test results" });
  }
};

export const sendNoteWhatsApp = async (req, res) => {
  try {
    const noteId = req.params.id;
    const { supabase: sb } = await import("../utils/supabase.js");
    let note = null;
    try {
      const { data } = await sb.from("notes").select("*").eq("id", noteId).maybeSingle();
      note = data;
    } catch (_) {}

    const mongoNote = note ? null : await Note.findById(noteId).catch(() => null);
    if (!note && !mongoNote) {
      return res.status(404).json({ message: "Note not found" });
    }

    const noteTitle = note?.title || mongoNote?.title || "Study Material";
    const noteCategory = note?.category || note?.type || mongoNote?.category || "Chapter Notes";
    const instId = note?.institute_id || mongoNote?.institute || req.user.institute?._id || req.user.institute;

    const inst = await Institute.findById(instId);
    const instituteName = inst?.name || "Classtech";
    const loginUrl = `${process.env.FRONTEND_URL || "https://classtech.in"}/student/login`;

    let batchId = note?.batch_id || mongoNote?.batch;
    let students = [];
    if (batchId) {
      students = await Student.find({ $or: [{ batch: batchId }, { batches: batchId }] });
    } else {
      students = await Student.find({ user: instId });
    }

    let sentCount = 0;
    for (const s of students) {
      const recipientPhone = s.parentPhone?.trim() || s.phone?.trim();
      if (!recipientPhone) continue;
      try {
        await sendTemplateMessage(String(instId), recipientPhone, "note_upload_notification", [
          s.name,
          noteTitle,
          noteCategory,
          "Your Batch",
          instituteName,
          loginUrl
        ]);
        sentCount++;
      } catch (_) {}
    }

    return res.json({ message: `WhatsApp notification sent to ${sentCount} students.` });
  } catch (error) {
    console.error("sendNoteWhatsApp error:", error);
    return res.status(500).json({ message: "Could not send WhatsApp notification." });
  }
};

export const sendTestResultWhatsApp = async (req, res) => {
  try {
    const testId = req.params.id;
    const testResult = await TestResult.findById(testId).populate("student").populate("batch");
    if (!testResult) {
      return res.status(404).json({ message: "Test result not found" });
    }

    const student = testResult.student;
    if (!student) {
      return res.status(404).json({ message: "Student record not found" });
    }

    const instId = req.user.institute?._id || req.user.institute;
    const inst = await Institute.findById(instId);
    const instituteName = inst?.name || "Classtech";
    const loginUrl = `${process.env.FRONTEND_URL || "https://classtech.in"}/student/login`;
    const recipientPhone = student.parentPhone?.trim() || student.phone?.trim();

    if (!recipientPhone) {
      return res.status(400).json({ message: "No phone number available for student/parent." });
    }

    const totalMarks = testResult.totalMarks || 100;
    const marksObtained = testResult.marksObtained ?? testResult.score ?? 0;
    const percentage = ((marksObtained / totalMarks) * 100).toFixed(1);
    const grade = percentage >= 80 ? "Excellent" : percentage >= 60 ? "Good" : "Average";

    await sendTemplateMessage(String(instId), recipientPhone, "test_result_notification", [
      student.parentName || student.name,
      testResult.testName || testResult.title || "Class Test",
      instituteName,
      student.name,
      String(marksObtained),
      String(totalMarks),
      grade,
      loginUrl
    ]);

    return res.json({ message: `WhatsApp test result sent successfully to ${student.name}!` });
  } catch (error) {
    console.error("sendTestResultWhatsApp error:", error);
    return res.status(500).json({ message: "Could not send WhatsApp test result." });
  }
};

export const getOutstandingStudents = async (req, res) => {
  try {
    const rawInst = req.user?.institute;
    const instIdStr = rawInst?._id ? String(rawInst._id) : (rawInst ? String(rawInst) : null);
    const userIds = [
      req.user?._id,
      req.user?.id,
      instIdStr,
      rawInst?.adminUser,
      req.user?.institute?.adminUser
    ].filter(Boolean);

    let query = {
      user: { $in: userIds },
      isArchived: { $ne: true },
    };

    if (isReceptionist(req.user)) {
      if (!isReceptionistFeatureAllowed(req.user, "fees")) {
        return res.json([]);
      }
    } else if (isHiredTeacher(req.user)) {
      try {
        const batchIds = await getTeacherAssignedBatchIds(req.user, instituteId);
        if (batchIds.length > 0) {
          query.$or = [
            { batch: { $in: batchIds } },
            { batches: { $in: batchIds } },
            { enrolledBatchIds: { $in: batchIds } },
          ];
        } else {
          return res.json([]);
        }
      } catch (_) {}
    }

    const students = await Student.find(query);
    const allBatches = await Batch.find({ user: { $in: userIds } }).select("_id name");
    const batchMap = new Map();
    (allBatches || []).forEach((b) => {
      const bId = String(b._id || b.id || "");
      if (bId && b.name) batchMap.set(bId.toLowerCase(), b.name);
    });

    const isUuidStr = (v) => typeof v === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v.trim());

    const debtors = (students || [])
      .map((s) => {
        if (!s) return null;
        const pending = calculatePendingAmount(s);
        if (pending <= 0) return null;

        let batchName = "Unassigned";
        if (s.batchName && !isUuidStr(s.batchName)) {
          batchName = s.batchName;
        } else if (s.batch && typeof s.batch === "object" && s.batch.name) {
          batchName = s.batch.name;
        } else if (Array.isArray(s.batches) && s.batches.length > 0 && typeof s.batches[0] === "object" && s.batches[0].name) {
          batchName = s.batches[0].name;
        } else {
          const bId = String(s.batch?._id || s.batch?.id || s.batch || s.batch_id || "").toLowerCase();
          batchName = batchMap.get(bId) || "Unassigned";
        }

        return {
          id: String(s._id || s.id),
          _id: String(s._id || s.id),
          name: s.name || "",
          batchName,
          pendingAmount: pending,
          pending: pending,
          totalFees: Number(s.totalFees || s.total_fees || 0),
          paidAmount: Number(s.paidAmount || 0),
          phone: s.phone || "",
          parentPhone: s.parentPhone || "",
          enrollmentNumber: s.enrollmentNumber || "",
          dueDate: s.dueDate || null,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.pendingAmount - a.pendingAmount);

    return res.json(debtors);
  } catch (error) {
    console.error("getOutstandingStudents error:", error);
    return res.status(200).json([]);
  }
};

export const getQuickSummary = async (req, res) => {
  try {
    const rawInst = req.user.institute;
    let instIdStr = "";
    if (rawInst) {
      if (typeof rawInst === "object") {
        instIdStr = String(rawInst._id || rawInst.id || "").trim();
      } else {
        instIdStr = String(rawInst).trim();
      }
    }
    if ((!instIdStr || instIdStr === "[object Object]") && req.user._id) {
      instIdStr = String(req.user._id).trim();
    }
    if (!instIdStr) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }

    let institute = null;
    if (isValidEntityId(instIdStr)) {
      try {
        institute = await Institute.findById(instIdStr);
        if (!institute) {
          institute = await Institute.findOne({ adminUser: instIdStr });
        }
      } catch (_) {}
    }
    if (!institute && req.user._id && isValidEntityId(req.user._id)) {
      institute = await Institute.findOne({ adminUser: req.user._id });
    }
    if (institute) {
      instIdStr = String(institute._id || institute.id);
    }

    let storageInfo = {
      maxGb: 50,
      usedBytes: 0,
      usedGb: 0,
      availableGb: 50,
      limitBytes: 50 * 1024 * 1024 * 1024,
      videoStorageBytes: 0,
      videoStorageGb: 0,
      notesStorageBytes: 0,
      notesStorageGb: 0,
    };

    try {
      storageInfo = await syncInstituteStorage(instIdStr);
    } catch (stErr) {
      console.warn("getQuickSummary storage calculation warning:", stErr.message);
    }

    const limitBytes = storageInfo.limitBytes || (storageInfo.maxGb * 1024 * 1024 * 1024);
    const usedBytes = storageInfo.usedBytes || 0;
    const usagePercentage = limitBytes > 0 ? Math.min(100, Math.round((usedBytes / limitBytes) * 100)) : 0;

    const liveBal = await getInstituteWalletBalance(instIdStr, institute?.walletBalance || 0);

    let wpSettings = institute?.whatsappSettings;
    if (!wpSettings || Object.keys(wpSettings).length === 0) {
      const cachedWp = await getCache(`institute:whatsapp_settings:${instIdStr}`);
      if (cachedWp && Object.keys(cachedWp).length > 0) {
        wpSettings = cachedWp;
      }
    }

    return res.json({
      storage: {
        maxStorageGb: storageInfo.maxGb,
        usedStorageBytes: storageInfo.usedBytes,
        usedStorageGb: storageInfo.usedGb,
        availableStorageGb: storageInfo.availableGb,
        freeStorageGb: storageInfo.availableGb,
        usagePercentage,
        videoStorageBytes: storageInfo.videoStorageBytes || 0,
        videoStorageGb: storageInfo.videoStorageGb || 0,
        notesStorageBytes: storageInfo.notesStorageBytes || 0,
        notesStorageGb: storageInfo.notesStorageGb || 0,
      },
      walletBalance: liveBal,
      perMessageCharge: institute?.perMessageCharge ?? 0.25,
      whatsappSettings: wpSettings || {},
    });
  } catch (error) {
    console.error("getQuickSummary error:", error);
    return res.status(200).json({
      storage: {
        maxStorageGb: 50,
        usedStorageBytes: 0,
        usedStorageGb: 0,
        availableStorageGb: 50,
        freeStorageGb: 50,
        usagePercentage: 0,
        videoStorageBytes: 0,
        videoStorageGb: 0,
        notesStorageBytes: 0,
        notesStorageGb: 0,
      },
      walletBalance: 0,
      perMessageCharge: 0.25,
    });
  }
};

export const getWhatsappLogs = async (req, res) => {
  try {
    if (req.user?.role !== "institute_admin") {
      return res.status(403).json({ message: "Access denied. Only institute administrators can view WhatsApp logs." });
    }
    const rawInst = req.user.institute;
    let instStr = "";
    if (rawInst) {
      if (typeof rawInst === "object") {
        instStr = String(rawInst._id || rawInst.id || "").trim();
      } else {
        instStr = String(rawInst).trim();
      }
    }
    if ((!instStr || instStr === "[object Object]") && req.user._id) {
      instStr = String(req.user._id).trim();
    }
    if (!instStr || instStr === "[object Object]") {
      return res.status(400).json({ message: "No institute associated with this account." });
    }

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    let mongoLogs = [];
    try {
      mongoLogs = await WhatsappLog.find({ institute: instStr }).sort({ createdAt: -1, _id: -1 }).limit(500).lean();
    } catch (e) {
      console.warn("WhatsappLog.find query warning:", e.message);
    }

    let sbLogs = [];
    try {
      if (instStr) {
        const { data: d1 } = await supabase
          .from("whatsapp_logs")
          .select("*")
          .or(`institute_id.eq.${instStr},institute.eq.${instStr}`)
          .order("created_at", { ascending: false })
          .limit(500);

        if (d1) {
          sbLogs = d1;
        }
      }
    } catch (sbErr) {
      console.warn("Supabase whatsapp_logs fetch warning:", sbErr.message);
    }

    const rawLogs = [...(mongoLogs || []), ...(sbLogs || [])];
    const seenLogKeys = new Set();
    const mappedLogs = [];

    for (const l of rawLogs) {
      if (!l) continue;
      const rec = String(l.recipient || l.to || "").trim();
      const msg = String(l.messageText || l.message_text || l.message || "").trim();
      const dtStr = String(l.createdAt || l.created_at || "").trim();
      const key = `${rec}_${msg}_${dtStr.substring(0, 16)}`;

      if (seenLogKeys.has(key)) continue;
      seenLogKeys.add(key);

      mappedLogs.push({
        _id: l._id || l.id || crypto.randomUUID(),
        recipient: rec || "-",
        to: rec || "-",
        messageText: msg,
        msgType: l.msgType || l.msg_type || "custom",
        status: l.status || "sent",
        cost: Number(l.cost || 0),
        error: l.error || "",
        createdAt: dtStr || new Date().toISOString(),
      });
    }

    const totalSent = mappedLogs.filter((l) => String(l.status).toLowerCase() === "sent").length;
    const totalFailed = mappedLogs.filter((l) => String(l.status).toLowerCase() === "failed").length;
    const sentToday = mappedLogs.filter((l) => {
      if (String(l.status).toLowerCase() !== "sent" || !l.createdAt) return false;
      const logDate = new Date(l.createdAt);
      return !isNaN(logDate.getTime()) && logDate.getTime() >= startOfDay.getTime();
    }).length;

    return res.json({
      logs: mappedLogs,
      summary: {
        totalSent,
        totalFailed,
        sentToday,
      },
    });
  } catch (error) {
    console.error("getWhatsappLogs error:", error);
    return res.status(500).json({ message: "Could not fetch WhatsApp logs." });
  }
};

export const getInstituteActivities = async (req, res) => {
  try {
    const rawInst = req.user.institute;
    let instIdStr = "";
    if (rawInst) {
      if (typeof rawInst === "object") {
        instIdStr = String(rawInst._id || rawInst.id || "").trim();
      } else {
        instIdStr = String(rawInst).trim();
      }
    }
    if ((!instIdStr || instIdStr === "[object Object]") && req.user._id) {
      instIdStr = String(req.user._id).trim();
    }
    if (!instIdStr || instIdStr === "[object Object]") {
      return res.status(400).json({ message: "No institute associated with this account." });
    }

    const { category, search, page = 1, limit = 60 } = req.query;

    const query = {
      $or: [
        { institute: instIdStr },
        { instituteId: instIdStr },
        { user: instIdStr },
      ],
    };

    if (category && category !== "all") {
      query.category = category;
    }

    if (search && String(search).trim().length > 0) {
      const s = String(search).trim();
      query.$or = [
        { title: { $regex: s, $options: "i" } },
        { details: { $regex: s, $options: "i" } },
        { studentName: { $regex: s, $options: "i" } },
        { userName: { $regex: s, $options: "i" } },
      ];
    }

    let logs = [];
    try {
      logs = await ActivityLog.find(query)
        .sort({ createdAt: -1 })
        .limit(Number(limit) || 60)
        .skip(((Number(page) || 1) - 1) * (Number(limit) || 60))
        .lean();
    } catch (_) {}

    // Synthesize real events from Students table if logs are sparse so institutes have an instant rich activity log
    let combinedLogs = Array.isArray(logs) ? [...logs] : [];
    if (combinedLogs.length < 20 && (!category || category === "all")) {
      try {
        const students = await Student.find({ user: instIdStr }).sort({ createdAt: -1 }).limit(15).lean();
        const synthesized = [];
        for (const st of students) {
          const stId = (st._id || st.id || "").toString();
          if (!combinedLogs.some(l => (l.studentId === stId || l.metadata?.studentId === stId) && l.action === "STUDENT_ADDED")) {
            synthesized.push({
              _id: `synth_st_${stId}`,
              action: "STUDENT_ADDED",
              category: "student",
              title: `Student Enrolled: ${st.name || "Student"}`,
              details: `Enrolled into ${st.batchName || "Batch"} (${st.phone || "No phone"})`,
              studentId: stId,
              studentName: st.name || "Student",
              userName: "Institute Admin",
              userRole: "admin",
              createdAt: st.createdAt || st.joinedOn || new Date(),
            });
          }
          if (Array.isArray(st.paymentHistory)) {
            for (const p of st.paymentHistory.slice(-2)) {
              const pAmt = p.amount || 0;
              const pMode = p.paymentMode || p.mode || "Cash";
              const pDate = p.date || p.paymentDate || new Date();
              const pId = p.id || p._id || `${stId}_${pDate}`;
              if (!combinedLogs.some(l => l.metadata?.paymentId === pId || l.details?.includes(`from ${st.name}`))) {
                synthesized.push({
                  _id: `synth_pay_${pId}`,
                  action: "PAYMENT_RECORDED",
                  category: "payment",
                  title: `Payment Recorded: ₹${pAmt}`,
                  details: `Received ₹${pAmt} via ${pMode} from ${st.name || "Student"}`,
                  studentId: stId,
                  studentName: st.name || "Student",
                  amount: pAmt,
                  userName: "Institute Admin",
                  userRole: "admin",
                  createdAt: pDate,
                  metadata: { paymentId: pId },
                });
              }
            }
          }
        }
        combinedLogs = [...combinedLogs, ...synthesized];
        combinedLogs.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      } catch (_) {}
    }

    return res.json({
      success: true,
      activities: combinedLogs.slice(0, Number(limit) || 60),
      total: combinedLogs.length,
    });
  } catch (error) {
    console.error("getInstituteActivities error:", error);
    return res.status(500).json({ message: "Could not fetch activity feed." });
  }
};
