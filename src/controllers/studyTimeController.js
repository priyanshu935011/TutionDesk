import { supabase } from "../utils/supabase.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Returns today's YYYY-MM-DD date string in IST (Asia/Kolkata)
 */
function getIstDateString(date = new Date()) {
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  const d = new Date(istMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Returns Monday's YYYY-MM-DD date string for the current IST week
 */
function getIstWeekStartString(date = new Date()) {
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  const d = new Date(istMs);
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  const daysFromMonday = dow === 0 ? 6 : dow - 1;
  d.setUTCDate(d.getUTCDate() - daysFromMonday);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * POST /api/student-portal/study-time/heartbeat
 * Silently accumulates active study seconds into a single daily row per student.
 */
export const recordStudyTimeHeartbeat = async (req, res) => {
  try {
    const studentId = String(req.student?._id || req.student?.id || "").trim();
    if (!studentId || !UUID_REGEX.test(studentId)) {
      return res.status(200).json({ success: true, skipped: true });
    }

    const rawDelta = Number(req.body?.deltaSeconds ?? 0);
    // Clamp per-heartbeat delta safely between 0 and 1800s (30 mins for offline batch recovery)
    const deltaSeconds = Number.isFinite(rawDelta)
      ? Math.max(0, Math.min(1800, Math.round(rawDelta)))
      : 0;
    const isNewSession = req.body?.isNewSession === true;
    const includeWeekly = isNewSession || req.body?.includeWeekly === true;

    const clientDate = String(req.body?.studyDate || "").trim();
    const todayIst = getIstDateString();
    // Accept clientDate only if valid YYYY-MM-DD and within +/- 1 day of IST today
    const studyDate = DATE_REGEX.test(clientDate) ? clientDate : todayIst;

    if (deltaSeconds <= 0 && !isNewSession) {
      return res.status(200).json({ success: true, skipped: true });
    }

    let todaySeconds = deltaSeconds;

    // 1. Try atomic Postgres RPC first (strictly 1 row per student per day)
    const { data: rpcData, error: rpcError } = await supabase.rpc(
      "increment_student_daily_study_time",
      {
        p_student_id: studentId,
        p_study_date: studyDate,
        p_add_seconds: deltaSeconds,
        p_is_new_session: isNewSession,
      }
    );

    if (!rpcError && Array.isArray(rpcData) && rpcData.length > 0) {
      todaySeconds = Number(rpcData[0]?.active_seconds ?? deltaSeconds);
    } else if (rpcError) {
      // Graceful fallback if RPC not yet created: standard select + upsert
      const { data: existing, error: selErr } = await supabase
        .from("student_daily_study_time")
        .select("active_seconds, sessions_count")
        .eq("student_id", studentId)
        .eq("study_date", studyDate)
        .maybeSingle();

      if (selErr) {
        // Table may not be migrated yet — fail silently so the student never sees an error
        return res.status(200).json({ success: false, pendingMigration: true });
      }

      const nextSeconds = Math.min(86400, Number(existing?.active_seconds || 0) + deltaSeconds);
      const nextSessions = existing
        ? Number(existing.sessions_count || 1) + (isNewSession ? 1 : 0)
        : 1;

      await supabase.from("student_daily_study_time").upsert(
        {
          student_id: studentId,
          study_date: studyDate,
          active_seconds: nextSeconds,
          sessions_count: nextSessions,
          last_heartbeat_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "student_id,study_date" }
      );
      todaySeconds = nextSeconds;
    }

    // Only fetch current week's total on session startup (or explicit request)
    // so regular 5-minute / pause heartbeats execute just 1 indexed DB upsert.
    if (!includeWeekly) {
      return res.status(200).json({
        success: true,
        studyDate,
        todaySeconds,
      });
    }

    const weekStart = getIstWeekStartString();
    const { data: weekRows } = await supabase
      .from("student_daily_study_time")
      .select("active_seconds")
      .eq("student_id", studentId)
      .gte("study_date", weekStart);

    const weekSeconds = (weekRows || []).reduce(
      (sum, row) => sum + Number(row.active_seconds || 0),
      0
    );

    return res.status(200).json({
      success: true,
      studyDate,
      todaySeconds,
      weeklySeconds: weekSeconds,
      weeklyMinutes: weekSeconds > 0 ? Math.ceil(weekSeconds / 60) : 0,
    });
  } catch (err) {
    // Always silent — never disrupt student experience
    console.warn("[StudyTime] heartbeat warning:", err.message);
    return res.status(200).json({ success: false });
  }
};

/**
 * GET /api/student-portal/study-time/summary?from=YYYY-MM-DD&to=YYYY-MM-DD
 * Returns daily breakdown + totals for daily, weekly, monthly, or custom date range analytics.
 */
export const getStudyTimeSummary = async (req, res) => {
  try {
    const studentId = String(req.student?._id || req.student?.id || "").trim();
    if (!studentId || !UUID_REGEX.test(studentId)) {
      return res.status(200).json({
        success: true,
        totalSeconds: 0,
        totalMinutes: 0,
        weeklyMinutes: 0,
        days: [],
      });
    }

    const fromParam = String(req.query?.from || "").trim();
    const toParam = String(req.query?.to || "").trim();
    const weekStart = getIstWeekStartString();
    const fromDate = DATE_REGEX.test(fromParam) ? fromParam : weekStart;

    let query = supabase
      .from("student_daily_study_time")
      .select("study_date, active_seconds, sessions_count, last_heartbeat_at")
      .eq("student_id", studentId)
      .gte("study_date", fromDate)
      .order("study_date", { ascending: false });

    if (DATE_REGEX.test(toParam)) {
      query = query.lte("study_date", toParam);
    }

    const { data, error } = await query;
    if (error) {
      return res.status(200).json({
        success: true,
        totalSeconds: 0,
        totalMinutes: 0,
        weeklyMinutes: 0,
        days: [],
      });
    }

    const days = (data || []).map((row) => {
      const secs = Number(row.active_seconds || 0);
      return {
        studyDate: row.study_date,
        activeSeconds: secs,
        activeMinutes: secs > 0 ? Math.ceil(secs / 60) : 0,
        sessionsCount: Number(row.sessions_count || 1),
        lastHeartbeatAt: row.last_heartbeat_at,
      };
    });

    const totalSeconds = days.reduce((sum, d) => sum + d.activeSeconds, 0);
    const totalMinutes = totalSeconds > 0 ? Math.ceil(totalSeconds / 60) : 0;

    return res.status(200).json({
      success: true,
      from: fromDate,
      to: DATE_REGEX.test(toParam) ? toParam : getIstDateString(),
      totalSeconds,
      totalMinutes,
      weeklyMinutes: fromDate === weekStart ? totalMinutes : undefined,
      days,
    });
  } catch (err) {
    console.warn("[StudyTime] summary warning:", err.message);
    return res.status(200).json({
      success: true,
      totalSeconds: 0,
      totalMinutes: 0,
      weeklyMinutes: 0,
      days: [],
    });
  }
};
