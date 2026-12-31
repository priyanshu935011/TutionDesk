import crypto from "crypto";
import { getCache, setCache, deleteCache } from "./cache.js";

const OTP_TTL_SECONDS = 600; // 10 minutes
const MAX_OTP_ATTEMPTS = 5;

const getHmacSecret = () => {
  const secret = process.env.OTP_HMAC_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET environment variable is required for OTP security");
  return secret;
};

export const generateSecureOtp = () => String(crypto.randomInt(100000, 1000000));

const computeOtpHmac = (challengeId, otp) =>
  crypto
    .createHmac("sha256", getHmacSecret())
    .update(`${challengeId}:${String(otp).trim()}`)
    .digest("hex");

/**
 * Stores an HMAC-hashed OTP challenge server-side in Redis/RAM with TTL & attempt limit.
 * Never embeds the OTP hash inside a client-visible JWT.
 */
export const createOtpChallenge = async ({ identifier, purpose = "auth", otp }) => {
  const code = otp || generateSecureOtp();
  const challengeId = crypto.randomUUID();
  const hmacHash = computeOtpHmac(challengeId, code);
  await setCache(
    `otp:challenge:${challengeId}`,
    {
      hmacHash,
      identifier: String(identifier || "").trim().toLowerCase(),
      purpose,
      attempts: 0,
      maxAttempts: MAX_OTP_ATTEMPTS,
      createdAt: Date.now(),
    },
    OTP_TTL_SECONDS
  );
  return { challengeId, otp: code };
};

/**
 * Verifies an OTP against the server-side challenge, enforcing max 5 attempts
 * and single-use deletion on success.
 */
export const verifyOtpChallenge = async ({ challengeId, otp, identifier }) => {
  if (!challengeId || !otp) {
    return { valid: false, reason: "Missing OTP challenge or code" };
  }
  const key = `otp:challenge:${challengeId}`;
  const record = await getCache(key);
  if (!record) {
    return { valid: false, reason: "OTP expired or already used. Please request a new OTP." };
  }
  if (identifier && record.identifier && record.identifier !== String(identifier).trim().toLowerCase()) {
    return { valid: false, reason: "OTP identifier mismatch." };
  }
  if (record.attempts >= (record.maxAttempts || MAX_OTP_ATTEMPTS)) {
    await deleteCache(key).catch(() => {});
    return { valid: false, reason: "Too many invalid OTP attempts. Please request a new OTP." };
  }

  const expected = Buffer.from(record.hmacHash, "hex");
  const actual = Buffer.from(computeOtpHmac(challengeId, otp), "hex");
  const isMatch = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);

  if (!isMatch) {
    record.attempts = (record.attempts || 0) + 1;
    if (record.attempts >= (record.maxAttempts || MAX_OTP_ATTEMPTS)) {
      await deleteCache(key).catch(() => {});
    } else {
      await setCache(key, record, OTP_TTL_SECONDS).catch(() => {});
    }
    return { valid: false, reason: "Invalid OTP. Please check and try again." };
  }

  // Single-use invalidation on success
  await deleteCache(key).catch(() => {});
  return { valid: true };
};
