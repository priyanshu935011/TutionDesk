import axios from "axios";
import SystemSetting from "../models/SystemSetting.js";
import SmsOtpLog from "../models/SmsOtpLog.js";
import { maskPhone } from "./piiSanitizer.js";

const logSmsOtpSent = (phone, provider = "textbee") => {
  SmsOtpLog.create({
    phoneMasked: maskPhone(phone || ""),
    provider,
    status: "sent",
    createdAt: new Date(),
  }).catch(() => {});
};

const DEFAULT_BASE_URL = "https://api.textbee.dev/api/v1";
const DEFAULT_OTP_TEMPLATE = "Your ClassTech verification code is {otp}. Valid for 5 minutes.";

const BLOCKED_DUMMY_PHONES = new Set([
  "9876543210",
  "1234567890",
  "0123456789",
  "9876543211",
  "1122334455",
  "9988776655",
]);

/**
 * Returns true if the phone number is a known dummy/placeholder number
 * (e.g. 9876543210, 1234567890, 9999999999) that must NEVER receive real SMS/OTPs.
 */
export const isDummyPhoneNumber = (phone) => {
  if (!phone) return false;
  const digits = String(phone).replace(/\D/g, "");
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  if (last10.length !== 10) return false;
  if (BLOCKED_DUMMY_PHONES.has(last10)) return true;
  if (/^(\d)\1{9}$/.test(last10)) return true; // 0000000000 .. 9999999999
  return false;
};

/**
 * Format any phone number into standard E.164 international format (+[country_code][number])
 * Defaults to India (+91) for 10-digit mobile numbers.
 */
export const formatToE164 = (phone) => {
  if (!phone) return "";
  const str = phone.toString().trim();
  if (str.startsWith("+")) {
    return "+" + str.slice(1).replace(/\D/g, "");
  }
  const digits = str.replace(/\D/g, "");
  if (digits.length === 10) {
    return "+91" + digits;
  }
  if (digits.length === 12 && digits.startsWith("91")) {
    return "+" + digits;
  }
  return "+" + digits;
};

/**
 * Sanitize optional Android SMS Retriever 11-char App Signature hash.
 */
export const sanitizeAppSignature = (sig) => {
  if (!sig) return "";
  const cleaned = String(sig).trim();
  if (/^[A-Za-z0-9+/=_-]{6,16}$/.test(cleaned)) {
    return cleaned;
  }
  return "";
};

/**
 * Replace placeholders like {otp}, {code}, {OTP} in message template.
 * When appSignature is provided, wraps the SMS in Android SMS Retriever format:
 *   <#> Your ClassTech verification code is 123456. Valid for 5 minutes.
 *   FA+9qCX9VSu
 */
export const buildOtpMessage = (template, otp, appSignature = "") => {
  const tpl = (template || "").trim() || DEFAULT_OTP_TEMPLATE;
  let body = /\{otp\}|\{code\}/i.test(tpl)
    ? tpl.replace(/\{otp\}|\{code\}/gi, otp)
    : `${tpl} - Code: ${otp}`;

  const cleanSig = sanitizeAppSignature(appSignature);
  if (cleanSig) {
    if (!body.startsWith("<#>")) {
      body = `<#> ${body}`;
    }
    if (!body.includes(cleanSig)) {
      body = `${body}\n${cleanSig}`;
    }
  }
  return body;
};

/**
 * Fetch SMS Gateway settings (TextBee & Hanu OTP + active operator) from SystemSetting or process.env
 */
export const getTextBeeConfig = async () => {
  let dbConfig = null;
  try {
    const setting = await SystemSetting.findOne({ key: "textbee_sms_settings" });
    if (setting && setting.value) {
      let val = setting.value;
      if (typeof val === "string") {
        try { val = JSON.parse(val); } catch (_) {}
      }
      dbConfig = typeof val === "object" ? val : null;
    }
  } catch (err) {
    console.warn("[SMSGateway] Could not load DB settings:", err.message);
  }

  const rawOp = (dbConfig?.operator || process.env.SMS_OTP_OPERATOR || "textbee").toString().trim().toLowerCase();
  const operator = rawOp === "hanuotp" || rawOp === "hanu" ? "hanuotp" : "textbee";

  const apiKey = (dbConfig?.apiKey || process.env.TEXTBEE_API_KEY || "").trim();
  const deviceId = (dbConfig?.deviceId || process.env.TEXTBEE_DEVICE_ID || "").trim();
  const messageTemplate = (dbConfig?.messageTemplate || process.env.TEXTBEE_OTP_TEMPLATE || DEFAULT_OTP_TEMPLATE).trim();
  const baseUrl = (dbConfig?.baseUrl || process.env.TEXTBEE_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");

  const hanuApiKey = (dbConfig?.hanuApiKey || process.env.HANU_OTP_API_KEY || "").trim();
  const hanuTemplateId = (dbConfig?.hanuTemplateId || process.env.HANU_OTP_TEMPLATE_ID || "default").trim() || "default";
  const appSignature = sanitizeAppSignature(dbConfig?.appSignature || process.env.SMS_APP_SIGNATURE || "");

  const enabled = dbConfig?.enabled !== false;
  const isTextBeeConfigured = Boolean(apiKey);
  const isHanuConfigured = Boolean(hanuApiKey);
  const isConfigured = operator === "hanuotp" ? isHanuConfigured : isTextBeeConfigured;

  return {
    operator,
    apiKey,
    deviceId,
    messageTemplate,
    baseUrl,
    hanuApiKey,
    hanuTemplateId,
    appSignature,
    enabled,
    isTextBeeConfigured,
    isHanuConfigured,
    isConfigured,
  };
};

/**
 * Fetch list of connected Android devices from TextBee account
 * @param {string} [apiKeyOverride] - Optional API key override
 */
export const fetchTextBeeDevices = async (apiKeyOverride) => {
  const config = await getTextBeeConfig();
  const apiKey = (apiKeyOverride || config.apiKey || "").trim();

  if (!apiKey) {
    throw new Error("TextBee API key is required to fetch devices.");
  }

  const url = `${config.baseUrl}/gateway/devices`;
  console.log(`[TextBee] Fetching connected devices from ${url}...`);

  const response = await axios.get(url, {
    headers: {
      "x-api-key": apiKey,
    },
    timeout: 12000,
  });

  const rawData = response.data;
  // Raw data can be an array directly or { data: [...] }
  const devices = Array.isArray(rawData)
    ? rawData
    : Array.isArray(rawData?.data)
    ? rawData.data
    : rawData?.devices || [];

  return devices;
};

/**
 * Send an arbitrary custom SMS via TextBee Gateway
 * @param {string} phoneNumber - Recipient phone number
 * @param {string} message - Message text
 * @param {object} [options] - Optional overrides (apiKey, deviceId)
 */
export const sendCustomSMS = async (phoneNumber, message, options = {}) => {
  const config = await getTextBeeConfig();
  const apiKey = (options.apiKey || config.apiKey || "").trim();
  const deviceId = (options.deviceId || config.deviceId || "").trim();
  const baseUrl = (options.baseUrl || config.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");

  if (!apiKey) {
    throw new Error("TextBee API key is not configured. Please set your API key in Super Admin > SMS Gateway.");
  }

  const formattedRecipient = formatToE164(phoneNumber);
  if (!formattedRecipient || formattedRecipient.length < 11) {
    throw new Error(`Invalid mobile number format: "${phoneNumber}". Please provide a valid 10-digit phone number.`);
  }

  if (isDummyPhoneNumber(phoneNumber)) {
    console.warn(`[TextBee] Blocked SMS to dummy/placeholder number ${formattedRecipient}.`);
    return {
      success: false,
      skipped: true,
      provider: "blocked_dummy",
      recipient: formattedRecipient,
      message: "SMS blocked for dummy/placeholder phone number.",
    };
  }

  const payload = {
    recipients: [formattedRecipient],
    message: String(message || "").trim(),
  };

  if (deviceId) {
    payload.deviceId = deviceId;
  }

  console.log(`[TextBee] Sending SMS to ${formattedRecipient} (device: ${deviceId || "default"})...`);

  try {
    const response = await axios.post(`${baseUrl}/gateway/send-sms`, payload, {
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
      },
      timeout: 15000,
    });

    const data = response.data;
    console.log(`[TextBee] SMS delivered successfully to ${formattedRecipient}:`, data);
    return {
      success: true,
      provider: "textbee",
      recipient: formattedRecipient,
      data,
    };
  } catch (error) {
    const errorMsg =
      error.response?.data?.message ||
      error.response?.data?.error ||
      error.message ||
      "Failed to deliver SMS via TextBee.";
    console.error(`[TextBee] Failed to send SMS to ${formattedRecipient}:`, errorMsg);
    throw new Error(errorMsg);
  }
};

/**
 * Send OTP via Hanu OTP API
 */
export const sendHanuOTP = async (phoneNumber, otp, options = {}) => {
  const cleanPhone = (phoneNumber || "").toString().replace(/\D/g, "");
  const mobileNumber = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;

  if (!mobileNumber || mobileNumber.length < 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }

  if (isDummyPhoneNumber(mobileNumber)) {
    console.warn(`[HanuOTP] Blocked OTP SMS to dummy/placeholder number ${mobileNumber}.`);
    return {
      success: false,
      skipped: true,
      provider: "blocked_dummy",
      recipient: formatToE164(mobileNumber),
      message: "OTP SMS blocked for dummy/placeholder phone number.",
    };
  }

  const config = await getTextBeeConfig();
  const apiKey = (options.apiKey || config.hanuApiKey || "").trim();
  const templateId = (options.templateId || config.hanuTemplateId || "default").trim() || "default";

  if (!apiKey) {
    throw new Error("Hanu OTP API key is not configured. Please set it in Super Admin > SMS Gateway.");
  }

  const hanuUrl = `https://api.hanuotp.in/sms-otp.php?number=${encodeURIComponent(mobileNumber)}&OTP=${encodeURIComponent(otp)}&apikey=${encodeURIComponent(apiKey)}&templatesid=${encodeURIComponent(templateId)}`;
  console.log(`[HanuOTP] Sending OTP to +91${mobileNumber} (template: ${templateId})...`);

  try {
    const response = await axios.get(hanuUrl, { timeout: 12000 });
    logSmsOtpSent(mobileNumber, "hanuotp");
    return {
      success: true,
      provider: "hanuotp",
      recipient: formatToE164(mobileNumber),
      data: response.data,
    };
  } catch (error) {
    const errorMsg =
      error.response?.data?.message ||
      error.response?.data?.error ||
      error.message ||
      "Failed to deliver OTP via Hanu OTP.";
    console.error(`[HanuOTP] Failed to send OTP to +91${mobileNumber}:`, errorMsg);
    throw new Error(errorMsg);
  }
};

/**
 * Primary OTP Sender: Dispatches OTP via the Super Admin selected operator (TextBee or Hanu OTP).
 * Supports dynamic message templates, Android SMS Retriever appSignature, and automatic E.164 formatting.
 *
 * @param {string} phoneNumber - 10-digit mobile number or full international format
 * @param {string} otp - 6-digit OTP code
 * @param {object|string} [optionsOrTemplate] - Optional custom template string or { template, appSignature }
 */
export const sendSMSOTP = async (phoneNumber, otp, optionsOrTemplate = {}) => {
  const cleanPhone = (phoneNumber || "").toString().replace(/\D/g, "");
  const mobileNumber = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;

  if (!mobileNumber || mobileNumber.length < 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }

  if (isDummyPhoneNumber(mobileNumber)) {
    console.warn(`[sendSMSOTP] Blocked OTP SMS to dummy/placeholder number ${mobileNumber}.`);
    return {
      success: false,
      skipped: true,
      provider: "blocked_dummy",
      recipient: formatToE164(mobileNumber),
      message: "OTP SMS blocked for dummy/placeholder phone number.",
    };
  }

  const config = await getTextBeeConfig();
  if (config.enabled === false) {
    throw new Error("SMS Gateway dispatch is currently paused in Super Admin settings.");
  }

  const template =
    typeof optionsOrTemplate === "string"
      ? optionsOrTemplate
      : optionsOrTemplate?.template || config.messageTemplate;
  const appSignature =
    typeof optionsOrTemplate === "object" && optionsOrTemplate?.appSignature
      ? optionsOrTemplate.appSignature
      : config.appSignature;

  const finalMessage = buildOtpMessage(template, otp, appSignature);

  // Route based on Super Admin selected operator: "hanuotp" vs "textbee"
  if (config.operator === "hanuotp") {
    if (config.isHanuConfigured) {
      try {
        return await sendHanuOTP(mobileNumber, otp, {
          apiKey: config.hanuApiKey,
          templateId: config.hanuTemplateId,
        });
      } catch (hanuErr) {
        console.error("[sendSMSOTP] Hanu OTP failed:", hanuErr.message);
        if (config.isTextBeeConfigured) {
          console.warn("[sendSMSOTP] Falling back to TextBee SMS Gateway...");
          const res = await sendCustomSMS(phoneNumber, finalMessage, {
            apiKey: config.apiKey,
            deviceId: config.deviceId,
            baseUrl: config.baseUrl,
          });
          logSmsOtpSent(mobileNumber, "textbee");
          return res;
        }
        throw hanuErr;
      }
    }
    throw new Error("Hanu OTP is selected as the active operator, but its API Key is not configured in Super Admin > SMS Gateway.");
  }

  // Default operator: TextBee
  if (config.isTextBeeConfigured) {
    try {
      const res = await sendCustomSMS(phoneNumber, finalMessage, {
        apiKey: config.apiKey,
        deviceId: config.deviceId,
        baseUrl: config.baseUrl,
      });
      logSmsOtpSent(mobileNumber, "textbee");
      return res;
    } catch (textbeeErr) {
      console.error("[sendSMSOTP] TextBee gateway failed:", textbeeErr.message);
      if (config.isHanuConfigured) {
        console.warn("[sendSMSOTP] Falling back to secondary Hanu OTP API...");
        try {
          return await sendHanuOTP(mobileNumber, otp, {
            apiKey: config.hanuApiKey,
            templateId: config.hanuTemplateId,
          });
        } catch (_) {}
      }
      throw textbeeErr;
    }
  }

  // If TextBee is not configured but Hanu OTP is available
  if (config.isHanuConfigured) {
    console.warn("[sendSMSOTP] TextBee not configured, using Hanu OTP fallback...");
    return await sendHanuOTP(mobileNumber, otp, {
      apiKey: config.hanuApiKey,
      templateId: config.hanuTemplateId,
    });
  }

  throw new Error("SMS Gateway is not configured. Please configure TextBee or Hanu OTP in Super Admin.");
};
