import SystemSetting from "../models/SystemSetting.js";
import User from "../models/User.js";
import Student from "../models/Student.js";
import { supabase } from "../utils/supabase.js";

export const SUPPORT_EMAIL = "support@classtech.in";

const BAN_SETTING_KEY = "banned_accounts_registry";
const CACHE_TTL_MS = 10000;

let _cachedRegistry = null;
let _cacheLoadedAt = 0;

const normalizePhone10 = (raw) => {
  const digits = String(raw || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

const normalizeEmail = (raw) => String(raw || "").trim().toLowerCase();

export const buildBannedMessage = (reason = "") => {
  const cleanReason = String(reason || "").trim();
  if (cleanReason) {
    return `Your account has been restricted (${cleanReason}). If you have any query, contact us on ${SUPPORT_EMAIL}`;
  }
  return `Your account has been restricted. If you have any query, contact us on ${SUPPORT_EMAIL}`;
};

export const invalidateBanCache = () => {
  _cachedRegistry = null;
  _cacheLoadedAt = 0;
};

export const loadBanRegistry = async (forceRefresh = false) => {
  const now = Date.now();
  if (!forceRefresh && _cachedRegistry && now - _cacheLoadedAt < CACHE_TTL_MS) {
    return _cachedRegistry;
  }

  let registry = { byId: {}, byPhone: {}, byEmail: {} };
  try {
    const setting = await SystemSetting.findOne({ key: BAN_SETTING_KEY });
    if (setting?.value) {
      let val = setting.value;
      if (typeof val === "string") {
        try { val = JSON.parse(val); } catch (_) {}
      }
      if (val && typeof val === "object") {
        registry = {
          byId: val.byId && typeof val.byId === "object" ? val.byId : {},
          byPhone: val.byPhone && typeof val.byPhone === "object" ? val.byPhone : {},
          byEmail: val.byEmail && typeof val.byEmail === "object" ? val.byEmail : {},
        };
      }
    }
  } catch (err) {
    console.warn("[BanService] loadBanRegistry warning:", err.message);
  }

  _cachedRegistry = registry;
  _cacheLoadedAt = now;
  return registry;
};

const saveBanRegistry = async (registry) => {
  let setting = await SystemSetting.findOne({ key: BAN_SETTING_KEY });
  if (setting) {
    setting.value = registry;
    await setting.save();
  } else {
    await SystemSetting.create({
      key: BAN_SETTING_KEY,
      value: registry,
      description: "Registry of banned/restricted user and student accounts",
    });
  }
  _cachedRegistry = registry;
  _cacheLoadedAt = Date.now();
};

/**
 * Check if an account (by userId, studentId, phone, or email) is currently banned/restricted.
 */
export const checkAccountBanStatus = async ({
  userId = "",
  studentId = "",
  phone = "",
  email = "",
  userDoc = null,
  studentDoc = null,
} = {}) => {
  const registry = await loadBanRegistry();

  // 1. Check direct doc flags if present
  for (const doc of [userDoc, studentDoc]) {
    if (doc && (doc.isBanned === true || doc.is_banned === true)) {
      const reason = String(doc.banReason || doc.ban_reason || "").trim();
      return {
        isBanned: true,
        banReason: reason,
        bannedAt: doc.bannedAt || doc.banned_at || null,
        supportEmail: SUPPORT_EMAIL,
        message: buildBannedMessage(reason),
      };
    }
  }

  // 2. Check registry by ID, phone, or email
  const idsToCheck = [
    String(userId || "").trim(),
    String(studentId || "").trim(),
    String(userDoc?._id || userDoc?.id || "").trim(),
    String(studentDoc?._id || studentDoc?.id || "").trim(),
  ].filter(Boolean);

  for (const id of idsToCheck) {
    if (registry.byId[id]) {
      const entry = registry.byId[id];
      return {
        isBanned: true,
        banReason: entry.reason || "",
        bannedAt: entry.bannedAt || null,
        supportEmail: SUPPORT_EMAIL,
        message: buildBannedMessage(entry.reason || ""),
      };
    }
  }

  const phonesToCheck = [
    normalizePhone10(phone),
    normalizePhone10(userDoc?.phone),
    normalizePhone10(studentDoc?.phone),
    normalizePhone10(studentDoc?.parentPhone),
  ].filter((p) => p.length >= 10);

  for (const p of phonesToCheck) {
    if (registry.byPhone[p]) {
      const entry = registry.byPhone[p];
      return {
        isBanned: true,
        banReason: entry.reason || "",
        bannedAt: entry.bannedAt || null,
        supportEmail: SUPPORT_EMAIL,
        message: buildBannedMessage(entry.reason || ""),
      };
    }
  }

  const emailsToCheck = [
    normalizeEmail(email),
    normalizeEmail(userDoc?.email),
    normalizeEmail(studentDoc?.email),
  ].filter((e) => e.includes("@"));

  for (const e of emailsToCheck) {
    if (registry.byEmail[e]) {
      const entry = registry.byEmail[e];
      return {
        isBanned: true,
        banReason: entry.reason || "",
        bannedAt: entry.bannedAt || null,
        supportEmail: SUPPORT_EMAIL,
        message: buildBannedMessage(entry.reason || ""),
      };
    }
  }

  return {
    isBanned: false,
    banReason: "",
    bannedAt: null,
    supportEmail: SUPPORT_EMAIL,
    message: "",
  };
};

/**
 * Ban or unban a user/student by ID (and sync across phone/email + users/students tables).
 */
export const setAccountBanStatus = async ({
  targetId = "",
  phone = "",
  email = "",
  isBanned = true,
  reason = "",
} = {}) => {
  const registry = await loadBanRegistry(true);

  // Resolve matching student and user docs so banning a student also restricts their linked User/phone
  let studentDoc = null;
  let userDoc = null;
  const cleanId = String(targetId || "").trim();

  if (cleanId) {
    studentDoc = await Student.findById(cleanId).catch(() => null);
    userDoc = await User.findById(cleanId).catch(() => null);
  }

  const resolvedPhone = normalizePhone10(
    phone || studentDoc?.phone || userDoc?.phone || studentDoc?.parentPhone || ""
  );
  const resolvedEmail = normalizeEmail(
    email || studentDoc?.email || userDoc?.email || ""
  );

  if (!userDoc && resolvedPhone.length >= 10) {
    userDoc = await User.findOne({
      $or: [{ phone: resolvedPhone }, { phone: `+91${resolvedPhone}` }],
    }).catch(() => null);
  }
  if (!studentDoc && resolvedPhone.length >= 10) {
    studentDoc = await Student.findOne({
      $or: [{ phone: resolvedPhone }, { phone: `+91${resolvedPhone}` }],
    }).catch(() => null);
  }

  const allIds = [
    cleanId,
    String(studentDoc?._id || studentDoc?.id || "").trim(),
    String(userDoc?._id || userDoc?.id || "").trim(),
  ].filter(Boolean);

  const nowIso = new Date().toISOString();
  const cleanReason = String(reason || "").trim();

  if (isBanned) {
    const entry = {
      reason: cleanReason,
      bannedAt: nowIso,
      phone: resolvedPhone,
      email: resolvedEmail,
      name: studentDoc?.name || userDoc?.name || "",
    };
    for (const id of allIds) registry.byId[id] = entry;
    if (resolvedPhone.length >= 10) registry.byPhone[resolvedPhone] = entry;
    if (resolvedEmail.includes("@")) registry.byEmail[resolvedEmail] = entry;
  } else {
    for (const id of allIds) delete registry.byId[id];
    if (resolvedPhone.length >= 10) delete registry.byPhone[resolvedPhone];
    if (resolvedEmail.includes("@")) delete registry.byEmail[resolvedEmail];
  }

  await saveBanRegistry(registry);

  // Best-effort sync to users & students columns (and invalidate active session)
  const dbFields = {
    is_banned: Boolean(isBanned),
    ban_reason: isBanned ? cleanReason : "",
    banned_at: isBanned ? nowIso : null,
  };
  for (const id of allIds) {
    await supabase.from("students").update(dbFields).eq("id", id).then(() => {}).catch(() => {});
    await supabase
      .from("users")
      .update(isBanned ? { ...dbFields, current_session_id: "" } : dbFields)
      .eq("id", id)
      .then(() => {})
      .catch(() => {});
  }

  return {
    isBanned: Boolean(isBanned),
    banReason: isBanned ? cleanReason : "",
    bannedAt: isBanned ? nowIso : null,
    supportEmail: SUPPORT_EMAIL,
  };
};
