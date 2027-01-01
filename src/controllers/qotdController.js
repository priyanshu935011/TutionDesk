import crypto from "crypto";
import SystemSetting from "../models/SystemSetting.js";
import StudentStreak from "../models/StudentStreak.js";
import {
  getDateInIST,
  recordStudentActivity,
  resolveCanonicalStreakStudentId,
} from "../services/streakService.js";

export const QOTD_GOALS = [
  "Class 9",
  "Class 10",
  "Class 11",
  "Class 12",
  "NEET",
  "JEE Main",
  "JEE Advanced",
  "CUET",
  "Bank & SSC",
];

const OPENAI_BASE = "https://api.openai.com/v1";
const monthCache = new Map(); // monthKey -> { data, expiresAt }
const CACHE_TTL_MS = 60 * 1000;

const GOAL_SUBJECT_HINTS = {
  "Class 9": ["Mathematics", "Science", "Social Science", "English"],
  "Class 10": ["Mathematics", "Science", "Social Science", "English", "Computer Applications"],
  "Class 11": ["Physics", "Chemistry", "Mathematics", "Biology", "Accountancy", "Economics"],
  "Class 12": ["Physics", "Chemistry", "Mathematics", "Biology", "Accountancy", "Economics", "Computer Science"],
  NEET: ["Biology", "Physics", "Chemistry"],
  "JEE Main": ["Physics", "Chemistry", "Mathematics"],
  "JEE Advanced": ["Physics", "Chemistry", "Mathematics"],
  CUET: ["General Test", "English", "Physics", "Accountancy", "Economics", "Mathematics"],
  "Bank & SSC": ["Quantitative Aptitude", "Reasoning", "English", "General Awareness"],
};

const monthKeyFor = (monthStr) => `qotd_calendar_${monthStr}`;

export const getMsUntilNextMidnightIST = (now = new Date()) => {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNowMs = now.getTime() + istOffsetMs;
  const istDate = new Date(istNowMs);
  const nextMidnightUtcMs =
    Date.UTC(
      istDate.getUTCFullYear(),
      istDate.getUTCMonth(),
      istDate.getUTCDate() + 1,
      0,
      0,
      0,
      0
    ) - istOffsetMs;
  return {
    msUntilMidnightIST: Math.max(1000, nextMidnightUtcMs - now.getTime()),
    nextRolloverAtISO: new Date(nextMidnightUtcMs).toISOString(),
  };
};

const normalizeGoalName = (raw) => {
  const s = String(raw || "").trim();
  if (!s) return "ALL";
  if (s.toUpperCase() === "ALL") return "ALL";
  const lower = s.toLowerCase();
  for (const g of QOTD_GOALS) {
    if (g.toLowerCase() === lower) return g;
  }
  if (lower.includes("neet")) return "NEET";
  if (lower.includes("advanced") || lower.includes("adv")) return "JEE Advanced";
  if (lower.includes("jee")) return "JEE Main";
  if (lower.includes("cuet")) return "CUET";
  if (lower.includes("bank") || lower.includes("ssc")) return "Bank & SSC";
  if (lower.includes("12")) return "Class 12";
  if (lower.includes("11")) return "Class 11";
  if (lower.includes("10")) return "Class 10";
  if (lower.includes("9")) return "Class 9";
  return s;
};

export const loadMonthCalendar = async (monthStr, { bypassCache = false } = {}) => {
  const key = monthKeyFor(monthStr);
  const cached = monthCache.get(key);
  if (!bypassCache && cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  const setting = await SystemSetting.findOne({ key });
  const days =
    setting?.value && typeof setting.value === "object" && setting.value.days && typeof setting.value.days === "object"
      ? setting.value.days
      : {};
  const data = { month: monthStr, days };
  monthCache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
  return data;
};

export const saveMonthCalendar = async (monthStr, days) => {
  const key = monthKeyFor(monthStr);
  let setting = await SystemSetting.findOne({ key });
  const payload = { month: monthStr, days };
  if (setting) {
    setting.value = payload;
    await setting.save();
  } else {
    await SystemSetting.create({
      key,
      value: payload,
      description: `Question of the Day calendar schedule for ${monthStr}`,
    });
  }
  monthCache.set(key, { data: payload, expiresAt: Date.now() + CACHE_TTL_MS });
  return payload;
};

const getOpenAiKey = async () => {
  try {
    const setting = await SystemSetting.findOne({ key: "ai_global_settings" });
    const k = String(setting?.value?.openaiApiKey || process.env.OPENAI_API_KEY || "").trim();
    if (k) return k;
  } catch (_) {}
  return String(process.env.OPENAI_API_KEY || "").trim();
};

const generateQuestionsBatchWithAI = async (apiKey, goal, datesList) => {
  const subjects = GOAL_SUBJECT_HINTS[goal] || ["General"];
  const count = datesList.length;
  const prompt = `Generate ${count} unique, high-quality, exam-accurate multiple-choice Questions of the Day for Indian "${goal}" students.
Rotate subjects evenly across: ${subjects.join(", ")}.
Mix difficulty levels (easy, medium, hard). Keep each question concise (1-3 sentences), crystal clear, no markdown images, plain clean mathematical notation (e.g. x², √2, π, °).
Each question MUST have exactly 4 distinct options, one unambiguously correct answer (correctIndex 0-3), and a crisp 2-3 sentence explanation.

Return ONLY valid JSON with this exact shape:
{
  "questions": [
    {
      "subject": "string",
      "topic": "string",
      "difficulty": "easy|medium|hard",
      "questionText": "string",
      "options": ["optA", "optB", "optC", "optD"],
      "correctIndex": 0,
      "explanation": "string"
    }
  ]
}`;

  const res = await fetch(`${OPENAI_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "gpt-4.1-mini",
      temperature: 0.7,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: "You are an expert Indian curriculum question author for CBSE, NEET, JEE, CUET, and Bank/SSC exams. Always output strict valid JSON.",
        },
        { role: "user", content: prompt },
      ],
    }),
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `OpenAI ${res.status}`);
  }
  const content = json?.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);
  const rawList = Array.isArray(parsed?.questions) ? parsed.questions : [];
  const results = [];
  for (let i = 0; i < Math.min(rawList.length, datesList.length); i++) {
    const q = rawList[i];
    const opts = Array.isArray(q?.options) ? q.options.map((o) => String(o || "").trim()).filter(Boolean) : [];
    if (!q?.questionText || opts.length < 4) continue;
    const cIdx = Number(q.correctIndex);
    results.push({
      dateIST: datesList[i],
      id: `qotd_${datesList[i]}_${goal.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
      goal,
      subject: String(q.subject || subjects[i % subjects.length]).trim(),
      topic: String(q.topic || "Core Concept").trim(),
      difficulty: ["easy", "medium", "hard"].includes(String(q.difficulty || "").toLowerCase())
        ? String(q.difficulty).toLowerCase()
        : "medium",
      questionText: String(q.questionText).trim(),
      options: opts.slice(0, 4),
      correctIndex: Number.isInteger(cIdx) && cIdx >= 0 && cIdx <= 3 ? cIdx : 0,
      explanation: String(q.explanation || "Review the core concept to verify this solution.").trim(),
      isActive: true,
      createdBy: "ai_batch",
      stats: { totalAttempts: 0, correctAttempts: 0 },
      updatedAt: new Date().toISOString(),
    });
  }
  return results;
};

// =============================================================================
// SUPER ADMIN ENDPOINTS
// =============================================================================

export const getAdminQotdCalendar = async (req, res) => {
  try {
    const todayIST = getDateInIST();
    const rawMonth = String(req.query.month || todayIST.slice(0, 7)).trim();
    const month = /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : todayIST.slice(0, 7);
    const filterGoal = req.query.goal ? normalizeGoalName(req.query.goal) : "";

    const cal = await loadMonthCalendar(month, { bypassCache: true });
    const days = cal.days || {};

    let totalQuestions = 0;
    let coveredDays = 0;
    const filteredDays = {};

    for (const [dateStr, goalMap] of Object.entries(days)) {
      if (!goalMap || typeof goalMap !== "object") continue;
      if (filterGoal && filterGoal !== "ALL_FILTER") {
        if (goalMap[filterGoal]) {
          filteredDays[dateStr] = { [filterGoal]: goalMap[filterGoal] };
          totalQuestions += 1;
          coveredDays += 1;
        }
      } else {
        const count = Object.keys(goalMap).length;
        if (count > 0) {
          filteredDays[dateStr] = goalMap;
          totalQuestions += count;
          coveredDays += 1;
        }
      }
    }

    return res.json({
      success: true,
      month,
      todayIST,
      goals: QOTD_GOALS,
      days: filteredDays,
      summary: {
        coveredDays,
        totalQuestions,
        totalGoals: QOTD_GOALS.length,
      },
    });
  } catch (err) {
    console.error("getAdminQotdCalendar error:", err);
    return res.status(500).json({ success: false, message: "Could not fetch QOTD calendar." });
  }
};

export const upsertAdminQotdSchedule = async (req, res) => {
  try {
    const {
      dateIST,
      goal,
      subject,
      topic,
      difficulty,
      questionText,
      options,
      correctIndex,
      explanation,
      isActive = true,
    } = req.body || {};

    const cleanDate = String(dateIST || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      return res.status(400).json({ success: false, message: "Valid dateIST (YYYY-MM-DD) is required." });
    }
    const cleanGoal = normalizeGoalName(goal);
    const cleanQ = String(questionText || "").trim();
    const cleanOpts = Array.isArray(options) ? options.map((o) => String(o || "").trim()) : [];
    const cIdx = Number(correctIndex);

    if (!cleanQ) {
      return res.status(400).json({ success: false, message: "Question text is required." });
    }
    if (cleanOpts.length !== 4 || cleanOpts.some((o) => !o)) {
      return res.status(400).json({ success: false, message: "Exactly 4 non-empty options are required." });
    }
    if (!Number.isInteger(cIdx) || cIdx < 0 || cIdx > 3) {
      return res.status(400).json({ success: false, message: "correctIndex must be 0, 1, 2, or 3." });
    }

    const monthStr = cleanDate.slice(0, 7);
    const cal = await loadMonthCalendar(monthStr, { bypassCache: true });
    const days = { ...(cal.days || {}) };
    const dayEntry = { ...(days[cleanDate] || {}) };
    const prev = dayEntry[cleanGoal];

    const record = {
      id: prev?.id || `qotd_${cleanDate}_${cleanGoal.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_${crypto.randomBytes(2).toString("hex")}`,
      dateIST: cleanDate,
      goal: cleanGoal,
      subject: String(subject || "General").trim() || "General",
      topic: String(topic || "").trim(),
      difficulty: ["easy", "medium", "hard"].includes(String(difficulty || "").toLowerCase())
        ? String(difficulty).toLowerCase()
        : "medium",
      questionText: cleanQ,
      options: cleanOpts,
      correctIndex: cIdx,
      explanation: String(explanation || "").trim(),
      isActive: isActive !== false,
      createdBy: "super_admin",
      stats: prev?.stats || { totalAttempts: 0, correctAttempts: 0 },
      updatedAt: new Date().toISOString(),
    };

    dayEntry[cleanGoal] = record;
    days[cleanDate] = dayEntry;
    await saveMonthCalendar(monthStr, days);

    return res.json({
      success: true,
      message: `Scheduled Question of the Day for ${cleanGoal} on ${cleanDate}.`,
      question: record,
    });
  } catch (err) {
    console.error("upsertAdminQotdSchedule error:", err);
    return res.status(500).json({ success: false, message: "Could not save scheduled question." });
  }
};

export const deleteAdminQotdSchedule = async (req, res) => {
  try {
    const cleanDate = String(req.query.dateIST || req.body?.dateIST || "").trim();
    const cleanGoal = normalizeGoalName(req.query.goal || req.body?.goal);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      return res.status(400).json({ success: false, message: "Valid dateIST (YYYY-MM-DD) is required." });
    }
    const monthStr = cleanDate.slice(0, 7);
    const cal = await loadMonthCalendar(monthStr, { bypassCache: true });
    const days = { ...(cal.days || {}) };
    if (days[cleanDate] && days[cleanDate][cleanGoal]) {
      const dayEntry = { ...days[cleanDate] };
      delete dayEntry[cleanGoal];
      if (Object.keys(dayEntry).length === 0) {
        delete days[cleanDate];
      } else {
        days[cleanDate] = dayEntry;
      }
      await saveMonthCalendar(monthStr, days);
    }
    return res.json({ success: true, message: `Removed question for ${cleanGoal} on ${cleanDate}.` });
  } catch (err) {
    console.error("deleteAdminQotdSchedule error:", err);
    return res.status(500).json({ success: false, message: "Could not delete scheduled question." });
  }
};

export const aiGenerateAdminQotd = async (req, res) => {
  try {
    const {
      mode = "month", // "single" | "month" | "year"
      dateIST,
      month,
      goal = "ALL_GOALS",
      overwrite = false,
    } = req.body || {};

    const apiKey = await getOpenAiKey();
    if (!apiKey) {
      return res.status(400).json({ success: false, message: "OpenAI API key is not configured in AI Settings." });
    }

    const targetGoals =
      goal === "ALL_GOALS" || !goal ? QOTD_GOALS : [normalizeGoalName(goal)];

    // Mode 1: Single date + single goal suggestion (instant)
    if (mode === "single") {
      const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateIST || "")) ? String(dateIST) : getDateInIST();
      const singleGoal = targetGoals[0] || "Class 10";
      const list = await generateQuestionsBatchWithAI(apiKey, singleGoal, [cleanDate]);
      if (!list.length) {
        return res.status(500).json({ success: false, message: "AI could not generate a question. Please try again." });
      }
      return res.json({ success: true, question: list[0] });
    }

    // Build target dates list (Month or 365-day Full Year)
    const todayIST = getDateInIST();
    const dates = [];
    if (mode === "year") {
      const [y, m, d] = todayIST.split("-").map(Number);
      const start = new Date(Date.UTC(y, m - 1, d));
      for (let i = 0; i < 365; i++) {
        const cur = new Date(start);
        cur.setUTCDate(start.getUTCDate() + i);
        dates.push(cur.toISOString().split("T")[0]);
      }
    } else {
      const targetMonth = /^\d{4}-\d{2}$/.test(String(month || "")) ? String(month) : todayIST.slice(0, 7);
      const [y, m] = targetMonth.split("-").map(Number);
      const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
      for (let day = 1; day <= daysInMonth; day++) {
        dates.push(`${targetMonth}-${String(day).padStart(2, "0")}`);
      }
    }

    // Group dates by month
    const byMonth = new Map();
    for (const d of dates) {
      const mk = d.slice(0, 7);
      if (!byMonth.has(mk)) byMonth.set(mk, []);
      byMonth.get(mk).push(d);
    }

    let generatedCount = 0;

    for (const [mk, monthDates] of byMonth.entries()) {
      const cal = await loadMonthCalendar(mk, { bypassCache: true });
      const days = { ...(cal.days || {}) };

      // Process goals with concurrency 3
      const tasks = [];
      for (const g of targetGoals) {
        const missing = monthDates.filter((d) => overwrite || !days[d]?.[g]);
        if (missing.length === 0) continue;
        // Chunk by 12 questions per OpenAI call for crisp JSON reliability
        for (let i = 0; i < missing.length; i += 12) {
          tasks.push({ goal: g, datesChunk: missing.slice(i, i + 12) });
        }
      }

      let tIdx = 0;
      const runWorker = async () => {
        while (tIdx < tasks.length) {
          const cur = tasks[tIdx++];
          try {
            const items = await generateQuestionsBatchWithAI(apiKey, cur.goal, cur.datesChunk);
            for (const q of items) {
              if (!days[q.dateIST]) days[q.dateIST] = {};
              days[q.dateIST][cur.goal] = q;
              generatedCount++;
            }
          } catch (e) {
            console.warn(`[QOTD AI] ${mk} ${cur.goal} chunk failed:`, e.message);
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(4, Math.max(1, tasks.length)) }, () => runWorker()));
      if (tasks.length > 0) {
        await saveMonthCalendar(mk, days);
      }
    }

    return res.json({
      success: true,
      message: `Generated and scheduled ${generatedCount} Question(s) of the Day.`,
      generatedCount,
      mode,
    });
  } catch (err) {
    console.error("aiGenerateAdminQotd error:", err);
    return res.status(500).json({ success: false, message: err.message || "AI generation failed." });
  }
};

// =============================================================================
// STUDENT PORTAL ENDPOINTS (00:00 IST AUTO-SWITCH + STREAKS)
// =============================================================================

export const getStudentTodayQotd = async (req, res) => {
  try {
    const todayIST = getDateInIST();
    const monthStr = todayIST.slice(0, 7);
    const rawGoal = req.query.goal || req.student?.targetExam || req.student?.goal || req.student?.className || "";
    const goal = normalizeGoalName(rawGoal);

    const [cal, studentId] = await Promise.all([
      loadMonthCalendar(monthStr),
      resolveCanonicalStreakStudentId(req).catch(() => null),
    ]);
    const dayMap = cal.days?.[todayIST] || {};

    let question = dayMap[goal] && dayMap[goal].isActive !== false ? dayMap[goal] : null;
    if (!question && dayMap.ALL && dayMap.ALL.isActive !== false) {
      question = dayMap.ALL;
    }

    const { msUntilMidnightIST, nextRolloverAtISO } = getMsUntilNextMidnightIST();

    if (!question) {
      return res.json({
        success: true,
        hasQuestion: false,
        dateIST: todayIST,
        goal,
        msUntilMidnightIST,
        nextRolloverAtISO,
        question: null,
        attempt: null,
      });
    }

    // Check if this student already answered today's QOTD (stored inside student_streaks.activityHistory)
    let attempt = null;
    if (studentId) {
      try {
        const streakDoc = await StudentStreak.findOne({ studentId });
        const todayEntry = (streakDoc?.activityHistory || []).find((a) => a && a.dateIST === todayIST);
        if (todayEntry?.qotdAttempt) {
          attempt = todayEntry.qotdAttempt;
        }
      } catch (_) {}
    }

    const totalAttempts = Number(question.stats?.totalAttempts || 0);
    const correctAttempts = Number(question.stats?.correctAttempts || 0);
    const accuracyPercent = totalAttempts > 0 ? Math.round((correctAttempts / totalAttempts) * 100) : null;

    const safeQuestion = {
      id: question.id,
      dateIST: todayIST,
      goal: question.goal,
      subject: question.subject,
      topic: question.topic || "",
      difficulty: question.difficulty || "medium",
      questionText: question.questionText,
      options: question.options,
      totalAttempts,
      accuracyPercent,
      // Only reveal answer & explanation AFTER the student submits today's attempt
      ...(attempt
        ? {
            correctIndex: question.correctIndex,
            explanation: question.explanation || "",
          }
        : {}),
    };

    return res.json({
      success: true,
      hasQuestion: true,
      dateIST: todayIST,
      goal,
      msUntilMidnightIST,
      nextRolloverAtISO,
      question: safeQuestion,
      attempt,
    });
  } catch (err) {
    console.error("getStudentTodayQotd error:", err);
    return res.status(500).json({ success: false, message: "Could not load Question of the Day." });
  }
};

export const submitStudentQotdAttempt = async (req, res) => {
  try {
    const todayIST = getDateInIST();
    const monthStr = todayIST.slice(0, 7);
    const { goal: rawGoal, selectedIndex } = req.body || {};
    const sIdx = Number(selectedIndex);

    if (!Number.isInteger(sIdx) || sIdx < 0 || sIdx > 3) {
      return res.status(400).json({ success: false, message: "Please select a valid option (0-3)." });
    }

    const goal = normalizeGoalName(
      rawGoal || req.student?.targetExam || req.student?.goal || req.student?.className || ""
    );

    const cal = await loadMonthCalendar(monthStr, { bypassCache: true });
    const dayMap = cal.days?.[todayIST] || {};
    const matchedGoalKey =
      dayMap[goal] && dayMap[goal].isActive !== false
        ? goal
        : dayMap.ALL && dayMap.ALL.isActive !== false
          ? "ALL"
          : null;

    if (!matchedGoalKey) {
      return res.status(404).json({ success: false, message: "No Question of the Day scheduled for today." });
    }

    const question = dayMap[matchedGoalKey];
    const studentId = await resolveCanonicalStreakStudentId(req);

    // Check if already answered today (idempotent return — prevents duplicate streak/stats)
    if (studentId) {
      try {
        const streakDoc = await StudentStreak.findOne({ studentId });
        const todayEntry = (streakDoc?.activityHistory || []).find((a) => a && a.dateIST === todayIST);
        if (todayEntry?.qotdAttempt) {
          const total = Number(question.stats?.totalAttempts || 0);
          const correct = Number(question.stats?.correctAttempts || 0);
          return res.json({
            success: true,
            alreadyAnswered: true,
            isCorrect: Boolean(todayEntry.qotdAttempt.isCorrect),
            correctIndex: question.correctIndex,
            explanation: question.explanation || "",
            accuracyPercent: total > 0 ? Math.round((correct / total) * 100) : null,
            attempt: todayEntry.qotdAttempt,
            gamification: null,
          });
        }
      } catch (_) {}
    }

    const isCorrect = sIdx === Number(question.correctIndex);
    const attempt = {
      questionId: question.id,
      dateIST: todayIST,
      goal: matchedGoalKey,
      selectedIndex: sIdx,
      isCorrect,
      answeredAt: new Date().toISOString(),
    };

    // Update streak & daily tasks immediately (attempting marks today's streak!)
    const gamification = studentId
      ? await recordStudentActivity(req, {
          qotdAnswered: 1,
          qotdCorrect: isCorrect ? 1 : 0,
          questionsSolved: 1,
          qotdAttempt: attempt,
        })
      : null;

    // Update aggregate stats on the scheduled question (best-effort)
    const nextTotal = Number(question.stats?.totalAttempts || 0) + 1;
    const nextCorrect = Number(question.stats?.correctAttempts || 0) + (isCorrect ? 1 : 0);
    const accuracyPercent = Math.round((nextCorrect / nextTotal) * 100);
    try {
      const nextDays = { ...(cal.days || {}) };
      nextDays[todayIST] = {
        ...dayMap,
        [matchedGoalKey]: {
          ...question,
          stats: { totalAttempts: nextTotal, correctAttempts: nextCorrect },
        },
      };
      await saveMonthCalendar(monthStr, nextDays);
    } catch (_) {}

    return res.json({
      success: true,
      alreadyAnswered: false,
      isCorrect,
      correctIndex: question.correctIndex,
      explanation: question.explanation || "",
      totalAttempts: nextTotal,
      accuracyPercent,
      attempt,
      gamification,
    });
  } catch (err) {
    console.error("submitStudentQotdAttempt error:", err);
    return res.status(500).json({ success: false, message: "Could not submit your answer." });
  }
};
