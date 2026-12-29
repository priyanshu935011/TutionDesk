import bcrypt from "bcryptjs";
import mongoose, {
  updateInstituteWalletBalanceMetadata,
  updateInstitutePerMessageChargeMetadata,
  updateInstituteAiWalletBalanceMetadata,
  updateInstituteAiSettingsMetadata,
  readInstitutesMetadata,
  writeInstitutesMetadata,
  readStudentMetadata,
  writeStudentMetadata,
} from "../utils/supabaseModel.js";
import { calculatePendingAmount } from "../utils/feeHelper.js";
import Institute from "../models/Institute.js";
import UptimeEvent from "../models/UptimeEvent.js";
import TestResult from "../models/TestResult.js";
import TestSeries from "../models/TestSeries.js";
import TestSeriesAttempt from "../models/TestSeriesAttempt.js";
import { cascadeDeleteStudent } from "../utils/cascadeErasure.js";
import { signSessionToken } from "../utils/jwtHelper.js";
import { buildInstituteState, SUPER_ADMIN_EMAIL } from "./authController.js";
import Student from "../models/Student.js";
import Batch from "../models/Batch.js";
import User from "../models/User.js";
import SystemMetric from "../models/SystemMetric.js";
import Note from "../models/Note.js";
import Notice from "../models/Notice.js";
import WhatsappLog from "../models/WhatsappLog.js";
import SystemSetting from "../models/SystemSetting.js";
import { getCredentialsTemplate, DEFAULT_CREDENTIALS_TEMPLATE, getGlobalTemplates, getGlobalTemplateNames, DEFAULT_TEMPLATE_NAMES, formatCredentialsMessage, formatAbsentMessage, formatFeeReminderMessage, formatTestMarksMessage } from "../utils/whatsappTemplateHelper.js";
import { sendMessage, sendTemplateMessage, getInstituteWalletBalance, getInstituteMessageCharge, getSupabaseInstituteRow } from "../services/whatsappService.js";
import { supabase } from "../utils/supabase.js";
import { inMemoryLogs } from "../utils/systemLogger.js";
import { isSubscriptionExpired, resolveSubscriptionEnd } from "../utils/subscription.js";
import redisClient from "../config/redis.js";
import { clearCachePattern } from "../utils/cache.js";
import sarvamService from "../services/sarvamService.js";
import { clearAiGlobalSettingsCache } from "../services/aiService.js";
import { logActivity } from "../utils/activityLogger.js";
import { getLiveActiveCount, syncAndGetConcurrentPeak } from "../utils/activityTracker.js";
import ActivityLog from "../models/ActivityLog.js";
import AiHarvestLog from "../models/AiHarvestLog.js";
import SystemLog from "../models/SystemLog.js";
import SalesLead from "../models/SalesLead.js";
import SalesTerritory from "../models/SalesTerritory.js";
import AiUsageLog from "../models/AiUsageLog.js";
import SmsOtpLog from "../models/SmsOtpLog.js";
import { getInstituteAiDetails } from "../services/aiService.js";
import {
  getTextBeeConfig,
  normalizeSmsOperator,
  SMS_OPERATOR_LABELS,
  sendCustomSMS,
  sendHanuOTP,
  sendApitxtOTP,
  sendFast2SmsOTP,
  sendMsg91OTP,
  send2FactorOTP,
  sendGupshupOTP,
  sendTextlocalOTP,
  buildOtpMessage,
  fetchTextBeeDevices,
} from "../utils/smsHelper.js";
import {
  setAccountBanStatus,
  checkAccountBanStatus,
  loadBanRegistry,
} from "../services/banService.js";

const getAdminEmails = async () => {
  try {
    const adminUsers = await User.find({ role: { $in: ["super_admin", "institute_admin"] } }).select("email");
    const adminEmails = (adminUsers || [])
      .map((u) => (u?.email ? String(u.email).trim().toLowerCase() : ""))
      .filter(Boolean);
    if (process.env.SUPER_ADMIN_EMAIL) {
      adminEmails.push(process.env.SUPER_ADMIN_EMAIL.toLowerCase());
    }
    return [...new Set(adminEmails)];
  } catch (error) {
    console.error("getAdminEmails error:", error);
    return [];
  }
};

const hydrateInstitute = async (institute, adminEmails = []) => {
  const matchUser = institute.adminUser ? (mongoose.Types.ObjectId.isValid(institute.adminUser) ? new mongoose.Types.ObjectId(institute.adminUser) : institute.adminUser) : null;
  
  const allBatches = await Batch.find({ user: institute.adminUser || institute._id });
  const archivedBatchIds = allBatches.filter(b => b.status === "archived").map(b => String(b._id));

  const allStudents = await Student.find({ user: matchUser, email: { $nin: adminEmails } });
  
  // Group unique students by enrollmentNumber
  const uniqueStudentsMap = {};
  allStudents.forEach(student => {
    const isArchived = student.batch && archivedBatchIds.includes(String(student.batch));
    const key = student.enrollmentNumber;
    if (!uniqueStudentsMap[key]) {
      uniqueStudentsMap[key] = { isArchived: true };
    }
    if (!isArchived) {
      uniqueStudentsMap[key].isArchived = false;
    }
  });

  let activeStudentCount = 0;
  let archivedStudentCount = 0;
  Object.values(uniqueStudentsMap).forEach(s => {
    if (s.isArchived) {
      archivedStudentCount++;
    } else {
      activeStudentCount++;
    }
  });

  const instIdStr = String(institute._id || institute.id || "").trim();
  const liveBal = await getInstituteWalletBalance(instIdStr, institute.walletBalance || 0);
  const liveRate = await getInstituteMessageCharge(instIdStr, institute.perMessageCharge ?? 0.25);

  const instObj = typeof institute.toObject === "function" ? institute.toObject() : { ...institute };
  instObj.walletBalance = liveBal;
  instObj.organization = institute.organization || institute.organization_id || null;
  instObj.isHeadquarters = Boolean(institute.isHeadquarters);
  instObj.branchCode = institute.branchCode || "";
  instObj.city = institute.city || "";
  instObj.address = institute.address || "";
  instObj.parentInstitute = institute.parentInstitute || institute.parent_institute || null;
  const orgRef = instObj.organization || instObj.organization_id;
  if (orgRef || instObj.tuitionType === "multi_branch") {
    try {
      const Organization = (await import("../models/Organization.js")).default;
      let org = null;
      if (orgRef) org = await Organization.findById(orgRef);
      if (org) instObj.organizationName = org.name;
      const branches = await Institute.find({
        $or: [
          ...(orgRef ? [{ organization: orgRef }, { organization_id: orgRef }] : []),
          { parentInstitute: instObj._id },
          { parent_institute: instObj._id },
          { _id: instObj._id },
        ],
      }).select("_id id name branchCode city address adminPhone isHeadquarters status tuitionType");
      instObj.branches = branches;
    } catch (_) {}
  }
  instObj.aiWalletBalance = Number(institute.aiWalletBalance || 0);
  instObj.aiCreditsPerRupee = Number(institute.aiCreditsPerRupee || 10);
  instObj.perMessageCharge = liveRate;
  let creatorName = institute.createdByName || institute.staffName || "";
  const creatorId = institute.createdBy || institute.salesPerson;
  if (!creatorName && creatorId) {
    try {
      const staffUser = await User.findById(creatorId).select("name role");
      if (staffUser && staffUser.name) {
        creatorName = staffUser.name;
        const metadata = readInstitutesMetadata();
        metadata[instIdStr] = {
          ...(metadata[instIdStr] || {}),
          createdByName: creatorName,
          staffName: creatorName,
          createdBy: creatorId,
          salesPerson: creatorId,
        };
        writeInstitutesMetadata(metadata);
      }
    } catch (_) {}
  }
  instObj.createdByName = creatorName;
  instObj.staffName = instObj.createdByName;
  instObj.createdBy = creatorId || null;
  instObj.salesPerson = creatorId || null;
  instObj.subscriptionPaymentStatus = institute.subscriptionPaymentStatus || (institute.subscriptionPlan === "trial" ? "paid" : "unpaid");
  instObj.subscriptionPaymentLink = institute.subscriptionPaymentLink || null;
  instObj.subscriptionOrderId = institute.subscriptionOrderId || null;
  instObj.subscriptionPaidAt = institute.subscriptionPaidAt || null;
  instObj.subscriptionPaidAmount = institute.subscriptionPaidAmount || 0;
  instObj.payoutApprovalStatus = institute.payoutApprovalStatus || "pending";
  instObj.payoutApprovedAt = institute.payoutApprovedAt || null;
  instObj.payoutApprovedBy = institute.payoutApprovedBy || null;
  instObj.studentDashboardType = institute.studentDashboardType || institute.student_dashboard_type || "new";
  instObj.student_dashboard_type = instObj.studentDashboardType;
  instObj.brandingEnabled = Boolean(institute.brandingEnabled ?? institute.branding_enabled ?? false);
  instObj.branding_enabled = instObj.brandingEnabled;
  instObj.logoUrl = institute.logoUrl ?? institute.logo_url ?? "";
  instObj.logo_url = instObj.logoUrl;
  instObj.themeColor = institute.themeColor || institute.theme_color || "#4C3FBE";
  instObj.theme_color = instObj.themeColor;

  return {
    ...instObj,
    studentCount: activeStudentCount,
    activeStudentCount,
    archivedStudentCount,
    batchCount: allBatches.length,
    subscriptionStatus: isSubscriptionExpired(institute) ? "expired" : "active",
  };
};

const getNextStartDate = (institute) => {
  const history = Array.isArray(institute?.subscriptionHistory) ? institute.subscriptionHistory : [];
  const lastHistory = history.slice().sort(
    (a, b) => new Date(b?.endDate).getTime() - new Date(a?.endDate).getTime()
  )[0];

  const lastEndDate = lastHistory ? new Date(lastHistory.endDate) : (institute?.subscriptionStart ? new Date(institute.subscriptionStart) : new Date());

  if (!lastEndDate || isNaN(lastEndDate.getTime()) || lastEndDate.getTime() < Date.now()) {
    return new Date();
  }
  return lastEndDate;
};

export const getAdminOverview = async (req, res) => {
  try {
    const adminEmails = await getAdminEmails();

    const [institutes, totalStudentsResult, totalTeachers, totalSolo, totalInstitutions] = await Promise.all([
      Institute.find({ registrationSource: { $ne: "direct" }, isDirectRegistration: { $ne: true } }).sort({ createdAt: -1 }),
      Student.aggregate([
        { $match: { email: { $nin: adminEmails }, isDemoAccount: { $ne: true } } },
        { $group: { _id: "$enrollmentNumber" } },
        { $count: "count" }
      ]),
      User.countDocuments({ role: "teacher", isDemoAccount: { $ne: true } }),
      Institute.countDocuments({ tuitionType: "solo", isDemoAccount: { $ne: true }, registrationSource: { $ne: "direct" }, isDirectRegistration: { $ne: true } }),
      Institute.countDocuments({ tuitionType: "institution", isDemoAccount: { $ne: true }, registrationSource: { $ne: "direct" }, isDirectRegistration: { $ne: true } }),
    ]);

    let totalOrganizations = 0;
    try {
      const Organization = (await import("../models/Organization.js")).default;
      totalOrganizations = await Organization.countDocuments({ status: "active" });
    } catch (_) {}

    const totalStudents = totalStudentsResult[0]?.count || 0;

    const hydrated = await Promise.all(institutes.map((institute) => hydrateInstitute(institute, adminEmails)));

    const now = Date.now();
    const sevenDays = 1000 * 60 * 60 * 24 * 7;

    // Active Now: real-time 5m in-memory + Redis + 10m DB fallback (excludes super/tech admins & demo)
    const activeNow = await getLiveActiveCount({ adminEmails });

    // Active Today: count unique non-demo users/students active since midnight (handles NULL emails safely)
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const startOfTodayIso = startOfToday.toISOString();
    const adminEmailSet = new Set(
      (adminEmails || []).filter(Boolean).map((e) => String(e).toLowerCase().trim())
    );
    let activeToday = activeNow;
    try {
      const [todayUsersRes, todayStudentsRes] = await Promise.all([
        supabase
          .from("users")
          .select("id, email, role, is_demo_account")
          .gte("last_active_at", startOfTodayIso),
        supabase
          .from("students")
          .select("id, email, enrollment_number, is_demo_account")
          .gte("last_active_at", startOfTodayIso),
      ]);
      const todayUserIds = new Set();
      for (const u of todayUsersRes.data || []) {
        const role = String(u.role || "").toLowerCase();
        const email = String(u.email || "").toLowerCase().trim();
        if (u.is_demo_account) continue;
        if (role === "super_admin" || role === "tech_admin") continue;
        if (email && adminEmailSet.has(email)) continue;
        todayUserIds.add(String(u.id));
      }
      const todayStudentKeys = new Set();
      for (const s of todayStudentsRes.data || []) {
        const email = String(s.email || "").toLowerCase().trim();
        if (s.is_demo_account) continue;
        if (email && adminEmailSet.has(email)) continue;
        todayStudentKeys.add(String(s.enrollment_number || s.id));
      }
      activeToday = Math.max(activeNow, todayUserIds.size + todayStudentKeys.size);
    } catch (e) {
      console.warn("Could not query activeToday cleanly:", e.message);
    }

    // Peak Concurrent: sync with activeNow so peak is always >= activeNow and persisted
    const highestConcurrent = await syncAndGetConcurrentPeak(activeNow);

    // Growth Analytics signup trends (last 6 months, excluding demo)
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
    sixMonthsAgo.setDate(1);
    sixMonthsAgo.setHours(0, 0, 0, 0);

    const [institutesSignups, studentsSignups] = await Promise.all([
      Institute.find({ createdAt: { $gte: sixMonthsAgo }, isDemoAccount: { $ne: true } }).select("createdAt"),
      Student.find({ createdAt: { $gte: sixMonthsAgo }, email: { $nin: adminEmails }, isDemoAccount: { $ne: true } }).select("createdAt"),
    ]);

    const months = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date();
      d.setMonth(d.getMonth() - i);
      const yearMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      months.push({ month: yearMonth, institutesCount: 0, studentsCount: 0 });
    }

    for (const inst of institutesSignups) {
      const date = new Date(inst.createdAt);
      const ym = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
      const bucket = months.find((m) => m.month === ym);
      if (bucket) bucket.institutesCount += 1;
    }

    for (const stud of studentsSignups) {
      const date = new Date(stud.createdAt);
      const ym = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
      const bucket = months.find((m) => m.month === ym);
      if (bucket) bucket.studentsCount += 1;
    }

    const isDemoAccountDoc = (inst) =>
      Boolean(inst.isDemoAccount) === true ||
      Boolean(inst.adminEmail && inst.adminEmail.toLowerCase().includes("demo"));

    const summary = hydrated.reduce(
      (totals, institute) => {
        // Exclude Demo Accounts from Super Admin statistics completely
        if (isDemoAccountDoc(institute)) {
          totals.demoCount += 1;
          return totals;
        }

        totals.totalInstitutes += 1;
        totals.activeInstitutes += institute.subscriptionStatus === "active" ? 1 : 0;
        totals.expiredInstitutes += institute.subscriptionStatus === "expired" ? 1 : 0;
        totals.totalRevenueTillDate += (institute.subscriptionHistory || []).reduce(
          (sum, item) => sum + Number(item.amount || 0),
          0
        );
        totals.monthlyRecurringRevenue +=
          institute.subscriptionPlan === "monthly" && institute.subscriptionStatus === "active"
            ? Number(institute.subscriptionAmount || 0)
            : 0;

        const expiresSoon =
          institute.subscriptionStatus === "active" &&
          new Date(institute.subscriptionEnd).getTime() - now <= sevenDays;

        if (expiresSoon) {
          totals.expiringSoon += 1;
          totals.expiringInstitutes.push(institute);
        }

        return totals;
      },
      {
        totalInstitutes: 0,
        activeInstitutes: 0,
        expiredInstitutes: 0,
        expiringSoon: 0,
        totalRevenueTillDate: 0,
        monthlyRecurringRevenue: 0,
        expiringInstitutes: [],
        totalStudents,
        totalTeachers,
        totalSolo,
        totalInstitutions,
        totalOrganizations,
        activeNow,
        activeToday,
        highestConcurrent,
        registrationStats: months,
        demoCount: 0,
      }
    );

    // Global WhatsApp & SMS OTP analytics
    let globalWhatsappAnalytics = {
      total: 0,
      daily: 0,
      weekly: 0,
      monthly: 0
    };
    let smsOtpAnalytics = {
      total: 0,
      daily: 0,
      monthly: 0,
    };
    try {
      const nowTime = new Date();
      const oneDayAgo = new Date(nowTime.getTime() - 24 * 60 * 60 * 1000);
      const sevenDaysAgo = new Date(nowTime.getTime() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(nowTime.getTime() - 30 * 24 * 60 * 60 * 1000);

      const [total, daily, weekly, monthly, otpTotal, otpDaily, otpMonthly] = await Promise.all([
        WhatsappLog.countDocuments({ status: "sent" }),
        WhatsappLog.countDocuments({ status: "sent", createdAt: { $gte: oneDayAgo } }),
        WhatsappLog.countDocuments({ status: "sent", createdAt: { $gte: sevenDaysAgo } }),
        WhatsappLog.countDocuments({ status: "sent", createdAt: { $gte: thirtyDaysAgo } }),
        SmsOtpLog.countDocuments({ status: "sent" }),
        SmsOtpLog.countDocuments({ status: "sent", createdAt: { $gte: oneDayAgo } }),
        SmsOtpLog.countDocuments({ status: "sent", createdAt: { $gte: thirtyDaysAgo } }),
      ]);

      globalWhatsappAnalytics = { total, daily, weekly, monthly };
      smsOtpAnalytics = { total: otpTotal, daily: otpDaily, monthly: otpMonthly };
    } catch (e) {
      console.error("Error computing messaging analytics:", e);
    }

    // Child branch campuses belong under their parent / HQ institute and should not appear as standalone rows
    const primaryInstitutes = hydrated.filter((inst) => {
      const hasOrg = Boolean(inst.organization || inst.organization_id);
      const isChild = (hasOrg && inst.isHeadquarters === false) || Boolean(inst.parentInstitute || inst.parent_institute);
      return !isChild;
    });

    return res.json({
      summary,
      institutes: primaryInstitutes,
      globalWhatsappAnalytics,
      smsOtpAnalytics,
    });
  } catch (error) {
    console.error("getAdminOverview error:", error);
    return res.status(500).json({ message: "Could not load admin overview" });
  }
};

export const getInstituteDetail = async (req, res) => {
  try {
    const instIdStr = String(req.params.id || "").trim();
    let institute = null;
    if (mongoose.Types.ObjectId.isValid(instIdStr)) {
      try {
        institute = await Institute.findById(instIdStr);
      } catch (_) {}
    }
    if (!institute && instIdStr) {
      try {
        institute = await Institute.findOne({
          $or: [{ _id: instIdStr }, { id: instIdStr }, { adminUser: instIdStr }]
        });
      } catch (_) {}
    }

    if (!institute) {
      return res.status(404).json({ message: "Tution not found" });
    }

    const hydrated = await hydrateInstitute(institute);
    return res.json(hydrated);
  } catch (error) {
    return res.status(500).json({ message: "Could not load tution detail" });
  }
};

export const createInstitute = async (req, res) => {
  try {
    const {
      name,
      ownerName,
      adminEmail,
      adminPhone,
      adminPassword,
      subscriptionPlan,
      subscriptionAmount,
      trialDays,
      subscriptionStart,
      customEndDate,
      tuitionType,
      flexibleDueDate,
      quizFeatureEnabled,
      brandingEnabled,
      logoUrl,
      themeColor,
      allowedFeatures,
      studentCustomFields,
      studentPortalEnabled,
      recordedLecturesFeatureEnabled,
      releaseVideosFeatureEnabled,
      maxVideoStorageGb,
      maxLeadFileSizeMb,
      testSeriesFeatureEnabled,
      allowedTestSeriesCategories,
      allowedTestSeries,
      aiEnabled,
      aiStudentEnabled,
      aiWalletBalance,
      aiCreditsPerRupee,
    } = req.body;

    if (
      !name ||
      !ownerName ||
      !adminPassword ||
      !subscriptionPlan ||
      subscriptionAmount === undefined ||
      !subscriptionStart
    ) {
      return res.status(400).json({ message: "All required fields must be filled" });
    }

    const normalizedEmail = adminEmail ? adminEmail.toLowerCase().trim() : "";
    if (req.body.isHeadquarters !== undefined) institute.isHeadquarters = req.body.isHeadquarters === true || String(req.body.isHeadquarters) === "true";
    if (req.body.branchCode !== undefined) institute.branchCode = req.body.branchCode;
    if (req.body.city !== undefined) institute.city = req.body.city;
    if (req.body.address !== undefined) institute.address = req.body.address;
    if (req.body.organization !== undefined) institute.organization = req.body.organization || null;
    if (tuitionType !== undefined) institute.tuitionType = tuitionType;

    if (tuitionType === "multi_branch") {
      try {
        const Organization = (await import("../models/Organization.js")).default;
        let orgId = institute.organization || institute.organization_id;
        if (!orgId) {
          const orgName = req.body.organizationName?.trim() || `${institute.name} Group`;
          const org = await Organization.create({
            name: orgName,
            ownerUser: institute.adminUser,
            ownerName: institute.ownerName,
            adminEmail: institute.adminEmail,
            adminPhone: institute.adminPhone || "",
            planType: "multi_branch_pro",
            maxBranches: 15,
            status: "active",
          });
          orgId = org._id;
          institute.organization = org._id;
          institute.isHeadquarters = true;
          institute.branchCode = institute.branchCode || "HQ-01";
        }

        if (Array.isArray(req.body.branches)) {
          for (let i = 0; i < req.body.branches.length; i++) {
            const br = req.body.branches[i];
            if (!br || !br.name || !br.name.trim()) continue;
            const brId = br._id || br.id;
            if (brId) {
              await Institute.updateOne(
                { _id: brId },
                {
                  name: br.name.trim(),
                  branchCode: br.branchCode?.trim() || "",
                  city: br.city ? br.city.trim() : "",
                  address: br.address ? br.address.trim() : "",
                  adminPhone: br.adminPhone || "",
                }
              );
            } else {
              await Institute.create({
                name: br.name.trim(),
                ownerName: institute.ownerName,
                adminEmail: (br.adminEmail || institute.adminEmail || "").toLowerCase().trim(),
                adminPhone: br.adminPhone || institute.adminPhone || "",
                adminUser: institute.adminUser,
                organization: orgId,
                isHeadquarters: false,
                branchCode: br.branchCode?.trim() || `BR-0${i + 2}`,
                city: br.city ? br.city.trim() : "",
                address: br.address ? br.address.trim() : "",
                subscriptionPlan: institute.subscriptionPlan || "yearly",
                subscriptionAmount: 0,
                subscriptionStart: institute.subscriptionStart || new Date(),
                subscriptionEnd: institute.subscriptionEnd || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
                status: "active",
                tuitionType: "multi_branch",
                allowedFeatures: institute.allowedFeatures || ["attendance", "notes", "marks", "tests", "finances", "whatsapp"],
              });
            }
          }
        }
      } catch (orgErr) {
        console.error("Multi-branch update error in updateInstitute:", orgErr);
      }
    }

    if (normalizedEmail) {
      const existingUser = await User.findOne({ email: normalizedEmail });

      if (existingUser) {
        return res.status(400).json({ message: "Admin email already exists" });
      }
    }

    const startDate = new Date(subscriptionStart);
    const endDate = resolveSubscriptionEnd({
      subscriptionPlan,
      subscriptionStart: startDate,
      trialDays,
      customEndDate,
    });

    if (!endDate) {
      return res.status(400).json({ message: "Invalid subscription plan or date" });
    }

    const institute = await Institute.create({
      name,
      ownerName,
      adminEmail: normalizedEmail,
      adminPhone: adminPhone || "",
      absentContactPhone: req.body.absentContactPhone || req.body.absent_contact_phone || "",
      subscriptionPlan,
      subscriptionAmount: Number(subscriptionAmount),
      trialDays: Number(trialDays || 14),
      subscriptionStart: startDate,
      subscriptionEnd: endDate,
      status: "active",
      tuitionType: tuitionType || "solo",
      flexibleDueDate: Boolean(flexibleDueDate),
      studentCustomFields: Array.isArray(studentCustomFields) ? studentCustomFields : [],
      studentPortalEnabled: studentPortalEnabled !== false,
      isHeadquarters: req.body.isHeadquarters === true || String(req.body.isHeadquarters) === "true",
      branchCode: req.body.branchCode || req.body.branch_code || "",
      city: req.body.city || "",
      address: req.body.address || "",
      organization: req.body.organization || req.body.organizationId || null,
      quizFeatureEnabled: quizFeatureEnabled !== false,
      recordedLecturesFeatureEnabled: (req.body.recorded_lectures_feature_enabled !== undefined ? Boolean(req.body.recorded_lectures_feature_enabled) : recordedLecturesFeatureEnabled !== false),
      recorded_lectures_feature_enabled: (req.body.recorded_lectures_feature_enabled !== undefined ? Boolean(req.body.recorded_lectures_feature_enabled) : recordedLecturesFeatureEnabled !== false),
      releaseVideosFeatureEnabled: releaseVideosFeatureEnabled !== false,
      maxVideoStorageGb: maxVideoStorageGb !== undefined ? Number(maxVideoStorageGb) : 50,
      maxLeadFileSizeMb: Number(maxLeadFileSizeMb || 10),
      studentDashboardType: req.body.studentDashboardType || req.body.student_dashboard_type || req.body.dashboard_type || "new",
      student_dashboard_type: req.body.studentDashboardType || req.body.student_dashboard_type || req.body.dashboard_type || "new",
      brandingEnabled: Boolean(brandingEnabled),
      branding_enabled: Boolean(brandingEnabled),
      logoUrl: logoUrl || null,
      logo_url: logoUrl || null,
      themeColor: themeColor || "#4C3FBE",
      theme_color: themeColor || "#4C3FBE",
      allowedFeatures: allowedFeatures || ["attendance", "notes", "marks", "tests", "whatsapp", "finances", "upi"],
      testSeriesFeatureEnabled: testSeriesFeatureEnabled !== undefined ? Boolean(testSeriesFeatureEnabled) : (allowedFeatures?.includes("test_series") || false),
      allowedTestSeriesCategories: Array.isArray(allowedTestSeriesCategories) ? allowedTestSeriesCategories : [],
      allowedTestSeries: Array.isArray(allowedTestSeries) ? allowedTestSeries : [],
      aiEnabled: Boolean(aiEnabled),
      aiStudentEnabled: Boolean(aiStudentEnabled),
      aiWalletBalance: Number(aiWalletBalance || 0),
      aiCreditsPerRupee: Number(aiCreditsPerRupee || 10),
      perMessageCharge: req.body.perMessageCharge !== undefined && req.body.perMessageCharge !== null ? Number(req.body.perMessageCharge) : 0.25,
      subscriptionHistory: [
        {
          plan: subscriptionPlan,
          amount: Number(subscriptionAmount),
          startDate,
          endDate,
          trialDays: Number(trialDays || 14),
          note: "Initial subscription",
        },
      ],
    });

    const hashedPassword = await bcrypt.hash(adminPassword, 10);
    const user = await User.create({
      name: ownerName,
      email: normalizedEmail,
      password: hashedPassword,
      role: "institute_admin",
      institute: institute._id,
    });

    institute.adminUser = user._id;
    await institute.save();
    updateInstitutePerMessageChargeMetadata(institute._id, institute.perMessageCharge || 0.25);

    if (tuitionType === "multi_branch") {
      try {
        const Organization = (await import("../models/Organization.js")).default;
        const orgName = req.body.organizationName?.trim() || `${name.trim()} Group`;
        const org = await Organization.create({
          name: orgName,
          ownerUser: user._id,
          ownerName: ownerName.trim(),
          adminEmail: normalizedEmail,
          adminPhone: adminPhone || "",
          planType: "multi_branch_pro",
          maxBranches: 15,
          status: "active",
        });

        institute.organization = org._id;
        institute.isHeadquarters = true;
        institute.branchCode = req.body.branchCode || "HQ-01";
        institute.city = req.body.city || "";
        institute.address = req.body.address || "";
        institute.tuitionType = "multi_branch";
        await institute.save();

        if (Array.isArray(req.body.branches) && req.body.branches.length > 0) {
          for (let i = 0; i < req.body.branches.length; i++) {
            const br = req.body.branches[i];
            if (!br || !br.name || !br.name.trim()) continue;
            await Institute.create({
              name: br.name.trim(),
              ownerName: ownerName.trim(),
              adminEmail: (br.adminEmail || normalizedEmail).toLowerCase().trim(),
              adminPhone: br.adminPhone || adminPhone || "",
              adminUser: user._id,
              organization: org._id,
              isHeadquarters: false,
              branchCode: br.branchCode?.trim() || `BR-0${i + 2}`,
              city: br.city ? br.city.trim() : "",
              address: br.address ? br.address.trim() : "",
              subscriptionPlan: subscriptionPlan || "yearly",
              subscriptionAmount: 0,
              subscriptionStart: startDate,
              subscriptionEnd: endDate,
              status: "active",
              tuitionType: "multi_branch",
              allowedFeatures: institute.allowedFeatures || ["attendance", "notes", "marks", "tests", "finances", "whatsapp"],
            });
          }
        }
      } catch (orgErr) {
        console.error("Multi-branch org creation error in createInstitute:", orgErr);
      }
    }

    const adminEmails = await getAdminEmails();
    const hydrated = await hydrateInstitute(institute, adminEmails);

    return res.status(201).json({
      institute: hydrated,
      adminCredentials: {
        email: normalizedEmail,
        password: adminPassword,
      },
    });
  } catch (error) {
    console.error("createInstitute error:", error);
    return res.status(500).json({ message: error.message || "Could not create tution" });
  }
};

export const updateInstitute = async (req, res) => {
  try {
    const institute = await Institute.findById(req.params.id);

    if (!institute) {
      return res.status(404).json({ message: "Tution not found" });
    }

    const {
      name,
      ownerName,
      adminEmail,
      adminPhone,
      adminPassword,
      subscriptionPlan,
      subscriptionAmount,
      trialDays,
      subscriptionStart,
      customEndDate,
      status,
      tuitionType,
      flexibleDueDate,
      quizFeatureEnabled,
      brandingEnabled,
      logoUrl,
      themeColor,
      allowedFeatures,
      studentCustomFields,
      studentPortalEnabled,
      recordedLecturesFeatureEnabled,
      releaseVideosFeatureEnabled,
      maxVideoStorageGb,
      maxLeadFileSizeMb,
      walletBalance,
      perMessageCharge,
      aiEnabled,
      testSeriesFeatureEnabled,
      allowedTestSeriesCategories,
      allowedTestSeries,
      aiStudentEnabled,
      aiWalletBalance,
      aiCreditsPerRupee,
      aiQueryRate,
      aiVisionRate,
      aiQuizRate,
      aiDoubtRate,
    } = req.body;

    const normalizedEmail = adminEmail !== undefined && adminEmail !== null ? adminEmail.toLowerCase().trim() : undefined;
    if (normalizedEmail && normalizedEmail !== (institute.adminEmail || "").toLowerCase()) {
      const existingUser = await User.findOne({ email: normalizedEmail });
      if (existingUser && String(existingUser._id) !== String(institute.adminUser)) {
        return res.status(400).json({ message: "Admin email already exists" });
      }
    }

    if (name !== undefined) institute.name = name;
    if (ownerName !== undefined) institute.ownerName = ownerName;
    if (adminPhone !== undefined) institute.adminPhone = adminPhone;
    if (req.body.absentContactPhone !== undefined) institute.absentContactPhone = req.body.absentContactPhone;
    else if (req.body.absent_contact_phone !== undefined) institute.absentContactPhone = req.body.absent_contact_phone;
    if (normalizedEmail !== undefined) institute.adminEmail = normalizedEmail;
    if (subscriptionPlan !== undefined) institute.subscriptionPlan = subscriptionPlan;
    if (subscriptionAmount !== undefined) institute.subscriptionAmount = Number(subscriptionAmount);
    if (trialDays !== undefined) institute.trialDays = Number(trialDays);
    if (subscriptionStart !== undefined) institute.subscriptionStart = new Date(subscriptionStart);
    if (status !== undefined) institute.status = status;
    if (tuitionType !== undefined) institute.tuitionType = tuitionType;
    if (flexibleDueDate !== undefined) institute.flexibleDueDate = Boolean(flexibleDueDate);
    if (studentCustomFields !== undefined) institute.studentCustomFields = Array.isArray(studentCustomFields) ? studentCustomFields : [];
    if (studentPortalEnabled !== undefined) institute.studentPortalEnabled = Boolean(studentPortalEnabled);
    if (maxLeadFileSizeMb !== undefined) institute.maxLeadFileSizeMb = Number(maxLeadFileSizeMb);
    if (maxVideoStorageGb !== undefined) institute.maxVideoStorageGb = Number(maxVideoStorageGb);
    if (quizFeatureEnabled !== undefined) institute.quizFeatureEnabled = Boolean(quizFeatureEnabled);
    if (recordedLecturesFeatureEnabled !== undefined) {
      institute.recordedLecturesFeatureEnabled = Boolean(recordedLecturesFeatureEnabled);
      institute.recorded_lectures_feature_enabled = Boolean(recordedLecturesFeatureEnabled);
    } else if (req.body.recorded_lectures_feature_enabled !== undefined) {
      institute.recordedLecturesFeatureEnabled = Boolean(req.body.recorded_lectures_feature_enabled);
      institute.recorded_lectures_feature_enabled = Boolean(req.body.recorded_lectures_feature_enabled);
    }
    if (releaseVideosFeatureEnabled !== undefined) institute.releaseVideosFeatureEnabled = Boolean(releaseVideosFeatureEnabled);
    if (brandingEnabled !== undefined || logoUrl !== undefined || themeColor !== undefined) {
      const sbBrandingUpdate = {};
      if (brandingEnabled !== undefined) {
        institute.brandingEnabled = Boolean(brandingEnabled);
        institute.branding_enabled = Boolean(brandingEnabled);
        sbBrandingUpdate.branding_enabled = Boolean(brandingEnabled);
      }
      if (logoUrl !== undefined) {
        institute.logoUrl = logoUrl || "";
        institute.logo_url = logoUrl || "";
        sbBrandingUpdate.logo_url = logoUrl || "";
      }
      if (themeColor !== undefined) {
        const resolvedColor = themeColor || "#4C3FBE";
        institute.themeColor = resolvedColor;
        institute.theme_color = resolvedColor;
        sbBrandingUpdate.theme_color = resolvedColor;
      }
      try {
        const sbRow = await getSupabaseInstituteRow(String(req.params.id));
        if (sbRow && sbRow.id && Object.keys(sbBrandingUpdate).length > 0) {
          await supabase.from("institutes").update(sbBrandingUpdate).eq("id", sbRow.id);
        }
      } catch (sbErr) {
        console.error("[Supabase updateInstitute branding error]", sbErr.message);
      }
      try {
        const instMeta = readInstitutesMetadata();
        const instKey = String(institute._id || institute.id || req.params.id);
        if (instKey) {
          instMeta[instKey] = {
            ...(instMeta[instKey] || {}),
            ...(brandingEnabled !== undefined ? { brandingEnabled: Boolean(brandingEnabled) } : {}),
            ...(logoUrl !== undefined ? { logoUrl: logoUrl || "" } : {}),
            ...(themeColor !== undefined ? { themeColor: themeColor || "#4C3FBE" } : {}),
          };
          writeInstitutesMetadata(instMeta);
        }
      } catch (_) {}
    }
    if (allowedFeatures !== undefined) institute.allowedFeatures = allowedFeatures;
    if (testSeriesFeatureEnabled !== undefined) {
      institute.testSeriesFeatureEnabled = Boolean(testSeriesFeatureEnabled);
    } else if (allowedFeatures !== undefined) {
      institute.testSeriesFeatureEnabled = allowedFeatures.includes("test_series");
    }
    if (allowedTestSeriesCategories !== undefined) {
      institute.allowedTestSeriesCategories = Array.isArray(allowedTestSeriesCategories) ? allowedTestSeriesCategories : [];
    }
    if (allowedTestSeries !== undefined) {
      institute.allowedTestSeries = Array.isArray(allowedTestSeries) ? allowedTestSeries : [];
    }

    if (walletBalance !== undefined && walletBalance !== null && !isNaN(Number(walletBalance))) {
      const newBal = Number(walletBalance);
      institute.walletBalance = newBal;
      updateInstituteWalletBalanceMetadata(req.params.id, newBal);
      updateInstituteWalletBalanceMetadata(institute._id, newBal);
      try {
        const sbRow = await getSupabaseInstituteRow(String(req.params.id));
        if (sbRow && sbRow.id) {
          await supabase.from("institutes").update({ wallet_balance: newBal }).eq("id", sbRow.id);
        }
      } catch (sbErr) {
        console.error("[Supabase updateInstitute wallet error]", sbErr.message);
      }
    }

    if (perMessageCharge !== undefined && perMessageCharge !== null && !isNaN(Number(perMessageCharge))) {
      const newRate = Number(perMessageCharge);
      institute.perMessageCharge = newRate;
      updateInstitutePerMessageChargeMetadata(req.params.id, newRate);
      updateInstitutePerMessageChargeMetadata(institute._id, newRate);
      try {
        const sbRow = await getSupabaseInstituteRow(String(req.params.id));
        if (sbRow && sbRow.id) {
          await supabase.from("institutes").update({ per_message_charge: newRate }).eq("id", sbRow.id);
        }
      } catch (sbErr) {
        console.error("[Supabase updateInstitute rate error]", sbErr.message);
      }
    }

    if (aiEnabled !== undefined) {
      institute.aiEnabled = Boolean(aiEnabled);
      try {
        const sbRow = await getSupabaseInstituteRow(String(req.params.id));
        if (sbRow && sbRow.id) {
          await supabase.from("institutes").update({ ai_enabled: Boolean(aiEnabled) }).eq("id", sbRow.id);
        }
      } catch (_) {}
    }

    if (aiStudentEnabled !== undefined) {
      institute.aiStudentEnabled = Boolean(aiStudentEnabled);
      try {
        const sbRow = await getSupabaseInstituteRow(String(req.params.id));
        if (sbRow && sbRow.id) {
          await supabase.from("institutes").update({ ai_student_enabled: Boolean(aiStudentEnabled) }).eq("id", sbRow.id);
        }
      } catch (_) {}
    }

    if (aiWalletBalance !== undefined && aiWalletBalance !== null && !isNaN(Number(aiWalletBalance))) {
      const newAiBal = Number(aiWalletBalance);
      institute.aiWalletBalance = newAiBal;
      updateInstituteAiWalletBalanceMetadata(req.params.id, newAiBal);
      updateInstituteAiWalletBalanceMetadata(institute._id, newAiBal);
      try {
        const sbRow = await getSupabaseInstituteRow(String(req.params.id));
        if (sbRow && sbRow.id) {
          await supabase.from("institutes").update({ ai_wallet_balance: newAiBal }).eq("id", sbRow.id);
        }
      } catch (sbErr) {
        console.error("[Supabase updateInstitute AI wallet error]", sbErr.message);
      }
    }

    if (aiCreditsPerRupee !== undefined && aiCreditsPerRupee !== null && !isNaN(Number(aiCreditsPerRupee))) {
      const newCreditsPerRupee = Number(aiCreditsPerRupee);
      institute.aiCreditsPerRupee = newCreditsPerRupee;
      try {
        const sbRow = await getSupabaseInstituteRow(String(req.params.id));
        if (sbRow && sbRow.id) {
          await supabase.from("institutes").update({ ai_credits_per_rupee: newCreditsPerRupee }).eq("id", sbRow.id);
        }
      } catch (sbErr) {
        console.error("[Supabase updateInstitute AI credits per rupee error]", sbErr.message);
      }
    }

    if (aiQueryRate !== undefined && !isNaN(Number(aiQueryRate))) institute.aiQueryRate = Number(aiQueryRate);
    if (aiVisionRate !== undefined && !isNaN(Number(aiVisionRate))) institute.aiVisionRate = Number(aiVisionRate);
    if (aiQuizRate !== undefined && !isNaN(Number(aiQuizRate))) institute.aiQuizRate = Number(aiQuizRate);
    if (aiDoubtRate !== undefined && !isNaN(Number(aiDoubtRate))) institute.aiDoubtRate = Number(aiDoubtRate);

    const incomingDashType = req.body.studentDashboardType || req.body.student_dashboard_type || req.body.dashboard_type;
    if (incomingDashType !== undefined && (incomingDashType === "new" || incomingDashType === "old")) {
      institute.studentDashboardType = incomingDashType;
      institute.student_dashboard_type = incomingDashType;

      // Update institute metadata fallback
      try {
        const instMeta = readInstitutesMetadata();
        const instKey = String(institute._id || institute.id);
        if (instKey) {
          instMeta[instKey] = {
            ...(instMeta[instKey] || {}),
            studentDashboardType: incomingDashType,
            student_dashboard_type: incomingDashType,
          };
          writeInstitutesMetadata(instMeta);
        }
      } catch (_) {}

      // Cascade update all students enrolled in this institute
      const ownerId = institute.adminUser || institute.user;
      const instId = institute._id || institute.id;
      const studentFilter = {
        $or: [
          ...(ownerId ? [{ user: ownerId }] : []),
          ...(instId ? [{ user: instId }, { institute: instId }] : [])
        ]
      };
      try {
        const studentsToUpdate = await Student.find(studentFilter);
        if (studentsToUpdate && studentsToUpdate.length > 0) {
          const studentMeta = readStudentMetadata();
          for (const st of studentsToUpdate) {
            st.dashboardType = incomingDashType;
            st.dashboard_type = incomingDashType;
            const stId = String(st._id || st.id);
            if (stId) {
              studentMeta[stId] = {
                ...(studentMeta[stId] || {}),
                dashboardType: incomingDashType,
                dashboard_type: incomingDashType,
              };
            }
            await st.save().catch(() => {});
          }
          writeStudentMetadata(studentMeta);
        }
      } catch (stErr) {
        console.error("[updateInstitute] Cascade student dashboard_type update error:", stErr);
      }

      // Also sync to Supabase tables if columns exist
      try {
        const sbRow = await getSupabaseInstituteRow(String(req.params.id));
        if (sbRow && sbRow.id) {
          await supabase.from("institutes").update({ student_dashboard_type: incomingDashType }).eq("id", sbRow.id).catch(() => {});
          await supabase.from("students").update({ dashboard_type: incomingDashType }).eq("institute_id", sbRow.id).catch(() => {});
        }
        if (ownerId) {
          await supabase.from("students").update({ dashboard_type: incomingDashType }).eq("user_id", ownerId).catch(() => {});
        }
      } catch (sbErr) {
        console.warn("[updateInstitute] Supabase dashboard_type sync:", sbErr.message);
      }
    }

    institute.subscriptionEnd = resolveSubscriptionEnd({
      subscriptionPlan: institute.subscriptionPlan,
      subscriptionStart: institute.subscriptionStart,
      trialDays: institute.trialDays,
      customEndDate,
    });

    await institute.save();

    if (institute.adminUser) {
      const adminUser = await User.findById(institute.adminUser);
      if (adminUser) {
        if (normalizedEmail !== undefined) adminUser.email = normalizedEmail;
        if (adminPhone !== undefined) adminUser.phone = adminPhone;
        if (adminPassword) adminUser.password = await bcrypt.hash(adminPassword, 10);
        await adminUser.save();
      }
    }

    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("student:sync:*");

    return res.json(await hydrateInstitute(institute));
  } catch (error) {
    return res.status(500).json({ message: "Could not update tution" });
  }
};

export const renewInstituteSubscription = async (req, res) => {
  try {
    const institute = await Institute.findById(req.params.id);

    if (!institute) {
      return res.status(404).json({ message: "Tution not found" });
    }

    const { plan, amount, trialDays, customEndDate, note } = req.body;

    if (!plan || amount === undefined || amount === "") {
      return res.status(400).json({ message: "Plan and amount are required" });
    }

    const nextStart = getNextStartDate(institute);
    const nextEnd = resolveSubscriptionEnd({
      subscriptionPlan: plan,
      subscriptionStart: nextStart,
      trialDays,
      customEndDate,
    });

    if (!nextEnd || isNaN(new Date(nextEnd).getTime())) {
      return res.status(400).json({ message: "Invalid subscription plan or expiration date" });
    }

    institute.subscriptionPlan = plan;
    institute.subscriptionAmount = Number(amount);
    institute.trialDays = Number(trialDays || institute.trialDays || 14);
    institute.subscriptionStart = nextStart;
    institute.subscriptionEnd = nextEnd;
    institute.status = "active";

    if (!Array.isArray(institute.subscriptionHistory)) {
      institute.subscriptionHistory = [];
    }

    institute.subscriptionHistory.unshift({
      plan,
      amount: Number(amount),
      startDate: nextStart,
      endDate: nextEnd,
      trialDays: Number(trialDays || institute.trialDays || 14),
      note: note || "Renewal",
    });

    await institute.save();

    try {
      await clearCachePattern("teacher:dashboard:*");
      await clearCachePattern("student:dashboard:*");
    } catch (cErr) {}

    const adminEmails = await getAdminEmails();
    const hydratedInst = await hydrateInstitute(institute, adminEmails);
    return res.json(hydratedInst);
  } catch (error) {
    console.error("renewInstituteSubscription error:", error);
    return res.status(500).json({ message: error.message || "Could not renew subscription" });
  }
};

export const deleteInstitute = async (req, res) => {
  try {
    const institute = await Institute.findById(req.params.id);

    if (!institute) {
      return res.status(404).json({ message: "Tution not found" });
    }

    const adminEmails = await getAdminEmails();
    const [userCount, batchCount, studentCount] = await Promise.all([
      User.countDocuments({ institute: institute._id }),
      Batch.countDocuments({ user: institute.adminUser }),
      Student.countDocuments({ user: institute.adminUser, email: { $nin: adminEmails } }),
    ]);

    await Promise.all([
      Student.deleteMany({ user: institute.adminUser }),
      Batch.deleteMany({ user: institute.adminUser }),
      User.deleteMany({ institute: institute._id }),
      Institute.deleteOne({ _id: institute._id }),
    ]);

    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("student:sync:*");

    return res.json({
      message: "Tution deleted successfully",
      deleted: { userCount, batchCount, studentCount },
    });
  } catch (error) {
    return res.status(500).json({ message: "Could not delete tution" });
  }
};

export const getUptimeOverview = async (req, res) => {
  try {
    let events = [];
    let downEvents = [];
    try {
      events = await UptimeEvent.find().sort({ startedAt: -1 }).limit(20);
      downEvents = await UptimeEvent.find({ status: "down" }).sort({ startedAt: -1 }).limit(20);
    } catch (e) {
      console.warn("Could not query uptime_events from database, using empty:", e.message);
    }

    const totalDownMinutes = downEvents.reduce((sum, event) => {
      if (!event.endedAt) {
        return sum;
      }
      return sum + Math.max(0, Math.round((event.endedAt.getTime() - event.startedAt.getTime()) / 60000));
    }, 0);

    return res.json({
      serverStatus: "up",
      processUptimeSeconds: Math.floor(process.uptime()),
      totalTrackedDowntimeMinutes: totalDownMinutes,
      recentEvents: events.map((event) => ({
        id: event._id,
        status: event.status,
        reason: event.reason,
        startedAt: event.startedAt,
        endedAt: event.endedAt,
        durationMinutes: event.endedAt
          ? Math.max(0, Math.round((event.endedAt.getTime() - event.startedAt.getTime()) / 60000))
          : 0,
      })),
    });
  } catch (error) {
    return res.status(500).json({ message: "Could not load uptime overview" });
  }
};

export const getAdminTeachers = async (req, res) => {
  try {
    const adminEmails = await getAdminEmails();
    const teachers = await User.find({ role: { $in: ["teacher", "receptionist"] } })
      .populate("institute", "name")
      .sort({ lastActiveAt: -1, createdAt: -1 });

    const teachersWithDetails = await Promise.all(
      teachers.map(async (teacher) => {
        const rawAssigned = Array.isArray(teacher.assignedBatches) ? teacher.assignedBatches : [];
        const assignedIds = rawAssigned.map(b => String(b._id || b)).filter(Boolean);
        const teacherBatches = await Batch.find({
          $or: [
            { teacher: teacher._id },
            { teachers: teacher._id },
            ...(assignedIds.length > 0 ? [{ _id: { $in: assignedIds } }] : [])
          ]
        }).select("name scheduleDays startTime endTime");
        
        const batchesWithCounts = await Promise.all(
          teacherBatches.map(async (b) => {
            const studentCount = await Student.countDocuments({ batch: b._id, email: { $nin: adminEmails } });
            return {
              ...b.toObject(),
              studentCount,
            };
          })
        );

        return {
          ...teacher.toObject(),
          batches: batchesWithCounts,
          batchCount: batchesWithCounts.length,
        };
      })
    );

    return res.json(teachersWithDetails);
  } catch (error) {
    return res.status(500).json({ message: "Could not fetch teachers list" });
  }
};

export const getAdminStudents = async (req, res) => {
  try {
    const isPaginatedRequest =
      req.query.paginated === "true" ||
      req.query.page !== undefined ||
      req.query.limit !== undefined ||
      req.query.segment !== undefined ||
      req.query.search !== undefined;

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
    const offset = (page - 1) * limit;
    const segment = String(req.query.segment || "all").toLowerCase(); // "institute" | "direct" | "all"
    const rawSearch = String(req.query.search || "").trim();
    const safeSearch = rawSearch.replace(/[%(),]/g, " ").trim();

    const adminEmails = await getAdminEmails();
    const adminEmailSet = new Set(
      (adminEmails || []).filter(Boolean).map((e) => String(e).toLowerCase().trim())
    );

    // Fetch institutes once to resolve names, filter demo institutes, and support tuition name search
    const { data: instRows } = await supabase
      .from("institutes")
      .select("id, name, is_demo_account, admin_email");

    const instNameMap = new Map();
    const demoInstIds = [];
    const matchingInstIds = [];
    const searchLower = safeSearch.toLowerCase();

    for (const inst of instRows || []) {
      const idStr = String(inst.id);
      const isDemo =
        Boolean(inst.is_demo_account) ||
        Boolean(inst.admin_email && String(inst.admin_email).toLowerCase().includes("demo"));
      if (isDemo) {
        demoInstIds.push(idStr);
      } else {
        instNameMap.set(idStr, inst.name || "Institute");
        if (searchLower && String(inst.name || "").toLowerCase().includes(searchLower)) {
          matchingInstIds.push(idStr);
        }
      }
    }

    const buildStudentQuery = (targetSegment, { headOnly = false } = {}) => {
      const selectCols = headOnly
        ? "id"
        : "id, institute_id, batch_id, name, phone, parent_name, parent_phone, email, address, enrollment_number, joined_on, due_date, total_fees, paid_amount, pending_amount, fee_plan_type, last_active_at, created_at, is_archived, is_demo_account, batch_name, dashboard_type, goal, target_goal, plan_tier, is_banned, ban_reason, target_exam, custom_fields";

      let q = supabase
        .from("students")
        .select(selectCols, { count: "exact", head: headOnly })
        .or("is_demo_account.is.null,is_demo_account.eq.false");

      if (targetSegment === "institute") {
        q = q.not("institute_id", "is", null);
        if (demoInstIds.length > 0) {
          q = q.not("institute_id", "in", `(${demoInstIds.join(",")})`);
        }
      } else if (targetSegment === "direct") {
        q = q.is("institute_id", null);
      }

      if (safeSearch) {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(safeSearch);
        const orClauses = [
          `name.ilike.%${safeSearch}%`,
          `phone.ilike.%${safeSearch}%`,
          `email.ilike.%${safeSearch}%`,
          `enrollment_number.ilike.%${safeSearch}%`,
          `goal.ilike.%${safeSearch}%`,
          `target_goal.ilike.%${safeSearch}%`,
          `batch_name.ilike.%${safeSearch}%`,
        ];
        if (isUuid) {
          orClauses.push(`id.eq.${safeSearch}`);
        }
        if (matchingInstIds.length > 0 && targetSegment !== "direct") {
          orClauses.push(`institute_id.in.(${matchingInstIds.slice(0, 50).join(",")})`);
        }
        q = q.or(orClauses.join(","));
      }

      if (!headOnly) {
        q = q
          .order("last_active_at", { ascending: false, nullsFirst: false })
          .order("created_at", { ascending: false });
        if (isPaginatedRequest) {
          q = q.range(offset, offset + limit - 1);
        } else {
          q = q.limit(200);
        }
      }
      return q;
    };

    const [listRes, instCountRes, directCountRes, banRegistry] = await Promise.all([
      buildStudentQuery(segment, { headOnly: false }),
      isPaginatedRequest ? buildStudentQuery("institute", { headOnly: true }) : Promise.resolve({ count: 0 }),
      isPaginatedRequest ? buildStudentQuery("direct", { headOnly: true }) : Promise.resolve({ count: 0 }),
      loadBanRegistry(),
    ]);

    if (listRes.error) {
      throw listRes.error;
    }

    const rows = (listRes.data || []).filter((s) => {
      const email = String(s.email || "").toLowerCase().trim();
      if (email && adminEmailSet.has(email)) return false;
      if (s.institute_id && demoInstIds.includes(String(s.institute_id))) return false;
      return true;
    });

    // Batch-resolve batch names in 1 query for the current page only
    const batchIds = [...new Set(rows.map((r) => r.batch_id).filter(Boolean).map(String))];
    const batchMap = new Map();
    if (batchIds.length > 0) {
      const { data: batchRows } = await supabase
        .from("batches")
        .select("id, name")
        .in("id", batchIds);
      for (const b of batchRows || []) {
        batchMap.set(String(b.id), { _id: b.id, id: b.id, name: b.name });
      }
    }

    const studentsWithDetails = rows.map((s) => {
      const sId = String(s.id);
      const instId = s.institute_id ? String(s.institute_id) : null;
      const instName = instId ? instNameMap.get(instId) || null : null;
      const isDirectStudent = !instId || !instName;
      const sPhone = String(s.phone || "").replace(/\D/g, "").slice(-10);
      const sEmail = String(s.email || "").trim().toLowerCase();
      const banEntry =
        banRegistry.byId[sId] ||
        (sPhone.length >= 10 ? banRegistry.byPhone[sPhone] : null) ||
        (sEmail ? banRegistry.byEmail[sEmail] : null) ||
        null;
      const isBanned = Boolean(s.is_banned || banEntry);
      const totalFees = Number(s.total_fees || 0);
      const paidAmount = Number(s.paid_amount || 0);
      const pendingAmount =
        s.pending_amount !== null && s.pending_amount !== undefined
          ? Number(s.pending_amount)
          : Math.max(0, totalFees - paidAmount);
      const resolvedBatch = s.batch_id
        ? batchMap.get(String(s.batch_id)) || (s.batch_name ? { _id: s.batch_id, name: s.batch_name } : null)
        : s.batch_name
        ? { name: s.batch_name }
        : null;

      return {
        _id: s.id,
        id: s.id,
        user: instId,
        institute_id: instId,
        name: s.name,
        phone: s.phone,
        parentName: s.parent_name || "",
        parentPhone: s.parent_phone || "",
        email: s.email || "",
        address: s.address || "",
        enrollmentNumber: s.enrollment_number,
        joinedOn: s.joined_on,
        dueDate: s.due_date,
        totalFees,
        paidAmount,
        pendingAmount,
        feePlanType: s.fee_plan_type || "monthly",
        lastActiveAt: s.last_active_at,
        createdAt: s.created_at,
        isArchived: Boolean(s.is_archived),
        dashboardType: s.dashboard_type || "new",
        dashboard_type: s.dashboard_type || "new",
        goal: s.goal || "",
        targetGoal: s.target_goal || s.goal || "",
        target_goal: s.target_goal || s.goal || "",
        targetExam: s.target_exam || "",
        planTier: s.plan_tier || "free",
        plan_tier: s.plan_tier || "free",
        customFields: s.custom_fields || {},
        batch: resolvedBatch,
        isBanned,
        banReason: s.ban_reason || banEntry?.reason || "",
        isDirectStudent,
        instituteName: instName || "Direct (ClassTech App)",
      };
    });

    if (!isPaginatedRequest) {
      return res.json(studentsWithDetails);
    }

    const total = Number(listRes.count ?? studentsWithDetails.length);
    const instituteTotal = Number(instCountRes.count ?? 0);
    const directTotal = Number(directCountRes.count ?? 0);
    const hasMore = offset + rows.length < total;

    return res.json({
      students: studentsWithDetails,
      total,
      instituteTotal,
      directTotal,
      page,
      limit,
      hasMore,
    });
  } catch (error) {
    console.error("getAdminStudents error:", error);
    return res.status(500).json({ message: "Could not fetch students list" });
  }
};

export const globalAdminSearch = async (req, res) => {
  try {
    const rawQuery = String(req.query.q || "").trim();
    if (rawQuery.length < 2) {
      return res.json({
        query: rawQuery,
        total: 0,
        results: {
          institutes: [],
          students: [],
          teachers: [],
          orders: [],
          transactions: [],
          passes: [],
          premium: [],
          products: [],
          testSeries: [],
        },
      });
    }

    const safeQ = rawQuery.replace(/[%(),]/g, " ").trim();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(safeQ);
    const maxPerGroup = Math.min(12, Math.max(3, parseInt(req.query.limit, 10) || 6));

    const [
      institutesRes,
      studentsRes,
      teachersRes,
      ordersRes,
      transactionsRes,
      passesRes,
      productsRes,
      testSeriesRes,
    ] = await Promise.allSettled([
      // 1. Institutes / Tuitions
      (() => {
        const clauses = [
          `name.ilike.%${safeQ}%`,
          `admin_email.ilike.%${safeQ}%`,
          `admin_phone.ilike.%${safeQ}%`,
          `city.ilike.%${safeQ}%`,
          `subscription_plan.ilike.%${safeQ}%`,
        ];
        if (isUuid) clauses.push(`id.eq.${safeQ}`);
        return supabase
          .from("institutes")
          .select("id, name, admin_email, admin_phone, city, status, subscription_plan, tuition_type")
          .or("is_demo_account.is.null,is_demo_account.eq.false")
          .or(clauses.join(","))
          .order("created_at", { ascending: false })
          .limit(maxPerGroup);
      })(),

      // 2. Students (Direct & Institute-linked)
      (() => {
        const clauses = [
          `name.ilike.%${safeQ}%`,
          `phone.ilike.%${safeQ}%`,
          `email.ilike.%${safeQ}%`,
          `enrollment_number.ilike.%${safeQ}%`,
          `goal.ilike.%${safeQ}%`,
          `target_goal.ilike.%${safeQ}%`,
          `plan_tier.ilike.%${safeQ}%`,
        ];
        if (isUuid) clauses.push(`id.eq.${safeQ}`);
        return supabase
          .from("students")
          .select("id, institute_id, name, phone, email, enrollment_number, goal, target_goal, plan_tier, last_active_at, is_banned")
          .or("is_demo_account.is.null,is_demo_account.eq.false")
          .or(clauses.join(","))
          .order("last_active_at", { ascending: false, nullsFirst: false })
          .limit(maxPerGroup);
      })(),

      // 3. Teachers / Staff
      (() => {
        const clauses = [
          `name.ilike.%${safeQ}%`,
          `email.ilike.%${safeQ}%`,
          `phone.ilike.%${safeQ}%`,
        ];
        if (isUuid) clauses.push(`id.eq.${safeQ}`);
        return supabase
          .from("users")
          .select("id, name, email, phone, role, institute_id, last_active_at")
          .not("role", "in", "(super_admin,tech_admin)")
          .or(clauses.join(","))
          .order("created_at", { ascending: false })
          .limit(maxPerGroup);
      })(),

      // 4. Store Orders (by Order ID, Cashfree Order ID, Payment ID, student name/phone/email)
      (() => {
        const clauses = [
          `order_number.ilike.%${safeQ}%`,
          `cf_order_id.ilike.%${safeQ}%`,
          `payment_id.ilike.%${safeQ}%`,
          `student_name.ilike.%${safeQ}%`,
          `student_phone.ilike.%${safeQ}%`,
          `student_email.ilike.%${safeQ}%`,
          `status.ilike.%${safeQ}%`,
        ];
        if (isUuid) clauses.push(`id.eq.${safeQ}`);
        return supabase
          .from("orders")
          .select("id, order_number, cf_order_id, payment_id, student_name, student_phone, total_amount, status, payment_status, created_at")
          .or(clauses.join(","))
          .order("created_at", { ascending: false })
          .limit(maxPerGroup);
      })(),

      // 5. Cashfree Institute / Wallet Transactions
      (() => {
        const clauses = [
          `cf_order_id.ilike.%${safeQ}%`,
          `institute_name.ilike.%${safeQ}%`,
          `plan.ilike.%${safeQ}%`,
          `type.ilike.%${safeQ}%`,
          `status.ilike.%${safeQ}%`,
          `subscription_id.ilike.%${safeQ}%`,
        ];
        if (isUuid) clauses.push(`id.eq.${safeQ}`);
        return supabase
          .from("cashfree_payments")
          .select("id, cf_order_id, institute_id, institute_name, plan, amount, type, status, created_at")
          .or(clauses.join(","))
          .order("created_at", { ascending: false })
          .limit(maxPerGroup);
      })(),

      // 6. ClassTech Passes
      (() => {
        const clauses = [
          `pass_title.ilike.%${safeQ}%`,
          `order_id.ilike.%${safeQ}%`,
          `cf_order_id.ilike.%${safeQ}%`,
          `payment_id.ilike.%${safeQ}%`,
          `status.ilike.%${safeQ}%`,
        ];
        if (isUuid) clauses.push(`id.eq.${safeQ}`, `student_id.eq.${safeQ}`);
        return supabase
          .from("student_classtech_passes")
          .select("id, student_id, pass_title, price, order_id, cf_order_id, payment_id, status, valid_from, valid_until, created_at")
          .or(clauses.join(","))
          .order("created_at", { ascending: false })
          .limit(maxPerGroup);
      })(),

      // 7. Store Products
      (() => {
        const clauses = [
          `title.ilike.%${safeQ}%`,
          `subject.ilike.%${safeQ}%`,
          `topic.ilike.%${safeQ}%`,
          `category.ilike.%${safeQ}%`,
          `product_type.ilike.%${safeQ}%`,
        ];
        if (isUuid) clauses.push(`id.eq.${safeQ}`);
        return supabase
          .from("products")
          .select("id, title, subject, topic, category, product_type, price, mrp, is_active")
          .or(clauses.join(","))
          .order("created_at", { ascending: false })
          .limit(maxPerGroup);
      })(),

      // 8. Test Series
      (() => {
        const clauses = [
          `title.ilike.%${safeQ}%`,
          `subject.ilike.%${safeQ}%`,
          `topic.ilike.%${safeQ}%`,
          `category.ilike.%${safeQ}%`,
          `difficulty.ilike.%${safeQ}%`,
        ];
        if (isUuid) clauses.push(`id.eq.${safeQ}`);
        return supabase
          .from("test_series")
          .select("id, title, subject, topic, category, difficulty, is_published, created_at")
          .or(clauses.join(","))
          .order("created_at", { ascending: false })
          .limit(maxPerGroup);
      })(),
    ]);

    const unwrap = (settled) =>
      settled.status === "fulfilled" && !settled.value?.error && Array.isArray(settled.value?.data)
        ? settled.value.data
        : [];

    const institutes = unwrap(institutesRes).map((i) => ({
      id: i.id,
      title: i.name || "Institute",
      subtitle: [i.city, i.admin_phone, i.admin_email].filter(Boolean).join(" • "),
      badge: i.subscription_plan || i.status || "active",
      status: i.status,
      raw: i,
    }));

    const studentRows = unwrap(studentsRes);
    const students = studentRows.map((s) => ({
      id: s.id,
      title: s.name || "Student",
      subtitle: [s.enrollment_number, s.phone, s.target_goal || s.goal].filter(Boolean).join(" • "),
      badge: s.institute_id ? "Institute" : "Direct",
      planTier: s.plan_tier || "free",
      isDirectStudent: !s.institute_id,
      raw: s,
    }));

    // Also find passes owned by matched students so searching a student's name/phone surfaces their Pass
    let passRows = unwrap(passesRes);
    if (studentRows.length > 0 && passRows.length < maxPerGroup) {
      try {
        const matchedStudentIds = studentRows.map((s) => String(s.id));
        const { data: extraPasses } = await supabase
          .from("student_classtech_passes")
          .select("id, student_id, pass_title, price, order_id, cf_order_id, payment_id, status, valid_from, valid_until, created_at")
          .in("student_id", matchedStudentIds)
          .limit(maxPerGroup);
        if (Array.isArray(extraPasses)) {
          const seenPassIds = new Set(passRows.map((p) => String(p.id)));
          for (const p of extraPasses) {
            if (!seenPassIds.has(String(p.id))) {
              passRows.push(p);
              seenPassIds.add(String(p.id));
            }
          }
        }
      } catch (_) {}
    }

    // Resolve student names for passes
    const passStudentIds = [...new Set(passRows.map((p) => p.student_id).filter(Boolean).map(String))];
    const passStudentMap = new Map();
    if (passStudentIds.length > 0) {
      try {
        const { data: pStudents } = await supabase
          .from("students")
          .select("id, name, phone")
          .in("id", passStudentIds);
        for (const ps of pStudents || []) {
          passStudentMap.set(String(ps.id), ps);
        }
      } catch (_) {}
    }

    const passes = passRows.slice(0, maxPerGroup).map((p) => {
      const owner = passStudentMap.get(String(p.student_id));
      return {
        id: p.id,
        title: p.pass_title || "ClassTech Pass",
        subtitle: [
          owner ? `${owner.name}${owner.phone ? ` (${owner.phone})` : ""}` : p.student_id,
          p.cf_order_id || p.order_id,
          p.price ? `₹${p.price}` : null,
        ]
          .filter(Boolean)
          .join(" • "),
        badge: p.status || "active",
        raw: p,
      };
    });

    // Premium students (either matched students with non-free plan_tier, or if searching "premium"/"pro"/"elite")
    const premiumStudentRows = studentRows.filter(
      (s) => s.plan_tier && String(s.plan_tier).toLowerCase() !== "free"
    );
    const premium = premiumStudentRows.slice(0, maxPerGroup).map((s) => ({
      id: s.id,
      title: `${s.name || "Student"} (${String(s.plan_tier).toUpperCase()})`,
      subtitle: [s.phone, s.email, s.target_goal || s.goal].filter(Boolean).join(" • "),
      badge: String(s.plan_tier || "premium").toUpperCase(),
      raw: s,
    }));

    const teachers = unwrap(teachersRes).map((t) => ({
      id: t.id,
      title: t.name || "Teacher",
      subtitle: [t.email, t.phone].filter(Boolean).join(" • "),
      badge: t.role || "teacher",
      raw: t,
    }));

    const orders = unwrap(ordersRes).map((o) => ({
      id: o.id,
      title: o.order_number || o.cf_order_id || `Order #${String(o.id).slice(0, 8)}`,
      subtitle: [
        o.student_name,
        o.student_phone,
        o.total_amount !== undefined ? `₹${o.total_amount}` : null,
      ]
        .filter(Boolean)
        .join(" • "),
      badge: o.payment_status || o.status || "order",
      raw: o,
    }));

    const transactions = unwrap(transactionsRes).map((tx) => ({
      id: tx.id,
      title: tx.cf_order_id || tx.institute_name || "Transaction",
      subtitle: [
        tx.institute_name,
        tx.plan || tx.type,
        tx.amount !== undefined ? `₹${tx.amount}` : null,
      ]
        .filter(Boolean)
        .join(" • "),
      badge: tx.status || "pending",
      raw: tx,
    }));

    const products = unwrap(productsRes).map((p) => ({
      id: p.id,
      title: p.title || "Product",
      subtitle: [p.category, p.subject, p.topic, p.price !== undefined ? `₹${p.price}` : null]
        .filter(Boolean)
        .join(" • "),
      badge: p.product_type || "product",
      raw: p,
    }));

    const testSeries = unwrap(testSeriesRes).map((ts) => ({
      id: ts.id,
      title: ts.title || "Test Series",
      subtitle: [ts.category, ts.subject, ts.topic].filter(Boolean).join(" • "),
      badge: ts.difficulty || (ts.is_published ? "published" : "draft"),
      raw: ts,
    }));

    const total =
      institutes.length +
      students.length +
      teachers.length +
      orders.length +
      transactions.length +
      passes.length +
      premium.length +
      products.length +
      testSeries.length;

    return res.json({
      query: rawQuery,
      total,
      results: {
        institutes,
        students,
        teachers,
        orders,
        transactions,
        passes,
        premium,
        products,
        testSeries,
      },
    });
  } catch (error) {
    console.error("globalAdminSearch error:", error);
    return res.status(500).json({ message: "Global search failed" });
  }
};

const resolveTimeframeStart = (timeframe = "today") => {
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const tf = String(timeframe || "today").toLowerCase();
  if (tf === "today") return start;
  if (tf === "week" || tf === "7d") {
    start.setDate(start.getDate() - 6);
    return start;
  }
  if (tf === "month" || tf === "30d") {
    start.setDate(start.getDate() - 29);
    return start;
  }
  if (tf === "quarter" || tf === "90d") {
    start.setDate(start.getDate() - 89);
    return start;
  }
  if (tf === "6months" || tf === "6m") {
    start.setMonth(start.getMonth() - 5);
    start.setDate(1);
    return start;
  }
  if (tf === "yearly" || tf === "year" || tf === "1y") {
    start.setMonth(start.getMonth() - 11);
    start.setDate(1);
    return start;
  }
  return start;
};

const buildChartBuckets = (chartTimeframe = "7d") => {
  const tf = String(chartTimeframe || "7d").toLowerCase();
  const now = new Date();
  const buckets = [];
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  if (tf === "today") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    for (let h = 0; h < 24; h += 3) {
      const bStart = new Date(start);
      bStart.setHours(h, 0, 0, 0);
      const bEnd = new Date(start);
      bEnd.setHours(h + 3, 0, 0, 0);
      buckets.push({
        key: `h-${h}`,
        label: `${String(h).padStart(2, "0")}:00`,
        startMs: bStart.getTime(),
        endMs: bEnd.getTime(),
        students: 0,
        directStudents: 0,
        revenue: 0,
        purchases: 0,
      });
    }
    return { start: buckets[0].startMs, buckets };
  }

  if (tf === "7d" || tf === "week" || tf === "30d" || tf === "month") {
    const days = tf === "30d" || tf === "month" ? 30 : 7;
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - i);
      const next = new Date(d);
      next.setDate(next.getDate() + 1);
      const label =
        days === 7
          ? i === 0
            ? "Today"
            : `${dayNames[d.getDay()]} ${d.getDate()}`
          : `${d.getDate()} ${monthNames[d.getMonth()]}`;
      buckets.push({
        key: d.toISOString().slice(0, 10),
        label,
        startMs: d.getTime(),
        endMs: next.getTime(),
        students: 0,
        directStudents: 0,
        revenue: 0,
        purchases: 0,
      });
    }
    return { start: buckets[0].startMs, buckets };
  }

  if (tf === "90d" || tf === "quarter") {
    const weeks = 13;
    for (let i = weeks - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - i * 7 - 6);
      const next = new Date(d);
      next.setDate(next.getDate() + 7);
      buckets.push({
        key: `w-${i}`,
        label: `${d.getDate()} ${monthNames[d.getMonth()]}`,
        startMs: d.getTime(),
        endMs: next.getTime(),
        students: 0,
        directStudents: 0,
        revenue: 0,
        purchases: 0,
      });
    }
    return { start: buckets[0].startMs, buckets };
  }

  // 6m or 1y -> monthly buckets
  const months = tf === "1y" || tf === "yearly" || tf === "year" ? 12 : 6;
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1, 0, 0, 0, 0);
    const next = new Date(now.getFullYear(), now.getMonth() - i + 1, 1, 0, 0, 0, 0);
    buckets.push({
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
      label: `${monthNames[d.getMonth()]} ${String(d.getFullYear()).slice(-2)}`,
      startMs: d.getTime(),
      endMs: next.getTime(),
      students: 0,
      directStudents: 0,
      revenue: 0,
      purchases: 0,
    });
  }
  return { start: buckets[0].startMs, buckets };
};

export const getStudentHomepageAnalytics = async (req, res) => {
  try {
    const timeframe = String(req.query.timeframe || "today").toLowerCase();
    const chartTimeframe = String(req.query.chartTimeframe || "7d").toLowerCase();

    const kpiStart = resolveTimeframeStart(timeframe);
    const kpiStartIso = kpiStart.toISOString();

    const { start: chartStartMs, buckets } = buildChartBuckets(chartTimeframe);
    const chartStartIso = new Date(chartStartMs).toISOString();

    const isPaidOrder = (o) => {
      const ps = String(o.payment_status || "").toLowerCase();
      const st = String(o.status || "").toLowerCase();
      return (
        ps === "paid" ||
        ps === "success" ||
        ps === "completed" ||
        st === "paid" ||
        st === "completed" ||
        st === "confirmed" ||
        st === "delivered"
      );
    };

    const isSubOrder = (o) => {
      const itemsStr = JSON.stringify(o.items || "").toLowerCase();
      const orderNum = String(o.order_number || o.cf_order_id || "").toLowerCase();
      return (
        itemsStr.includes("premium") ||
        itemsStr.includes("pass") ||
        itemsStr.includes("subscription") ||
        orderNum.includes("pass") ||
        orderNum.includes("prem")
      );
    };

    const [
      kpiStudentsRes,
      kpiOrdersRes,
      kpiPassesRes,
      kpiAttemptsRes,
      chartStudentsRes,
      chartOrdersRes,
      chartPassesRes,
      allStudentsSnapshotRes,
      activePassesCountRes,
    ] = await Promise.allSettled([
      // 1. KPI: New students in timeframe
      supabase
        .from("students")
        .select("id, institute_id, plan_tier, created_at")
        .or("is_demo_account.is.null,is_demo_account.eq.false")
        .gte("created_at", kpiStartIso),

      // 2. KPI: Store / student orders in timeframe
      supabase
        .from("orders")
        .select("id, total_amount, status, payment_status, items, order_number, cf_order_id, created_at")
        .gte("created_at", kpiStartIso),

      // 3. KPI: ClassTech Passes purchased in timeframe
      supabase
        .from("student_classtech_passes")
        .select("id, price, status, order_id, cf_order_id, created_at")
        .gte("created_at", kpiStartIso),

      // 4. KPI: Test series attempts in timeframe
      supabase
        .from("test_series_attempts")
        .select("id", { count: "exact", head: true })
        .gte("created_at", kpiStartIso),

      // 5. Chart: New students in chartTimeframe
      supabase
        .from("students")
        .select("id, institute_id, created_at")
        .or("is_demo_account.is.null,is_demo_account.eq.false")
        .gte("created_at", chartStartIso),

      // 6. Chart: Orders in chartTimeframe
      supabase
        .from("orders")
        .select("id, total_amount, status, payment_status, created_at")
        .gte("created_at", chartStartIso),

      // 7. Chart: Passes in chartTimeframe
      supabase
        .from("student_classtech_passes")
        .select("id, price, status, order_id, cf_order_id, created_at")
        .gte("created_at", chartStartIso),

      // 8. Student distribution snapshot (goal, plan_tier, direct vs institute)
      supabase
        .from("students")
        .select("id, institute_id, goal, target_goal, plan_tier")
        .or("is_demo_account.is.null,is_demo_account.eq.false")
        .limit(5000),

      // 9. Active ClassTech passes count
      supabase
        .from("student_classtech_passes")
        .select("id", { count: "exact", head: true })
        .eq("status", "active"),
    ]);

    const unwrap = (r) =>
      r.status === "fulfilled" && !r.value?.error && Array.isArray(r.value?.data) ? r.value.data : [];

    // KPI aggregations
    const kpiStudents = unwrap(kpiStudentsRes);
    const newStudentsCount = kpiStudents.length;
    const newDirectStudentsCount = kpiStudents.filter((s) => !s.institute_id).length;
    const newInstituteStudentsCount = newStudentsCount - newDirectStudentsCount;

    const kpiOrdersAll = unwrap(kpiOrdersRes);
    const kpiPaidOrders = kpiOrdersAll.filter(isPaidOrder);
    const paidOrderIds = new Set(
      kpiPaidOrders
        .flatMap((o) => [o.id, o.cf_order_id, o.order_number])
        .filter(Boolean)
        .map(String)
    );

    const kpiPasses = unwrap(kpiPassesRes).filter(
      (p) => String(p.status || "").toLowerCase() !== "cancelled"
    );

    // Avoid double-counting passes that already appear in `orders`
    const standalonePasses = kpiPasses.filter((p) => {
      const oid = p.order_id ? String(p.order_id) : "";
      const cfid = p.cf_order_id ? String(p.cf_order_id) : "";
      return !(oid && paidOrderIds.has(oid)) && !(cfid && paidOrderIds.has(cfid));
    });

    const ordersRevenue = kpiPaidOrders.reduce((sum, o) => sum + Number(o.total_amount || 0), 0);
    const standalonePassRevenue = standalonePasses.reduce((sum, p) => sum + Number(p.price || 0), 0);
    const totalRevenue = Math.round(ordersRevenue + standalonePassRevenue);
    const totalTransactions = kpiPaidOrders.length + standalonePasses.length;

    const subOrdersCount = kpiPaidOrders.filter(isSubOrder).length;
    const subscriptionsPurchased = Math.max(kpiPasses.length, subOrdersCount) + (subOrdersCount > 0 && standalonePasses.length > 0 ? standalonePasses.length : 0);
    const storeProductOrders = Math.max(0, kpiPaidOrders.length - subOrdersCount);
    const testAttemptsCount =
      kpiAttemptsRes.status === "fulfilled" && !kpiAttemptsRes.value?.error
        ? Number(kpiAttemptsRes.value?.count || 0)
        : 0;

    // Chart bucketing
    const placeInBucket = (tsMs) => {
      for (let i = 0; i < buckets.length; i++) {
        if (tsMs >= buckets[i].startMs && tsMs < buckets[i].endMs) {
          return buckets[i];
        }
      }
      return null;
    };

    for (const s of unwrap(chartStudentsRes)) {
      const ts = new Date(s.created_at).getTime();
      const b = placeInBucket(ts);
      if (b) {
        b.students += 1;
        if (!s.institute_id) b.directStudents += 1;
      }
    }

    const chartPaidOrders = unwrap(chartOrdersRes).filter(isPaidOrder);
    const chartOrderIds = new Set(
      chartPaidOrders.flatMap((o) => [o.id, o.cf_order_id]).filter(Boolean).map(String)
    );
    for (const o of chartPaidOrders) {
      const ts = new Date(o.created_at).getTime();
      const b = placeInBucket(ts);
      if (b) {
        b.revenue += Number(o.total_amount || 0);
        b.purchases += 1;
      }
    }

    for (const p of unwrap(chartPassesRes)) {
      if (String(p.status || "").toLowerCase() === "cancelled") continue;
      const oid = p.order_id ? String(p.order_id) : "";
      const cfid = p.cf_order_id ? String(p.cf_order_id) : "";
      if ((oid && chartOrderIds.has(oid)) || (cfid && chartOrderIds.has(cfid))) continue;
      const ts = new Date(p.created_at).getTime();
      const b = placeInBucket(ts);
      if (b) {
        b.revenue += Number(p.price || 0);
        b.purchases += 1;
      }
    }

    // Student distribution (Goal, Plan Tier, Direct vs Institute)
    const snapshot = unwrap(allStudentsSnapshotRes);
    const goalCounts = new Map();
    let totalDirect = 0;
    let totalInstituteLinked = 0;
    let totalPremiumStudents = 0;
    let totalFreeStudents = 0;

    for (const s of snapshot) {
      if (s.institute_id) totalInstituteLinked += 1;
      else totalDirect += 1;

      const tier = String(s.plan_tier || "free").toLowerCase();
      if (tier && tier !== "free") totalPremiumStudents += 1;
      else totalFreeStudents += 1;

      const goalName = String(s.target_goal || s.goal || "Unassigned").trim() || "Unassigned";
      goalCounts.set(goalName, (goalCounts.get(goalName) || 0) + 1);
    }

    const goalDistribution = Array.from(goalCounts.entries())
      .map(([goal, count]) => ({
        goal,
        count,
        percent: snapshot.length ? Math.round((count / snapshot.length) * 100) : 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const activePassesCount =
      activePassesCountRes.status === "fulfilled" && !activePassesCountRes.value?.error
        ? Number(activePassesCountRes.value?.count || 0)
        : 0;

    return res.json({
      timeframe,
      chartTimeframe,
      kpis: {
        newStudents: newStudentsCount,
        newDirectStudents: newDirectStudentsCount,
        newInstituteStudents: newInstituteStudentsCount,
        revenue: totalRevenue,
        transactionsCount: totalTransactions,
        subscriptionsPurchased,
        passesSold: kpiPasses.length,
        storeOrders: storeProductOrders,
        testAttempts: testAttemptsCount,
      },
      series: buckets.map((b) => ({
        key: b.key,
        label: b.label,
        students: b.students,
        directStudents: b.directStudents,
        revenue: Math.round(b.revenue),
        purchases: b.purchases,
      })),
      breakdown: {
        totalStudents: snapshot.length,
        totalDirect,
        totalInstituteLinked,
        totalPremiumStudents,
        totalFreeStudents,
        activePassesCount,
        goalDistribution,
      },
    });
  } catch (error) {
    console.error("getStudentHomepageAnalytics error:", error);
    return res.status(500).json({ message: "Could not load student homepage analytics" });
  }
};

const mapBillRow = (r) => ({
  id: r.id,
  invoiceNumber: r.invoice_number,
  instituteId: r.institute_id || null,
  clientName: r.client_name || "",
  clientEmail: r.client_email || "",
  clientPhone: r.client_phone || "",
  clientAddress: r.client_address || "",
  clientGstin: r.client_gstin || "",
  issueDate: r.issue_date || "",
  status: r.status || "unpaid",
  gstRate: Number(r.gst_rate ?? 18),
  notes: r.notes || "",
  items: Array.isArray(r.items) ? r.items : [],
  subtotal: Number(r.subtotal ?? 0),
  taxAmount: Number(r.tax_amount ?? 0),
  totalAmount: Number(r.total_amount ?? 0),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const getAdminBills = async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("admin_bills")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) throw error;
    return res.json({ bills: (data || []).map(mapBillRow) });
  } catch (error) {
    console.error("getAdminBills error:", error);
    return res.status(500).json({ message: error?.message || "Could not load bills" });
  }
};

export const createAdminBill = async (req, res) => {
  try {
    const body = req.body || {};
    const items = Array.isArray(body.items) ? body.items : [];
    const subtotal = items.reduce(
      (sum, it) => sum + Number(it.quantity || 0) * Number(it.rate || 0),
      0
    );
    const gstRate = Number(body.gstRate ?? 18);
    const taxAmount = Math.round((subtotal * gstRate) / 100);
    const totalAmount = Math.round(subtotal + taxAmount);

    const payload = {
      invoice_number: String(body.invoiceNumber || `INV-${Date.now()}`).trim(),
      institute_id: body.instituteId || null,
      client_name: String(body.clientName || "").trim(),
      client_email: String(body.clientEmail || "").trim(),
      client_phone: String(body.clientPhone || "").trim(),
      client_address: String(body.clientAddress || "").trim(),
      client_gstin: String(body.clientGstin || "").trim(),
      issue_date: body.issueDate || new Date().toISOString().split("T")[0],
      status: body.status || "unpaid",
      gst_rate: gstRate,
      notes: String(body.notes || "").trim(),
      items,
      subtotal,
      tax_amount: taxAmount,
      total_amount: totalAmount,
      created_by: req.user?.email || "super_admin",
    };

    const { data, error } = await supabase
      .from("admin_bills")
      .insert([payload])
      .select("*")
      .single();
    if (error) throw error;
    return res.status(201).json({ bill: mapBillRow(data) });
  } catch (error) {
    console.error("createAdminBill error:", error);
    return res.status(500).json({ message: error?.message || "Could not save bill" });
  }
};

export const updateAdminBill = async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const updateData = { updated_at: new Date().toISOString() };

    if (body.invoiceNumber !== undefined) updateData.invoice_number = String(body.invoiceNumber).trim();
    if (body.instituteId !== undefined) updateData.institute_id = body.instituteId || null;
    if (body.clientName !== undefined) updateData.client_name = String(body.clientName).trim();
    if (body.clientEmail !== undefined) updateData.client_email = String(body.clientEmail).trim();
    if (body.clientPhone !== undefined) updateData.client_phone = String(body.clientPhone).trim();
    if (body.clientAddress !== undefined) updateData.client_address = String(body.clientAddress).trim();
    if (body.clientGstin !== undefined) updateData.client_gstin = String(body.clientGstin).trim();
    if (body.issueDate !== undefined) updateData.issue_date = body.issueDate;
    if (body.status !== undefined) updateData.status = body.status;
    if (body.gstRate !== undefined) updateData.gst_rate = Number(body.gstRate);
    if (body.notes !== undefined) updateData.notes = String(body.notes).trim();
    if (Array.isArray(body.items)) {
      const subtotal = body.items.reduce(
        (sum, it) => sum + Number(it.quantity || 0) * Number(it.rate || 0),
        0
      );
      const gstRate = Number(body.gstRate ?? 18);
      updateData.items = body.items;
      updateData.subtotal = subtotal;
      updateData.tax_amount = Math.round((subtotal * gstRate) / 100);
      updateData.total_amount = Math.round(subtotal + updateData.tax_amount);
    }

    const { data, error } = await supabase
      .from("admin_bills")
      .update(updateData)
      .eq("id", id)
      .select("*")
      .single();
    if (error) throw error;
    return res.json({ bill: mapBillRow(data) });
  } catch (error) {
    console.error("updateAdminBill error:", error);
    return res.status(500).json({ message: error?.message || "Could not update bill" });
  }
};

export const deleteAdminBill = async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabase.from("admin_bills").delete().eq("id", id);
    if (error) throw error;
    return res.json({ success: true, id });
  } catch (error) {
    console.error("deleteAdminBill error:", error);
    return res.status(500).json({ message: error?.message || "Could not delete bill" });
  }
};

export const updateAdminTeacher = async (req, res) => {
  try {
    const { name, email, password } = req.body;
    const teacher = await User.findOne({ _id: req.params.id, role: { $in: ["teacher", "receptionist"] } });
    if (!teacher) {
      return res.status(404).json({ message: "Teacher not found" });
    }

    if (email) {
      const normalizedEmail = email.toLowerCase();
      const existingUser = await User.findOne({ email: normalizedEmail, _id: { $ne: teacher._id } });
      if (existingUser) {
        return res.status(400).json({ message: "Email already in use" });
      }
      teacher.email = normalizedEmail;
    }

    if (name !== undefined) teacher.name = name;
    if (password) {
      teacher.password = await bcrypt.hash(password, 10);
    }

    await teacher.save();
    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("student:sync:*");
    return res.json({ message: "Teacher updated successfully", teacher: { _id: teacher._id, name: teacher.name, email: teacher.email } });
  } catch (error) {
    return res.status(500).json({ message: "Could not update teacher" });
  }
};

export const deleteAdminTeacher = async (req, res) => {
  try {
    const teacher = await User.findOneAndDelete({ _id: req.params.id, role: { $in: ["teacher", "receptionist"] } });
    if (!teacher) {
      return res.status(404).json({ message: "Teacher not found" });
    }

    await Batch.updateMany({ teacher: teacher._id }, { $set: { teacher: null } });

    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("student:sync:*");

    return res.json({ message: "Teacher deleted successfully" });
  } catch (error) {
    return res.status(500).json({ message: "Could not delete teacher" });
  }
};

export const updateAdminStudent = async (req, res) => {
  try {
    const { name, email, phone, parentName, parentPhone, address, pendingAmount, totalFees, paidAmount, dueDate, feePlanType, dashboardType, dashboard_type } = req.body;
    let student = null;
    if (mongoose.Types.ObjectId.isValid(req.params.id)) {
      student = await Student.findById(req.params.id);
    }
    if (!student) {
      student = await Student.findOne({ _id: req.params.id });
    }
    if (!student) {
      student = await Student.findById(req.params.id);
    }
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    if (name !== undefined) student.name = name;
    if (email !== undefined) student.email = email ? email.toLowerCase().trim() : "";
    if (phone !== undefined) student.phone = phone;
    if (parentName !== undefined) student.parentName = parentName;
    if (parentPhone !== undefined) student.parentPhone = parentPhone;
    if (address !== undefined) student.address = address;
    if (pendingAmount !== undefined) student.pendingAmount = Number(pendingAmount) || 0;
    if (totalFees !== undefined) student.totalFees = Number(totalFees) || 0;
    if (paidAmount !== undefined) student.paidAmount = Number(paidAmount) || 0;
    if (dueDate !== undefined) {
      student.dueDate = (dueDate && String(dueDate).trim()) ? new Date(dueDate) : null;
      student.due_date = (dueDate && String(dueDate).trim()) ? new Date(dueDate) : null;
    }
    if (feePlanType !== undefined) student.feePlanType = feePlanType;

    const chosenDashType = (dashboard_type || dashboardType);
    if (chosenDashType && ["new", "old"].includes(chosenDashType)) {
      student.dashboardType = chosenDashType;
      student.dashboard_type = chosenDashType;
    }

    await student.save();

    if (student.enrollmentNumber) {
      const siblingUpdate = {
        name: student.name,
        email: student.email,
        phone: student.phone,
        parentName: student.parentName,
        parentPhone: student.parentPhone,
        address: student.address,
      };
      if (chosenDashType && ["new", "old"].includes(chosenDashType)) {
        siblingUpdate.dashboardType = chosenDashType;
        siblingUpdate.dashboard_type = chosenDashType;
      }
      await Student.updateMany(
        { enrollmentNumber: student.enrollmentNumber, _id: { $ne: student._id } },
        {
          $set: siblingUpdate
        }
      ).catch((err) => console.warn("[updateAdminStudent] sibling update warning:", err.message));
    }

    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("student:sync:*");

    return res.json({ message: "Student updated successfully", student });
  } catch (error) {
    console.error("updateAdminStudent error:", error);
    return res.status(500).json({ message: "Could not update student: " + (error.message || error) });
  }
};

export const deleteAdminStudent = async (req, res) => {
  try {
    const studentId = req.params.id;
    const student = await Student.findById(studentId);

    await cascadeDeleteStudent({
      studentId: student?._id || student?.id || studentId,
      studentDoc: student,
      retainTaxLedger: true,
      actorId: req.user?._id || "super_admin",
      actorRole: req.user?.role || "super_admin",
      reason: "super_admin_deleted_student",
    });

    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("student:sync:*");

    return res.json({ message: "Student deleted successfully" });
  } catch (error) {
    console.error("deleteAdminStudent error:", error);
    return res.status(500).json({ message: error.message || "Could not delete student" });
  }
};

export const convertStudentToInstitute = async (req, res) => {
  try {
    const studentId = req.params.id;
    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({ message: "Student account not found" });
    }

    const {
      instituteName,
      ownerName,
      adminEmail,
      adminPhone,
      adminPassword,
      subscriptionPlan = "trial",
      subscriptionAmount = 0,
      trialDays = 14,
      tuitionType = "solo",
      removeStudentRecord = true,
    } = req.body || {};

    const finalInstituteName = String(instituteName || `${student.name || "My"}'s Academy`).trim();
    const finalOwnerName = String(ownerName || student.name || "Institute Admin").trim();
    const normalizedEmail = String(adminEmail || student.email || "").toLowerCase().trim();
    const rawPhone = String(adminPhone || student.phone || "").trim();
    const cleanPhone = rawPhone.replace(/\D/g, "");
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;

    if (!finalInstituteName) {
      return res.status(400).json({ message: "Institute name is required" });
    }
    if (!normalizedEmail && !rawPhone) {
      return res.status(400).json({ message: "Either an email or phone number is required" });
    }

    // Check for an existing User record linked to this student / email / phone
    const userOrClauses = [];
    if (student.user) userOrClauses.push({ _id: student.user });
    if (normalizedEmail) userOrClauses.push({ email: normalizedEmail });
    if (rawPhone) userOrClauses.push({ phone: rawPhone });
    if (cleanPhone && cleanPhone !== rawPhone) userOrClauses.push({ phone: cleanPhone });
    if (last10 && last10.length === 10) {
      userOrClauses.push({ phone: last10 }, { phone: `+91${last10}` }, { phone: `91${last10}` });
    }

    let existingUser = userOrClauses.length > 0 ? await User.findOne({ $or: userOrClauses }) : null;
    if (existingUser && existingUser.role === "institute_admin" && existingUser.institute) {
      const existingInst = await Institute.findById(existingUser.institute);
      if (existingInst) {
        return res.status(400).json({
          message: `This account is already an institute admin for "${existingInst.name}"`,
        });
      }
    }

    const startDate = new Date();
    const endDate =
      resolveSubscriptionEnd({
        subscriptionPlan,
        subscriptionStart: startDate,
        trialDays: Number(trialDays || 14),
      }) || new Date(startDate.getTime() + Number(trialDays || 14) * 24 * 60 * 60 * 1000);

    const institute = await Institute.create({
      name: finalInstituteName,
      ownerName: finalOwnerName,
      adminEmail: normalizedEmail,
      adminPhone: rawPhone,
      subscriptionPlan,
      subscriptionAmount: Number(subscriptionAmount || 0),
      trialDays: Number(trialDays || 14),
      subscriptionStart: startDate,
      subscriptionEnd: endDate,
      status: "active",
      tuitionType: tuitionType || "solo",
      studentPortalEnabled: true,
      quizFeatureEnabled: true,
      recordedLecturesFeatureEnabled: true,
      recorded_lectures_feature_enabled: true,
      releaseVideosFeatureEnabled: true,
      maxVideoStorageGb: 50,
      maxLeadFileSizeMb: 10,
      studentDashboardType: "new",
      student_dashboard_type: "new",
      themeColor: "#4C3FBE",
      theme_color: "#4C3FBE",
      allowedFeatures: ["attendance", "notes", "marks", "tests", "whatsapp", "finances", "upi"],
      perMessageCharge: 0.25,
      registrationSource: "converted_from_student",
      subscriptionHistory: [
        {
          plan: subscriptionPlan,
          amount: Number(subscriptionAmount || 0),
          startDate,
          endDate,
          trialDays: Number(trialDays || 14),
          note: `Converted from student account (${student.name || student._id})`,
        },
      ],
    });

    const passwordPlain = String(adminPassword || "").trim() || `ClassTech@${last10.slice(-4) || "2026"}`;
    const hashedPassword = await bcrypt.hash(passwordPlain, 10);

    let user;
    if (existingUser) {
      existingUser.name = finalOwnerName;
      if (normalizedEmail) existingUser.email = normalizedEmail;
      if (rawPhone) existingUser.phone = rawPhone;
      existingUser.role = "institute_admin";
      existingUser.institute = institute._id;
      if (adminPassword && String(adminPassword).trim().length >= 6) {
        existingUser.password = hashedPassword;
      }
      await existingUser.save();
      user = existingUser;
    } else {
      user = await User.create({
        name: finalOwnerName,
        email: normalizedEmail || `${cleanPhone || Date.now()}@classtech.local`,
        phone: rawPhone,
        password: hashedPassword,
        role: "institute_admin",
        institute: institute._id,
      });
    }

    institute.adminUser = user._id;
    await institute.save();
    updateInstitutePerMessageChargeMetadata(institute._id, institute.perMessageCharge || 0.25);

    if (removeStudentRecord !== false) {
      await Student.findByIdAndDelete(student._id || student.id);
    }

    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("student:sync:*");

    return res.status(201).json({
      message: `Converted "${student.name || "Student"}" into institute "${institute.name}"`,
      institute,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
      },
      generatedPassword: adminPassword && String(adminPassword).trim() ? undefined : passwordPlain,
    });
  } catch (error) {
    console.error("convertStudentToInstitute error:", error);
    return res.status(500).json({ message: error.message || "Failed to convert student account" });
  }
};

import cloudinary from "../utils/cloudinary.js";
import { Readable } from "stream";

const uploadBufferToCloudinary = (buffer, options = {}) =>
  new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        resource_type: "image",
        folder: "classtech/logos",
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

export const uploadInstituteLogo = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: "No file uploaded" });
    }
    const result = await uploadBufferToCloudinary(req.file.buffer);
    return res.json({ logoUrl: result.secure_url });
  } catch (error) {
    console.error("uploadInstituteLogo error:", error);
    return res.status(500).json({ message: "Could not upload logo" });
  }
};

export const getDemoAccounts = async (req, res) => {
  try {
    const allInstitutes = await Institute.find().sort({ createdAt: -1 });
    const demoInstitutes = allInstitutes.filter(
      (inst) =>
        Boolean(inst.isDemoAccount) === true ||
        Boolean(inst.adminEmail && inst.adminEmail.toLowerCase().includes("demo"))
    );
    
    const demoAccounts = await Promise.all(
      demoInstitutes.map(async (inst) => {
        const adminUser = inst.adminUser ? await User.findById(inst.adminUser).select("_id email name role") : null;
        const teachers = await User.find({ institute: inst._id, role: { $in: ["teacher", "receptionist"] } }).select("_id name email");
        const students = await Student.find({ user: inst.adminUser }).select("_id name phone email enrollmentNumber");
        return {
          institute: inst,
          adminUser,
          teachers,
          students,
        };
      })
    );

    return res.json(demoAccounts);
  } catch (error) {
    console.error("getDemoAccounts error:", error);
    return res.status(500).json({ message: "Could not fetch demo accounts." });
  }
};

export const createDemoAccount = async (req, res) => {
  try {
    const { name, ownerName, adminEmail, adminPhone, password } = req.body;

    if (!name || !ownerName || !adminEmail || !password) {
      return res.status(400).json({ message: "Institute name, owner name, admin email, and password are required." });
    }

    const existingUser = await User.findOne({ email: adminEmail.toLowerCase() });
    if (existingUser) {
      return res.status(400).json({ message: "A user with this email already exists." });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const startDate = new Date();
    const endDate = new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000); // 10 years demo duration

    const institute = await Institute.create({
      name,
      ownerName,
      adminEmail: adminEmail.toLowerCase(),
      adminPhone: adminPhone || "",
      subscriptionPlan: "yearly",
      subscriptionAmount: 0,
      subscriptionStart: startDate,
      subscriptionEnd: endDate,
      status: "active",
      tuitionType: "institution",
      isDemoAccount: true,
      allowedFeatures: ["attendance", "notes", "marks", "tests", "whatsapp", "notices", "quizzes"],
      subscriptionHistory: [
        {
          plan: "yearly",
          amount: 0,
          startDate,
          endDate,
          note: "Demo Account Lifetime Access",
        },
      ],
    });

    const adminUser = await User.create({
      email: adminEmail.toLowerCase(),
      password: hashedPassword,
      name: ownerName,
      role: "institute_admin",
      institute: institute._id,
      isDemoAccount: true,
    });

    institute.adminUser = adminUser._id;
    await institute.save();

    // Create default demo batch and sample demo students
    try {
      const demoBatch = await Batch.create({
        institute: institute._id,
        user: adminUser._id,
        name: "Demo Batch 10th",
        scheduleDays: ["Mon", "Wed", "Fri"],
        startTime: "16:00",
        endTime: "17:30",
      });

      const todayStr = new Date();
      const sampleStudents = [
        { name: "Rohan Sharma", phone: "8888888888", parentName: "Suresh Sharma", parentPhone: "8888888888", email: "rohan.demo@gmail.com", enrollmentNumber: "ENR9001", totalFees: 2000, feePlanType: "monthly" },
        { name: "Aarav Patel", phone: "9999999999", parentName: "Rajesh Patel", parentPhone: "9999999999", email: "aarav.demo@gmail.com", enrollmentNumber: "ENR9002", totalFees: 2000, feePlanType: "monthly" },
        { name: "Priya Singh", phone: "9999999999", parentName: "Vikram Singh", parentPhone: "9999999999", email: "priya.demo@gmail.com", enrollmentNumber: "ENR9003", totalFees: 2500, feePlanType: "monthly" },
        { name: "Ananya Verma", phone: "9999999999", parentName: "Amit Verma", parentPhone: "9999999999", email: "ananya.demo@gmail.com", enrollmentNumber: "ENR9004", totalFees: 2000, feePlanType: "monthly" },
        { name: "Kabir Gupta", phone: "9999999999", parentName: "Sanjay Gupta", parentPhone: "9999999999", email: "kabir.demo@gmail.com", enrollmentNumber: "ENR9005", totalFees: 3000, feePlanType: "full_course" },
      ];

      for (const s of sampleStudents) {
        await Student.create({
          user: adminUser._id,
          name: s.name,
          phone: s.phone,
          parentName: s.parentName,
          parentPhone: s.parentPhone,
          email: s.email,
          enrollmentNumber: s.enrollmentNumber,
          batch: demoBatch._id,
          joinedOn: todayStr,
          dueDate: todayStr,
          totalFees: s.totalFees,
          feePlanType: s.feePlanType,
          isDemoAccount: true,
        });
      }
    } catch (seedErr) {
      console.warn("Could not seed initial demo batch/students:", seedErr.message);
    }

    await clearCachePattern("admin:*");
    return res.status(201).json({ message: "Demo institute and credentials created successfully.", institute, adminUser });
  } catch (error) {
    console.error("createDemoAccount error:", error);
    return res.status(500).json({ message: "Could not create demo account." });
  }
};

export const updateDemoCredentials = async (req, res) => {
  try {
    const { id } = req.params;
    const { adminEmail, password, name, ownerName, adminPhone } = req.body;

    const institute = await Institute.findById(id);
    if (!institute) {
      return res.status(404).json({ message: "Institute not found." });
    }

    if (name) institute.name = name;
    if (ownerName) institute.ownerName = ownerName;
    if (adminPhone !== undefined) institute.adminPhone = adminPhone;

    if (adminEmail && adminEmail.toLowerCase() !== institute.adminEmail.toLowerCase()) {
      const existingUser = await User.findOne({ email: adminEmail.toLowerCase(), _id: { $ne: institute.adminUser } });
      if (existingUser) {
        return res.status(400).json({ message: "Another user already exists with this email." });
      }
      institute.adminEmail = adminEmail.toLowerCase();
    }

    await institute.save();

    if (institute.adminUser) {
      const user = await User.findById(institute.adminUser);
      if (user) {
        if (adminEmail) user.email = adminEmail.toLowerCase();
        if (password) user.password = await bcrypt.hash(password, 10);
        if (ownerName) user.name = ownerName;
        user.isDemoAccount = true;
        await user.save();
      }
    }

    await clearCachePattern("admin:*");
    return res.json({ message: "Demo account credentials updated successfully.", institute });
  } catch (error) {
    console.error("updateDemoCredentials error:", error);
    return res.status(500).json({ message: "Could not update demo credentials." });
  }
};

export const getInstituteFullAnalytics = async (req, res) => {
  try {
    const { id } = req.params;
    const instIdStr = String(id || "").trim();
    let institute = null;
    if (mongoose.Types.ObjectId.isValid(instIdStr)) {
      try {
        institute = await Institute.findById(instIdStr);
      } catch (_) {}
    }
    if (!institute && instIdStr) {
      try {
        institute = await Institute.findOne({
          $or: [{ _id: instIdStr }, { id: instIdStr }, { adminUser: instIdStr }]
        });
      } catch (_) {}
    }

    if (!institute) {
      return res.status(404).json({ message: "Tuition not found" });
    }

    const adminEmails = await getAdminEmails();
    const adminUser = institute.adminUser ? await User.findById(institute.adminUser).select("_id email name role lastActiveAt createdAt") : null;
    
    // Find all teachers under this institute
    const teachers = await User.find({ institute: institute._id, role: { $in: ["teacher", "receptionist"] } }).select("_id name email lastActiveAt createdAt");

    // Find all batches under this institute
    const batches = await Batch.find({ user: institute.adminUser }).select("_id name scheduleDays startTime endTime teacher");

    // Find all students under this institute
    const students = await Student.find({ user: institute.adminUser, email: { $nin: adminEmails } })
      .select("_id name phone parentName parentPhone email enrollmentNumber batch totalFees feePlanType paymentHistory attendanceRecords joinedOn lastActiveAt createdAt")
      .populate("batch", "name");

    // Compute financial totals
    let totalExpectedFees = 0;
    let totalCollectedFees = 0;
    let totalPendingFees = 0;

    const studentList = students.map((s) => {
      const sObj = s.toObject ? s.toObject() : s;
      const history = sObj.paymentHistory || [];
      const paid = history.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      const total = Number(sObj.totalFees || 0);
      const pending = calculatePendingAmount(s);

      totalExpectedFees += total;
      totalCollectedFees += paid;
      totalPendingFees += pending;

      return {
        ...sObj,
        batchName: sObj.batch?.name || "Unassigned",
        paidAmount: paid,
        pendingAmount: pending,
      };
    });

    // Compute Feature Usage
    let notesCount = 0;
    let latestNoteDate = null;
    try {
      const notes = await Note.find({ institute: institute._id }).sort({ createdAt: -1 });
      notesCount = notes.length;
      if (notes.length > 0) latestNoteDate = notes[0].createdAt;
    } catch (e) {}

    let noticesCount = 0;
    try {
      const notices = await Notice.find({ user: institute.adminUser });
      noticesCount = notices.length;
    } catch (e) {}

    let testsCount = 0;
    let totalTestMarksCount = 0;
    let averageScorePercent = 0;
    let latestTestDate = null;
    try {
      const tests = await TestResult.find({ institute: institute._id }).sort({ examDate: -1 });
      testsCount = tests.length;
      if (tests.length > 0) {
        latestTestDate = tests[0].examDate || tests[0].createdAt;
        let totalScoreSum = 0;
        let totalMaxSum = 0;
        for (const t of tests) {
          totalTestMarksCount++;
          if (t.totalMarks > 0) {
            totalScoreSum += t.score || 0;
            totalMaxSum += t.totalMarks || 100;
          }
        }
        if (totalMaxSum > 0) {
          averageScorePercent = Math.round((totalScoreSum / totalMaxSum) * 100);
        }
      }
    } catch (e) {}

    let quizzesCount = 0;
    let quizAttemptsCount = 0;
    try {
      const tests = await TestSeries.find({ instituteId: institute._id });
      quizzesCount = tests.length;
      const testIds = tests.map((q) => q._id);
      if (testIds.length > 0) {
        quizAttemptsCount = await TestSeriesAttempt.countDocuments({ testSeriesId: { $in: testIds } });
      }
    } catch (e) {}

    // Activity check
    const now = Date.now();
    const fiveMinsAgo = new Date(now - 5 * 60 * 1000);
    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const isAdminActiveNow = adminUser?.lastActiveAt && new Date(adminUser.lastActiveAt) >= fiveMinsAgo;
    const activeTeachersCount = teachers.filter((t) => t.lastActiveAt && new Date(t.lastActiveAt) >= fiveMinsAgo).length;
    const activeStudents7Days = students.filter((s) => s.lastActiveAt && new Date(s.lastActiveAt) >= sevenDaysAgo).length;

    let activityScore = "Moderate Activity";
    if (activeTeachersCount > 0 || notesCount > 5 || testsCount > 3 || activeStudents7Days > 5 || isAdminActiveNow) {
      activityScore = "High Activity";
    } else if (notesCount === 0 && testsCount === 0 && !isAdminActiveNow) {
      activityScore = "Low / Inactive";
    }

    // Fetch WhatsApp logs counts
    let whatsappAnalytics = {
      total: 0,
      daily: 0,
      weekly: 0,
      monthly: 0
    };
    try {
      const nowTime = new Date();
      const oneDayAgo = new Date(nowTime.getTime() - 24 * 60 * 60 * 1000);
      const sevenDaysAgo = new Date(nowTime.getTime() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(nowTime.getTime() - 30 * 24 * 60 * 60 * 1000);

      const total = await WhatsappLog.countDocuments({ institute: institute._id, status: "sent" });
      const daily = await WhatsappLog.countDocuments({ institute: institute._id, status: "sent", createdAt: { $gte: oneDayAgo } });
      const weekly = await WhatsappLog.countDocuments({ institute: institute._id, status: "sent", createdAt: { $gte: sevenDaysAgo } });
      const monthly = await WhatsappLog.countDocuments({ institute: institute._id, status: "sent", createdAt: { $gte: thirtyDaysAgo } });

      whatsappAnalytics = { total, daily, weekly, monthly };
    } catch (e) {
      console.error("Error computing whatsappAnalytics:", e);
    }

    const liveBal = await getInstituteWalletBalance(instIdStr, institute.walletBalance || 0);
    const liveRate = await getInstituteMessageCharge(instIdStr, institute.perMessageCharge ?? 0.25);
    const instObj = typeof institute.toObject === "function" ? institute.toObject() : { ...institute };
    instObj.walletBalance = liveBal;
    instObj.perMessageCharge = liveRate;

    return res.json({
      institute: instObj,
      adminUser,
      teachers,
      batches,
      studentCount: students.length,
      activeStudents7Days,
      activeTeachersCount,
      isAdminActiveNow,
      activityScore,
      financials: {
        totalExpectedFees,
        totalCollectedFees,
        totalPendingFees,
      },
      featureUsage: {
        batchesCount: batches.length,
        notesCount,
        latestNoteDate,
        noticesCount,
        testsCount,
        latestTestDate,
        totalTestMarksCount,
        averageScorePercent,
        quizzesCount,
        quizAttemptsCount,
      },
      students: studentList,
      whatsappAnalytics,
    });
  } catch (error) {
    console.error("getInstituteFullAnalytics error:", error);
    return res.status(500).json({ message: "Could not fetch full institute analytics." });
  }
};

export const getSystemLogs = async (req, res) => {
  try {
    let dbLogs = [];
    try {
      dbLogs = await SystemLog.find().sort({ createdAt: -1 }).limit(150);
    } catch (e) {
      console.error("getSystemLogs fetch error:", e);
    }

    const combinedMap = new Map();
    for (const log of dbLogs) {
      const id = String(log._id || log.id || "");
      if (id) {
        combinedMap.set(id, typeof log.toObject === "function" ? log.toObject() : log);
      }
    }
    for (const log of inMemoryLogs) {
      const id = String(log._id || log.id || "");
      if (id) {
        combinedMap.set(id, typeof log.toObject === "function" ? log.toObject() : log);
      }
    }

    const allLogs = Array.from(combinedMap.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    return res.json(allLogs);
  } catch (error) {
    console.error("getSystemLogs error:", error);
    return res.status(500).json({ message: "Could not fetch system logs." });
  }
};

export const clearSystemLogs = async (req, res) => {
  try {
    inMemoryLogs.length = 0;
    try {
      await SystemLog.deleteMany({});
    } catch (e) {
      console.error("clearSystemLogs DB error:", e);
    }

    return res.json({ message: "System error logs cleared successfully." });
  } catch (error) {
    return res.status(500).json({ message: "Could not clear logs." });
  }
};

export const markSystemLogAsRead = async (req, res) => {
  try {
    const { id } = req.params;

    // Update in-memory
    const memLog = inMemoryLogs.find(log => String(log._id || log.id) === String(id));
    if (memLog) {
      memLog.isRead = true;
    }

    // Update database
    try {
      await SystemLog.findByIdAndUpdate(id, { isRead: true });
    } catch (e) {
      console.error("markSystemLogAsRead DB error:", e);
    }

    return res.json({ message: "Log marked as read successfully." });
  } catch (error) {
    console.error("markSystemLogAsRead error:", error);
    return res.status(500).json({ message: "Could not mark log as read." });
  }
};

export const markAllSystemLogsAsRead = async (req, res) => {
  try {
    // Update in-memory
    inMemoryLogs.forEach(log => {
      log.isRead = true;
    });

    // Update database
    try {
      await SystemLog.updateMany({}, { isRead: true });
    } catch (e) {
      console.error("markAllSystemLogsAsRead DB error:", e);
    }

    return res.json({ message: "All logs marked as read successfully." });
  } catch (error) {
    console.error("markAllSystemLogsAsRead error:", error);
    return res.status(500).json({ message: "Could not mark all logs as read." });
  }
};

export const updateTuitionWebsite = async (req, res) => {
  try {
    const { id } = req.params;
    const { enabled, slug, headline, subheadline, aboutText, bannerUrl, contactAddress, contactPhone } = req.body;

    const institute = await Institute.findById(id);
    if (!institute) {
      return res.status(404).json({ message: "Tuition institute not found." });
    }

    let sanitizedSlug = (slug || institute.name)
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/-+/g, "-");

    const updatedConfig = {
      enabled: enabled !== false,
      slug: sanitizedSlug,
      headline: headline || `Welcome to ${institute.name}`,
      subheadline: subheadline || "",
      aboutText: aboutText || "",
      bannerUrl: bannerUrl || "",
      contactAddress: contactAddress || "",
      contactPhone: contactPhone || institute.adminPhone || "",
      lastDeployedAt: new Date(),
    };

    institute.websiteConfig = updatedConfig;
    await institute.save();

    return res.json({
      message: "Tuition landing page configuration updated successfully!",
      websiteConfig: updatedConfig,
      institute,
    });
  } catch (error) {
    console.error("updateTuitionWebsite error:", error);
    return res.status(500).json({ message: error.message || "Could not save tuition website configuration." });
  }
};

export const getWhatsAppCredentialsTemplate = async (req, res) => {
  try {
    const template = await getCredentialsTemplate();
    return res.json({
      template,
      defaultTemplate: DEFAULT_CREDENTIALS_TEMPLATE,
      availablePlaceholders: [
        "{student_name}",
        "{enrollment_number}",
        "{password}",
        "{login_url}",
        "{institute_name}",
        "{phone}"
      ]
    });
  } catch (error) {
    console.error("getWhatsAppCredentialsTemplate error:", error);
    return res.status(500).json({ message: "Could not fetch WhatsApp template" });
  }
};

export const updateWhatsAppCredentialsTemplate = async (req, res) => {
  try {
    const { template } = req.body;
    if (typeof template !== "string" || !template.trim()) {
      return res.status(400).json({ message: "Template text is required" });
    }

    let setting = await SystemSetting.findOne({ key: "whatsapp_credentials_template" });
    if (setting) {
      setting.value = template.trim();
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "whatsapp_credentials_template",
        value: template.trim(),
        description: "Super admin template for sending student login credentials via WhatsApp"
      });
    }

    return res.json({
      message: "WhatsApp credentials template updated successfully!",
      template: setting.value,
    });
  } catch (error) {
    console.error("updateWhatsAppCredentialsTemplate error:", error);
    return res.status(500).json({ message: "Could not update WhatsApp template" });
  }
};

export const getMetaWhatsAppSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "meta_whatsapp_settings" });
    let val = setting?.value;
    if (typeof val === "string") {
      try {
        val = JSON.parse(val);
      } catch (e) {
        val = {};
      }
    }
    const settings = val || {
      accessToken: "",
      phoneNumberId: "",
      businessAccountId: "",
      languageCode: "en",
    };
    if (settings.languageCode === undefined) {
      settings.languageCode = "en";
    }
    return res.json(settings);
  } catch (error) {
    console.error("getMetaWhatsAppSettings error:", error);
    return res.status(500).json({ message: "Could not fetch Meta WhatsApp settings" });
  }
};

export const updateMetaWhatsAppSettings = async (req, res) => {
  try {
    const { accessToken, phoneNumberId, businessAccountId, languageCode } = req.body;
    
    let setting = await SystemSetting.findOne({ key: "meta_whatsapp_settings" });
    const updatedValue = {
      accessToken: (accessToken || "").trim(),
      phoneNumberId: (phoneNumberId || "").trim(),
      businessAccountId: (businessAccountId || "").trim(),
      languageCode: (languageCode || "en").trim(),
    };

    if (setting) {
      setting.value = updatedValue;
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "meta_whatsapp_settings",
        value: updatedValue,
        description: "Meta Cloud API credentials for sending WhatsApp notifications centrally"
      });
    }

    return res.json({
      message: "Meta WhatsApp settings updated successfully!",
      settings: setting.value,
    });
  } catch (error) {
    console.error("updateMetaWhatsAppSettings error:", error);
    return res.status(500).json({ message: "Could not update Meta WhatsApp settings" });
  }
};

export const getTextBeeSettings = async (req, res) => {
  try {
    const config = await getTextBeeConfig();
    return res.json({
      success: true,
      settings: {
        operator: config.operator || "textbee",
        apiKey: config.apiKey || "",
        deviceId: config.deviceId || "",
        messageTemplate: config.messageTemplate || "Your ClassTech verification code is {otp}. Valid for 5 minutes.",
        baseUrl: config.baseUrl || "https://api.textbee.dev/api/v1",
        hanuApiKey: config.hanuApiKey || "",
        hanuTemplateId: config.hanuTemplateId || "default",
        apitxtAuthKey: config.apitxtAuthKey || "",
        apitxtChannel: config.apitxtChannel || "",
        fast2smsApiKey: config.fast2smsApiKey || "",
        fast2smsRoute: config.fast2smsRoute || "otp",
        fast2smsSenderId: config.fast2smsSenderId || "",
        fast2smsTemplateId: config.fast2smsTemplateId || "",
        msg91AuthKey: config.msg91AuthKey || "",
        msg91TemplateId: config.msg91TemplateId || "",
        msg91SenderId: config.msg91SenderId || "",
        twoFactorApiKey: config.twoFactorApiKey || "",
        twoFactorTemplateName: config.twoFactorTemplateName || "",
        gupshupUserId: config.gupshupUserId || "",
        gupshupPassword: config.gupshupPassword || "",
        gupshupMask: config.gupshupMask || "",
        gupshupDltTemplateId: config.gupshupDltTemplateId || "",
        gupshupPrincipalEntityId: config.gupshupPrincipalEntityId || "",
        textlocalApiKey: config.textlocalApiKey || "",
        textlocalSender: config.textlocalSender || "TXTLCL",
        appSignature: config.appSignature || "",
        enabled: config.enabled !== false,
        isConfigured: config.isConfigured,
        isTextBeeConfigured: config.isTextBeeConfigured,
        isHanuConfigured: config.isHanuConfigured,
        isApitxtConfigured: config.isApitxtConfigured,
        isFast2SmsConfigured: config.isFast2SmsConfigured,
        isMsg91Configured: config.isMsg91Configured,
        is2FactorConfigured: config.is2FactorConfigured,
        isGupshupConfigured: config.isGupshupConfigured,
        isTextlocalConfigured: config.isTextlocalConfigured,
      },
    });
  } catch (error) {
    console.error("getTextBeeSettings error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch SMS Gateway settings" });
  }
};

export const updateTextBeeSettings = async (req, res) => {
  try {
    const {
      operator,
      apiKey,
      deviceId,
      messageTemplate,
      baseUrl,
      hanuApiKey,
      hanuTemplateId,
      apitxtAuthKey,
      apitxtChannel,
      fast2smsApiKey,
      fast2smsRoute,
      fast2smsSenderId,
      fast2smsTemplateId,
      msg91AuthKey,
      msg91TemplateId,
      msg91SenderId,
      twoFactorApiKey,
      twoFactorTemplateName,
      gupshupUserId,
      gupshupPassword,
      gupshupMask,
      gupshupDltTemplateId,
      gupshupPrincipalEntityId,
      textlocalApiKey,
      textlocalSender,
      appSignature,
      enabled,
    } = req.body;

    let setting = await SystemSetting.findOne({ key: "textbee_sms_settings" });
    const prev = setting?.value && typeof setting.value === "object" ? setting.value : {};
    const normalizedOp = normalizeSmsOperator(operator || prev.operator || "textbee");

    const updatedValue = {
      operator: normalizedOp,
      apiKey: (apiKey !== undefined ? apiKey : prev.apiKey || "").trim(),
      deviceId: (deviceId !== undefined ? deviceId : prev.deviceId || "").trim(),
      messageTemplate: (
        messageTemplate !== undefined
          ? messageTemplate
          : prev.messageTemplate || "Your ClassTech verification code is {otp}. Valid for 5 minutes."
      ).trim(),
      baseUrl: (
        baseUrl !== undefined ? baseUrl : prev.baseUrl || "https://api.textbee.dev/api/v1"
      )
        .trim()
        .replace(/\/+$/, ""),
      hanuApiKey: (hanuApiKey !== undefined ? hanuApiKey : prev.hanuApiKey || "").trim(),
      hanuTemplateId: (
        hanuTemplateId !== undefined ? hanuTemplateId : prev.hanuTemplateId || "default"
      ).trim() || "default",
      apitxtAuthKey: (apitxtAuthKey !== undefined ? apitxtAuthKey : prev.apitxtAuthKey || "").trim(),
      apitxtChannel: (apitxtChannel !== undefined ? apitxtChannel : prev.apitxtChannel || "").trim().toLowerCase(),
      fast2smsApiKey: (fast2smsApiKey !== undefined ? fast2smsApiKey : prev.fast2smsApiKey || "").trim(),
      fast2smsRoute: (fast2smsRoute !== undefined ? fast2smsRoute : prev.fast2smsRoute || "otp").trim().toLowerCase() || "otp",
      fast2smsSenderId: (fast2smsSenderId !== undefined ? fast2smsSenderId : prev.fast2smsSenderId || "").trim(),
      fast2smsTemplateId: (fast2smsTemplateId !== undefined ? fast2smsTemplateId : prev.fast2smsTemplateId || "").trim(),
      msg91AuthKey: (msg91AuthKey !== undefined ? msg91AuthKey : prev.msg91AuthKey || "").trim(),
      msg91TemplateId: (msg91TemplateId !== undefined ? msg91TemplateId : prev.msg91TemplateId || "").trim(),
      msg91SenderId: (msg91SenderId !== undefined ? msg91SenderId : prev.msg91SenderId || "").trim(),
      twoFactorApiKey: (twoFactorApiKey !== undefined ? twoFactorApiKey : prev.twoFactorApiKey || "").trim(),
      twoFactorTemplateName: (twoFactorTemplateName !== undefined ? twoFactorTemplateName : prev.twoFactorTemplateName || "").trim(),
      gupshupUserId: (gupshupUserId !== undefined ? gupshupUserId : prev.gupshupUserId || "").trim(),
      gupshupPassword: (gupshupPassword !== undefined ? gupshupPassword : prev.gupshupPassword || "").trim(),
      gupshupMask: (gupshupMask !== undefined ? gupshupMask : prev.gupshupMask || "").trim(),
      gupshupDltTemplateId: (gupshupDltTemplateId !== undefined ? gupshupDltTemplateId : prev.gupshupDltTemplateId || "").trim(),
      gupshupPrincipalEntityId: (gupshupPrincipalEntityId !== undefined ? gupshupPrincipalEntityId : prev.gupshupPrincipalEntityId || "").trim(),
      textlocalApiKey: (textlocalApiKey !== undefined ? textlocalApiKey : prev.textlocalApiKey || "").trim(),
      textlocalSender: (textlocalSender !== undefined ? textlocalSender : prev.textlocalSender || "TXTLCL").trim() || "TXTLCL",
      appSignature: (appSignature !== undefined ? appSignature : prev.appSignature || "").trim(),
      enabled: enabled !== false,
    };

    if (setting) {
      setting.value = updatedValue;
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "textbee_sms_settings",
        value: updatedValue,
        description: "SMS OTP gateway operator (TextBee / Hanu OTP / APITxT / Fast2SMS / MSG91 / 2Factor / Gupshup / Textlocal) and credentials",
      });
    }

    const opLabel = SMS_OPERATOR_LABELS[normalizedOp] || normalizedOp;
    return res.json({
      success: true,
      message: `SMS Gateway settings saved! Active operator: ${opLabel}.`,
      settings: setting.value,
    });
  } catch (error) {
    console.error("updateTextBeeSettings error:", error);
    return res.status(500).json({ success: false, message: "Could not save SMS Gateway settings" });
  }
};

export const sendTextBeeTestSms = async (req, res) => {
  try {
    const {
      phone,
      message,
      apiKey,
      deviceId,
      operator,
      hanuApiKey,
      hanuTemplateId,
      apitxtAuthKey,
      apitxtChannel,
      fast2smsApiKey,
      fast2smsRoute,
      fast2smsSenderId,
      fast2smsTemplateId,
      msg91AuthKey,
      msg91TemplateId,
      msg91SenderId,
      twoFactorApiKey,
      twoFactorTemplateName,
      gupshupUserId,
      gupshupPassword,
      gupshupMask,
      gupshupDltTemplateId,
      gupshupPrincipalEntityId,
      textlocalApiKey,
      textlocalSender,
    } = req.body;
    if (!phone) {
      return res.status(400).json({ success: false, message: "Recipient mobile number is required." });
    }

    const config = await getTextBeeConfig();
    const activeOp = normalizeSmsOperator(operator || config.operator || "textbee");
    const testOtp = Math.floor(100000 + Math.random() * 900000).toString();
    const opLabel = SMS_OPERATOR_LABELS[activeOp] || activeOp;

    let result;
    if (activeOp === "hanuotp") {
      result = await sendHanuOTP(phone, testOtp, {
        apiKey: hanuApiKey || config.hanuApiKey,
        templateId: hanuTemplateId || config.hanuTemplateId,
      });
    } else if (activeOp === "apitxt") {
      result = await sendApitxtOTP(phone, testOtp, {
        authKey: apitxtAuthKey || config.apitxtAuthKey,
        channel: apitxtChannel !== undefined ? apitxtChannel : config.apitxtChannel,
      });
    } else if (activeOp === "fast2sms") {
      result = await sendFast2SmsOTP(phone, testOtp, {
        apiKey: fast2smsApiKey || config.fast2smsApiKey,
        route: fast2smsRoute || config.fast2smsRoute,
        senderId: fast2smsSenderId || config.fast2smsSenderId,
        templateId: fast2smsTemplateId || config.fast2smsTemplateId,
      });
    } else if (activeOp === "msg91") {
      result = await sendMsg91OTP(phone, testOtp, {
        authKey: msg91AuthKey || config.msg91AuthKey,
        templateId: msg91TemplateId || config.msg91TemplateId,
        senderId: msg91SenderId || config.msg91SenderId,
      });
    } else if (activeOp === "2factor") {
      result = await send2FactorOTP(phone, testOtp, {
        apiKey: twoFactorApiKey || config.twoFactorApiKey,
        templateName: twoFactorTemplateName || config.twoFactorTemplateName,
      });
    } else if (activeOp === "gupshup") {
      const msg = (message || buildOtpMessage(config.messageTemplate, testOtp, config.appSignature)).trim();
      result = await sendGupshupOTP(phone, testOtp, msg, {
        userId: gupshupUserId || config.gupshupUserId,
        password: gupshupPassword || config.gupshupPassword,
        mask: gupshupMask || config.gupshupMask,
        dltTemplateId: gupshupDltTemplateId || config.gupshupDltTemplateId,
        principalEntityId: gupshupPrincipalEntityId || config.gupshupPrincipalEntityId,
      });
    } else if (activeOp === "textlocal") {
      const msg = (message || buildOtpMessage(config.messageTemplate, testOtp, config.appSignature)).trim();
      result = await sendTextlocalOTP(phone, testOtp, msg, {
        apiKey: textlocalApiKey || config.textlocalApiKey,
        sender: textlocalSender || config.textlocalSender,
      });
    } else {
      const testMsg = (message || "Hello from ClassTech! This is a test SMS from TextBee SMS Gateway.").trim();
      result = await sendCustomSMS(phone, testMsg, { apiKey, deviceId });
      return res.json({
        success: true,
        message: `Test SMS successfully sent via TextBee to ${result.recipient}!`,
        data: result.data,
      });
    }

    return res.json({
      success: true,
      message: `Test OTP (${testOtp}) successfully sent via ${opLabel} to ${result.recipient}!`,
      data: result.data,
    });
  } catch (error) {
    console.error("sendTextBeeTestSms error:", error.message);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to send test SMS.",
    });
  }
};

export const getTextBeeDevices = async (req, res) => {
  try {
    const { apiKey } = req.query;
    const devices = await fetchTextBeeDevices(apiKey);
    return res.json({
      success: true,
      devices,
    });
  } catch (error) {
    console.error("getTextBeeDevices error:", error.message);
    return res.status(500).json({
      success: false,
      message: error.message || "Could not fetch devices from TextBee.",
    });
  }
};

// Helper: sync direct telecalling reports assigned to a Sales Manager (sales_admin)
const syncManagerTeam = async (managerId, assignedStaffIds = []) => {
  const managerIdStr = String(managerId);
  const desiredSet = new Set((assignedStaffIds || []).map((id) => String(id)));
  const candidates = await User.find({
    role: { $in: ["sales_person", "marketing_person"] },
  });

  for (const member of candidates || []) {
    const memberId = String(member._id || member.id);
    const currentManagerId = String(member.parentAdmin?._id || member.parentAdmin || "");
    const shouldBelong = desiredSet.has(memberId);

    if (shouldBelong && currentManagerId !== managerIdStr) {
      await User.findByIdAndUpdate(memberId, { parentAdmin: managerIdStr }).catch(() => {});
    } else if (!shouldBelong && currentManagerId === managerIdStr) {
      await User.findByIdAndUpdate(memberId, { parentAdmin: null }).catch(() => {});
    }
  }
};

// Staff management CRUD
export const getStaff = async (req, res) => {
  try {
    const role = req.user.role;
    let query = {};

    if (role === "super_admin" || role === "tech_admin") {
      query = {
        role: {
          $in: ["tech_admin", "sales_admin", "sales_person", "marketing_admin", "marketing_person"],
        },
      };
    } else if (role === "sales_admin") {
      query = { role: "sales_person", parentAdmin: req.user._id };
    } else if (role === "marketing_admin") {
      query = { role: "marketing_person", parentAdmin: req.user._id };
    } else {
      return res.json([]);
    }

    const staffList = await User.find(query)
      .select("name email phone role parentAdmin payoutConfig allowStudentAiDoubtSolver lastActiveAt createdAt")
      .populate("parentAdmin", "name email role");

    return res.json(staffList);
  } catch (err) {
    console.error("getStaff error:", err);
    return res.status(500).json({ message: "Could not load staff members." });
  }
};

export const createStaff = async (req, res) => {
  try {
    const {
      name,
      email,
      password,
      role,
      payoutConfig,
      allowStudentAiDoubtSolver,
      parentAdmin,
      assignedStaffIds,
    } = req.body;
    if (!name || !email || !password || !role) {
      return res.status(400).json({ message: "All fields are required." });
    }

    const requesterRole = req.user.role;

    // Access control
    if (requesterRole === "sales_admin" && role !== "sales_person") {
      return res.status(403).json({ message: "Sales admins can only create sales persons." });
    }
    if (requesterRole === "marketing_admin" && role !== "marketing_person") {
      return res.status(403).json({ message: "Marketing admins can only create marketing persons." });
    }
    if (requesterRole === "sales_person" || requesterRole === "marketing_person") {
      return res.status(403).json({ message: "Sales/Marketing staff cannot create accounts." });
    }

    const existingUser = await User.findOne({ email: email.toLowerCase().trim() });
    if (existingUser) {
      return res.status(400).json({ message: "A user with this email already exists." });
    }

    const isSuperOrTech = requesterRole === "super_admin" || requesterRole === "tech_admin";
    const resolvedParentAdmin = isSuperOrTech
      ? parentAdmin !== undefined
        ? parentAdmin || null
        : req.user._id
      : req.user._id;

    const hashedPassword = await bcrypt.hash(password, 10);
    const staff = await User.create({
      name: name.trim(),
      email: email.toLowerCase().trim(),
      password: hashedPassword,
      role,
      parentAdmin: resolvedParentAdmin,
      institute: null,
      payoutConfig: payoutConfig || null,
      allowStudentAiDoubtSolver: allowStudentAiDoubtSolver !== undefined ? Boolean(allowStudentAiDoubtSolver) : true,
    });

    if (isSuperOrTech && role === "sales_admin" && Array.isArray(assignedStaffIds) && assignedStaffIds.length > 0) {
      await syncManagerTeam(staff._id || staff.id, assignedStaffIds);
    }

    await logActivity(req.user._id, "Create Staff", `Created staff member ${email} with role ${role}`, req.ip);

    return res.status(201).json({
      _id: staff._id,
      name: staff.name,
      email: staff.email,
      role: staff.role,
      parentAdmin: staff.parentAdmin || null,
      payoutConfig: staff.payoutConfig,
      allowStudentAiDoubtSolver: staff.allowStudentAiDoubtSolver,
      createdAt: staff.createdAt,
    });
  } catch (err) {
    console.error("createStaff error:", err);
    return res.status(500).json({ message: "Could not create staff member." });
  }
};

export const updateStaff = async (req, res) => {
  try {
    const {
      name,
      email,
      password,
      role,
      payoutConfig,
      allowStudentAiDoubtSolver,
      parentAdmin,
      assignedStaffIds,
    } = req.body;
    const staff = await User.findById(req.params.id);
    if (!staff) {
      return res.status(404).json({ message: "Staff member not found." });
    }

    const requesterRole = req.user.role;
    const isSuperOrTech = requesterRole === "super_admin" || requesterRole === "tech_admin";

    // Access control
    if (requesterRole === "sales_admin" && (staff.role !== "sales_person" || String(staff.parentAdmin) !== String(req.user._id))) {
      return res.status(403).json({ message: "Unauthorized team updates." });
    }
    if (requesterRole === "marketing_admin" && (staff.role !== "marketing_person" || String(staff.parentAdmin) !== String(req.user._id))) {
      return res.status(403).json({ message: "Unauthorized team updates." });
    }
    if (requesterRole === "sales_person" || requesterRole === "marketing_person") {
      return res.status(403).json({ message: "Unauthorized updates." });
    }

    if (email && email.toLowerCase().trim() !== staff.email) {
      const existingUser = await User.findOne({ email: email.toLowerCase().trim() });
      if (existingUser && String(existingUser._id) !== String(staff._id)) {
        return res.status(400).json({ message: "Email is already taken." });
      }
      staff.email = email.toLowerCase().trim();
    }

    if (name) staff.name = name.trim();
    if (role) {
      if (requesterRole === "sales_admin" && role !== "sales_person") {
        return res.status(403).json({ message: "Cannot change role out of sales category." });
      }
      if (requesterRole === "marketing_admin" && role !== "marketing_person") {
        return res.status(403).json({ message: "Cannot change role out of marketing category." });
      }
      staff.role = role;
    }

    if (password) {
      staff.password = await bcrypt.hash(password, 10);
    }

    if (payoutConfig !== undefined) {
      staff.payoutConfig = payoutConfig;
    }
    if (allowStudentAiDoubtSolver !== undefined) {
      staff.allowStudentAiDoubtSolver = Boolean(allowStudentAiDoubtSolver);
    }
    if (isSuperOrTech && parentAdmin !== undefined) {
      staff.parentAdmin = parentAdmin || null;
    }

    await staff.save();

    if (isSuperOrTech && (staff.role === "sales_admin" || role === "sales_admin") && Array.isArray(assignedStaffIds)) {
      await syncManagerTeam(staff._id || staff.id, assignedStaffIds);
    }

    await logActivity(req.user._id, "Update Staff", `Updated staff member ${staff.email}`, req.ip);

    return res.json({
      _id: staff._id,
      name: staff.name,
      email: staff.email,
      role: staff.role,
      parentAdmin: staff.parentAdmin || null,
      payoutConfig: staff.payoutConfig,
      createdAt: staff.createdAt,
    });
  } catch (err) {
    console.error("updateStaff error:", err);
    return res.status(500).json({ message: "Could not update staff member." });
  }
};

export const assignManagerStaff = async (req, res) => {
  try {
    if (req.user.role !== "super_admin" && req.user.role !== "tech_admin") {
      return res.status(403).json({ message: "Only Super Admin or Tech Admin can assign staff teams." });
    }

    const manager = await User.findById(req.params.id);
    if (!manager) {
      return res.status(404).json({ message: "Sales manager not found." });
    }
    if (manager.role !== "sales_admin") {
      return res.status(400).json({ message: "Target user is not a Sales Manager." });
    }

    const { staffIds = [] } = req.body;
    await syncManagerTeam(manager._id || manager.id, Array.isArray(staffIds) ? staffIds : []);
    await logActivity(
      req.user._id,
      "Assign Manager Team",
      `Assigned ${Array.isArray(staffIds) ? staffIds.length : 0} staff member(s) to Sales Manager ${manager.name}`,
      req.ip
    );

    return res.json({
      message: `Team updated for ${manager.name} (${Array.isArray(staffIds) ? staffIds.length : 0} assigned)`,
    });
  } catch (err) {
    console.error("assignManagerStaff error:", err);
    return res.status(500).json({ message: "Could not assign team to manager." });
  }
};

export const deleteStaff = async (req, res) => {
  try {
    const staff = await User.findById(req.params.id);
    if (!staff) {
      return res.status(404).json({ message: "Staff member not found." });
    }

    const requesterRole = req.user.role;

    // Access control
    if (requesterRole === "sales_admin" && (staff.role !== "sales_person" || String(staff.parentAdmin) !== String(req.user._id))) {
      return res.status(403).json({ message: "Unauthorized team removal." });
    }
    if (requesterRole === "marketing_admin" && (staff.role !== "marketing_person" || String(staff.parentAdmin) !== String(req.user._id))) {
      return res.status(403).json({ message: "Unauthorized team removal." });
    }
    if (requesterRole === "sales_person" || requesterRole === "marketing_person") {
      return res.status(403).json({ message: "Unauthorized removal request." });
    }

    await User.findByIdAndDelete(req.params.id);
    await logActivity(req.user._id, "Delete Staff", `Deleted staff member ${staff.email}`, req.ip);

    return res.json({ message: "Staff member deleted successfully." });
  } catch (err) {
    console.error("deleteStaff error:", err);
    return res.status(500).json({ message: "Could not delete staff member." });
  }
};

// Staff 360 overview: activities, sales, followups, tuitions added
export const getStaffDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const staff = await User.findById(id).select("-password").populate("parentAdmin", "name email");
    if (!staff) {
      return res.status(404).json({ message: "Staff member not found." });
    }

    // 1. Fetch tuition accounts added or handled by this staff
    const allInstitutes = await Institute.find({});
    const staffInstitutes = (allInstitutes || []).filter(
      (inst) =>
        String(inst.salesPerson || inst.addedBy || inst.createdBy || "") === String(id) ||
        (inst.createdByName && (staff.name || "").trim().toLowerCase() === inst.createdByName.trim().toLowerCase())
    );

    // 2. Fetch leads assigned to or created by this staff
    const allLeads = await SalesLead.find({});
    const staffLeads = (allLeads || []).filter(
      (lead) => String(lead.salesPerson || "") === String(id) || String(lead.addedBy || "") === String(id)
    );

    // 3. Fetch territory assignments
    const allTerritories = await SalesTerritory.find({});
    const staffTerritories = (allTerritories || []).filter(
      (t) => String(t.salesPersonId || "") === String(id)
    );

    // 4. Fetch activity logs by this staff
    const allLogs = await ActivityLog.find({});
    const staffLogs = (allLogs || [])
      .filter((log) => String(log.user?._id || log.user || "") === String(id))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 30);

    // 5. Calculate statistics
    const stats = {
      totalTuitions: staffInstitutes.length,
      totalLeads: staffLeads.length,
      followUpsCount: staffLeads.filter((l) => (l.status || "").toLowerCase() === "follow_up").length,
      closedSalesCount: staffInstitutes.length,
      approvedSalesCount: staffInstitutes.filter((inst) => inst.payoutApprovalStatus === "approved").length,
      pendingApprovalCount: staffInstitutes.filter((inst) => (inst.subscriptionPaymentStatus === "paid" || inst.subscriptionPlan === "trial") && inst.payoutApprovalStatus !== "approved").length,
      leadsByStatus: {
        new: staffLeads.filter((l) => (l.status || "new").toLowerCase() === "new").length,
        contacted: staffLeads.filter((l) => (l.status || "").toLowerCase() === "contacted").length,
        interested: staffLeads.filter((l) => (l.status || "").toLowerCase() === "interested").length,
        demo_scheduled: staffLeads.filter((l) => (l.status || "").toLowerCase() === "demo_scheduled").length,
        follow_up: staffLeads.filter((l) => (l.status || "").toLowerCase() === "follow_up").length,
        converted: staffLeads.filter((l) => (l.status || "").toLowerCase() === "converted").length,
        lost: staffLeads.filter((l) => (l.status || "").toLowerCase() === "lost").length,
      },
    };

    return res.json({
      staff,
      stats,
      institutes: staffInstitutes,
      leads: staffLeads,
      territories: staffTerritories,
      activityLogs: staffLogs,
    });
  } catch (err) {
    console.error("getStaffDetails error:", err);
    return res.status(500).json({ message: "Could not fetch staff details." });
  }
};

// POST /api/admin/institutes/:id/approve-payout
export const approveInstitutePayout = async (req, res) => {
  try {
    const { id } = req.params;
    const institute = await Institute.findById(id);
    if (!institute) {
      return res.status(404).json({ message: "Tuition account not found" });
    }

    institute.payoutApprovalStatus = "approved";
    institute.payoutApprovedAt = new Date();
    institute.payoutApprovedBy = req.user._id || req.user.id;
    await institute.save();

    // Update metadata
    const metadata = readInstitutesMetadata();
    if (metadata[id]) {
      metadata[id].payoutApprovalStatus = "approved";
      metadata[id].payoutApprovedAt = institute.payoutApprovedAt;
      metadata[id].payoutApprovedBy = institute.payoutApprovedBy;
      writeInstitutesMetadata(metadata);
    }

    await clearCachePattern("institute:*").catch(() => {});

    try {
      await logActivity(
        req.user._id || req.user.id,
        "Tuition Payout Approved",
        `Super Admin ${req.user.name} approved payout for tuition "${institute.name}" (Plan: ${institute.subscriptionPlan}, Amount: ₹${institute.subscriptionAmount})`,
        req.ip
      );
    } catch (_) {}

    return res.json({
      message: `Payout approved for "${institute.name}"! This sale will now count in staff performance stats.`,
      institute,
    });
  } catch (error) {
    console.error("approveInstitutePayout error:", error);
    return res.status(500).json({ message: error.message || "Could not approve payout" });
  }
};

// Activity logs retrieval
export const getActivityLogs = async (req, res) => {
  try {
    if (req.user.role !== "super_admin" && req.user.role !== "tech_admin") {
      return res.status(403).json({ message: "Access denied. Admin view required." });
    }

    const logs = await ActivityLog.find({})
      .sort({ createdAt: -1 })
      .limit(500)
      .populate("user", "name email role");

    return res.json(logs);
  } catch (err) {
    console.error("getActivityLogs error:", err);
    return res.status(500).json({ message: "Could not retrieve activity logs." });
  }
};

export const getWhatsAppGlobalTemplates = async (req, res) => {
  try {
    const templates = await getGlobalTemplates();
    const templateNames = await getGlobalTemplateNames();
    return res.json({
      ...templates,
      templates,
      templateNames,
    });
  } catch (error) {
    console.error("getWhatsAppGlobalTemplates error:", error);
    return res.status(500).json({ message: "Could not fetch WhatsApp templates" });
  }
};

export const updateWhatsAppGlobalTemplates = async (req, res) => {
  try {
    const { credentials, absent, feeReminder, testMarks, notice, templateNames } = req.body;
    
    const updatedValue = {
      credentials: credentials !== undefined ? credentials : "",
      absent: absent !== undefined ? absent : "",
      feeReminder: feeReminder !== undefined ? feeReminder : "",
      testMarks: testMarks !== undefined ? testMarks : "",
      notice: notice !== undefined ? notice : "",
    };

    let setting = await SystemSetting.findOne({ key: "whatsapp_global_templates" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      await SystemSetting.create({
        key: "whatsapp_global_templates",
        value: updatedValue,
        description: "Global templates for all WhatsApp notification events",
      });
    }

    if (templateNames && typeof templateNames === "object") {
      const updatedNames = {
        credentials: templateNames.credentials || DEFAULT_TEMPLATE_NAMES.credentials,
        absent: templateNames.absent || DEFAULT_TEMPLATE_NAMES.absent,
        feeReminder: templateNames.feeReminder || DEFAULT_TEMPLATE_NAMES.feeReminder,
        testMarks: templateNames.testMarks || DEFAULT_TEMPLATE_NAMES.testMarks,
        notice: templateNames.notice || DEFAULT_TEMPLATE_NAMES.notice,
      };
      let nameSetting = await SystemSetting.findOne({ key: "whatsapp_template_names" });
      if (nameSetting) {
        nameSetting.value = updatedNames;
        if (typeof nameSetting.markModified === "function") {
          nameSetting.markModified("value");
        }
        await nameSetting.save();
      } else {
        await SystemSetting.create({
          key: "whatsapp_template_names",
          value: updatedNames,
          description: "Configured Meta Cloud API template names for WhatsApp notifications",
        });
      }
    }

    const savedNames = await getGlobalTemplateNames();

    return res.json({
      message: "WhatsApp global templates updated successfully!",
      templates: updatedValue,
      templateNames: savedNames,
    });
  } catch (error) {
    console.error("updateWhatsAppGlobalTemplates error:", error);
    return res.status(500).json({ message: "Could not update WhatsApp templates" });
  }
};

export const sendWhatsAppTestMessage = async (req, res) => {
  try {
    const { phone, templateType, customValues } = req.body;
    if (!phone || !phone.trim()) {
      return res.status(400).json({ message: "Phone number is required" });
    }
    if (!templateType) {
      return res.status(400).json({ message: "Template type is required" });
    }

    const templates = await getGlobalTemplates();
    const configuredTemplateNames = await getGlobalTemplateNames();
    const targetTemplate = templates[templateType];
    if (!targetTemplate) {
      return res.status(400).json({ message: "Invalid template type" });
    }

    const instituteName = "Classtech (Test)";
    let text = "";
    let templateName = "";
    let parameters = [];

    if (templateType === "credentials") {
      templateName = configuredTemplateNames?.credentials || "student_credentials";
      const studentName = customValues?.studentName || "John Doe";
      const enrollmentNumber = customValues?.enrollmentNumber || "CT-2026-101";
      const password = customValues?.password || "123456";
      const loginUrl = `${process.env.FRONTEND_URL || "https://classtech.in"}/student/login`;
      parameters = [instituteName, studentName, enrollmentNumber, password, loginUrl];
      
      text = formatCredentialsMessage({
        template: targetTemplate,
        studentName,
        enrollmentNumber,
        password,
        phone,
        instituteName,
        loginUrl,
      });
    } else if (templateType === "absent") {
      templateName = configuredTemplateNames?.absent || "absent_alert";
      const studentName = customValues?.studentName || "John Doe";
      const date = new Date().toLocaleDateString("en-IN");
      const absentPhone = customValues?.absentContactPhone || "9876543210";
      const isLegacy3Param = templateName === "absent_alert";
      parameters = isLegacy3Param ? [studentName, date, instituteName] : [studentName, date, instituteName, absentPhone];

      text = formatAbsentMessage({
        template: targetTemplate,
        studentName,
        date,
        instituteName,
        absentContactPhone: absentPhone,
      });
    } else if (templateType === "feeReminder") {
      templateName = configuredTemplateNames?.feeReminder || "fee_reminder";
      const parentName = customValues?.parentName || "Jane Doe";
      const pendingAmount = customValues?.pendingAmount || "1500";
      const studentName = customValues?.studentName || "John Doe";
      const dueDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toLocaleDateString("en-IN");
      parameters = [parentName, pendingAmount, studentName, instituteName, dueDate];

      text = formatFeeReminderMessage({
        template: targetTemplate,
        studentName,
        parentName,
        pendingAmount,
        dueDate,
        instituteName,
      });
    } else if (templateType === "notice" || templateType === "general_announcement") {
      templateName = configuredTemplateNames?.notice || "general_announcement";
      const title = customValues?.title || "Special Announcement";
      const content = customValues?.content || "Classes will remain closed tomorrow. Online sessions will continue as scheduled.";
      const recipientName = customValues?.parentName || customValues?.studentName || "Parent / Student";
      parameters = [recipientName, title, content, instituteName];

      text = `📢 *Notice & Announcement - ${instituteName}*\n\nDear ${recipientName},\n*${title}*\n\n${content}\n\nThank you!\n-${instituteName}`;
    } else if (templateType === "testMarks") {
      templateName = configuredTemplateNames?.testMarks || "test_marks";
      const studentName = customValues?.studentName || "John Doe";
      const testName = customValues?.testName || "Math Term Test";
      const marksObtained = customValues?.marksObtained || "92";
      const totalMarks = customValues?.totalMarks || "100";
      const percentage = customValues?.percentage || "92";
      const remarks = customValues?.remarks || "Outstanding performance!";
      parameters = [studentName, testName, instituteName, marksObtained, totalMarks, percentage, remarks];

      text = formatTestMarksMessage({
        template: targetTemplate,
        studentName,
        testName,
        marksObtained,
        totalMarks,
        percentage,
        remarks,
        instituteName,
      });
    }

    const result = await sendTemplateMessage("admin_test", phone, templateName, parameters);
    if (!result.success) {
      return res.status(400).json({ message: result.message || "Failed to send WhatsApp template message" });
    }

    return res.json({ message: "Test WhatsApp template message sent successfully!", previewText: text });
  } catch (error) {
    console.error("sendWhatsAppTestMessage error:", error);
    return res.status(500).json({ message: error.message || "Could not dispatch test WhatsApp message" });
  }
};

export const topupInstituteWallet = async (req, res) => {
  try {
    const { amount, walletBalance, newBalance } = req.body;
    const { id } = req.params;
    const instIdStr = String(id || "").trim();

    if (!instIdStr) {
      return res.status(400).json({ message: "Institute ID is required." });
    }

    const currentBalance = await getInstituteWalletBalance(instIdStr, 0);

    let updatedBalance;
    if (newBalance !== undefined && !isNaN(Number(newBalance))) {
      updatedBalance = Number(newBalance);
    } else if (walletBalance !== undefined && !isNaN(Number(walletBalance))) {
      updatedBalance = Number(walletBalance);
    } else if (amount !== undefined && !isNaN(Number(amount))) {
      if (Number(amount) <= 0) {
        return res.status(400).json({ message: "Topup amount must be greater than 0." });
      }
      updatedBalance = currentBalance + Number(amount);
    } else {
      return res.status(400).json({ message: "Valid amount or wallet balance is required." });
    }

    // 1. Update Supabase 'institutes' database table directly using resolved UUID
    try {
      const sbRow = await getSupabaseInstituteRow(instIdStr);
      if (sbRow && sbRow.id) {
        await supabase
          .from("institutes")
          .update({ wallet_balance: updatedBalance })
          .eq("id", sbRow.id);
      }
    } catch (sbErr) {
      console.error("[Supabase topupInstituteWallet Error]", sbErr.message);
    }

    // 2. Also update MongoDB document / SupabaseModel if available
    let institute = null;
    if (mongoose.Types.ObjectId.isValid(instIdStr)) {
      try {
        institute = await Institute.findById(instIdStr);
      } catch (_) {}
    }
    if (!institute) {
      try {
        institute = await Institute.findOne({
          $or: [{ _id: instIdStr }, { id: instIdStr }, { adminUser: instIdStr }]
        });
      } catch (_) {}
    }

    if (institute) {
      institute.walletBalance = updatedBalance;
      await institute.save();
    }

    updateInstituteWalletBalanceMetadata(instIdStr, updatedBalance);
    if (institute && institute._id) updateInstituteWalletBalanceMetadata(institute._id, updatedBalance);
    if (institute && institute.id) updateInstituteWalletBalanceMetadata(institute.id, updatedBalance);

    await clearCachePattern("teacher:dashboard:*").catch(() => {});
    await clearCachePattern("institute:*").catch(() => {});

    try {
      await logActivity(req.user._id, "Wallet Topup", `Updated wallet balance for institute ${instIdStr} to INR ${updatedBalance}`, req.ip);
    } catch (_) {}

    return res.json({
      message: "Wallet topped up successfully in table!",
      walletBalance: updatedBalance,
    });
  } catch (error) {
    console.error("topupInstituteWallet error:", error);
    return res.status(500).json({ message: "Could not top up wallet balance." });
  }
};

export const updateInstituteMessageCharge = async (req, res) => {
  try {
    const { charge, perMessageCharge, rate } = req.body;
    const { id } = req.params;
    const instIdStr = String(id || "").trim();

    const rawRate = charge ?? perMessageCharge ?? rate;
    if (rawRate === undefined || isNaN(Number(rawRate)) || Number(rawRate) < 0) {
      return res.status(400).json({ message: "Per message charge must be 0 or higher." });
    }

    const newCharge = Number(rawRate);

    // 1. Update Supabase 'institutes' database table directly using resolved UUID
    try {
      const sbRow = await getSupabaseInstituteRow(instIdStr);
      if (sbRow && sbRow.id) {
        await supabase
          .from("institutes")
          .update({ per_message_charge: newCharge })
          .eq("id", sbRow.id);
      }
    } catch (sbErr) {
      console.error("[Supabase updateInstituteMessageCharge Error]", sbErr.message);
    }

    // 2. Also update MongoDB document / SupabaseModel if available
    let institute = null;
    if (mongoose.Types.ObjectId.isValid(instIdStr)) {
      try {
        institute = await Institute.findById(instIdStr);
      } catch (_) {}
    }
    if (!institute) {
      try {
        institute = await Institute.findOne({
          $or: [{ _id: instIdStr }, { id: instIdStr }, { adminUser: instIdStr }]
        });
      } catch (_) {}
    }

    if (institute) {
      institute.perMessageCharge = newCharge;
      await institute.save();
    }

    updateInstitutePerMessageChargeMetadata(instIdStr, newCharge);
    if (institute && institute._id) updateInstitutePerMessageChargeMetadata(institute._id, newCharge);
    if (institute && institute.id) updateInstitutePerMessageChargeMetadata(institute.id, newCharge);

    await clearCachePattern("teacher:dashboard:*").catch(() => {});
    await clearCachePattern("institute:*").catch(() => {});

    try {
      await logActivity(req.user._id, "Message Charge Update", `Set message charge for institute ${instIdStr} to INR ${newCharge}`, req.ip);
    } catch (_) {}

    return res.json({
      message: "Per-message rate updated successfully in table!",
      perMessageCharge: newCharge,
      charge: newCharge,
    });
  } catch (error) {
    console.error("updateInstituteMessageCharge error:", error);
    return res.status(500).json({ message: "Could not update per-message charge." });
  }
};



export const getGlobalWalletSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "global_wallet_settings" });
    const minRechargeAmount = setting?.value?.minRechargeAmount ?? 100;
    return res.json({ minRechargeAmount });
  } catch (error) {
    console.error("getGlobalWalletSettings error:", error);
    return res.status(500).json({ message: "Could not fetch global wallet settings" });
  }
};

export const updateGlobalWalletSettings = async (req, res) => {
  try {
    const { minRechargeAmount } = req.body;
    if (minRechargeAmount === undefined || Number(minRechargeAmount) < 0) {
      return res.status(400).json({ message: "Minimum recharge amount must be 0 or higher." });
    }

    let setting = await SystemSetting.findOne({ key: "global_wallet_settings" });
    if (setting) {
      setting.value = { minRechargeAmount: Number(minRechargeAmount) };
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "global_wallet_settings",
        value: { minRechargeAmount: Number(minRechargeAmount) },
      });
    }

    return res.json({
      message: "Global wallet settings updated successfully!",
      minRechargeAmount: setting.value.minRechargeAmount,
    });
  } catch (error) {
    console.error("updateGlobalWalletSettings error:", error);
    return res.status(500).json({ message: "Could not update global wallet settings" });
  }
};

export const getFcmSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "fcm_settings" });
    const settings = setting?.value || {
      projectId: "",
      clientEmail: "",
      privateKey: "",
      serverKey: "",
      enabled: true,
    };
    return res.json(settings);
  } catch (error) {
    console.error("getFcmSettings error:", error);
    return res.status(500).json({ message: "Could not fetch FCM settings" });
  }
};

export const updateFcmSettings = async (req, res) => {
  try {
    const { projectId, clientEmail, privateKey, serverKey, enabled } = req.body;
    let setting = await SystemSetting.findOne({ key: "fcm_settings" });
    const updatedValue = {
      projectId: projectId ? String(projectId).trim() : "",
      clientEmail: clientEmail ? String(clientEmail).trim() : "",
      privateKey: privateKey ? String(privateKey).trim() : "",
      serverKey: serverKey ? String(serverKey).trim() : "",
      enabled: enabled !== false,
    };

    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "fcm_settings",
        value: updatedValue,
      });
    }

    return res.json({
      message: "FCM Push Notification settings updated successfully!",
      settings: setting.value,
    });
  } catch (error) {
    console.error("updateFcmSettings error:", error);
    return res.status(500).json({ message: "Could not update FCM settings" });
  }
};

export const flushSystemCache = async (req, res) => {
  try {
    await clearCachePattern("*");
    return res.json({ message: "All system caches (in-memory & Redis) flushed successfully!" });
  } catch (error) {
    console.error("flushSystemCache error:", error);
    return res.status(500).json({ message: "Could not flush system cache" });
  }
};

export const getAdminAiSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "ai_global_settings" });
    const val = setting?.value || {};
    const qRate = Number(val.aiQueryRate ?? val.rates?.query ?? 0.20);
    const vRate = Number(val.aiVisionRate ?? val.rates?.vision ?? 0.50);
    const qzRate = Number(val.aiQuizRate ?? val.rates?.quiz ?? 0.40);
    const dRate = Number(val.aiDoubtRate ?? val.rates?.doubt ?? 0.25);
    const creditsPerRupee = Number(val.aiCreditsPerRupee ?? val.creditsPerRupee ?? 10);
    const chosenModel = val.defaultModel || val.model || "gemini-3.5-flash";
    const isGloballyEnabled = val.aiEnabledGlobally !== undefined ? Boolean(val.aiEnabledGlobally) : (val.defaultEnabled !== undefined ? Boolean(val.defaultEnabled) : true);

    const current = {
      geminiApiKey: val.geminiApiKey || process.env.GEMINI_API_KEY || "",
      openaiApiKey: val.openaiApiKey || process.env.OPENAI_API_KEY || "",
      sarvamApiKey: val.sarvamApiKey || process.env.SARVAM_API_KEY || "",
      sarvamEnabled: val.sarvamEnabled !== undefined ? Boolean(val.sarvamEnabled) : Boolean(process.env.SARVAM_API_KEY),
      sarvamTtsVoice: (val.sarvamTtsVoice && val.sarvamTtsVoice !== "meera") ? val.sarvamTtsVoice : "shubh",
      sarvamSttModel: (val.sarvamSttModel && val.sarvamSttModel !== "saarika:v2") ? val.sarvamSttModel : "saaras:v4",
      sarvamTtsModel: (val.sarvamTtsModel && val.sarvamTtsModel !== "bulbul:v1") ? val.sarvamTtsModel : "bulbul:v3",
      sarvamPace: Number(val.sarvamPace || 1.0),
      provider: val.provider || "gemini",
      model: chosenModel,
      defaultModel: chosenModel,
      bulkTestProvider: val.bulkTestProvider || (val.openaiApiKey ? "openai" : "gemini"),
      bulkTestModel: val.bulkTestModel && val.bulkTestModel !== "gpt-5-nano" ? val.bulkTestModel : (val.bulkTestProvider === "openai" || (!val.bulkTestProvider && val.openaiApiKey) ? "gpt-5.4-nano" : "gemini-3.5-flash-lite"),
      rates: {
        query: qRate,
        vision: vRate,
        quiz: qzRate,
        doubt: dRate,
      },
      aiQueryRate: qRate,
      aiVisionRate: vRate,
      aiQuizRate: qzRate,
      aiDoubtRate: dRate,
      aiCreditsPerRupee: creditsPerRupee,
      pricePerCredit: Number((1 / creditsPerRupee).toFixed(2)),
      defaultEnabled: isGloballyEnabled,
      aiEnabledGlobally: isGloballyEnabled,
    };
    return res.json(current);
  } catch (error) {
    console.error("getAdminAiSettings error:", error);
    return res.status(500).json({ message: "Could not fetch AI settings" });
  }
};

export const updateAdminAiSettings = async (req, res) => {
  try {
    const {
      geminiApiKey,
      openaiApiKey,
      sarvamApiKey,
      sarvamEnabled,
      sarvamTtsVoice,
      sarvamSttModel,
      sarvamTtsModel,
      sarvamPace,
      provider,
      model,
      defaultModel,
      bulkTestProvider,
      bulkTestModel,
      rates,
      aiQueryRate,
      aiVisionRate,
      aiQuizRate,
      aiDoubtRate,
      aiCreditsPerRupee,
      creditsPerRupee,
      defaultEnabled,
      aiEnabledGlobally,
    } = req.body;
    let setting = await SystemSetting.findOne({ key: "ai_global_settings" });

    const qRate = Number(aiQueryRate ?? rates?.query ?? setting?.value?.rates?.query ?? 0.20);
    const vRate = Number(aiVisionRate ?? rates?.vision ?? setting?.value?.rates?.vision ?? 0.50);
    const qzRate = Number(aiQuizRate ?? rates?.quiz ?? setting?.value?.rates?.quiz ?? 0.40);
    const dRate = Number(aiDoubtRate ?? rates?.doubt ?? setting?.value?.rates?.doubt ?? 0.25);
    const finalCreditsPerRupee = Number(aiCreditsPerRupee ?? creditsPerRupee ?? setting?.value?.aiCreditsPerRupee ?? 10);
    const chosenModel = defaultModel || model || setting?.value?.model || "gemini-3.5-flash";
    const resolvedProvider = provider || (String(chosenModel).startsWith("gpt-") ? "openai" : (setting?.value?.provider || "gemini"));
    const resolvedBulkProvider = bulkTestProvider || setting?.value?.bulkTestProvider || (openaiApiKey ? "openai" : "gemini");
    const resolvedBulkModel = (bulkTestModel && bulkTestModel !== "gpt-5-nano" ? bulkTestModel : null) || setting?.value?.bulkTestModel || (resolvedBulkProvider === "openai" ? "gpt-5.4-nano" : "gemini-3.5-flash-lite");
    const isGloballyEnabled = aiEnabledGlobally !== undefined
      ? Boolean(aiEnabledGlobally)
      : (defaultEnabled !== undefined ? Boolean(defaultEnabled) : (setting?.value?.aiEnabledGlobally ?? true));

    const updatedValue = {
      geminiApiKey: geminiApiKey !== undefined ? String(geminiApiKey).trim() : (setting?.value?.geminiApiKey || ""),
      openaiApiKey: openaiApiKey !== undefined ? String(openaiApiKey).trim() : (setting?.value?.openaiApiKey || ""),
      sarvamApiKey: sarvamApiKey !== undefined ? String(sarvamApiKey).trim() : (setting?.value?.sarvamApiKey || ""),
      sarvamEnabled: sarvamEnabled !== undefined ? Boolean(sarvamEnabled) : (setting?.value?.sarvamEnabled ?? false),
      sarvamTtsVoice: sarvamTtsVoice || setting?.value?.sarvamTtsVoice || "shubh",
      sarvamSttModel: sarvamSttModel || setting?.value?.sarvamSttModel || "saaras:v4",
      sarvamTtsModel: sarvamTtsModel || setting?.value?.sarvamTtsModel || "bulbul:v3",
      sarvamPace: sarvamPace !== undefined ? Number(sarvamPace) : (setting?.value?.sarvamPace ?? 1.0),
      provider: resolvedProvider,
      model: chosenModel,
      defaultModel: chosenModel,
      bulkTestProvider: resolvedBulkProvider,
      bulkTestModel: resolvedBulkModel,
      rates: {
        query: qRate,
        vision: vRate,
        quiz: qzRate,
        doubt: dRate,
      },
      aiQueryRate: qRate,
      aiVisionRate: vRate,
      aiQuizRate: qzRate,
      aiDoubtRate: dRate,
      aiCreditsPerRupee: finalCreditsPerRupee,
      pricePerCredit: Number((1 / finalCreditsPerRupee).toFixed(2)),
      defaultEnabled: isGloballyEnabled,
      aiEnabledGlobally: isGloballyEnabled,
    };

    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") setting.markModified("value");
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "ai_global_settings",
        value: updatedValue,
      });
    }

    clearAiGlobalSettingsCache();
    sarvamService.clearSarvamConfigCache();

    return res.json({
      message: "AI global configuration & task rates updated successfully!",
      settings: updatedValue,
    });
  } catch (error) {
    console.error("updateAdminAiSettings error:", error);
    return res.status(500).json({ message: "Could not update AI settings" });
  }
};

export const testSarvamCredentials = async (req, res) => {
  try {
    const { apiKey } = req.body;
    const result = await sarvamService.testSarvamCredentials(apiKey);
    return res.json(result);
  } catch (error) {
    console.error("testSarvamCredentials error:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to test Sarvam AI credentials" });
  }
};

export const testOpenAiCredentials = async (req, res) => {
  try {
    const { apiKey, model } = req.body || {};
    const setting = await SystemSetting.findOne({ key: "ai_global_settings" });
    const resolvedKey = String(
      apiKey || setting?.value?.openaiApiKey || process.env.OPENAI_API_KEY || ""
    ).trim();
    if (!resolvedKey) {
      return res.status(400).json({ success: false, message: "Please enter an OpenAI API key first." });
    }
    const testModel = String(model === "gpt-5-nano" || !model ? "gpt-5.4-nano" : model).trim();
    const resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resolvedKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: testModel,
        messages: [{ role: "user", content: "Reply with OK" }],
        max_completion_tokens: 10,
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return res.status(resp.status).json({
        success: false,
        message: data?.error?.message || `OpenAI returned HTTP ${resp.status}`,
      });
    }
    return res.json({
      success: true,
      message: `OpenAI key verified (${data?.model || testModel} ready)!`,
      model: data?.model || testModel,
    });
  } catch (error) {
    console.error("testOpenAiCredentials error:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to test OpenAI key" });
  }
};

export const topupInstituteAiWallet = async (req, res) => {
  try {
    const { amount, newBalance } = req.body;
    const { id } = req.params;
    const instIdStr = String(id || "").trim();

    if (!instIdStr) {
      return res.status(400).json({ message: "Institute ID is required." });
    }

    let institute = null;
    if (mongoose.Types.ObjectId.isValid(instIdStr)) {
      institute = await Institute.findById(instIdStr).catch(() => null);
    }
    if (!institute) {
      institute = await Institute.findOne({
        $or: [{ _id: instIdStr }, { id: instIdStr }, { adminUser: instIdStr }],
      }).catch(() => null);
    }

    const currentBalance = Number(institute?.aiWalletBalance || 0);

    let updatedBalance;
    if (newBalance !== undefined && !isNaN(Number(newBalance))) {
      updatedBalance = Number(newBalance);
    } else if (amount !== undefined && !isNaN(Number(amount))) {
      updatedBalance = currentBalance + Number(amount);
    } else {
      return res.status(400).json({ message: "Valid amount or new balance is required." });
    }

    // 1. Supabase table
    try {
      const sbRow = await getSupabaseInstituteRow(instIdStr);
      if (sbRow && sbRow.id) {
        await supabase
          .from("institutes")
          .update({ ai_wallet_balance: updatedBalance })
          .eq("id", sbRow.id);
      }
    } catch (sbErr) {
      console.warn("[topupInstituteAiWallet] Supabase table update:", sbErr.message);
    }

    // 2. Mongo & Metadata
    if (institute) {
      institute.aiWalletBalance = updatedBalance;
      await institute.save().catch(() => {});
    }

    updateInstituteAiWalletBalanceMetadata(instIdStr, updatedBalance);
    if (institute?._id) updateInstituteAiWalletBalanceMetadata(institute._id, updatedBalance);

    await clearCachePattern("teacher:dashboard:*").catch(() => {});
    await clearCachePattern("institute:*").catch(() => {});

    try {
      await logActivity(req.user._id, "AI Wallet Topup", `Updated AI wallet balance for institute ${instIdStr} to INR ${updatedBalance}`, req.ip);
    } catch (_) {}

    // 3. Record in AI Usage / Credit History if credits were added
    const creditDelta = updatedBalance - currentBalance;
    if (creditDelta > 0) {
      try {
        const details = await getInstituteAiDetails(institute?._id || instIdStr).catch(() => ({ aiCreditsPerRupee: 10 }));
        const creditsAdded = Math.round(Number(creditDelta) * Number(details?.aiCreditsPerRupee || 10));
        const adminEmail = req.user?.email || "Super Admin";
        const remarkText = req.body?.remarks || `Top up from ClassTech Admin (${adminEmail})`;
        await AiUsageLog.create({
          institute: institute?._id || instIdStr,
          userId: req.user?._id || null,
          userName: req.user?.name || "Super Admin",
          userRole: "admin",
          taskType: "TOP_UP",
          actionType: "TOP_UP",
          creditsDeducted: -creditsAdded,
          cost: creditDelta,
          status: "SUCCESS",
          remarks: remarkText,
        });
      } catch (logErr) {
        console.warn("[topupInstituteAiWallet] Failed to log AiUsageLog:", logErr.message);
      }
    }

    return res.json({
      message: "Institute AI Wallet balance updated successfully!",
      aiWalletBalance: updatedBalance,
    });
  } catch (error) {
    console.error("topupInstituteAiWallet error:", error);
    return res.status(500).json({ message: "Could not top up AI wallet." });
  }
};

export const updateInstituteAiConfig = async (req, res) => {
  try {
    const { id } = req.params;
    const { aiEnabled, aiStudentEnabled, rates } = req.body;
    const instIdStr = String(id || "").trim();

    const updatePayload = {};
    if (aiEnabled !== undefined) updatePayload.ai_enabled = Boolean(aiEnabled);
    if (aiStudentEnabled !== undefined) updatePayload.ai_student_enabled = Boolean(aiStudentEnabled);
    if (rates?.query !== undefined) updatePayload.ai_query_rate = Number(rates.query);
    if (rates?.vision !== undefined) updatePayload.ai_vision_rate = Number(rates.vision);
    if (rates?.quiz !== undefined) updatePayload.ai_quiz_rate = Number(rates.quiz);
    if (rates?.doubt !== undefined) updatePayload.ai_doubt_rate = Number(rates.doubt);

    try {
      const sbRow = await getSupabaseInstituteRow(instIdStr);
      if (sbRow && sbRow.id) {
        await supabase
          .from("institutes")
          .update(updatePayload)
          .eq("id", sbRow.id);
      }
    } catch (sbErr) {
      console.warn("[updateInstituteAiConfig] Supabase update:", sbErr.message);
    }

    let institute = null;
    if (mongoose.Types.ObjectId.isValid(instIdStr)) {
      institute = await Institute.findById(instIdStr).catch(() => null);
    }
    if (!institute) {
      institute = await Institute.findOne({
        $or: [{ _id: instIdStr }, { id: instIdStr }, { adminUser: instIdStr }],
      }).catch(() => null);
    }

    if (institute) {
      if (aiEnabled !== undefined) institute.aiEnabled = Boolean(aiEnabled);
      if (aiStudentEnabled !== undefined) institute.aiStudentEnabled = Boolean(aiStudentEnabled);
      if (rates?.query !== undefined) institute.aiQueryRate = Number(rates.query);
      if (rates?.vision !== undefined) institute.aiVisionRate = Number(rates.vision);
      if (rates?.quiz !== undefined) institute.aiQuizRate = Number(rates.quiz);
      if (rates?.doubt !== undefined) institute.aiDoubtRate = Number(rates.doubt);
      await institute.save().catch(() => {});
    }

    updateInstituteAiSettingsMetadata(instIdStr, {
      aiEnabled: aiEnabled !== undefined ? Boolean(aiEnabled) : undefined,
      aiStudentEnabled: aiStudentEnabled !== undefined ? Boolean(aiStudentEnabled) : undefined,
    });

    return res.json({
      message: "Institute AI configurations updated successfully!",
      aiEnabled: institute?.aiEnabled ?? aiEnabled,
      aiStudentEnabled: institute?.aiStudentEnabled ?? aiStudentEnabled,
    });
  } catch (error) {
    console.error("updateInstituteAiConfig error:", error);
    return res.status(500).json({ message: "Could not update Institute AI config." });
  }
};

// ----------------------------------------------------
// Festival Wise Dynamic Themes
// ----------------------------------------------------

export const DEFAULT_FESTIVAL_THEME = {
  activeFestival: "none",
  enabled: false,
  greeting: "",
  subGreeting: "",
  showBanner: true,
  showParticles: true,
  showDecorations: true,
  primaryColor: "",
};

export const getFestivalThemeHelper = async () => {
  try {
    const setting = await SystemSetting.findOne({ key: "festival_theme" });
    if (!setting || !setting.value) {
      return DEFAULT_FESTIVAL_THEME;
    }
    let val = setting.value;
    if (typeof val === "string") {
      try { val = JSON.parse(val); } catch (_) { val = {}; }
    }
    return {
      ...DEFAULT_FESTIVAL_THEME,
      ...val,
      enabled: val.enabled !== undefined ? Boolean(val.enabled) : (val.activeFestival && val.activeFestival !== "none"),
    };
  } catch (err) {
    console.error("getFestivalThemeHelper error:", err.message);
    return DEFAULT_FESTIVAL_THEME;
  }
};

export const getPublicFestivalTheme = async (req, res) => {
  try {
    const settings = await getFestivalThemeHelper();
    res.setHeader("Cache-Control", "public, max-age=60");
    return res.json({ success: true, settings });
  } catch (error) {
    console.error("getPublicFestivalTheme error:", error);
    return res.json({ success: true, settings: DEFAULT_FESTIVAL_THEME });
  }
};

export const getAdminFestivalTheme = async (req, res) => {
  try {
    const settings = await getFestivalThemeHelper();
    return res.json({ success: true, settings });
  } catch (error) {
    console.error("getAdminFestivalTheme error:", error);
    return res.status(500).json({ message: "Could not fetch festival theme settings." });
  }
};

export const updateAdminFestivalTheme = async (req, res) => {
  try {
    const {
      activeFestival = "none",
      enabled = false,
      greeting = "",
      subGreeting = "",
      showBanner = true,
      showParticles = true,
      showDecorations = true,
      primaryColor = "",
    } = req.body;

    const updatedValue = {
      activeFestival: String(activeFestival || "none").toLowerCase().trim(),
      enabled: Boolean(enabled),
      greeting: String(greeting || "").trim(),
      subGreeting: String(subGreeting || "").trim(),
      showBanner: Boolean(showBanner),
      showParticles: Boolean(showParticles),
      showDecorations: Boolean(showDecorations),
      primaryColor: String(primaryColor || "").trim(),
      updatedAt: new Date().toISOString(),
    };

    let setting = await SystemSetting.findOne({ key: "festival_theme" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") setting.markModified("value");
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "festival_theme",
        value: updatedValue,
        description: "Festivals wise theme and animation settings for mobile/web app",
      });
    }

    return res.json({
      success: true,
      message: `Festival theme [${updatedValue.activeFestival}] updated successfully!`,
      settings: updatedValue,
    });
  } catch (error) {
    console.error("updateAdminFestivalTheme error:", error);
    return res.status(500).json({ message: "Could not update festival theme settings." });
  }
};




/**
 * Super Admin: Get AI Harvested Logs
 */
export const getAiHarvestLogs = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const skip = (page - 1) * limit;

    const filter = {};
    if (req.query.taskType) {
      filter.taskType = String(req.query.taskType).toUpperCase();
    }
    if (req.query.instituteId) {
      filter.instituteId = String(req.query.instituteId);
    }

    const search = req.query.search ? String(req.query.search).trim() : "";
    if (search) {
      filter.$or = [
        { prompt: { $regex: search, $options: "i" } },
        { response: { $regex: search, $options: "i" } },
        { userName: { $regex: search, $options: "i" } },
        { taskType: { $regex: search, $options: "i" } },
      ];
    }

    const total = await AiHarvestLog.countDocuments(filter);
    const logs = await AiHarvestLog.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    return res.json({
      success: true,
      logs,
      total,
      page,
      totalPages: Math.ceil(total / limit) || 1,
    });
  } catch (error) {
    console.error("getAiHarvestLogs error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getSuperAdminTuitionsList = async (req, res) => {
  try {
    const isSuper = req.user && (req.user.role === "super_admin" || req.user.isSuperAdmin === true);
    if (!isSuper) {
      return res.status(403).json({ message: "Access denied. Exclusively for super admin." });
    }

    const institutes = await Institute.find({}).sort({ createdAt: -1 });

    const [allBatches, allStudents] = await Promise.all([
      Batch.find({ status: { $ne: "archived" } }).select("_id user"),
      Student.find({ isDemoAccount: { $ne: true } }).select("_id user batch"),
    ]);

    const batchCountMap = {};
    for (const b of allBatches) {
      const uStr = String(b.user || "");
      if (uStr) {
        batchCountMap[uStr] = (batchCountMap[uStr] || 0) + 1;
      }
    }

    const studentCountMap = {};
    for (const s of allStudents) {
      const uStr = String(s.user || "");
      if (uStr) {
        studentCountMap[uStr] = (studentCountMap[uStr] || 0) + 1;
      }
    }

    const tuitions = institutes.map((inst) => {
      const expired = isSubscriptionExpired(inst);
      const instId = String(inst._id || inst.id);
      const adminUserId = inst.adminUser ? String(inst.adminUser) : null;

      const sCount = (adminUserId ? (studentCountMap[adminUserId] || 0) : 0) + (studentCountMap[instId] || 0);
      const bCount = (adminUserId ? (batchCountMap[adminUserId] || 0) : 0) + (batchCountMap[instId] || 0);

      return {
        id: instId,
        _id: instId,
        name: inst.name || "Untitled Tuition",
        adminName: inst.adminName || inst.name || "Tuition Admin",
        adminPhone: inst.adminPhone || inst.phone || "",
        adminEmail: inst.adminEmail || inst.email || "",
        address: inst.address || inst.city || "",
        city: inst.city || "",
        isHeadquarters: Boolean(inst.isHeadquarters),
        branchCode: inst.branchCode || "",
        organization: inst.organization || inst.organization_id || null,
        tuitionType: inst.tuitionType || "solo",
        logoUrl: inst.logoUrl || "",
        subscriptionPlan: inst.subscriptionPlan || "trial",
        subscriptionStart: inst.subscriptionStart,
        subscriptionEnd: inst.subscriptionEnd,
        status: inst.status || "active",
        isExpired: expired,
        subscriptionStatus: expired ? "expired" : "active",
        studentCount: sCount,
        batchCount: bCount,
      };
    });

    return res.json({
      success: true,
      count: tuitions.length,
      tuitions,
    });
  } catch (error) {
    console.error("getSuperAdminTuitionsList error:", error);
    return res.status(500).json({ message: "Failed to fetch tuitions list: " + error.message });
  }
};

export const switchSuperAdminInstitute = async (req, res) => {
  try {
    const isSuper = req.user && (req.user.role === "super_admin" || req.user.isSuperAdmin === true);
    if (!isSuper) {
      return res.status(403).json({ message: "Access denied. Exclusively for super admin." });
    }

    const { id } = req.params;
    let institute = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      institute = await Institute.findById(id);
    }
    if (!institute) {
      institute = await Institute.findOne({
        $or: [{ _id: id }, { id: id }, { adminUser: id }],
      });
    }

    if (!institute) {
      return res.status(404).json({ message: "Tuition institute not found." });
    }

    // Strictly enforce: if expired, do not allow switching
    if (isSubscriptionExpired(institute)) {
      return res.status(400).json({
        success: false,
        isExpired: true,
        message: "This tuition subscription is expired. Switching into an expired tuition is not permitted.",
      });
    }

    // Resolve associated admin user
    let user = null;
    if (institute.adminUser) {
      user = await User.findById(institute.adminUser);
    }
    if (!user && institute.adminEmail) {
      user = await User.findOne({ email: institute.adminEmail.toLowerCase().trim() });
    }
    if (!user && institute.adminPhone) {
      const cleanPhone = String(institute.adminPhone).replace(/\D/g, "").slice(-10);
      user = await User.findOne({
        $or: [{ phone: cleanPhone }, { phone: `+91${cleanPhone}` }, { phone: institute.adminPhone }],
      });
    }

    const userId = user ? user._id : (institute.adminUser || institute._id);
    const userEmail = user ? user.email : (institute.adminEmail || "admin@classtech.local");
    const userName = user ? user.name : (institute.name || "Tuition Admin");
    const superAdminEmail = req.user.email || req.user.superAdminEmail || SUPER_ADMIN_EMAIL || "super_admin";

    const token = signSessionToken({
      id: userId,
      email: userEmail,
      name: userName,
      role: "institute_admin",
      institute: institute._id,
      isSuperAdmin: true,
      superAdminEmail,
    }, "30d");

    const instState = await buildInstituteState(user || { institute: institute._id, _id: userId, role: "institute_admin" });

    return res.json({
      success: true,
      token,
      user: {
        id: userId,
        _id: userId,
        name: userName,
        email: userEmail,
        role: "institute_admin",
        isSuperAdmin: true,
        superAdminEmail,
        isTrialRegistration: Boolean(instState?.isDirectTrial || institute?.subscriptionPlan === "trial"),
        institute: instState,
      },
      institute: instState,
    });
  } catch (error) {
    console.error("switchSuperAdminInstitute error:", error);
    return res.status(500).json({ message: "Failed to switch tuition: " + error.message });
  }
};

export const switchSuperAdminStaff = async (req, res) => {
  try {
    const isSuper = req.user && (req.user.role === "super_admin" || req.user.isSuperAdmin === true);
    if (!isSuper) {
      return res.status(403).json({ message: "Access denied. Exclusively for super admin." });
    }

    const { id } = req.params;
    let staff = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      staff = await User.findById(id);
    }
    if (!staff) {
      staff = await User.findOne({ _id: id, role: { $in: ["teacher", "receptionist"] } });
    }
    if (!staff) {
      return res.status(404).json({ message: "Staff account not found." });
    }

    let institute = null;
    if (staff.institute) {
      institute = await Institute.findById(staff.institute);
    }

    if (institute && isSubscriptionExpired(institute)) {
      return res.status(400).json({
        success: false,
        isExpired: true,
        message: "This tuition subscription is expired. Switching into an expired tuition's staff is not permitted.",
      });
    }

    const superAdminEmail = req.user.email || req.user.superAdminEmail || SUPER_ADMIN_EMAIL || "super_admin";
    const token = signSessionToken({
      id: staff._id,
      email: staff.email,
      name: staff.name,
      role: staff.role || "teacher",
      staffRole: staff.staffRole || "Teacher",
      institute: staff.institute,
      isSuperAdmin: true,
      superAdminEmail,
    }, "30d");

    const instState = institute ? await buildInstituteState(staff) : null;

    return res.json({
      success: true,
      token,
      user: {
        id: staff._id,
        _id: staff._id,
        name: staff.name,
        email: staff.email,
        phone: staff.phone,
        role: staff.role || "teacher",
        staffRole: staff.staffRole || "Teacher",
        allowedFeatures: staff.allowedFeatures || [],
        isSuperAdmin: true,
        superAdminEmail,
        institute: instState,
      },
      institute: instState,
    });
  } catch (error) {
    console.error("switchSuperAdminStaff error:", error);
    return res.status(500).json({ message: "Failed to switch staff: " + error.message });
  }
};

export const switchSuperAdminStudent = async (req, res) => {
  try {
    const isSuper = req.user && (req.user.role === "super_admin" || req.user.isSuperAdmin === true);
    if (!isSuper) {
      return res.status(403).json({ message: "Access denied. Exclusively for super admin." });
    }

    const { id } = req.params;
    let student = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      student = await Student.findById(id);
    }
    if (!student) {
      student = await Student.findOne({ _id: id });
    }
    if (!student) {
      return res.status(404).json({ message: "Student account not found." });
    }

    let institute = null;
    if (student.user) {
      institute = await Institute.findById(student.user);
    }

    if (institute && isSubscriptionExpired(institute)) {
      return res.status(400).json({
        success: false,
        isExpired: true,
        message: "This tuition subscription is expired. Switching into an expired tuition's student is not permitted.",
      });
    }

    const superAdminEmail = req.user.email || req.user.superAdminEmail || SUPER_ADMIN_EMAIL || "super_admin";
    const sessionId = Date.now().toString() + "_" + Math.random().toString(36).substring(2, 11);

    if (student.enrollmentNumber) {
      await Student.updateMany(
        { enrollmentNumber: student.enrollmentNumber },
        { currentSessionId: sessionId }
      );
    }

    const token = signSessionToken({
      id: student._id,
      role: "student",
      studentId: student._id,
      instituteId: student.user,
      email: student.email,
      phone: student.phone,
      enrollmentNumber: student.enrollmentNumber,
      sessionId,
      isSuperAdmin: true,
      superAdminEmail,
    }, "30d");

    const studentDashType = student.dashboardType || student.dashboard_type || (institute && institute.student_dashboard_type) || "new";

    return res.json({
      success: true,
      token,
      student: {
        id: student._id,
        _id: student._id,
        name: student.name,
        email: student.email,
        phone: student.phone,
        enrollmentNumber: student.enrollmentNumber,
        batch: student.batch,
        dashboardType: studentDashType,
        dashboard_type: studentDashType,
        institute: institute ? {
          id: institute._id,
          name: institute.name,
          student_dashboard_type: institute.student_dashboard_type || "new",
          brandingEnabled: institute.brandingEnabled !== false,
          logoUrl: (institute.brandingEnabled !== false) ? (institute.logoUrl || null) : null,
          themeColor: (institute.brandingEnabled !== false) ? (institute.themeColor || "#4C3FBE") : "#4C3FBE",
          aiStudentEnabled: institute.aiStudentEnabled === true,
        } : null,
      },
      user: {
        id: student._id,
        name: student.name,
        email: student.email,
        role: "student",
        isSuperAdmin: true,
        superAdminEmail,
        dashboardType: studentDashType,
        dashboard_type: studentDashType,
      },
    });
  } catch (error) {
    console.error("switchSuperAdminStudent error:", error);
    return res.status(500).json({ message: "Failed to switch student: " + error.message });
  }
};

// ── Storage Increase Packs ──────────────────────────────────────────────
export const DEFAULT_STORAGE_PACKS = [
  // Monthly Packs
  {
    id: "pack_monthly_10gb",
    name: "10 GB Storage Boost",
    storageGb: 10,
    price: 149,
    billingCycle: "monthly",
    description: "Additional 10 GB high-speed cloud storage for videos, PDFs & test series",
    isActive: true,
  },
  {
    id: "pack_monthly_25gb",
    name: "25 GB Pro Storage Boost",
    storageGb: 25,
    price: 299,
    billingCycle: "monthly",
    description: "Additional 25 GB high-speed cloud storage for videos, PDFs & test series",
    isActive: true,
  },
  {
    id: "pack_monthly_50gb",
    name: "50 GB Enterprise Boost",
    storageGb: 50,
    price: 499,
    billingCycle: "monthly",
    description: "Additional 50 GB high-speed cloud storage for videos, PDFs & test series",
    isActive: true,
  },
  // Yearly Packs
  {
    id: "pack_yearly_25gb",
    name: "25 GB Annual Storage Boost",
    storageGb: 25,
    price: 1499,
    billingCycle: "yearly",
    description: "1 Year additional 25 GB high-speed storage quota",
    isActive: true,
  },
  {
    id: "pack_yearly_50gb",
    name: "50 GB Pro Annual Boost",
    storageGb: 50,
    price: 2499,
    billingCycle: "yearly",
    description: "1 Year additional 50 GB high-speed storage quota",
    isActive: true,
  },
  {
    id: "pack_yearly_100gb",
    name: "100 GB Ultra Annual Boost",
    storageGb: 100,
    price: 4499,
    billingCycle: "yearly",
    description: "1 Year additional 100 GB ultra cloud capacity",
    isActive: true,
  },
];

export const getAdminStoragePacks = async (req, res) => {
  try {
    let setting = await SystemSetting.findOne({ key: "storage_packs" });
    let packs = setting && Array.isArray(setting.value) && setting.value.length > 0
      ? setting.value
      : DEFAULT_STORAGE_PACKS;
    return res.json({ success: true, packs });
  } catch (error) {
    console.error("getAdminStoragePacks error:", error);
    return res.status(500).json({ message: "Failed to fetch storage packs" });
  }
};

export const updateAdminStoragePacks = async (req, res) => {
  try {
    const { packs } = req.body;
    if (!Array.isArray(packs)) {
      return res.status(400).json({ message: "packs must be an array" });
    }
    let setting = await SystemSetting.findOne({ key: "storage_packs" });
    if (setting) {
      setting.value = packs;
      if (typeof setting.markModified === "function") setting.markModified("value");
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "storage_packs",
        value: packs,
        description: "Configured cloud storage boost top-up packages",
      });
    }
    return res.json({ success: true, packs: setting.value });
  } catch (error) {
    console.error("updateAdminStoragePacks error:", error);
    return res.status(500).json({ message: "Failed to save storage packs" });
  }
};

export const deleteAdminStoragePack = async (req, res) => {
  try {
    const { id } = req.params;
    let setting = await SystemSetting.findOne({ key: "storage_packs" });
    let packs = setting && Array.isArray(setting.value) ? setting.value : DEFAULT_STORAGE_PACKS;
    packs = packs.filter((p) => p.id !== id);
    if (setting) {
      setting.value = packs;
      if (typeof setting.markModified === "function") setting.markModified("value");
      await setting.save();
    }
    return res.json({ success: true, packs });
  } catch (error) {
    console.error("deleteAdminStoragePack error:", error);
    return res.status(500).json({ message: "Failed to delete storage pack" });
  }
};

export const getInstituteStoragePacks = async (req, res) => {
  try {
    // Resolve user institute plan
    const rawInst = req.user?.institute;
    let instituteId = (rawInst && typeof rawInst === "object") ? (rawInst._id || rawInst.id) : rawInst;
    if (!instituteId) instituteId = req.user?._id;

    let institute = null;
    if (instituteId && mongoose.Types.ObjectId.isValid(String(instituteId))) {
      institute = await Institute.findById(instituteId);
    }

    const subPlan = (institute?.subscriptionPlan || req.query.cycle || "monthly").toLowerCase();
    const effectiveCycle = subPlan === "yearly" ? "yearly" : "monthly";

    let setting = await SystemSetting.findOne({ key: "storage_packs" });
    let allPacks = setting && Array.isArray(setting.value) && setting.value.length > 0
      ? setting.value
      : DEFAULT_STORAGE_PACKS;

    // Filter strictly to the institute's billing cycle!
    // If monthly -> show only monthly packages. If yearly -> show only yearly packages.
    const filteredPacks = allPacks.filter((p) => {
      const pCycle = (p.billingCycle || "monthly").toLowerCase();
      const isActive = p.isActive !== false;
      return isActive && pCycle === effectiveCycle;
    });

    return res.json({
      success: true,
      billingCycle: effectiveCycle,
      subscriptionPlan: subPlan,
      currentMaxStorageGb: institute?.maxVideoStorageGb || 50,
      packs: filteredPacks,
    });
  } catch (error) {
    console.error("getInstituteStoragePacks error:", error);
    return res.status(500).json({ message: "Failed to fetch storage packs: " + error.message });
  }
};

export const purchaseInstituteStoragePack = async (req, res) => {
  try {
    const { packId } = req.body;
    if (!packId) {
      return res.status(400).json({ message: "packId is required" });
    }

    const rawInst = req.user?.institute;
    let instituteId = (rawInst && typeof rawInst === "object") ? (rawInst._id || rawInst.id) : rawInst;
    if (!instituteId) instituteId = req.user?._id;

    let institute = null;
    if (instituteId && mongoose.Types.ObjectId.isValid(String(instituteId))) {
      institute = await Institute.findById(instituteId);
    }
    if (!institute) {
      return res.status(404).json({ message: "Institute not found" });
    }

    let setting = await SystemSetting.findOne({ key: "storage_packs" });
    let allPacks = setting && Array.isArray(setting.value) && setting.value.length > 0
      ? setting.value
      : DEFAULT_STORAGE_PACKS;

    const pack = allPacks.find((p) => p.id === packId);
    if (!pack) {
      return res.status(404).json({ message: "Storage pack not found" });
    }

    const addGb = Number(pack.storageGb || 0);
    const prevGb = Number(institute.maxVideoStorageGb || 50);
    const newGb = prevGb + addGb;

    institute.maxVideoStorageGb = newGb;
    await institute.save();

    // Invalidate user dashboard cache
    await invalidateUserDashboard(req);

    return res.json({
      success: true,
      message: `Successfully upgraded storage quota by +${addGb} GB! New limit: ${newGb} GB.`,
      addedGb: addGb,
      maxVideoStorageGb: newGb,
    });
  } catch (error) {
    console.error("purchaseInstituteStoragePack error:", error);
    return res.status(500).json({ message: "Storage pack purchase failed: " + error.message });
  }
};

/**
 * Get list of all users active today, categorized by teachers, staff, and students
 */
export const getActiveTodayUsers = async (req, res) => {
  try {
    const adminEmails = await getAdminEmails();

    // Start of today in IST (UTC+5:30) and local midnight
    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffset);
    istNow.setUTCHours(0, 0, 0, 0);
    const startOfTodayIST = new Date(istNow.getTime() - istOffset);

    const localStartOfToday = new Date();
    localStartOfToday.setHours(0, 0, 0, 0);

    const startThreshold = startOfTodayIST < localStartOfToday ? startOfTodayIST : localStartOfToday;

    // Load institutes map for quick O(1) lookup
    const allInstitutes = await Institute.find().select("_id id name adminUser ownerName adminEmail adminPhone city address tuitionType isDemoAccount status isHeadquarters branchCode").lean();
    const instNameMap = {};
    const instByAdminUser = {};
    const instObjMap = {};
    const demoAdminIds = new Set();
    const demoInstIds = new Set();

    for (const inst of allInstitutes) {
      const isDemo = Boolean(inst.isDemoAccount) || (inst.adminEmail && inst.adminEmail.toLowerCase().includes("demo"));
      const instId = String(inst._id || inst.id);
      instNameMap[instId] = inst.name || "ClassTech Institute";
      instObjMap[instId] = inst;
      if (inst.adminUser) {
        const adminId = String(inst.adminUser);
        instByAdminUser[adminId] = inst.name || "ClassTech Institute";
        instObjMap[adminId] = inst;
        if (isDemo) demoAdminIds.add(adminId);
      }
      if (isDemo) demoInstIds.add(instId);
    }

    // 1. Fetch active Users (Teachers & Staff)
    const activeUsers = await User.find({
      lastActiveAt: { $gte: startThreshold },
      isDemoAccount: { $ne: true },
      email: { $nin: adminEmails },
    })
      .select("_id id name email phone role staffRole institute parentAdmin lastActiveAt createdAt")
      .sort({ lastActiveAt: -1 })
      .lean();

    // 2. Fetch active Students
    const activeStudents = await Student.find({
      lastActiveAt: { $gte: startThreshold },
      email: { $nin: adminEmails },
      isDemoAccount: { $ne: true },
    })
      .select("_id id name email phone enrollmentNumber batch batches user lastActiveAt createdAt")
      .populate("batch", "name")
      .populate("batches", "name")
      .sort({ lastActiveAt: -1 })
      .lean();

    const teachers = [];
    const staff = [];
    const activeInstitutesMap = new Map();

    for (const u of activeUsers) {
      if (u.role === "super_admin" || u.isSuperAdmin) continue;

      const instId = u.institute ? String(u.institute._id || u.institute) : null;
      if (instId && demoInstIds.has(instId)) continue;
      if (u.parentAdmin && demoAdminIds.has(String(u.parentAdmin))) continue;

      const roleStr = String(u.role || "").toLowerCase().trim();
      const staffRoleStr = String(u.staffRole || "").toLowerCase().trim();

      const isTeacher =
        roleStr === "teacher" ||
        staffRoleStr === "teacher" ||
        (roleStr === "staff" && staffRoleStr !== "receptionist");

      const instituteName =
        (instId && instNameMap[instId]) ||
        (u.parentAdmin && (instByAdminUser[String(u.parentAdmin)] || instNameMap[String(u.parentAdmin)])) ||
        (instByAdminUser[String(u._id || u.id)]) ||
        "Direct / Independent";

      // Register or update active institute / solo teacher
      const matchedInst = (instId && instObjMap[instId]) || (instObjMap[String(u._id || u.id)]) || (u.parentAdmin && instObjMap[String(u.parentAdmin)]);
      if (matchedInst && !demoInstIds.has(String(matchedInst._id || matchedInst.id))) {
        const mId = String(matchedInst._id || matchedInst.id);
        if (!activeInstitutesMap.has(mId)) {
          activeInstitutesMap.set(mId, {
            id: mId,
            _id: mId,
            name: matchedInst.name || instituteName,
            ownerName: matchedInst.ownerName || (String(matchedInst.adminUser) === String(u._id) ? u.name : "Tuition Admin"),
            adminEmail: matchedInst.adminEmail || (String(matchedInst.adminUser) === String(u._id) ? u.email : ""),
            adminPhone: matchedInst.adminPhone || (String(matchedInst.adminUser) === String(u._id) ? u.phone : ""),
            city: matchedInst.city || "",
            address: matchedInst.address || "",
            tuitionType: matchedInst.tuitionType || "solo",
            isHeadquarters: Boolean(matchedInst.isHeadquarters),
            branchCode: matchedInst.branchCode || "",
            status: matchedInst.status || "active",
            lastActiveAt: u.lastActiveAt,
            activeStaffCount: 0,
            activeStudentsCount: 0,
            isAdminActiveToday: String(matchedInst.adminUser) === String(u._id || u.id),
          });
        }
        const instRecord = activeInstitutesMap.get(mId);
        instRecord.activeStaffCount += 1;
        if (new Date(u.lastActiveAt) > new Date(instRecord.lastActiveAt)) {
          instRecord.lastActiveAt = u.lastActiveAt;
        }
        if (String(matchedInst.adminUser) === String(u._id || u.id)) {
          instRecord.isAdminActiveToday = true;
        }
      }

      let displayRole = "Teacher";
      if (!isTeacher) {
        if (staffRoleStr === "receptionist" || roleStr === "receptionist") {
          displayRole = "Receptionist";
        } else if (roleStr === "institute_admin") {
          displayRole = "Institute Admin";
        } else if (roleStr) {
          displayRole = roleStr.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
        } else {
          displayRole = "Staff";
        }
      }

      const item = {
        id: String(u._id || u.id),
        name: u.name || "Unnamed",
        email: u.email || "",
        phone: u.phone || "",
        role: u.role,
        staffRole: u.staffRole,
        displayRole,
        instituteName,
        lastActiveAt: u.lastActiveAt,
        createdAt: u.createdAt,
      };

      if (isTeacher) {
        teachers.push(item);
      } else {
        staff.push(item);
      }
    }

    // Deduplicate students by enrollmentNumber / id
    const studentMap = new Map();
    for (const s of activeStudents) {
      if (s.user && demoAdminIds.has(String(s.user))) continue;

      const key = s.enrollmentNumber || String(s.phone || s.email || s._id || s.id);
      if (studentMap.has(key)) {
        const existing = studentMap.get(key);
        if (new Date(s.lastActiveAt) > new Date(existing.lastActiveAt)) {
          studentMap.set(key, s);
        }
      } else {
        studentMap.set(key, s);
      }

      // Link active student to institute
      const sInst = s.user ? instObjMap[String(s.user)] : null;
      if (sInst && !demoInstIds.has(String(sInst._id || sInst.id))) {
        const sInstId = String(sInst._id || sInst.id);
        if (activeInstitutesMap.has(sInstId)) {
          activeInstitutesMap.get(sInstId).activeStudentsCount += 1;
        } else {
          activeInstitutesMap.set(sInstId, {
            id: sInstId,
            _id: sInstId,
            name: sInst.name || "ClassTech Institute",
            ownerName: sInst.ownerName || "Tuition Admin",
            adminEmail: sInst.adminEmail || "",
            adminPhone: sInst.adminPhone || "",
            city: sInst.city || "",
            address: sInst.address || "",
            tuitionType: sInst.tuitionType || "solo",
            isHeadquarters: Boolean(sInst.isHeadquarters),
            branchCode: sInst.branchCode || "",
            status: sInst.status || "active",
            lastActiveAt: s.lastActiveAt,
            activeStaffCount: 0,
            activeStudentsCount: 1,
            isAdminActiveToday: false,
          });
        }
      }
    }

    const students = Array.from(studentMap.values()).map((s) => {
      const instName = instByAdminUser[String(s.user)] || "ClassTech Institute";
      const batchName =
        s.batch?.name ||
        (Array.isArray(s.batches) && s.batches[0]?.name) ||
        "General Batch";

      return {
        id: String(s._id || s.id),
        name: s.name || "Unnamed Student",
        email: s.email || "",
        phone: s.phone || "",
        enrollmentNumber: s.enrollmentNumber || "-",
        batchName,
        instituteName: instName,
        lastActiveAt: s.lastActiveAt,
        createdAt: s.createdAt,
      };
    });

    const activeInstitutes = Array.from(activeInstitutesMap.values())
      .map((inst) => ({
        ...inst,
        displayType: inst.tuitionType === "solo"
          ? "Solo Teacher"
          : (inst.tuitionType === "multi_branch" ? "Multi Branch" : "Institution"),
      }))
      .sort((a, b) => new Date(b.lastActiveAt || 0) - new Date(a.lastActiveAt || 0));

    const soloTeachers = activeInstitutes.filter((i) => i.tuitionType === "solo");
    const multiTeacherInstitutes = activeInstitutes.filter((i) => i.tuitionType !== "solo");

    return res.json({
      success: true,
      summary: {
        total: activeInstitutes.length + teachers.length + staff.length + students.length,
        institutesCount: activeInstitutes.length,
        soloTeachersCount: soloTeachers.length,
        multiTeacherCount: multiTeacherInstitutes.length,
        teachersCount: teachers.length,
        staffCount: staff.length,
        studentsCount: students.length,
      },
      institutes: activeInstitutes,
      soloTeachers,
      multiTeacherInstitutes,
      teachers,
      staff,
      students,
    });
  } catch (error) {
    console.error("getActiveTodayUsers error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch active users list", error: error.message });
  }
};

export const getAdminOrganizations = async (req, res) => {
  try {
    const isSuper = req.user && (req.user.role === "super_admin" || req.user.isSuperAdmin === true);
    if (!isSuper) {
      return res.status(403).json({ message: "Access denied. Exclusively for super admin." });
    }

    const Organization = (await import("../models/Organization.js")).default;
    const orgs = await Organization.find({}).sort({ createdAt: -1 });

    const orgSummaries = await Promise.all(
      orgs.map(async (org) => {
        const branches = await Institute.find({
          $or: [{ organization: org._id }, { organization_id: org._id }],
        }).select("_id name branchCode city isHeadquarters status");

        return {
          id: String(org._id || org.id),
          _id: String(org._id || org.id),
          name: org.name,
          ownerName: org.ownerName,
          adminEmail: org.adminEmail,
          planType: org.planType,
          maxBranches: org.maxBranches,
          status: org.status,
          branchCount: branches.length,
          branches,
          createdAt: org.createdAt,
        };
      })
    );

    return res.json({ success: true, count: orgSummaries.length, organizations: orgSummaries });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const getAdminInstituteBranches = async (req, res) => {
  try {
    const isSuper = req.user && (req.user.role === "super_admin" || req.user.isSuperAdmin === true);
    if (!isSuper) return res.status(403).json({ message: "Access denied." });

    const institute = await Institute.findById(req.params.id);
    if (!institute) return res.status(404).json({ message: "Institute not found." });

    let orgId = institute.organization || institute.organization_id;
    let org = null;
    if (orgId) {
      try {
        const Organization = (await import("../models/Organization.js")).default;
        org = await Organization.findById(orgId);
      } catch (_) {}
    }

    const branches = await Institute.find({
      $or: [
        ...(orgId ? [{ organization: orgId }, { organization_id: orgId }] : []),
        { parentInstitute: institute._id },
        { parent_institute: institute._id },
        { _id: institute._id },
        { id: institute._id },
      ],
    }).sort({ isHeadquarters: -1, createdAt: 1 });

    return res.json({
      success: true,
      organization: org,
      branches,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const addAdminInstituteBranch = async (req, res) => {
  try {
    const isSuper = req.user && (req.user.role === "super_admin" || req.user.isSuperAdmin === true);
    if (!isSuper) return res.status(403).json({ message: "Access denied." });

    const { name, branchCode, city, address, adminPhone, adminEmail } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ message: "Branch name is required." });

    const institute = await Institute.findById(req.params.id);
    if (!institute) return res.status(404).json({ message: "Institute not found." });

    const Organization = (await import("../models/Organization.js")).default;
    let orgId = institute.organization || institute.organization_id;
    if (!orgId) {
      const org = await Organization.create({
        name: `${institute.name} Group`,
        ownerUser: institute.adminUser,
        ownerName: institute.ownerName,
        adminEmail: institute.adminEmail,
        adminPhone: institute.adminPhone || "",
        planType: "multi_branch_pro",
        maxBranches: 15,
        status: "active",
      });
      orgId = org._id;
      institute.organization = org._id;
      institute.isHeadquarters = true;
      institute.branchCode = "HQ-01";
      institute.tuitionType = "multi_branch";
      await institute.save();
    }

    const existingBranches = await Institute.find({
      $or: [{ organization: orgId }, { organization_id: orgId }],
    });

    const newBranch = await Institute.create({
      name: name.trim(),
      ownerName: institute.ownerName,
      adminEmail: (adminEmail || institute.adminEmail || "").toLowerCase().trim(),
      adminPhone: adminPhone || institute.adminPhone || "",
      adminUser: institute.adminUser,
      organization: orgId,
      isHeadquarters: false,
      branchCode: branchCode?.trim() || `BR-0${existingBranches.length + 1}`,
      city: city ? city.trim() : "",
      address: address ? address.trim() : "",
      subscriptionPlan: institute.subscriptionPlan || "yearly",
      subscriptionAmount: 0,
      subscriptionStart: institute.subscriptionStart || new Date(),
      subscriptionEnd: institute.subscriptionEnd || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      status: "active",
      tuitionType: "multi_branch",
      allowedFeatures: institute.allowedFeatures || ["attendance", "notes", "marks", "tests", "finances", "whatsapp"],
    });

    return res.status(201).json({ success: true, message: "Branch added successfully", branch: newBranch });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const deleteAdminInstituteBranch = async (req, res) => {
  try {
    const isSuper = req.user && (req.user.role === "super_admin" || req.user.isSuperAdmin === true);
    if (!isSuper) return res.status(403).json({ message: "Access denied." });

    const { branchId } = req.params;
    const branch = await Institute.findById(branchId);
    if (!branch) return res.status(404).json({ message: "Branch not found." });

    if (branch.isHeadquarters) {
      return res.status(400).json({ message: "Cannot delete the Headquarters branch of an organization." });
    }

    await Institute.deleteOne({ _id: branchId });
    return res.json({ success: true, message: "Branch deleted successfully." });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};


/**
 * Super Admin: Ban / Restrict or Unban a student/user account
 * PUT /api/admin/students/:id/ban  or  PUT /api/admin/users/:id/ban
 */
export const toggleAccountBanStatus = async (req, res) => {
  try {
    const targetId = req.params.id;
    const { isBanned, reason = "", phone = "", email = "" } = req.body || {};
    const shouldBan = isBanned === true || isBanned === "true";

    const result = await setAccountBanStatus({
      targetId,
      phone,
      email,
      isBanned: shouldBan,
      reason,
    });

    return res.json({
      success: true,
      message: shouldBan
        ? "Account has been banned/restricted. The user will be logged out automatically."
        : "Account restriction removed. The user can now log in again.",
      ...result,
    });
  } catch (error) {
    console.error("toggleAccountBanStatus error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Could not update ban status.",
    });
  }
};
