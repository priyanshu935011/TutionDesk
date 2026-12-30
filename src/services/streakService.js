import StreakTask from "../models/StreakTask.js";
import Badge from "../models/Badge.js";
import Student from "../models/Student.js";
import StudentStreak from "../models/StudentStreak.js";
import TestSeriesAttempt from "../models/TestSeriesAttempt.js";
import VideoWatchLog from "../models/VideoWatchLog.js";
import AiDoubtHistory from "../models/AiDoubtHistory.js";
import { supabase } from "../utils/supabase.js";
import { getOrSetSWR, deleteCache } from "../utils/cache.js";

/**
 * Resolve any request or raw user/student ID to a single canonical Student._id string
 * so all activity recorders and GET /streaks ALWAYS share the exact same student_streaks row.
 */
export const resolveCanonicalStreakStudentId = async (reqOrId) => {
  if (!reqOrId) return null;

  // Case 1: Express req object
  if (typeof reqOrId === "object" && (reqOrId.user || reqOrId.student || reqOrId.headers || reqOrId.query)) {
    const req = reqOrId;
    if (req.query?.studentId && (req.user?.role === "super_admin" || req.user?.role === "teacher")) {
      return String(req.query.studentId);
    }
    const directStudentId = req.student?._id || req.student?.id || req.studentId || req.user?.studentId;
    if (directStudentId && String(directStudentId) !== "guest_student") {
      return String(directStudentId);
    }

    const candidateId = req.user?._id || req.user?.id || req.headers?.["x-student-id"] || req.headers?.["x-user-id"];
    if (candidateId) {
      try {
        const directStudent = await Student.findById(candidateId).select("_id");
        if (directStudent?._id) return String(directStudent._id);
      } catch (_) {}
    }

    // Try matching linked Student doc by enrollmentNumber, email, or phone
    try {
      const orConds = [];
      if (req.user?.enrollmentNumber) orConds.push({ enrollmentNumber: String(req.user.enrollmentNumber).trim() });
      if (req.user?.email) orConds.push({ email: String(req.user.email).trim().toLowerCase() });
      const rawPhone = String(req.user?.phone || "").replace(/\D/g, "");
      const last10 = rawPhone.length >= 10 ? rawPhone.slice(-10) : "";
      if (last10) {
        orConds.push({ phone: last10 }, { phone: `+91${last10}` }, { parentPhone: last10 });
      }
      if (orConds.length > 0) {
        const matched = await Student.findOne({ $or: orConds }).select("_id");
        if (matched?._id) return String(matched._id);
      }
    } catch (_) {}

    return candidateId ? String(candidateId) : null;
  }

  // Case 2: Raw ID string / ObjectId
  const raw = String(reqOrId).trim();
  if (!raw || raw === "guest_student") return null;
  try {
    const directStudent = await Student.findById(raw).select("_id");
    if (directStudent?._id) return String(directStudent._id);
  } catch (_) {}
  return raw;
};

/**
 * Returns current date formatted as YYYY-MM-DD in India Standard Time (UTC+5:30).
 * Uses deterministic UTC+5:30 arithmetic so it never depends on host ICU locale quirks.
 */
export const getDateInIST = (date = new Date()) => {
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  const istDate = new Date(istMs);
  const y = istDate.getUTCFullYear();
  const m = String(istDate.getUTCMonth() + 1).padStart(2, "0");
  const d = String(istDate.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};

/**
 * Resolve the true most-recent active IST date ("YYYY-MM-DD") from both
 * lastActiveDateIST and activityHistory entries where isStreakMarked === true.
 */
const getEffectiveLastActiveDateIST = (streakDoc) => {
  let latest = "";
  const candidates = [
    streakDoc?.lastActiveDateIST,
    streakDoc?.lastActiveDateIst,
    streakDoc?.last_active_date_ist,
  ];
  for (const c of candidates) {
    const s = String(c || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s) && s > latest) {
      latest = s;
    }
  }
  for (const entry of streakDoc?.activityHistory || streakDoc?.activity_history || []) {
    if (entry?.isStreakMarked && entry?.dateIST) {
      const s = String(entry.dateIST).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s) && s > latest) {
        latest = s;
      }
    }
  }
  // Safe fallback for legacy rows where last_active_date_ist was empty due to camelToSnake mismatch
  if (!latest && Number(streakDoc?.currentStreak ?? streakDoc?.current_streak ?? 0) > 0) {
    const rawTs = streakDoc?.updatedAt || streakDoc?.updated_at || streakDoc?.createdAt || streakDoc?.created_at;
    if (rawTs) {
      const d = new Date(rawTs);
      if (!isNaN(d.getTime())) {
        latest = getDateInIST(d);
      }
    }
  }
  return latest;
};

/**
 * Count exact consecutive marked days ending on today (if marked) or yesterday
 * (if today is not yet marked — streak stays alive until 23:59:59 IST today!).
 */
const computeConsecutiveStreakFromHistory = (streakDoc, todayStrIST = getDateInIST()) => {
  const markedDates = new Set();
  for (const entry of streakDoc?.activityHistory || []) {
    if (entry?.isStreakMarked && entry?.dateIST) {
      const s = String(entry.dateIST).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        markedDates.add(s);
      }
    }
  }
  const yesterdayStrIST = getYesterdayInIST(todayStrIST);
  let cursor = markedDates.has(todayStrIST)
    ? todayStrIST
    : markedDates.has(yesterdayStrIST)
      ? yesterdayStrIST
      : null;

  if (!cursor) return 0;

  let count = 0;
  while (markedDates.has(cursor)) {
    count++;
    cursor = getYesterdayInIST(cursor);
  }
  return count;
};

/**
 * Reconcile streakDoc.currentStreak & lastActiveDateIST against IST calendar + activityHistory:
 * - Streak stays ALIVE at 00:00 AM IST if yesterday was completed (user has all of today to continue).
 * - Streak resets to 0 ONLY if neither today nor yesterday was completed.
 * - Self-heals currentStreak from consecutive activityHistory days so yesterday(1) + today(1) = 2.
 */
const reconcileStreakState = (streakDoc, todayStrIST = getDateInIST()) => {
  if (!streakDoc) return;
  const yesterdayStrIST = getYesterdayInIST(todayStrIST);
  const effectiveLast = getEffectiveLastActiveDateIST(streakDoc);
  if (effectiveLast) {
    streakDoc.lastActiveDateIST = effectiveLast;
  }

  const historyStreak = computeConsecutiveStreakFromHistory(streakDoc, todayStrIST);
  const isAlive =
    effectiveLast === todayStrIST ||
    effectiveLast === yesterdayStrIST ||
    historyStreak > 0;

  if (!isAlive) {
    streakDoc.currentStreak = 0;
    return;
  }

  // Self-heal from activityHistory if currentStreak ever drifted lower
  if (historyStreak > (streakDoc.currentStreak || 0)) {
    streakDoc.currentStreak = historyStreak;
  }
  if ((streakDoc.currentStreak || 0) > (streakDoc.longestStreak || 0)) {
    streakDoc.longestStreak = streakDoc.currentStreak;
  }
};

/**
 * Returns Date object boundaries for a given IST date string "YYYY-MM-DD".
 */
export const getISTDayRange = (dateStrIST) => {
  // IST is UTC+5:30. "YYYY-MM-DD" starts at 00:00:00 IST = previous day 18:30:00 UTC
  const [year, month, day] = dateStrIST.split("-").map(Number);
  const startUTC = new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - 5.5 * 3600 * 1000);
  const endUTC = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - 5.5 * 3600 * 1000);
  return { startUTC, endUTC };
};

/**
 * Calculates yesterday's date string in IST.
 */
export const getYesterdayInIST = (todayStrIST = getDateInIST()) => {
  const [year, month, day] = todayStrIST.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().split("T")[0];
};

/**
 * Returns a 7-day rolling calendar starting from Day 1 of the current streak (in IST).
 * Example: If today is Day 4 of the current streak, the 7-day strip starts on Day 1
 * so the previous 3 days + today all display the active fire/streak symbol.
 */
export const getWeekDaysInIST = (currentStreakDoc = null) => {
  const todayStr = getDateInIST();
  const [year, month, day] = todayStr.split("-").map(Number);
  const todayDate = new Date(Date.UTC(year, month - 1, day));

  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const activityMap = new Map();
  if (currentStreakDoc?.activityHistory) {
    for (const item of currentStreakDoc.activityHistory) {
      if (item?.dateIST) {
        activityMap.set(item.dateIST, Boolean(item.isStreakMarked));
      }
    }
  }

  const streak = Math.max(0, Number(currentStreakDoc?.currentStreak || 0));
  const todayMarked =
    activityMap.get(todayStr) === true ||
    currentStreakDoc?.lastActiveDateIST === todayStr;

  // Start from Day 1 of the current streak (clamped so today is always inside the 7-day window)
  let daysBeforeToday = 0;
  if (streak > 0) {
    daysBeforeToday = todayMarked
      ? Math.min(6, Math.max(0, streak - 1))
      : Math.min(6, streak);
  }

  const days = [];
  let todayIndex = daysBeforeToday;

  for (let i = 0; i < 7; i++) {
    const offsetFromToday = i - daysBeforeToday;
    const d = new Date(todayDate);
    d.setUTCDate(todayDate.getUTCDate() + offsetFromToday);
    const dateStr = d.toISOString().split("T")[0];
    const label = dayNames[d.getUTCDay()];
    const isToday = offsetFromToday === 0;
    const isPast = offsetFromToday < 0;
    if (isToday) todayIndex = i;

    // Mark completed for all previous days in the active streak + today if marked
    const inActiveStreakWindow =
      streak > 0 &&
      (isPast || (isToday && todayMarked));
    const isCompleted = Boolean(activityMap.get(dateStr) || inActiveStreakWindow);

    days.push({
      day: label,
      name: label,
      date: dateStr,
      isPast,
      isToday,
      isCompleted,
    });
  }

  return { days, todayIndex };
};

/**
 * Seed default streak tasks and badges if empty.
 */
export const seedDefaultStreakData = async () => {
  try {
    const taskCount = await StreakTask.countDocuments();
    if (taskCount === 0) {
      await StreakTask.insertMany([
        {
          title: "Attend a class",
          subtitle: "Join a live or recorded class",
          taskType: "attend_class",
          targetCount: 1,
          icon: "menu_book_rounded",
          isActive: true,
          sortOrder: 1,
        },
        {
          title: "Solve 5 practice questions",
          subtitle: "From any subject",
          taskType: "solve_questions",
          targetCount: 5,
          icon: "track_changes_rounded",
          isActive: true,
          sortOrder: 2,
        },
        {
          title: "Complete a test",
          subtitle: "Attempt any test (mini or full)",
          taskType: "complete_test",
          targetCount: 1,
          icon: "assignment_outlined",
          isActive: true,
          sortOrder: 3,
        },
      ]);
    }

    const badgeCount = await Badge.countDocuments();
    if (badgeCount === 0) {
      await Badge.insertMany([
        {
          title: "Streak Master",
          description: "Maintain a 30-day streak",
          symbol: "fa-fire",
          fontAwesomeCode: "fa-fire",
          backgroundColor: "#F59E0B",
          criteriaType: "streak_days",
          targetValue: 30,
          badgeTier: "Master",
          isActive: true,
          sortOrder: 1,
        },
        {
          title: "Class Attender",
          description: "Attend 50 live or recorded classes",
          symbol: "fa-book-open",
          fontAwesomeCode: "fa-book-open",
          backgroundColor: "#3B82F6",
          criteriaType: "classes_attended",
          targetValue: 50,
          badgeTier: "Silver",
          isActive: true,
          sortOrder: 2,
        },
        {
          title: "Practice Pro",
          description: "Solve 500 practice questions",
          symbol: "fa-bullseye",
          fontAwesomeCode: "fa-bullseye",
          backgroundColor: "#8B5CF6",
          criteriaType: "questions_solved",
          targetValue: 500,
          badgeTier: "Diamond",
          isActive: true,
          sortOrder: 3,
        },
        {
          title: "Test Taker",
          description: "Attempt 25 chapter or mock tests",
          symbol: "fa-check-circle",
          fontAwesomeCode: "fa-check-circle",
          backgroundColor: "#10B981",
          criteriaType: "tests_completed",
          targetValue: 25,
          badgeTier: "Gold",
          isActive: true,
          sortOrder: 4,
        },
        {
          title: "Top Performer",
          description: "Score 90%+ in 5 tests",
          symbol: "fa-trophy",
          fontAwesomeCode: "fa-trophy",
          backgroundColor: "#F59E0B",
          criteriaType: "score_percentage",
          targetValue: 5,
          badgeTier: "Master",
          isActive: true,
          sortOrder: 5,
        },
        {
          title: "Consistency Pro",
          description: "Maintain a 60-day learning streak",
          symbol: "fa-crown",
          fontAwesomeCode: "fa-crown",
          backgroundColor: "#64748B",
          criteriaType: "streak_days",
          targetValue: 60,
          badgeTier: "Diamond",
          isActive: true,
          sortOrder: 6,
        },
      ]);
    }
  } catch (err) {
    console.warn("[StreakService] Seed default data notice:", err.message);
  }
};

/**
 * Persist StudentStreak document reliably (handles Supabase JSONB array updates).
 */
const persistStreakDoc = async (streakDoc) => {
  if (!streakDoc) return;
  try {
    const rowId = streakDoc._id || streakDoc.id;
    const studentIdStr = streakDoc.studentId ? String(streakDoc.studentId) : "";
    const effectiveLast = String(streakDoc.lastActiveDateIST || "").trim();

    const corePayload = {
      current_streak: Number(streakDoc.currentStreak || 0),
      longest_streak: Number(streakDoc.longestStreak || 0),
      last_active_date_ist: effectiveLast,
      updated_at: new Date().toISOString(),
    };
    const fullPayload = {
      ...corePayload,
      activity_history: Array.isArray(streakDoc.activityHistory) ? streakDoc.activityHistory : [],
      unlocked_badges: Array.isArray(streakDoc.unlockedBadges) ? streakDoc.unlockedBadges : [],
    };

    const targetCol = rowId ? "id" : studentIdStr ? "student_id" : null;
    const targetVal = rowId ? String(rowId) : studentIdStr;
    if (!targetCol || !targetVal) return;

    // Try full update (including JSONB activity_history & unlocked_badges) first
    const { error: fullErr } = await supabase
      .from("student_streaks")
      .update(fullPayload)
      .eq(targetCol, targetVal);

    if (fullErr) {
      // Fallback to core columns if activity_history/unlocked_badges columns haven't been added yet
      const { error: coreErr } = await supabase
        .from("student_streaks")
        .update(corePayload)
        .eq(targetCol, targetVal);
      if (coreErr) {
        console.warn("[StreakService] persistStreakDoc fallback error:", coreErr.message);
      }
    }
  } catch (err) {
    console.warn("[StreakService] persistStreakDoc warning:", err.message);
  }
};

/**
 * Compute real lifetime metrics (combining activityHistory + DB attempts) and unlock any newly earned badges.
 */
const evaluateAndUnlockBadges = async (streakDoc, canonicalStudentId) => {
  let lifetimeQuestions = 0;
  let lifetimeTests = 0;
  let lifetimeClasses = 0;
  let lifetimeRevisionCards = 0;
  let lifetimeVoiceTutor = 0;
  let lifetimeDoubts = 0;
  let lifetimeHighScoreTests = 0;

  for (const hist of streakDoc.activityHistory || []) {
    const m = hist?.taskMetrics || {};
    lifetimeQuestions += Number(m.questionsSolved || 0);
    lifetimeTests += Number(m.testsCompleted || 0);
    lifetimeClasses += Number(m.classesAttended || 0) + Number(m.videosWatched || 0);
    lifetimeRevisionCards += Number(m.revisionCardsReviewed || 0);
    lifetimeVoiceTutor += Number(m.voiceTutorInteractions || 0);
    lifetimeDoubts += Math.max(Number(m.doubtsSolved || 0), Number(m.doubtsAsked || 0));
    lifetimeHighScoreTests += Number(m.highScoreTests || 0);
  }

  // Augment with real DB lifetime totals so existing past tests/attempts count too
  try {
    const allAttempts = await TestSeriesAttempt.find({
      $or: [{ student: canonicalStudentId }, { student_id: canonicalStudentId }],
    }).lean();
    if (Array.isArray(allAttempts) && allAttempts.length > 0) {
      lifetimeTests = Math.max(lifetimeTests, allAttempts.length);
      let dbTotalQs = 0;
      let dbHighScores = 0;
      for (const att of allAttempts) {
        const pct = Number(att.percentage || 0);
        if (pct >= 90) dbHighScores++;
        dbTotalQs += Array.isArray(att.answers)
          ? att.answers.length
          : Number(att.attemptedQuestions || att.totalQuestions || 0);
      }
      lifetimeQuestions = Math.max(lifetimeQuestions, dbTotalQs);
      lifetimeHighScoreTests = Math.max(lifetimeHighScoreTests, dbHighScores);
    }
  } catch (_) {}

  const allBadges = await Badge.find({ isActive: true }).sort({ sortOrder: 1 }).lean();
  const unlockedBadgeMap = new Map();
  for (const ub of streakDoc.unlockedBadges || []) {
    if (ub?.badgeId) {
      unlockedBadgeMap.set(String(ub.badgeId), ub.unlockedAt || new Date());
    }
  }

  const newlyUnlockedBadges = [];
  const badgePayload = allBadges.map((badge) => {
    let currentValue = 0;
    switch (badge.criteriaType) {
      case "streak_days":
        currentValue = Math.max(streakDoc.currentStreak || 0, streakDoc.longestStreak || 0);
        break;
      case "revision_cards":
      case "revision_cards_reviewed":
        currentValue = lifetimeRevisionCards;
        break;
      case "voice_tutor":
      case "voice_tutor_sessions":
        currentValue = lifetimeVoiceTutor;
        break;
      case "doubt_solver":
      case "doubts_solved":
        currentValue = lifetimeDoubts;
        break;
      case "questions_solved":
        currentValue = lifetimeQuestions;
        break;
      case "tests_completed":
        currentValue = lifetimeTests;
        break;
      case "classes_attended":
        currentValue = lifetimeClasses;
        break;
      case "score_percentage":
        currentValue = lifetimeHighScoreTests;
        break;
      case "custom": {
        const text = `${badge.title || ""} ${badge.description || ""}`.toLowerCase();
        if (text.includes("flashcard") || text.includes("revision")) {
          currentValue = lifetimeRevisionCards;
        } else if (text.includes("doubt")) {
          currentValue = lifetimeDoubts;
        } else if (text.includes("voice") || text.includes("audio")) {
          currentValue = lifetimeVoiceTutor;
        } else {
          currentValue = streakDoc.currentStreak || 0;
        }
        break;
      }
      default:
        currentValue = streakDoc.currentStreak || 0;
    }

    const targetVal = Math.max(1, Number(badge.targetValue) || 1);
    const alreadyUnlocked = unlockedBadgeMap.has(String(badge._id));
    const isUnlocked = alreadyUnlocked || currentValue >= targetVal;

    const badgeSummary = {
      _id: badge._id,
      id: String(badge._id),
      title: badge.title,
      description: badge.description,
      symbol: badge.symbol || badge.fontAwesomeCode || "fa-award",
      fontAwesomeCode: badge.fontAwesomeCode || badge.symbol || "fa-award",
      backgroundColor: badge.backgroundColor || "#8B5CF6",
      criteriaType: badge.criteriaType,
      targetValue: targetVal,
      currentValue,
      progress: Math.min(1.0, Number((currentValue / targetVal).toFixed(2))),
      badgeTier: badge.badgeTier || "Gold",
      isUnlocked,
    };

    if (isUnlocked && !alreadyUnlocked) {
      streakDoc.unlockedBadges.push({
        badgeId: badge._id,
        unlockedAt: new Date(),
        criteriaValueAtUnlock: currentValue,
      });
      unlockedBadgeMap.set(String(badge._id), new Date());
      newlyUnlockedBadges.push(badgeSummary);
    }

    return badgeSummary;
  });

  return { badgePayload, newlyUnlockedBadges };
};

/**
 * Record an activity performed by student today in IST, update tasks/streak/badges,
 * and return a structured gamification celebration payload for instant UI pop-ups.
 */
export const recordStudentActivity = async (studentIdOrReq, metrics = {}) => {
  const studentId = await resolveCanonicalStreakStudentId(studentIdOrReq);
  if (!studentId) return null;
  try {
    await seedDefaultStreakData();
    const todayStrIST = getDateInIST();
    let streakDoc = null;
    try {
      streakDoc = await StudentStreak.findOne({ studentId });
    } catch (_) {}

    if (!streakDoc) {
      try {
        streakDoc = await StudentStreak.create({
          studentId,
          currentStreak: 0,
          longestStreak: 0,
          activityHistory: [],
          unlockedBadges: [],
        });
      } catch (_) {
        try {
          streakDoc = new StudentStreak({
            studentId,
            currentStreak: 0,
            longestStreak: 0,
            activityHistory: [],
            unlockedBadges: [],
          });
        } catch (_) {
          streakDoc = {
            studentId,
            currentStreak: 0,
            longestStreak: 0,
            activityHistory: [],
            unlockedBadges: [],
            save: async () => {},
          };
        }
      }
    }

    if (!Array.isArray(streakDoc.activityHistory)) streakDoc.activityHistory = [];
    if (!Array.isArray(streakDoc.unlockedBadges)) streakDoc.unlockedBadges = [];

    let todayEntry = streakDoc.activityHistory.find((a) => a && a.dateIST === todayStrIST);
    if (!todayEntry) {
      todayEntry = {
        dateIST: todayStrIST,
        isStreakMarked: false,
        completedTasks: [],
        taskMetrics: {
          classesAttended: 0,
          questionsSolved: 0,
          testsCompleted: 0,
          highScoreTests: 0,
          videosWatched: 0,
          doubtsAsked: 0,
          doubtsSolved: 0,
          revisionCardsReviewed: 0,
          voiceTutorInteractions: 0,
          qotdAnswered: 0,
          qotdCorrect: 0,
        },
      };
      streakDoc.activityHistory.push(todayEntry);
    }

    if (!todayEntry.taskMetrics) todayEntry.taskMetrics = {};

    // Reconcile streak against IST calendar & activityHistory (keeps yesterday's streak alive, resets only if yesterday was missed)
    reconcileStreakState(streakDoc, todayStrIST);

    const prevCompletedSet = new Set((todayEntry.completedTasks || []).map((id) => String(id)));
    const previousStreak = Number(streakDoc.currentStreak || 0);

    if (metrics.classesAttended) todayEntry.taskMetrics.classesAttended = (todayEntry.taskMetrics.classesAttended || 0) + (Number(metrics.classesAttended) || 0);
    if (metrics.questionsSolved) todayEntry.taskMetrics.questionsSolved = (todayEntry.taskMetrics.questionsSolved || 0) + (Number(metrics.questionsSolved) || 0);
    if (metrics.testsCompleted) todayEntry.taskMetrics.testsCompleted = (todayEntry.taskMetrics.testsCompleted || 0) + (Number(metrics.testsCompleted) || 0);
    if (metrics.highScoreTests) todayEntry.taskMetrics.highScoreTests = (todayEntry.taskMetrics.highScoreTests || 0) + (Number(metrics.highScoreTests) || 0);
    if (metrics.videosWatched) todayEntry.taskMetrics.videosWatched = (todayEntry.taskMetrics.videosWatched || 0) + (Number(metrics.videosWatched) || 0);
    if (metrics.doubtsAsked) todayEntry.taskMetrics.doubtsAsked = (todayEntry.taskMetrics.doubtsAsked || 0) + (Number(metrics.doubtsAsked) || 0);
    if (metrics.doubtsSolved) todayEntry.taskMetrics.doubtsSolved = (todayEntry.taskMetrics.doubtsSolved || 0) + (Number(metrics.doubtsSolved) || 0);
    if (metrics.revisionCardsReviewed) todayEntry.taskMetrics.revisionCardsReviewed = (todayEntry.taskMetrics.revisionCardsReviewed || 0) + (Number(metrics.revisionCardsReviewed) || 0);
    if (metrics.voiceTutorInteractions) todayEntry.taskMetrics.voiceTutorInteractions = (todayEntry.taskMetrics.voiceTutorInteractions || 0) + (Number(metrics.voiceTutorInteractions) || 0);
    if (metrics.qotdAnswered) todayEntry.taskMetrics.qotdAnswered = (todayEntry.taskMetrics.qotdAnswered || 0) + (Number(metrics.qotdAnswered) || 0);
    if (metrics.qotdCorrect) todayEntry.taskMetrics.qotdCorrect = (todayEntry.taskMetrics.qotdCorrect || 0) + (Number(metrics.qotdCorrect) || 0);
    if (metrics.qotdAttempt && typeof metrics.qotdAttempt === "object") {
      todayEntry.qotdAttempt = metrics.qotdAttempt;
    }

    const { streakIncreased, activeTasks, newlyCompletedTasks } = await evaluateTasksAndStreaks(
      streakDoc,
      todayEntry,
      prevCompletedSet
    );
    reconcileStreakState(streakDoc, todayStrIST);
    const { newlyUnlockedBadges } = await evaluateAndUnlockBadges(streakDoc, studentId);
    await persistStreakDoc(streakDoc);

    const { days: weekDays, todayIndex } = getWeekDaysInIST(streakDoc);

    try {
      await deleteCache(`student:streaks:${studentId}:${todayStrIST}`);
    } catch (_) {}

    return {
      streakIncreased,
      previousStreak,
      currentStreak: streakDoc.currentStreak || 0,
      longestStreak: streakDoc.longestStreak || 0,
      todayDateIST: todayStrIST,
      todayIndex,
      weekDays,
      completedTasksCount: (todayEntry.completedTasks || []).length,
      requiredTasksCount: activeTasks.length,
      newlyCompletedTasks,
      newlyUnlockedBadges,
    };
  } catch (err) {
    console.error("[StreakService] recordStudentActivity error:", err);
    return null;
  }
};

/**
 * Helper to evaluate which tasks are satisfied today and recalculate streak.
 */
const evaluateTasksAndStreaks = async (streakDoc, todayEntry, prevCompletedSet = new Set()) => {
  const activeTasks = await getOrSetSWR(
    "gamification:streak_tasks:active",
    () => StreakTask.find({ isActive: true }).sort({ sortOrder: 1 }).lean(),
    { ttlSeconds: 600, staleSeconds: 3600 }
  );
  const completedTaskIds = [];
  const newlyCompletedTasks = [];

  for (const task of activeTasks) {
    let currentVal = 0;
    switch (task.taskType) {
      case "attend_class":
        currentVal = (todayEntry.taskMetrics?.classesAttended || 0) + (todayEntry.taskMetrics?.videosWatched || 0);
        break;
      case "solve_questions":
        currentVal = todayEntry.taskMetrics?.questionsSolved || 0;
        break;
      case "complete_test":
        currentVal = todayEntry.taskMetrics?.testsCompleted || 0;
        break;
      case "watch_video":
        currentVal = todayEntry.taskMetrics?.videosWatched || 0;
        break;
      case "ask_doubt":
      case "doubt_solver":
        currentVal = Math.max(todayEntry.taskMetrics?.doubtsSolved || 0, todayEntry.taskMetrics?.doubtsAsked || 0);
        break;
      case "revision_cards":
        currentVal = todayEntry.taskMetrics?.revisionCardsReviewed || 0;
        break;
      case "voice_tutor":
        currentVal = todayEntry.taskMetrics?.voiceTutorInteractions || 0;
        break;
      case "question_of_the_day":
        currentVal = todayEntry.taskMetrics?.qotdAnswered || (todayEntry.qotdAttempt ? 1 : 0);
        break;
      default:
        if (String(task.title || "").toLowerCase().includes("question of the day")) {
          currentVal = todayEntry.taskMetrics?.qotdAnswered || (todayEntry.qotdAttempt ? 1 : 0);
        } else {
          currentVal = (todayEntry.taskMetrics?.testsCompleted || 0) + (todayEntry.taskMetrics?.questionsSolved || 0);
        }
    }

    if (currentVal >= task.targetCount) {
      completedTaskIds.push(task._id);
      if (!prevCompletedSet.has(String(task._id))) {
        newlyCompletedTasks.push({
          id: String(task._id),
          title: task.title,
          taskType: task.taskType,
        });
      }
    }
  }

  todayEntry.completedTasks = completedTaskIds;

  // User marks today's streak by completing all active tasks OR answering today's Question of the Day
  const threshold = activeTasks.length;
  const wasMarked = Boolean(todayEntry.isStreakMarked);
  const answeredQotdToday =
    (todayEntry.taskMetrics?.qotdAnswered || 0) >= 1 || Boolean(todayEntry.qotdAttempt);
  const isNowMarked =
    answeredQotdToday || (activeTasks.length > 0 && completedTaskIds.length >= threshold);
  todayEntry.isStreakMarked = isNowMarked;

  let streakIncreased = false;
  const alreadyMarkedToday =
    wasMarked ||
    String(streakDoc.lastActiveDateIST || "").trim() === String(todayEntry.dateIST || "").trim();

  if (isNowMarked && !alreadyMarkedToday) {
    const yesterdayStr = getYesterdayInIST(todayEntry.dateIST);
    const yesterdayEntry = streakDoc.activityHistory.find((a) => a && a.dateIST === yesterdayStr);
    const effectiveLast = getEffectiveLastActiveDateIST(streakDoc);
    const historyStreak = computeConsecutiveStreakFromHistory(streakDoc, todayEntry.dateIST);
    const prevStreakVal = Number(streakDoc.currentStreak || 0);

    if (
      (yesterdayEntry && yesterdayEntry.isStreakMarked) ||
      effectiveLast === yesterdayStr
    ) {
      const incremented = Math.max(1, prevStreakVal) + 1;
      streakDoc.currentStreak = Math.max(incremented, historyStreak);
    } else {
      streakDoc.currentStreak = Math.max(1, historyStreak);
    }

    streakDoc.lastActiveDateIST = todayEntry.dateIST;
    if (streakDoc.currentStreak > (streakDoc.longestStreak || 0)) {
      streakDoc.longestStreak = streakDoc.currentStreak;
    }
    streakIncreased = streakDoc.currentStreak > prevStreakVal;
  }

  return { streakIncreased, activeTasks, newlyCompletedTasks };
};

/**
 * Get comprehensive streak & badges data for student.
 */
export const getStudentStreaksAndBadges = async (studentId) => {
  const todayStrIST = getDateInIST();
  const cacheKey = `student:streaks:${studentId}:${todayStrIST}`;

  return getOrSetSWR(
    cacheKey,
    async () => _computeStudentStreaksAndBadges(studentId, todayStrIST),
    { ttlSeconds: 45, staleSeconds: 300 }
  );
};

const _computeStudentStreaksAndBadges = async (studentId, todayStrIST) => {
  await seedDefaultStreakData();

  let streakDoc = null;
  try {
    streakDoc = await StudentStreak.findOne({ studentId });
  } catch (err) {
    console.warn("[StreakService] findOne student streak notice:", err.message);
  }

  if (!streakDoc) {
    try {
      streakDoc = await StudentStreak.create({
        studentId,
        currentStreak: 0,
        longestStreak: 0,
        activityHistory: [],
        unlockedBadges: [],
      });
    } catch (_) {
      try {
        streakDoc = new StudentStreak({
          studentId,
          currentStreak: 0,
          longestStreak: 0,
          activityHistory: [],
          unlockedBadges: [],
        });
      } catch (_) {
        streakDoc = {
          studentId,
          currentStreak: 0,
          longestStreak: 0,
          activityHistory: [],
          unlockedBadges: [],
          save: async () => {},
        };
      }
    }
  }

  if (!streakDoc) {
    streakDoc = {
      studentId,
      currentStreak: 0,
      longestStreak: 0,
      activityHistory: [],
      unlockedBadges: [],
      save: async () => {},
    };
  }

  if (!Array.isArray(streakDoc.activityHistory)) {
    streakDoc.activityHistory = [];
  }
  if (!Array.isArray(streakDoc.unlockedBadges)) {
    streakDoc.unlockedBadges = [];
  }

  let todayEntry = streakDoc.activityHistory.find((a) => a && a.dateIST === todayStrIST);
  if (!todayEntry) {
    todayEntry = {
      dateIST: todayStrIST,
      isStreakMarked: false,
      completedTasks: [],
      taskMetrics: {
        classesAttended: 0,
        questionsSolved: 0,
        testsCompleted: 0,
        videosWatched: 0,
        doubtsAsked: 0,
      },
    };
    streakDoc.activityHistory.push(todayEntry);
  }

  // Aggregate real activity from database for today in IST — ALL 6 queries in parallel via Promise.all
  try {
    const { startUTC, endUTC } = getISTDayRange(todayStrIST);
    const startIso = startUTC.toISOString();
    const endIso = endUTC.toISOString();
    const studentIdStr = String(studentId);

    const [
      todayAttempts,
      dbVideosWatched,
      dbDoubtsAsked,
      doubtRes,
      revRes,
      tutorRes,
    ] = await Promise.all([
      TestSeriesAttempt.find({
        student: studentId,
        createdAt: { $gte: startUTC, $lte: endUTC },
      })
        .lean()
        .catch(() => []),
      VideoWatchLog.countDocuments({
        student: studentId,
        createdAt: { $gte: startUTC, $lte: endUTC },
      }).catch(() => 0),
      AiDoubtHistory.countDocuments({
        student: studentId,
        createdAt: { $gte: startUTC, $lte: endUTC },
      }).catch(() => 0),
      Promise.resolve(
        supabase
          .from("student_doubts")
          .select("id", { count: "exact", head: true })
          .eq("user_id", studentIdStr)
          .gte("created_at", startIso)
          .lte("created_at", endIso)
      ).catch(() => ({ count: 0 })),
      Promise.resolve(
        supabase
          .from("flashcard_reviews")
          .select("id", { count: "exact", head: true })
          .eq("user_id", studentIdStr)
          .gte("created_at", startIso)
          .lte("created_at", endIso)
      ).catch(() => ({ count: 0 })),
      Promise.resolve(
        supabase
          .from("ai_harvest_logs")
          .select("id", { count: "exact", head: true })
          .or(`student_id.eq.${studentIdStr},user_id.eq.${studentIdStr}`)
          .in("task_type", ["AI_VOICE_TUTOR_INTERACT", "AI_VOICE_TUTOR_VISUAL", "AI_VOICE_TUTOR", "AI_VOICE_TUTOR_GREETING"])
          .gte("created_at", startIso)
          .lte("created_at", endIso)
      ).catch(() => ({ count: 0 })),
    ]);

    const dbTestsCompleted = Array.isArray(todayAttempts) ? todayAttempts.length : 0;
    let dbQuestionsSolved = 0;
    for (const att of todayAttempts || []) {
      if (Array.isArray(att.answers)) {
        dbQuestionsSolved += att.answers.length;
      } else if (att.totalQuestions) {
        dbQuestionsSolved += att.totalQuestions;
      }
    }

    const dbDoubtsSolved = Number(doubtRes?.count || 0);
    const dbRevisionCards = Number(revRes?.count || 0);
    const dbVoiceTutor = Number(tutorRes?.count || 0);

    // Maximize metrics with DB observations
    todayEntry.taskMetrics.testsCompleted = Math.max(todayEntry.taskMetrics.testsCompleted || 0, dbTestsCompleted);
    todayEntry.taskMetrics.questionsSolved = Math.max(todayEntry.taskMetrics.questionsSolved || 0, dbQuestionsSolved);
    todayEntry.taskMetrics.videosWatched = Math.max(todayEntry.taskMetrics.videosWatched || 0, Number(dbVideosWatched || 0));
    todayEntry.taskMetrics.doubtsAsked = Math.max(todayEntry.taskMetrics.doubtsAsked || 0, Number(dbDoubtsAsked || 0), dbDoubtsSolved);
    todayEntry.taskMetrics.doubtsSolved = Math.max(todayEntry.taskMetrics.doubtsSolved || 0, Number(dbDoubtsAsked || 0), dbDoubtsSolved);
    todayEntry.taskMetrics.revisionCardsReviewed = Math.max(todayEntry.taskMetrics.revisionCardsReviewed || 0, dbRevisionCards);
    todayEntry.taskMetrics.voiceTutorInteractions = Math.max(todayEntry.taskMetrics.voiceTutorInteractions || 0, dbVoiceTutor);
  } catch (err) {
    console.warn("[StreakService] DB activity aggregation notice:", err.message);
  }

  // Reconcile streak against IST calendar & activityHistory (keeps yesterday's streak alive, self-heals consecutive days, resets only if yesterday was missed)
  reconcileStreakState(streakDoc, todayStrIST);

  // Evaluate tasks, update streak, and unlock badges via unified helper
  const { activeTasks } = await evaluateTasksAndStreaks(streakDoc, todayEntry);
  reconcileStreakState(streakDoc, todayStrIST);
  const { badgePayload } = await evaluateAndUnlockBadges(streakDoc, studentId);
  await persistStreakDoc(streakDoc);

  const taskPayload = activeTasks.map((task) => {
    let currentCount = 0;
    switch (task.taskType) {
      case "attend_class":
        currentCount = (todayEntry.taskMetrics?.classesAttended || 0) + (todayEntry.taskMetrics?.videosWatched || 0);
        break;
      case "solve_questions":
        currentCount = todayEntry.taskMetrics?.questionsSolved || 0;
        break;
      case "complete_test":
        currentCount = todayEntry.taskMetrics?.testsCompleted || 0;
        break;
      case "watch_video":
        currentCount = todayEntry.taskMetrics?.videosWatched || 0;
        break;
      case "ask_doubt":
      case "doubt_solver":
        currentCount = Math.max(todayEntry.taskMetrics?.doubtsSolved || 0, todayEntry.taskMetrics?.doubtsAsked || 0);
        break;
      case "revision_cards":
        currentCount = todayEntry.taskMetrics?.revisionCardsReviewed || 0;
        break;
      case "voice_tutor":
        currentCount = todayEntry.taskMetrics?.voiceTutorInteractions || 0;
        break;
      case "question_of_the_day":
        currentCount = todayEntry.taskMetrics?.qotdAnswered || (todayEntry.qotdAttempt ? 1 : 0);
        break;
      default:
        if (String(task.title || "").toLowerCase().includes("question of the day")) {
          currentCount = todayEntry.taskMetrics?.qotdAnswered || (todayEntry.qotdAttempt ? 1 : 0);
        } else {
          currentCount = todayEntry.taskMetrics?.testsCompleted || 0;
        }
    }

    const isCompleted = currentCount >= task.targetCount;
    return {
      _id: task._id,
      id: String(task._id),
      title: task.title,
      subtitle: task.subtitle,
      taskType: task.taskType,
      targetCount: task.targetCount,
      currentCount,
      isCompleted,
      icon: task.icon || "assignment_outlined",
    };
  });

  const { days: weekDays, todayIndex } = getWeekDaysInIST(streakDoc);
  const weekDateSet = new Set(weekDays.map((d) => d.dateIST).filter(Boolean));
  let questionsSolvedWeek = 0;
  let testsCompletedWeek = 0;
  let questionsSolvedTotal = 0;
  let testsCompletedTotal = 0;
  for (const entry of streakDoc.activityHistory || []) {
    const m = entry?.taskMetrics || {};
    const q = Number(m.questionsSolved || 0) + Number(m.qotdAnswered || 0);
    const t = Number(m.testsCompleted || 0);
    questionsSolvedTotal += q;
    testsCompletedTotal += t;
    if (entry?.dateIST && weekDateSet.has(entry.dateIST)) {
      questionsSolvedWeek += q;
      testsCompletedWeek += t;
    }
  }
  const activeDaysThisWeek = weekDays.filter((d) => d.completed === true).length;
  const badgesUnlocked = badgePayload.filter((b) => b.isUnlocked === true).length;

  return {
    currentStreak: streakDoc.currentStreak || 0,
    longestStreak: streakDoc.longestStreak || 0,
    todayIndex,
    todayDateIST: todayStrIST,
    resetsAtIST: "00:00 AM IST",
    weekDays,
    tasks: taskPayload,
    completedTasksCount: taskPayload.filter((t) => t.isCompleted).length,
    requiredTasksCount: activeTasks.length,
    badges: badgePayload,
    weeklySnapshot: {
      activeDaysThisWeek,
      questionsSolvedWeek,
      testsCompletedWeek,
      questionsSolvedTotal,
      testsCompletedTotal,
      badgesUnlocked,
      totalBadges: badgePayload.length,
    },
  };
};

/**
 * Reset all expired streaks in DB strictly at 00:00 AM IST.
 * Any student whose lastActiveDateIST is neither today (IST) nor yesterday (IST)
 * gets currentStreak reset to 0.
 */
export const resetExpiredStreaksAtMidnightIST = async () => {
  try {
    const todayStrIST = getDateInIST();
    const yesterdayStrIST = getYesterdayInIST(todayStrIST);
    const { data: activeStreaks, error } = await supabase
      .from("student_streaks")
      .select("*")
      .gt("current_streak", 0);
    if (error) {
      console.warn("[StreakService] midnight IST fetch warning:", error.message);
      return;
    }
    let resetCount = 0;

    for (const doc of activeStreaks || []) {
      const effectiveLast = getEffectiveLastActiveDateIST(doc);
      // Streak stays ALIVE if last active was today OR yesterday in IST.
      // It resets to 0 ONLY if the student missed the entire previous day (i.e. neither today nor yesterday).
      const isAlive =
        effectiveLast === todayStrIST ||
        effectiveLast === yesterdayStrIST;

      if (!isAlive) {
        await supabase
          .from("student_streaks")
          .update({ current_streak: 0, updated_at: new Date().toISOString() })
          .eq("id", doc.id);
        resetCount++;
      } else if (effectiveLast && effectiveLast !== doc.last_active_date_ist) {
        await supabase
          .from("student_streaks")
          .update({ last_active_date_ist: effectiveLast })
          .eq("id", doc.id);
      }
    }
    if (resetCount > 0) {
      console.log(`[StreakService] 00:00 AM IST reset cleared ${resetCount} expired streak(s) (${todayStrIST})`);
    }
  } catch (err) {
    console.warn("[StreakService] midnight IST streak reset warning:", err.message);
  }
};

let _midnightResetTimer = null;

/**
 * Compute milliseconds until next 00:00:05 AM IST (Asia/Kolkata).
 */
const getMsUntilNextMidnightIST = () => {
  const now = new Date();
  const todayStrIST = getDateInIST(now);
  const [y, m, d] = todayStrIST.split("-").map(Number);
  // Next day 00:00:05 IST in UTC = Date.UTC(y, m-1, d+1, 0, 0, 5) - 5.5h
  const nextMidnightUTC = Date.UTC(y, m - 1, d + 1, 0, 0, 5) - 5.5 * 3600 * 1000;
  return Math.max(1000, nextMidnightUTC - now.getTime());
};

/**
 * Start daily scheduler that resets expired streaks strictly at 00:00 AM IST.
 */
export const startStreakMidnightResetScheduler = () => {
  if (_midnightResetTimer) return;

  // Sweep once on startup for any streaks expired before server boot
  resetExpiredStreaksAtMidnightIST();

  const scheduleNext = () => {
    const delayMs = getMsUntilNextMidnightIST();
    _midnightResetTimer = setTimeout(async () => {
      await resetExpiredStreaksAtMidnightIST();
      scheduleNext();
    }, delayMs);
    if (typeof _midnightResetTimer.unref === "function") {
      _midnightResetTimer.unref();
    }
  };

  scheduleNext();
  console.log("[StreakService] 00:00 AM IST daily streak reset scheduler started");
};
