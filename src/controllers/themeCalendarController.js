import SystemSetting from "../models/SystemSetting.js";
import { getCache, setCache, deleteCache } from "../utils/cache.js";

const SETTING_KEY = "student_ai_theme_calendar";
const REDIS_CALENDAR_KEY = "student_ai:theme_calendar:doc";
const REDIS_TTL_SECONDS = 86400; // 24 hours in Redis (invalidated immediately on admin save)

export const THEME_CATALOG = [
  {
    id: "default",
    name: "Default ClassTech",
    shortLabel: "Default",
    greeting: "",
    subtitle: "",
    surface: "#F5F6F8",
    surfaceTint: "#EDEFF5",
    primary: "#4C3FBE",
    secondary: "#64748B",
    outline: "#E2E8F0",
  },
  {
    id: "new_year",
    name: "New Year 2027",
    shortLabel: "2027",
    greeting: "Happy New Year 2027",
    subtitle: "Ring in 2027 with today's revision",
    surface: "#F6F8FF",
    surfaceTint: "#FEF5DF",
    primary: "#3B28CC",
    secondary: "#8F5E00",
    outline: "#DCE3F5",
  },
  {
    id: "makar_sankranti",
    name: "Makar Sankranti",
    shortLabel: "Sankranti",
    greeting: "Happy Makar Sankranti",
    subtitle: "Soar high with your daily study goals",
    surface: "#FFF9EE",
    surfaceTint: "#FFF0D6",
    primary: "#B04400",
    secondary: "#0369A1",
    outline: "#F0D9B5",
  },
  {
    id: "republic_day",
    name: "Republic Day",
    shortLabel: "26 Jan",
    greeting: "78th Republic Day",
    subtitle: "Jai Hind • Keep learning & growing",
    surface: "#F8FAFC",
    surfaceTint: "#EFF4FA",
    primary: "#142B6F",
    secondary: "#C84B00",
    outline: "#DCE3EE",
  },
  {
    id: "holi",
    name: "Holi",
    shortLabel: "Holi",
    greeting: "Happy Holi • Rang Barse",
    subtitle: "Color your prep with daily wins",
    surface: "#FFF8FC",
    surfaceTint: "#FCEBF4",
    primary: "#B81458",
    secondary: "#006D61",
    outline: "#F0D4E4",
  },
  {
    id: "independence_day",
    name: "Independence Day",
    shortLabel: "15 Aug",
    greeting: "Happy Independence Day",
    subtitle: "Learn freely, lead tomorrow",
    surface: "#F7FBF8",
    surfaceTint: "#EBF5EF",
    primary: "#0B6E31",
    secondary: "#B84700",
    outline: "#D4E6DA",
  },
  {
    id: "ganesh_chaturthi",
    name: "Ganesh Chaturthi",
    shortLabel: "Ganesh",
    greeting: "Ganpati Bappa Morya",
    subtitle: "Auspicious start to today's focus",
    surface: "#FFF8F3",
    surfaceTint: "#FFEFE3",
    primary: "#C23B00",
    secondary: "#8F5E00",
    outline: "#F3D8C5",
  },
  {
    id: "navratri",
    name: "Navratri",
    shortLabel: "Navratri",
    greeting: "Shubh Navratri • 9 Nights",
    subtitle: "Celebrate energy & steady focus",
    surface: "#FCF7FF",
    surfaceTint: "#F6EBFD",
    primary: "#9D174D",
    secondary: "#00695C",
    outline: "#EBD4F5",
  },
  {
    id: "diwali",
    name: "Diwali",
    shortLabel: "Diwali",
    greeting: "Happy Diwali • Shubh Deepavali",
    subtitle: "Light up your learning journey",
    surface: "#FFF9F0",
    surfaceTint: "#FFF0D1",
    primary: "#9A4D00",
    secondary: "#6D28D9",
    outline: "#F0D9B0",
  },
  {
    id: "eid",
    name: "Eid Mubarak",
    shortLabel: "Eid",
    greeting: "Eid Mubarak • Chand Raat",
    subtitle: "Peace, joy & steady progress",
    surface: "#F5FBF8",
    surfaceTint: "#E6F5ED",
    primary: "#0B6E4F",
    secondary: "#8F5E00",
    outline: "#CDE5D8",
  },
  {
    id: "christmas",
    name: "Christmas",
    shortLabel: "Xmas",
    greeting: "Merry Christmas",
    subtitle: "Warm wishes & joyful revision",
    surface: "#FDF8F8",
    surfaceTint: "#FCECEC",
    primary: "#B91C1C",
    secondary: "#14532D",
    outline: "#F0D6D6",
  },
];

export const VALID_THEME_IDS = new Set(THEME_CATALOG.map((t) => t.id));

/**
 * Default 2027 Indian Festival Theme Schedule (YYYY-MM-DD -> themeId).
 * Every unlisted date automatically uses the "default" ClassTech theme.
 */
export const DEFAULT_2027_SCHEDULE = {
  "2027-01-01": "new_year",
  "2027-01-14": "makar_sankranti",
  "2027-01-15": "makar_sankranti",
  "2027-01-26": "republic_day",
  "2027-03-10": "eid",
  "2027-03-21": "holi",
  "2027-03-22": "holi",
  "2027-05-17": "eid",
  "2027-08-15": "independence_day",
  "2027-09-04": "ganesh_chaturthi",
  "2027-09-30": "navratri",
  "2027-10-01": "navratri",
  "2027-10-02": "navratri",
  "2027-10-03": "navratri",
  "2027-10-04": "navratri",
  "2027-10-05": "navratri",
  "2027-10-06": "navratri",
  "2027-10-07": "navratri",
  "2027-10-08": "navratri",
  "2027-10-28": "diwali",
  "2027-10-29": "diwali",
  "2027-10-30": "diwali",
  "2027-10-31": "diwali",
  "2027-12-25": "christmas",
};

const getTodayIST = () => {
  const now = new Date();
  const istMs = now.getTime() + 5.5 * 60 * 60 * 1000;
  const istDate = new Date(istMs);
  const y = istDate.getUTCFullYear();
  const m = String(istDate.getUTCMonth() + 1).padStart(2, "0");
  const d = String(istDate.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};

const getMsUntilNextMidnightIST = () => {
  const now = new Date();
  const todayStr = getTodayIST();
  const [y, m, d] = todayStr.split("-").map(Number);
  const nextMidnightUTC = Date.UTC(y, m - 1, d + 1, 0, 0, 2) - 5.5 * 3600 * 1000;
  return Math.max(5000, nextMidnightUTC - now.getTime());
};

let _ramCache = null;
let _ramCacheAt = 0;
const RAM_TTL_MS = 10 * 60 * 1000; // 10 min L1 RAM cache (invalidated immediately on admin save)

const sanitizeSchedule = (raw) => {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [dateKey, themeId] of Object.entries(raw)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
    const cleanId = String(themeId || "").trim().toLowerCase();
    if (cleanId && cleanId !== "default" && VALID_THEME_IDS.has(cleanId)) {
      out[dateKey] = cleanId;
    }
  }
  return out;
};

const loadCalendarDoc = async ({ force = false } = {}) => {
  // 1. L1 RAM cache (<1ms)
  if (!force && _ramCache && Date.now() - _ramCacheAt < RAM_TTL_MS) {
    return _ramCache;
  }

  // 2. L2 Redis cache (~2ms, shared across instances/restarts)
  if (!force) {
    try {
      const redisDoc = await getCache(REDIS_CALENDAR_KEY);
      if (redisDoc && typeof redisDoc === "object" && redisDoc.schedule) {
        _ramCache = redisDoc;
        _ramCacheAt = Date.now();
        return redisDoc;
      }
    } catch (_) {}
  }

  // 3. Database fallback (Supabase / Postgres system_settings)
  try {
    let setting = await SystemSetting.findOne({ key: SETTING_KEY });
    if (!setting || !setting.value) {
      const initialValue = {
        schedule: { ...DEFAULT_2027_SCHEDULE },
        updatedAt: new Date().toISOString(),
      };
      setting = await SystemSetting.create({
        key: SETTING_KEY,
        value: initialValue,
        description: "Student AI Dashboard date-wise festive theme calendar (2027 Indian festivals)",
      }).catch(() => null);
      _ramCache = initialValue;
      _ramCacheAt = Date.now();
      await setCache(REDIS_CALENDAR_KEY, initialValue, REDIS_TTL_SECONDS).catch(() => {});
      return initialValue;
    }
    let val = setting.value;
    if (typeof val === "string") {
      try { val = JSON.parse(val); } catch (_) { val = {}; }
    }
    const doc = {
      schedule: sanitizeSchedule(val.schedule),
      updatedAt: val.updatedAt || new Date().toISOString(),
    };
    _ramCache = doc;
    _ramCacheAt = Date.now();
    await setCache(REDIS_CALENDAR_KEY, doc, REDIS_TTL_SECONDS).catch(() => {});
    return doc;
  } catch (err) {
    console.error("[ThemeCalendar] load error:", err.message);
    return {
      schedule: { ...DEFAULT_2027_SCHEDULE },
      updatedAt: new Date().toISOString(),
    };
  }
};

const persistCalendarDoc = async (schedule) => {
  const updatedValue = {
    schedule: sanitizeSchedule(schedule),
    updatedAt: new Date().toISOString(),
  };
  let setting = await SystemSetting.findOne({ key: SETTING_KEY });
  if (setting) {
    setting.value = updatedValue;
    if (typeof setting.markModified === "function") setting.markModified("value");
    await setting.save();
  } else {
    await SystemSetting.create({
      key: SETTING_KEY,
      value: updatedValue,
      description: "Student AI Dashboard date-wise festive theme calendar (2027 Indian festivals)",
    });
  }
  // Immediately refresh L1 RAM + L2 Redis so every student sees the new theme instantly
  _ramCache = updatedValue;
  _ramCacheAt = Date.now();
  await deleteCache(REDIS_CALENDAR_KEY).catch(() => {});
  await setCache(REDIS_CALENDAR_KEY, updatedValue, REDIS_TTL_SECONDS).catch(() => {});
  return updatedValue;
};

/**
 * Public endpoint for Flutter Student AI Dashboard.
 * GET /api/public/theme-calendar/today
 */
export const getPublicTodayTheme = async (req, res) => {
  try {
    const doc = await loadCalendarDoc();
    const todayIST = getTodayIST();
    const themeId = doc.schedule[todayIST] || "default";
    const themeMeta = THEME_CATALOG.find((t) => t.id === themeId) || THEME_CATALOG[0];
    res.setHeader("Cache-Control", "public, max-age=60");
    return res.json({
      success: true,
      dateIST: todayIST,
      themeId,
      themeMeta,
      updatedAt: doc.updatedAt,
      msUntilMidnightIST: getMsUntilNextMidnightIST(),
    });
  } catch (err) {
    console.error("[ThemeCalendar] public today error:", err.message);
    return res.json({
      success: true,
      dateIST: getTodayIST(),
      themeId: "default",
      themeMeta: THEME_CATALOG[0],
      msUntilMidnightIST: getMsUntilNextMidnightIST(),
    });
  }
};

/**
 * Super Admin GET /api/admin/theme-calendar
 */
export const getAdminThemeCalendar = async (req, res) => {
  try {
    const doc = await loadCalendarDoc({ force: true });
    const todayIST = getTodayIST();
    const activeThemeToday = doc.schedule[todayIST] || "default";
    return res.json({
      success: true,
      themes: THEME_CATALOG,
      schedule: doc.schedule,
      default2027Schedule: DEFAULT_2027_SCHEDULE,
      todayIST,
      activeThemeToday,
      updatedAt: doc.updatedAt,
    });
  } catch (err) {
    console.error("[ThemeCalendar] admin get error:", err.message);
    return res.status(500).json({ message: "Could not load theme calendar." });
  }
};

/**
 * Super Admin PUT /api/admin/theme-calendar/date
 * Body: { date: "YYYY-MM-DD", themeId: "diwali" | "default" }
 */
export const setAdminThemeCalendarDate = async (req, res) => {
  try {
    const date = String(req.body?.date || "").trim();
    const themeId = String(req.body?.themeId || "default").trim().toLowerCase();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ message: "Valid date (YYYY-MM-DD) is required." });
    }
    if (!VALID_THEME_IDS.has(themeId)) {
      return res.status(400).json({ message: `Unknown themeId: ${themeId}` });
    }

    const doc = await loadCalendarDoc({ force: true });
    const nextSchedule = { ...doc.schedule };
    if (themeId === "default") {
      delete nextSchedule[date];
    } else {
      nextSchedule[date] = themeId;
    }

    const saved = await persistCalendarDoc(nextSchedule);
    const todayIST = getTodayIST();
    return res.json({
      success: true,
      message:
        themeId === "default"
          ? `Reset ${date} to Default theme.`
          : `Set ${date} to ${THEME_CATALOG.find((t) => t.id === themeId)?.name || themeId}.`,
      schedule: saved.schedule,
      todayIST,
      activeThemeToday: saved.schedule[todayIST] || "default",
      updatedAt: saved.updatedAt,
    });
  } catch (err) {
    console.error("[ThemeCalendar] set date error:", err.message);
    return res.status(500).json({ message: "Could not update date theme." });
  }
};

/**
 * Super Admin POST /api/admin/theme-calendar/bulk
 * Body: { action: "seed_2027" | "clear_all" | "set_range", startDate?, endDate?, themeId? }
 */
export const bulkUpdateAdminThemeCalendar = async (req, res) => {
  try {
    const action = String(req.body?.action || "").trim();
    const doc = await loadCalendarDoc({ force: true });
    let nextSchedule = { ...doc.schedule };
    let message = "Theme calendar updated.";

    if (action === "seed_2027") {
      nextSchedule = { ...nextSchedule, ...DEFAULT_2027_SCHEDULE };
      message = "Applied 2027 Indian Festival theme schedule across all 10 festivals.";
    } else if (action === "clear_all") {
      nextSchedule = {};
      message = "Cleared all scheduled festival dates back to Default theme.";
    } else if (action === "set_range") {
      const startDate = String(req.body?.startDate || "").trim();
      const endDate = String(req.body?.endDate || startDate).trim();
      const themeId = String(req.body?.themeId || "default").trim().toLowerCase();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return res.status(400).json({ message: "Valid startDate and endDate (YYYY-MM-DD) required." });
      }
      if (!VALID_THEME_IDS.has(themeId)) {
        return res.status(400).json({ message: `Unknown themeId: ${themeId}` });
      }
      const start = new Date(`${startDate}T00:00:00Z`);
      const end = new Date(`${endDate}T00:00:00Z`);
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
        return res.status(400).json({ message: "endDate must be on or after startDate." });
      }
      let count = 0;
      for (let d = new Date(start); d <= end && count < 60; d.setUTCDate(d.getUTCDate() + 1)) {
        const key = d.toISOString().slice(0, 10);
        if (themeId === "default") delete nextSchedule[key];
        else nextSchedule[key] = themeId;
        count++;
      }
      message = `Updated ${count} date(s) to ${THEME_CATALOG.find((t) => t.id === themeId)?.name || themeId}.`;
    } else {
      return res.status(400).json({ message: "Invalid bulk action." });
    }

    const saved = await persistCalendarDoc(nextSchedule);
    const todayIST = getTodayIST();
    return res.json({
      success: true,
      message,
      schedule: saved.schedule,
      todayIST,
      activeThemeToday: saved.schedule[todayIST] || "default",
      updatedAt: saved.updatedAt,
    });
  } catch (err) {
    console.error("[ThemeCalendar] bulk update error:", err.message);
    return res.status(500).json({ message: "Could not apply bulk theme update." });
  }
};
