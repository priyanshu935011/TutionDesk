import redisClient from "../config/redis.js";
import StudentEntitlement from "../models/StudentEntitlement.js";
import StudentPackage from "../models/StudentPackage.js";

// In-memory fallback if Redis is unavailable
const memoryLedger = new Map();

// L1 RAM + Redis cache for student_packages (changes rarely, read on every Premium/Quota request)
const STUDENT_PACKAGES_REDIS_KEY = "student_packages:all:v1";
const STUDENT_PACKAGES_RAM_TTL_MS = 5 * 60 * 1000; // 5 minutes
const STUDENT_PACKAGES_REDIS_TTL_SEC = 10 * 60; // 10 minutes
let _packagesRamCache = null;
let _packagesRamCacheAt = 0;
let _defaultPackagesEnsured = false;

export async function invalidateStudentPackagesCache() {
  _packagesRamCache = null;
  _packagesRamCacheAt = 0;
  try {
    if (redisClient && redisClient.isOpen) {
      await redisClient.del(STUDENT_PACKAGES_REDIS_KEY);
    }
  } catch (_) {}
}

export async function getCachedStudentPackages({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && Array.isArray(_packagesRamCache) && now - _packagesRamCacheAt < STUDENT_PACKAGES_RAM_TTL_MS) {
    return _packagesRamCache;
  }

  if (!forceRefresh) {
    try {
      if (redisClient && redisClient.isOpen) {
        const raw = await redisClient.get(STUDENT_PACKAGES_REDIS_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) {
            _packagesRamCache = parsed;
            _packagesRamCacheAt = now;
            return parsed;
          }
        }
      }
    } catch (_) {}
  }

  if (!_defaultPackagesEnsured) {
    await ensureDefaultPackages();
    _defaultPackagesEnsured = true;
  }

  const rows = (await StudentPackage.find()) || [];
  const list = Array.isArray(rows) ? rows : [];
  if (list.length > 0) {
    _packagesRamCache = list;
    _packagesRamCacheAt = now;
    try {
      if (redisClient && redisClient.isOpen) {
        await redisClient.setEx(STUDENT_PACKAGES_REDIS_KEY, STUDENT_PACKAGES_REDIS_TTL_SEC, JSON.stringify(list));
      }
    } catch (_) {}
  }
  return list;
}

/**
 * Default Master Packages for Classtech Student Ecosystem
 */
export const DEFAULT_PACKAGES = [
  {
    name: "ClassTech Free",
    slug: "classtech-free",
    badge: "Free Tier",
    description: "Essential self-study starter pack with AI flashcards & active recall.",
    price: 0,
    discountedPrice: 0,
    billingCycle: "free",
    quotas: {
      aiFlashcardsLimit: 25, // Default for free tier (editable by admin)
      aiDoubtsDailyLimit: 5,
      mistakeBookMaxEntries: 30,
      focusModeMaxDailyMinutes: 60,
      testSeriesAccess: "preview",
      digitalNotesAccess: "preview",
      maxFreeMockTests: 3,
      careerAssessmentAttemptsLimit: 1, // 1 try for free tier
    },
    features: {
      aiTutor: true,
      aiMistakeBook: true,
      aiRevision: true,
      aiCareerGuidance: true,
      gamifiedFocusMode: true,
      interactivePyqBank: true,
      virtualStudyRooms: true,
      parentSnapshot: true,
      adFree: false,
    },
    priority: 1,
    isActive: true,
  },
  {
    name: "ClassTech Premium",
    slug: "classtech-premium",
    badge: "All Access",
    description: "Full premium pass: unlimited 24/7 AI tutor, full test series, notes & 500 AI flashcards.",
    price: 499,
    discountedPrice: 299,
    billingCycle: "yearly",
    quotas: {
      aiFlashcardsLimit: 500, // Default for premium tier (editable by admin)
      aiDoubtsDailyLimit: 200,
      mistakeBookMaxEntries: 2000,
      focusModeMaxDailyMinutes: -1, // Unlimited
      testSeriesAccess: "all",
      digitalNotesAccess: "all",
      maxFreeMockTests: 100,
      careerAssessmentAttemptsLimit: -1, // Unlimited tries for premium
    },
    features: {
      aiTutor: true,
      aiMistakeBook: true,
      aiRevision: true,
      aiCareerGuidance: true,
      gamifiedFocusMode: true,
      interactivePyqBank: true,
      virtualStudyRooms: true,
      parentSnapshot: true,
      adFree: true,
    },
    priority: 2,
    isActive: true,
  },
];

/**
 * Seed Default Packages ONLY when missing — never overwrite Super Admin edits
 * to prices, quotas, or active/inactive status of Monthly & Yearly plans.
 */
export async function ensureDefaultPackages() {
  try {
    const existing = await StudentPackage.find();
    const list = Array.isArray(existing) ? existing : [];

    const hasFree = list.some(
      (p) => (p.tier || "").toLowerCase() === "free" || (p.slug || "") === "classtech-free"
    );
    if (!hasFree) {
      await StudentPackage.create({
        title: "ClassTech Free",
        name: "ClassTech Free",
        slug: "classtech-free",
        tier: "free",
        badge_text: "FREE",
        badge: "Free Tier",
        description: "Essential self-study starter pack with AI flashcards, doubt solver, and voice tutor.",
        price: 0,
        discountedPrice: 0,
        billingCycle: "free",
        ai_flashcards_limit: 25,
        quotas: {
          aiTutorLimit: 5,
          aiTutorPeriod: "daily",
          aiDoubtLimit: 5,
          aiDoubtPeriod: "daily",
          aiDoubtsDailyLimit: 5,
          aiFlashcardsLimit: 25,
          aiFlashcardsPeriod: "monthly",
          mistakeBookMaxEntries: 30,
          focusModeMaxDailyMinutes: 60,
          testSeriesAccess: "preview",
          digitalNotesAccess: "preview",
          maxFreeMockTests: 3,
          careerAssessmentAttemptsLimit: 1,
        },
        priority: 1,
        isActive: true,
      }).catch(() => {});
    }

    const hasPremium = list.some(
      (p) => (p.tier || "").toLowerCase() === "premium" || (p.slug || "").includes("premium")
    );
    if (!hasPremium) {
      await StudentPackage.create({
        title: "ClassTech Premium Monthly",
        name: "ClassTech Premium Monthly",
        slug: "classtech-premium-monthly",
        tier: "premium",
        badge_text: "POPULAR",
        badge: "Popular",
        description: "Full AI suite: extended AI Voice Tutor, Doubt Solver & Revision Cards.",
        price: 499,
        discountedPrice: 299,
        billingCycle: "monthly",
        ai_flashcards_limit: 500,
        quotas: {
          aiTutorLimit: 45,
          aiTutorPeriod: "daily",
          aiDoubtLimit: 200,
          aiDoubtPeriod: "daily",
          aiDoubtsDailyLimit: 200,
          aiFlashcardsLimit: 500,
          aiFlashcardsPeriod: "monthly",
          mistakeBookMaxEntries: 2000,
          focusModeMaxDailyMinutes: -1,
          testSeriesAccess: "all",
          digitalNotesAccess: "all",
          maxFreeMockTests: 100,
          careerAssessmentAttemptsLimit: -1,
        },
        priority: 2,
        isActive: true,
      }).catch(() => {});
    }
  } catch (err) {
    console.warn("[studentEntitlementService] Error checking/seeding packages:", err.message);
  }
}

export function normalizeQuotaPeriod(period, fallback = "daily") {
  const p = String(period || fallback).toLowerCase().trim();
  if (p === "daily" || p === "monthly" || p === "yearly") return p;
  return fallback;
}

export function normalizePackageQuotas(pkg = {}) {
  const q = pkg?.quotas || {};
  const isPremium =
    String(pkg?.tier || "").toLowerCase() === "premium" ||
    String(pkg?.slug || "").toLowerCase().includes("premium") ||
    Number(pkg?.price || 0) > 0;

  const aiTutorLimit =
    q.aiTutorLimit !== undefined && q.aiTutorLimit !== null
      ? Number(q.aiTutorLimit)
      : isPremium
      ? 45
      : 5;
  const aiTutorPeriod = normalizeQuotaPeriod(q.aiTutorPeriod, "daily");

  const aiDoubtLimit =
    q.aiDoubtLimit !== undefined && q.aiDoubtLimit !== null
      ? Number(q.aiDoubtLimit)
      : q.aiDoubtsDailyLimit !== undefined && q.aiDoubtsDailyLimit !== null
      ? Number(q.aiDoubtsDailyLimit)
      : isPremium
      ? 200
      : 5;
  const aiDoubtPeriod = normalizeQuotaPeriod(q.aiDoubtPeriod, "daily");

  const aiFlashcardsLimit =
    q.aiFlashcardsLimit !== undefined && q.aiFlashcardsLimit !== null
      ? Number(q.aiFlashcardsLimit)
      : pkg?.ai_flashcards_limit !== undefined && pkg?.ai_flashcards_limit !== null
      ? Number(pkg.ai_flashcards_limit)
      : isPremium
      ? 500
      : 25;
  const aiFlashcardsPeriod = normalizeQuotaPeriod(q.aiFlashcardsPeriod, "monthly");

  return {
    ...q,
    aiTutorLimit,
    aiTutorPeriod,
    aiDoubtLimit,
    aiDoubtPeriod,
    aiDoubtsDailyLimit: aiDoubtLimit,
    aiFlashcardsLimit,
    aiFlashcardsPeriod,
  };
}

export function getPeriodStartDate(period = "daily") {
  const now = new Date();
  const p = normalizeQuotaPeriod(period, "daily");
  if (p === "yearly") {
    return new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
  }
  if (p === "monthly") {
    return new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
}

export function getPeriodKeySuffix(period = "daily") {
  const now = new Date();
  const p = normalizeQuotaPeriod(period, "daily");
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  if (p === "yearly") return `${yyyy}`;
  if (p === "monthly") return `${yyyy}-${mm}`;
  return `${yyyy}-${mm}-${dd}`;
}

export async function getPeriodUsage(studentId, metricKey, period = "daily") {
  const suffix = getPeriodKeySuffix(period);
  const key = `student_quota:${studentId}:${metricKey}:${period}:${suffix}`;
  try {
    if (redisClient && redisClient.isOpen) {
      const val = await redisClient.get(key);
      return Number(val || 0);
    }
  } catch (_) {}
  return Number(memoryLedger.get(key) || 0);
}

export async function incrementPeriodUsage(studentId, metricKey, period = "daily", amount = 1) {
  const suffix = getPeriodKeySuffix(period);
  const key = `student_quota:${studentId}:${metricKey}:${period}:${suffix}`;
  const ttlSeconds = period === "yearly" ? 366 * 86400 : period === "monthly" ? 32 * 86400 : 86400;
  try {
    if (redisClient && redisClient.isOpen) {
      const newVal = await redisClient.incrBy(key, Math.round(amount));
      await redisClient.expire(key, ttlSeconds);
      return Number(newVal);
    }
  } catch (_) {}
  const nextVal = Number(memoryLedger.get(key) || 0) + amount;
  memoryLedger.set(key, nextVal);
  return nextVal;
}

function isPremiumPackageDoc(pkg) {
  if (!pkg || typeof pkg !== "object") return false;
  return (
    String(pkg.tier || "").toLowerCase() === "premium" ||
    String(pkg.slug || "").toLowerCase().includes("premium") ||
    Number(pkg.price || 0) > 0
  );
}

function sortPremiumPackagesMonthlyFirst(list = []) {
  const rank = (p) => {
    const c = String(p?.billingCycle || p?.billing_cycle || "monthly").toLowerCase();
    return c === "monthly" ? 1 : c === "quarterly" ? 2 : c === "yearly" ? 3 : 4;
  };
  return [...list].sort(
    (a, b) => rank(a) - rank(b) || (Number(a?.priority || 99) - Number(b?.priority || 99))
  );
}

async function findActivePremiumPackage() {
  try {
    const allPkgs = await getCachedStudentPackages();
    const list = sortPremiumPackagesMonthlyFirst(Array.isArray(allPkgs) ? allPkgs : []);
    return (
      list.find((p) => isPremiumPackageDoc(p) && p.isActive !== false && p.is_active !== false) ||
      list.find((p) => isPremiumPackageDoc(p)) ||
      null
    );
  } catch (_) {
    return null;
  }
}

/**
 * Resolves the student's active subscription package & normalized AI quotas
 * (AI Tutor, Doubt Solver, Revision Cards) with their configured period.
 */
export async function getStudentActiveQuotaConfig(studentId, extraIds = []) {
  let isPremium = false;
  let activePkg = null;

  try {
    if (studentId || (Array.isArray(extraIds) && extraIds.length > 0)) {
      const ent = await getOrCreateStudentEntitlement(
        studentId || extraIds[0],
        "independent_direct",
        extraIds
      );
      isPremium = String(ent?.tier || "").toLowerCase() === "premium";
      if (ent?.activePackage && typeof ent.activePackage === "object") {
        activePkg = ent.activePackage;
      } else if (ent?.activePackage) {
        activePkg = await StudentPackage.findById(ent.activePackage).catch(() => null);
      }
      // If student is Premium but activePackage still points to the old Free package, discard it
      if (isPremium && !isPremiumPackageDoc(activePkg)) {
        activePkg = null;
      }
    }
  } catch (_) {}

  if (!activePkg) {
    try {
      const allPkgs = await getCachedStudentPackages();
      const list = Array.isArray(allPkgs) ? allPkgs : [];
      if (isPremium) {
        const sortedList = sortPremiumPackagesMonthlyFirst(list);
        activePkg =
          sortedList.find(
            (p) =>
              (String(p.tier || "").toLowerCase() === "premium" ||
                String(p.slug || "").toLowerCase().includes("premium")) &&
              p.isActive !== false
          ) ||
          sortedList.find(
            (p) =>
              String(p.tier || "").toLowerCase() === "premium" ||
              String(p.slug || "").toLowerCase().includes("premium")
          );
      } else {
        activePkg = list.find(
          (p) =>
            String(p.tier || "").toLowerCase() === "free" ||
            String(p.slug || "").toLowerCase() === "classtech-free"
        );
      }
    } catch (_) {}
  }

  const q = normalizePackageQuotas(
    activePkg || { tier: isPremium ? "premium" : "free" }
  );

  return {
    isPremium,
    planTier: isPremium ? "premium" : "free",
    billingCycle: activePkg?.billingCycle || activePkg?.billing_cycle || (isPremium ? "monthly" : "free"),
    packageId: activePkg ? String(activePkg._id || activePkg.id || "") : null,
    packageTitle: activePkg?.title || activePkg?.name || (isPremium ? "ClassTech Premium" : "ClassTech Free"),
    aiTutor: { limit: q.aiTutorLimit, period: q.aiTutorPeriod },
    aiDoubt: { limit: q.aiDoubtLimit, period: q.aiDoubtPeriod },
    aiFlashcards: { limit: q.aiFlashcardsLimit, period: q.aiFlashcardsPeriod },
    quotas: q,
  };
}

/**
 * Helper to fetch configured flashcards limit for a given tier
 */
export async function getTierFlashcardLimit(tier = "free") {
  const t = tier === "premium" ? "premium" : "free";

  // 1. Direct Supabase query
  try {
    const { supabase } = await import("../utils/supabase.js");
    const { data } = await supabase
      .from("student_packages")
      .select("ai_flashcards_limit, quotas")
      .eq("tier", t)
      .limit(1)
      .maybeSingle();

    if (data) {
      if (typeof data.ai_flashcards_limit === "number") return data.ai_flashcards_limit;
      if (data.quotas && typeof data.quotas.aiFlashcardsLimit === "number") return data.quotas.aiFlashcardsLimit;
    }
  } catch (_) {}

  // 2. Fallback Mongoose query
  try {
    const slug = tier === "premium" ? "classtech-premium" : "classtech-free";
    const pkg = await StudentPackage.findOne({
      $or: [{ slug }, { tier: t }],
    });
    if (pkg) {
      if (typeof pkg.ai_flashcards_limit === "number") return pkg.ai_flashcards_limit;
      if (pkg.quotas && typeof pkg.quotas.aiFlashcardsLimit === "number") return pkg.quotas.aiFlashcardsLimit;
    }
  } catch (_) {}

  return tier === "premium" ? 500 : 25;
}

/**
 * Helper to update flashcard limits for both tiers
 */
export async function updateTierFlashcardLimits({ freeLimit, premiumLimit }) {
  const results = {};
  const { supabase } = await import("../utils/supabase.js");

  if (typeof freeLimit === "number" && freeLimit >= 0) {
    try {
      await supabase
        .from("student_packages")
        .update({
          ai_flashcards_limit: freeLimit,
          quotas: { aiFlashcardsLimit: freeLimit, aiDoubtsDailyLimit: 5 },
        })
        .eq("tier", "free");
      results.freeLimit = freeLimit;
    } catch (_) {}

    try {
      const pkg = await StudentPackage.findOne({ $or: [{ slug: "classtech-free" }, { tier: "free" }] });
      if (pkg) {
        pkg.ai_flashcards_limit = freeLimit;
        pkg.quotas = { ...(pkg.quotas || {}), aiFlashcardsLimit: freeLimit };
        await pkg.save();
        results.freeLimit = freeLimit;
      }
    } catch (_) {}
  }

  if (typeof premiumLimit === "number" && premiumLimit >= 0) {
    try {
      await supabase
        .from("student_packages")
        .update({
          ai_flashcards_limit: premiumLimit,
          quotas: { aiFlashcardsLimit: premiumLimit, aiDoubtsDailyLimit: 200 },
        })
        .eq("tier", "premium");
      results.premiumLimit = premiumLimit;
    } catch (_) {}

    try {
      const pkg = await StudentPackage.findOne({ $or: [{ slug: "classtech-premium" }, { tier: "premium" }] });
      if (pkg) {
        pkg.ai_flashcards_limit = premiumLimit;
        pkg.quotas = { ...(pkg.quotas || {}), aiFlashcardsLimit: premiumLimit };
        await pkg.save();
        results.premiumLimit = premiumLimit;
      }
    } catch (_) {}
  }

  await invalidateStudentPackagesCache();
  return results;
}

/**
 * Add premium flashcard quota to a student upon upgrade
 */
export async function addStudentPremiumFlashcards(studentId, overrideLimit = null, extraIdentifiers = []) {
  if (!studentId) return null;
  const configuredLimit =
    overrideLimit !== null && overrideLimit !== undefined && Number(overrideLimit) > 0
      ? Number(overrideLimit)
      : await getTierFlashcardLimit("premium");
  const premiumLimit = Number.isFinite(configuredLimit) && configuredLimit > 0 ? configuredLimit : 500;

  const idSet = new Set(
    [studentId, ...(Array.isArray(extraIdentifiers) ? extraIdentifiers : [])]
      .filter((v) => v !== null && v !== undefined && String(v).trim() !== "")
      .map((v) => String(v).trim())
  );
  const candidateIds = Array.from(idSet);

  // 1. Update Supabase students table directly (using canonical ../utils/supabase.js)
  let updatedLimit = null;
  try {
    const { supabase } = await import("../utils/supabase.js");
    if (supabase) {
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const uuidIds = candidateIds.filter((v) => uuidRegex.test(v));
      const orClauses = [];
      for (const uid of uuidIds) {
        orClauses.push(`id.eq.${uid}`);
        orClauses.push(`user_id.eq.${uid}`);
      }
      for (const raw of candidateIds) {
        if (!uuidRegex.test(raw) && !raw.includes(",")) {
          orClauses.push(`enrollment_number.eq.${raw}`);
          orClauses.push(`phone.eq.${raw}`);
        }
      }

      if (orClauses.length > 0) {
        const { data: rows } = await supabase
          .from("students")
          .select("id, flashcards_limit, plan_tier")
          .or(orClauses.join(","));

        if (Array.isArray(rows) && rows.length > 0) {
          for (const row of rows) {
            const curLimit = Number(row?.flashcards_limit || 25);
            const nextLimit = Math.max(curLimit + premiumLimit, premiumLimit);
            await supabase
              .from("students")
              .update({
                flashcards_limit: nextLimit,
                plan_tier: "premium",
              })
              .eq("id", row.id);
            updatedLimit = nextLimit;
          }
        }
      }
    }
  } catch (err) {
    console.warn("[studentEntitlementService] Supabase addStudentPremiumFlashcards warning:", err.message);
  }

  // 2. Also update via Student model (fallback / sync)
  try {
    const Student = (await import("../models/Student.js")).default;
    let stu = null;
    for (const cid of candidateIds) {
      try {
        stu = await Student.findById(cid);
        if (stu) break;
      } catch (_) {}
    }
    if (!stu) {
      stu = await Student.findOne({
        $or: candidateIds.flatMap((cid) => [
          { _id: cid },
          { user: cid },
          { phone: cid },
          { email: cid },
          { enrollmentNumber: cid },
        ]),
      });
    }
    if (stu) {
      const current = Number(stu.flashcards_limit ?? stu.flashcardsLimit ?? 25);
      const newLimit = updatedLimit ?? Math.max(current + premiumLimit, premiumLimit);
      stu.flashcards_limit = newLimit;
      stu.flashcardsLimit = newLimit;
      stu.plan_tier = "premium";
      stu.planTier = "premium";
      await stu.save();
      return { limit: newLimit, tier: "premium", added: premiumLimit };
    }
  } catch (err) {
    console.warn("[studentEntitlementService] Mongoose addStudentPremiumFlashcards warning:", err.message);
  }

  return { limit: updatedLimit ?? premiumLimit, added: premiumLimit, tier: "premium" };
}

async function downgradeStudentPlanToFree(candidateIds = [], freePackId = null) {
  try {
    const cleanIds = Array.from(
      new Set(
        (Array.isArray(candidateIds) ? candidateIds : [candidateIds])
          .filter(Boolean)
          .map((v) => String(v).trim())
          .filter(Boolean)
      )
    );
    if (cleanIds.length === 0) return;

    const freeLimit = await getTierFlashcardLimit("free").catch(() => 25);
    const { supabase } = await import("../utils/supabase.js");
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const uuidIds = cleanIds.filter((v) => uuidRegex.test(v));

    if (supabase && uuidIds.length > 0) {
      const orClauses = uuidIds.flatMap((uid) => [`id.eq.${uid}`, `user_id.eq.${uid}`]);
      await supabase
        .from("students")
        .update({ plan_tier: "free", flashcards_limit: freeLimit })
        .or(orClauses.join(","))
        .catch(() => {});

      await supabase
        .from("student_entitlements")
        .update({
          tier: "free",
          current_tier: "free",
          active_package: freePackId || null,
          package_expires_at: null,
          tier_expires_at: null,
        })
        .in("student_id", cleanIds)
        .catch(() => {});
    }

    const { clearCachePattern } = await import("../utils/cache.js");
    await clearCachePattern("student:sync:").catch(() => {});
    await clearCachePattern("student:dashboard:").catch(() => {});
  } catch (err) {
    console.warn("[studentEntitlementService] downgradeStudentPlanToFree warn:", err.message);
  }
}

/**
 * Get or create a student's entitlement record
 */
export async function getOrCreateStudentEntitlement(
  studentId,
  initialType = "independent_direct",
  extraIds = []
) {
  if (!studentId) return null;
  const candidateIds = Array.from(
    new Set(
      [studentId, ...(Array.isArray(extraIds) ? extraIds : [])]
        .filter((v) => v !== null && v !== undefined && String(v).trim() !== "" && String(v) !== "undefined" && String(v) !== "null")
        .map((v) => String(v).trim())
    )
  );

  let entitlement = await StudentEntitlement.findOne({ studentId }).populate("activePackage");

  if (!entitlement) {
    await ensureDefaultPackages();
    const freePack = await StudentPackage.findOne({ slug: "classtech-free" });

    entitlement = await StudentEntitlement.create({
      studentId,
      studentType: initialType,
      tier: "free",
      activePackage: freePack?._id || null,
      focusCoins: 100, // Welcome gift
      studyStreakDays: 1,
      lastActiveDate: new Date().toISOString().split("T")[0],
      featureOverrides: {},
    });
    if (freePack) {
      entitlement.activePackage = freePack;
    }
  }

  // Check if paid package expired — downgrade entitlement AND students.plan_tier cleanly
  let justExpired = false;
  if (entitlement.packageExpiresAt && new Date(entitlement.packageExpiresAt) < new Date()) {
    justExpired = true;
    entitlement.tier = "free";
    const freePack = await StudentPackage.findOne({ slug: "classtech-free" });
    const freePackId = freePack?._id || freePack?.id || null;
    entitlement.activePackage = freePackId;
    entitlement.packageExpiresAt = null;
    await entitlement.save().catch(() => {});
    if (freePack) {
      entitlement.activePackage = freePack;
    }
    await downgradeStudentPlanToFree(candidateIds, freePackId);
  }

  // Self-heal: check alternate entitlement IDs and students.plan_tier across all candidate IDs
  // Skip self-heal if this entitlement JUST expired (prevents stale plan_tier from re-upgrading to lifetime Premium)
  if (!justExpired && String(entitlement.tier || "").toLowerCase() !== "premium") {
    let foundPremium = false;
    let foundPremiumPkg = null;

    // 1. Check if another candidateId (e.g. userId vs studentId) already has a premium entitlement
    for (const cid of candidateIds) {
      if (cid === String(studentId)) continue;
      try {
        const altEnt = await StudentEntitlement.findOne({ studentId: cid }).populate("activePackage");
        if (altEnt && String(altEnt.tier || "").toLowerCase() === "premium") {
          if (altEnt.packageExpiresAt && new Date(altEnt.packageExpiresAt) < new Date()) {
            // Alternate entitlement also expired -> downgrade all records and do NOT self-heal
            justExpired = true;
            const freePack = await StudentPackage.findOne({ slug: "classtech-free" });
            await downgradeStudentPlanToFree(candidateIds, freePack?._id || freePack?.id || null);
            break;
          }
          foundPremium = true;
          let resolvedAltPkg = altEnt.activePackage;
          if (resolvedAltPkg && typeof resolvedAltPkg !== "object") {
            resolvedAltPkg = await StudentPackage.findById(String(resolvedAltPkg)).catch(() => null);
          }
          if (isPremiumPackageDoc(resolvedAltPkg)) {
            foundPremiumPkg = resolvedAltPkg;
          }
          break;
        }
      } catch (_) {}
    }

    // 2. Check students table directly in Supabase by id OR user_id
    if (!justExpired && !foundPremium) {
      try {
        const { supabase } = await import("../utils/supabase.js");
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const uuidIds = candidateIds.filter((v) => uuidRegex.test(v));
        if (supabase && uuidIds.length > 0) {
          const orClauses = uuidIds.flatMap((uid) => [`id.eq.${uid}`, `user_id.eq.${uid}`]);
          const { data: rows } = await supabase
            .from("students")
            .select("id, plan_tier")
            .or(orClauses.join(","));
          if (Array.isArray(rows) && rows.some((r) => String(r?.plan_tier || "").toLowerCase() === "premium")) {
            foundPremium = true;
          }
        }
      } catch (_) {}
    }

    // 3. Fallback Student model lookup
    if (!justExpired && !foundPremium) {
      try {
        const Student = (await import("../models/Student.js")).default;
        for (const cid of candidateIds) {
          const stu =
            (await Student.findById(cid).catch(() => null)) ||
            (await Student.findOne({ user: cid }).catch(() => null));
          const stuTier = String(stu?.plan_tier || stu?.planTier || "").toLowerCase();
          if (stuTier === "premium") {
            foundPremium = true;
            break;
          }
        }
      } catch (_) {}
    }

    if (foundPremium) {
      entitlement.tier = "premium";
      const premPkg = foundPremiumPkg || (await findActivePremiumPackage());
      if (premPkg) {
        entitlement.activePackage = premPkg._id || premPkg.id || premPkg;
      }
      await entitlement.save().catch(() => {});
      if (premPkg) {
        entitlement.activePackage = premPkg;
      }
    }
  } else {
    // Already marked premium: resolve activePackage if it's a raw ID string (supabaseModel doesn't always populate)
    let resolvedPkg = entitlement.activePackage;
    if (resolvedPkg && typeof resolvedPkg !== "object") {
      resolvedPkg = await StudentPackage.findById(String(resolvedPkg)).catch(() => null);
    }
    if (isPremiumPackageDoc(resolvedPkg)) {
      entitlement.activePackage = resolvedPkg;
    } else {
      // ActivePackage still points to Free package or is missing -> upgrade it (preferring monthly default)
      const premPkg = await findActivePremiumPackage();
      if (premPkg) {
        entitlement.activePackage = premPkg._id || premPkg.id || premPkg;
        await entitlement.save().catch(() => {});
        entitlement.activePackage = premPkg;
      }
    }
  }

  return entitlement;
}

/**
 * Get today's daily usage count for a student
 */
export async function getDailyUsage(studentId, metricKey) {
  const today = new Date().toISOString().split("T")[0];
  const redisKey = `quota:${studentId}:${metricKey}:${today}`;

  if (redisClient && redisClient.isOpen) {
    try {
      const val = await redisClient.get(redisKey);
      return val ? parseInt(val, 10) : 0;
    } catch (_) {}
  }

  const memKey = `${studentId}:${metricKey}:${today}`;
  return memoryLedger.get(memKey) || 0;
}

/**
 * Increment daily usage count for a student
 */
export async function incrementDailyUsage(studentId, metricKey, amount = 1) {
  const today = new Date().toISOString().split("T")[0];
  const redisKey = `quota:${studentId}:${metricKey}:${today}`;

  if (redisClient && redisClient.isOpen) {
    try {
      const newVal = await redisClient.incrBy(redisKey, amount);
      // Expire at end of day (86400s)
      await redisClient.expire(redisKey, 86400);
      return newVal;
    } catch (_) {}
  }

  const memKey = `${studentId}:${metricKey}:${today}`;
  const curr = memoryLedger.get(memKey) || 0;
  const newVal = curr + amount;
  memoryLedger.set(memKey, newVal);
  return newVal;
}

/**
 * Check if a student can access a specific feature or if quota exceeded
 */
export async function checkFeatureAccess(studentId, featureKey) {
  const entitlement = await getOrCreateStudentEntitlement(studentId);
  if (!entitlement) return { allowed: false, reason: "Student profile not found" };

  const pkg = entitlement.activePackage || {};
  const quotas = pkg.quotas || {};
  const features = pkg.features || {};

  // 1. Check Super Admin student-level feature overrides
  if (entitlement.featureOverrides?.has?.(featureKey)) {
    const override = entitlement.featureOverrides.get(featureKey);
    if (override && override.enabled === false) {
      return { allowed: false, reason: "Feature disabled for your profile by administrator" };
    }
  }

  // 2. Metric Quota Check for AI Doubts
  if (featureKey === "ai_tutor") {
    let limit = quotas.aiDoubtsDailyLimit ?? 5;
    // Check override limit
    const override = entitlement.featureOverrides?.get?.(featureKey);
    if (override && override.customDailyLimit > -1) {
      limit = override.customDailyLimit;
    }

    const usedToday = await getDailyUsage(studentId, "ai_doubts");
    if (limit !== -1 && usedToday >= limit) {
      return {
        allowed: false,
        reason: "Daily AI doubt limit reached",
        usedToday,
        limit,
        canUpgrade: true,
      };
    }
    return { allowed: true, usedToday, limit, tier: entitlement.tier };
  }

  // 3. Metric Quota Check for Focus Mode
  if (featureKey === "focus_mode") {
    const limit = quotas.focusModeMaxDailyMinutes ?? 60;
    const usedToday = await getDailyUsage(studentId, "focus_minutes");
    if (limit !== -1 && usedToday >= limit) {
      return {
        allowed: false,
        reason: "Daily focus time limit reached",
        usedToday,
        limit,
        canUpgrade: true,
      };
    }
    return { allowed: true, usedToday, limit, tier: entitlement.tier };
  }

  // 4. Feature Flag Check
  const isEnabled = features[featureKey] !== false;
  return {
    allowed: isEnabled,
    tier: entitlement.tier,
    package: pkg.name,
  };
}
