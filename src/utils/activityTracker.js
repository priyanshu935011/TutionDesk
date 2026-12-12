import SystemMetric from "../models/SystemMetric.js";
import redisClient from "../config/redis.js";
import { supabase } from "./supabase.js";

const ACTIVE_WINDOW_MS = 5 * 60 * 1000; // 5 minutes for real-time "Active Now"
const DB_ACTIVE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes DB fallback (accounts for 5m write throttle)
const PEAK_CHECK_THROTTLE_MS = 60 * 1000; // 1 minute

// In-memory live active tracker (userId -> lastSeenMs) — zero DB overhead, instant accuracy
const _liveActiveSessions = new Map();
let lastPeakCheck = 0;

const pruneLiveSessions = (now = Date.now()) => {
  const cutoff = now - ACTIVE_WINDOW_MS;
  for (const [key, ts] of _liveActiveSessions.entries()) {
    if (ts < cutoff) {
      _liveActiveSessions.delete(key);
    }
  }
};

export const recordActiveSession = (userId, role = "student") => {
  if (!userId) return;
  const r = String(role || "").toLowerCase();
  if (r === "super_admin" || r === "tech_admin") return;
  const now = Date.now();
  _liveActiveSessions.set(`${r}:${String(userId)}`, now);
  if (_liveActiveSessions.size > 5000) {
    pruneLiveSessions(now);
  }
};

export const getLiveActiveCount = async ({ adminEmails = [] } = {}) => {
  const now = Date.now();
  pruneLiveSessions(now);
  const memoryCount = _liveActiveSessions.size;

  let redisCount = 0;
  if (redisClient && redisClient.isReady) {
    try {
      let count = 0;
      for await (const _key of redisClient.scanIterator({
        MATCH: "active:user:*",
        COUNT: 500,
      })) {
        count++;
      }
      redisCount = count;
    } catch (_) {
      redisCount = 0;
    }
  }

  let dbCount = 0;
  try {
    const cutoffIso = new Date(now - DB_ACTIVE_WINDOW_MS).toISOString();
    const adminEmailSet = new Set(
      (adminEmails || []).filter(Boolean).map((e) => String(e).toLowerCase().trim())
    );

    const [usersRes, studentsRes] = await Promise.all([
      supabase
        .from("users")
        .select("id, email, role, is_demo_account")
        .gte("last_active_at", cutoffIso),
      supabase
        .from("students")
        .select("id, email, enrollment_number, is_demo_account")
        .gte("last_active_at", cutoffIso),
    ]);

    const activeUserIds = new Set();
    for (const u of usersRes.data || []) {
      const role = String(u.role || "").toLowerCase();
      const email = String(u.email || "").toLowerCase().trim();
      if (u.is_demo_account) continue;
      if (role === "super_admin" || role === "tech_admin") continue;
      if (email && adminEmailSet.has(email)) continue;
      activeUserIds.add(String(u.id));
    }

    const activeStudentKeys = new Set();
    for (const s of studentsRes.data || []) {
      const email = String(s.email || "").toLowerCase().trim();
      if (s.is_demo_account) continue;
      if (email && adminEmailSet.has(email)) continue;
      activeStudentKeys.add(String(s.enrollment_number || s.id));
    }

    dbCount = activeUserIds.size + activeStudentKeys.size;
  } catch (err) {
    console.warn("getLiveActiveCount DB fallback error:", err?.message || err);
  }

  return Math.max(memoryCount, redisCount, dbCount);
};

export const syncAndGetConcurrentPeak = async (currentActive) => {
  const safeCurrent = Math.max(0, Number(currentActive || 0));
  let highestConcurrent = safeCurrent;
  try {
    const peakMetric = await SystemMetric.findOne({ key: "highestConcurrentActiveUsers" });
    if (!peakMetric) {
      await SystemMetric.create({ key: "highestConcurrentActiveUsers", value: safeCurrent });
      highestConcurrent = safeCurrent;
    } else {
      const savedPeak = Number(peakMetric.value || 0);
      if (safeCurrent > savedPeak) {
        peakMetric.value = safeCurrent;
        await peakMetric.save();
        highestConcurrent = safeCurrent;
      } else {
        highestConcurrent = savedPeak;
      }
    }
  } catch (err) {
    console.warn("syncAndGetConcurrentPeak error:", err?.message || err);
  }
  return highestConcurrent;
};

export const updateConcurrentPeak = async () => {
  const now = Date.now();
  if (now - lastPeakCheck < PEAK_CHECK_THROTTLE_MS) {
    return;
  }
  lastPeakCheck = now;

  try {
    const currentActive = await getLiveActiveCount();
    await syncAndGetConcurrentPeak(currentActive);
  } catch (err) {
    console.error("Peak active check error:", err);
  }
};
