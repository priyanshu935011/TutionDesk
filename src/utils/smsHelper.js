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

export const SUPPORTED_SMS_OPERATORS = [
  "textbee",
  "hanuotp",
  "apitxt",
  "fast2sms",
  "msg91",
  "2factor",
  "gupshup",
  "textlocal",
];

export const SMS_OPERATOR_LABELS = {
  textbee: "TextBee",
  hanuotp: "Hanu OTP",
  apitxt: "APITxT (No DLT)",
  fast2sms: "Fast2SMS",
  msg91: "MSG91",
  "2factor": "2Factor",
  gupshup: "Gupshup",
  textlocal: "Textlocal",
};

export const normalizeSmsOperator = (raw) => {
  const val = String(raw || "textbee").trim().toLowerCase();
  if (val === "hanu") return "hanuotp";
  if (val === "apitxt.com" || val === "api-txt") return "apitxt";
  if (val === "twofactor" || val === "2factor.in") return "2factor";
  if (SUPPORTED_SMS_OPERATORS.includes(val)) return val;
  return "textbee";
};

const SMS_CONFIG_RAM_TTL_MS = 5 * 60 * 1000; // 5 minutes
let _smsConfigCache = null;
let _smsConfigCacheAt = 0;

export const invalidateSmsConfigCache = () => {
  _smsConfigCache = null;
  _smsConfigCacheAt = 0;
};

/**
 * Fetch SMS Gateway settings (all supported Indian OTP operators + active operator) from SystemSetting or process.env
 * Uses a 5-minute L1 RAM cache so OTP sending avoids an extra DB round-trip per request.
 */
export const getTextBeeConfig = async ({ forceRefresh = false } = {}) => {
  const now = Date.now();
  if (!forceRefresh && _smsConfigCache && now - _smsConfigCacheAt < SMS_CONFIG_RAM_TTL_MS) {
    return _smsConfigCache;
  }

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

  const operator = normalizeSmsOperator(dbConfig?.operator || process.env.SMS_OTP_OPERATOR || "textbee");

  const apiKey = (dbConfig?.apiKey || process.env.TEXTBEE_API_KEY || "").trim();
  const deviceId = (dbConfig?.deviceId || process.env.TEXTBEE_DEVICE_ID || "").trim();
  const messageTemplate = (dbConfig?.messageTemplate || process.env.TEXTBEE_OTP_TEMPLATE || DEFAULT_OTP_TEMPLATE).trim();
  const baseUrl = (dbConfig?.baseUrl || process.env.TEXTBEE_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");

  const hanuApiKey = (dbConfig?.hanuApiKey || process.env.HANU_OTP_API_KEY || "").trim();
  const hanuTemplateId = (dbConfig?.hanuTemplateId || process.env.HANU_OTP_TEMPLATE_ID || "default").trim() || "default";

  // APITxT (Without DLT)
  const apitxtAuthKey = (dbConfig?.apitxtAuthKey || process.env.APITXT_AUTH_KEY || process.env.APITXT_KEY || "").trim();
  const apitxtChannel = (dbConfig?.apitxtChannel || process.env.APITXT_CHANNEL || "").trim().toLowerCase();

  // Fast2SMS
  const fast2smsApiKey = (dbConfig?.fast2smsApiKey || process.env.FAST2SMS_API_KEY || "").trim();
  const fast2smsRoute = (dbConfig?.fast2smsRoute || process.env.FAST2SMS_ROUTE || "otp").trim().toLowerCase() || "otp";
  const fast2smsSenderId = (dbConfig?.fast2smsSenderId || process.env.FAST2SMS_SENDER_ID || "").trim();
  const fast2smsTemplateId = (dbConfig?.fast2smsTemplateId || process.env.FAST2SMS_TEMPLATE_ID || "").trim();

  // MSG91
  const msg91AuthKey = (dbConfig?.msg91AuthKey || process.env.MSG91_AUTH_KEY || "").trim();
  const msg91TemplateId = (dbConfig?.msg91TemplateId || process.env.MSG91_TEMPLATE_ID || "").trim();
  const msg91SenderId = (dbConfig?.msg91SenderId || process.env.MSG91_SENDER_ID || "").trim();

  // 2Factor
  const twoFactorApiKey = (dbConfig?.twoFactorApiKey || process.env.TWOFACTOR_API_KEY || "").trim();
  const twoFactorTemplateName = (dbConfig?.twoFactorTemplateName || process.env.TWOFACTOR_TEMPLATE_NAME || "").trim();

  // Gupshup
  const gupshupUserId = (dbConfig?.gupshupUserId || process.env.GUPSHUP_USER_ID || "").trim();
  const gupshupPassword = (dbConfig?.gupshupPassword || process.env.GUPSHUP_PASSWORD || "").trim();
  const gupshupMask = (dbConfig?.gupshupMask || process.env.GUPSHUP_MASK || "").trim();
  const gupshupDltTemplateId = (dbConfig?.gupshupDltTemplateId || process.env.GUPSHUP_DLT_TEMPLATE_ID || "").trim();
  const gupshupPrincipalEntityId = (dbConfig?.gupshupPrincipalEntityId || process.env.GUPSHUP_ENTITY_ID || "").trim();

  // Textlocal
  const textlocalApiKey = (dbConfig?.textlocalApiKey || process.env.TEXTLOCAL_API_KEY || "").trim();
  const textlocalSender = (dbConfig?.textlocalSender || process.env.TEXTLOCAL_SENDER || "TXTLCL").trim();

  const appSignature = sanitizeAppSignature(dbConfig?.appSignature || process.env.SMS_APP_SIGNATURE || "");

  const enabled = dbConfig?.enabled !== false;
  const isTextBeeConfigured = Boolean(apiKey);
  const isHanuConfigured = Boolean(hanuApiKey);
  const isApitxtConfigured = Boolean(apitxtAuthKey);
  const isFast2SmsConfigured = Boolean(fast2smsApiKey);
  const isMsg91Configured = Boolean(msg91AuthKey && msg91TemplateId);
  const is2FactorConfigured = Boolean(twoFactorApiKey);
  const isGupshupConfigured = Boolean(gupshupUserId && gupshupPassword);
  const isTextlocalConfigured = Boolean(textlocalApiKey);

  const configuredByOp = {
    textbee: isTextBeeConfigured,
    hanuotp: isHanuConfigured,
    apitxt: isApitxtConfigured,
    fast2sms: isFast2SmsConfigured,
    msg91: isMsg91Configured,
    "2factor": is2FactorConfigured,
    gupshup: isGupshupConfigured,
    textlocal: isTextlocalConfigured,
  };
  const isConfigured = Boolean(configuredByOp[operator]);

  const resolved = {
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
    isTextBeeConfigured,
    isHanuConfigured,
    isApitxtConfigured,
    isFast2SmsConfigured,
    isMsg91Configured,
    is2FactorConfigured,
    isGupshupConfigured,
    isTextlocalConfigured,
    isConfigured,
  };
  _smsConfigCache = resolved;
  _smsConfigCacheAt = now;
  return resolved;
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
 * Send OTP via Fast2SMS (supports both Quick OTP route & DLT route)
 */
export const sendFast2SmsOTP = async (phoneNumber, otp, options = {}) => {
  const cleanPhone = (phoneNumber || "").toString().replace(/\D/g, "");
  const mobileNumber = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
  if (!mobileNumber || mobileNumber.length < 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }
  if (isDummyPhoneNumber(mobileNumber)) {
    return { success: false, skipped: true, provider: "blocked_dummy", recipient: formatToE164(mobileNumber), message: "OTP SMS blocked for dummy phone number." };
  }

  const config = await getTextBeeConfig();
  const apiKey = (options.apiKey || config.fast2smsApiKey || "").trim();
  const route = (options.route || config.fast2smsRoute || "otp").trim().toLowerCase();
  const senderId = (options.senderId || config.fast2smsSenderId || "").trim();
  const templateId = (options.templateId || config.fast2smsTemplateId || "").trim();

  if (!apiKey) {
    throw new Error("Fast2SMS API key is not configured. Please set it in Super Admin > SMS Gateway.");
  }

  const payload =
    route === "dlt" && senderId && templateId
      ? {
          route: "dlt",
          sender_id: senderId,
          message: templateId,
          variables_values: `${otp}|`,
          numbers: mobileNumber,
        }
      : {
          route: "otp",
          variables_values: String(otp),
          numbers: mobileNumber,
        };

  try {
    const response = await axios.post("https://www.fast2sms.com/dev/bulkV2", payload, {
      headers: {
        authorization: apiKey,
        "Content-Type": "application/json",
      },
      timeout: 15000,
    });
    if (response.data?.return === false) {
      throw new Error(Array.isArray(response.data?.message) ? response.data.message.join(", ") : response.data?.message || "Fast2SMS rejected request.");
    }
    logSmsOtpSent(mobileNumber, "fast2sms");
    return {
      success: true,
      provider: "fast2sms",
      recipient: formatToE164(mobileNumber),
      data: response.data,
    };
  } catch (error) {
    const msg =
      error.response?.data?.message ||
      error.message ||
      "Failed to deliver OTP via Fast2SMS.";
    console.error(`[Fast2SMS] Failed to send OTP to +91${mobileNumber}:`, msg);
    throw new Error(Array.isArray(msg) ? msg.join(", ") : msg);
  }
};

/**
 * Send OTP via MSG91 v5 OTP API
 */
export const sendMsg91OTP = async (phoneNumber, otp, options = {}) => {
  const cleanPhone = (phoneNumber || "").toString().replace(/\D/g, "");
  const mobileNumber = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
  if (!mobileNumber || mobileNumber.length < 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }
  if (isDummyPhoneNumber(mobileNumber)) {
    return { success: false, skipped: true, provider: "blocked_dummy", recipient: formatToE164(mobileNumber), message: "OTP SMS blocked for dummy phone number." };
  }

  const config = await getTextBeeConfig();
  const authKey = (options.authKey || config.msg91AuthKey || "").trim();
  const templateId = (options.templateId || config.msg91TemplateId || "").trim();
  const senderId = (options.senderId || config.msg91SenderId || "").trim();

  if (!authKey || !templateId) {
    throw new Error("MSG91 Auth Key and DLT Template ID are required. Please configure them in Super Admin > SMS Gateway.");
  }

  const payload = {
    template_id: templateId,
    mobile: `91${mobileNumber}`,
    otp: String(otp),
  };
  if (senderId) payload.sender = senderId;

  try {
    const response = await axios.post("https://control.msg91.com/api/v5/otp", payload, {
      headers: {
        authkey: authKey,
        "Content-Type": "application/json",
      },
      timeout: 15000,
    });
    if (response.data?.type === "error") {
      throw new Error(response.data?.message || "MSG91 rejected OTP request.");
    }
    logSmsOtpSent(mobileNumber, "msg91");
    return {
      success: true,
      provider: "msg91",
      recipient: formatToE164(mobileNumber),
      data: response.data,
    };
  } catch (error) {
    const msg = error.response?.data?.message || error.message || "Failed to deliver OTP via MSG91.";
    console.error(`[MSG91] Failed to send OTP to +91${mobileNumber}:`, msg);
    throw new Error(msg);
  }
};

/**
 * Send OTP via 2Factor.in SMS OTP API
 */
export const send2FactorOTP = async (phoneNumber, otp, options = {}) => {
  const cleanPhone = (phoneNumber || "").toString().replace(/\D/g, "");
  const mobileNumber = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
  if (!mobileNumber || mobileNumber.length < 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }
  if (isDummyPhoneNumber(mobileNumber)) {
    return { success: false, skipped: true, provider: "blocked_dummy", recipient: formatToE164(mobileNumber), message: "OTP SMS blocked for dummy phone number." };
  }

  const config = await getTextBeeConfig();
  const apiKey = (options.apiKey || config.twoFactorApiKey || "").trim();
  const templateName = (options.templateName || config.twoFactorTemplateName || "").trim();

  if (!apiKey) {
    throw new Error("2Factor API key is not configured. Please set it in Super Admin > SMS Gateway.");
  }

  const baseEndpoint = `https://2factor.in/API/V1/${encodeURIComponent(apiKey)}/SMS/+91${encodeURIComponent(mobileNumber)}/${encodeURIComponent(String(otp))}`;
  const url = templateName ? `${baseEndpoint}/${encodeURIComponent(templateName)}` : baseEndpoint;

  try {
    const response = await axios.get(url, { timeout: 15000 });
    if (String(response.data?.Status || "").toLowerCase() === "error") {
      throw new Error(response.data?.Details || "2Factor rejected OTP request.");
    }
    logSmsOtpSent(mobileNumber, "2factor");
    return {
      success: true,
      provider: "2factor",
      recipient: formatToE164(mobileNumber),
      data: response.data,
    };
  } catch (error) {
    const msg = error.response?.data?.Details || error.response?.data?.message || error.message || "Failed to deliver OTP via 2Factor.";
    console.error(`[2Factor] Failed to send OTP to +91${mobileNumber}:`, msg);
    throw new Error(msg);
  }
};

/**
 * Send OTP via Gupshup Enterprise SMS Gateway
 */
export const sendGupshupOTP = async (phoneNumber, otp, message, options = {}) => {
  const cleanPhone = (phoneNumber || "").toString().replace(/\D/g, "");
  const mobileNumber = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
  if (!mobileNumber || mobileNumber.length < 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }
  if (isDummyPhoneNumber(mobileNumber)) {
    return { success: false, skipped: true, provider: "blocked_dummy", recipient: formatToE164(mobileNumber), message: "OTP SMS blocked for dummy phone number." };
  }

  const config = await getTextBeeConfig();
  const userid = (options.userId || config.gupshupUserId || "").trim();
  const password = (options.password || config.gupshupPassword || "").trim();
  const mask = (options.mask || config.gupshupMask || "").trim();
  const dltTemplateId = (options.dltTemplateId || config.gupshupDltTemplateId || "").trim();
  const principalEntityId = (options.principalEntityId || config.gupshupPrincipalEntityId || "").trim();

  if (!userid || !password) {
    throw new Error("Gupshup User ID and Password are required. Please configure them in Super Admin > SMS Gateway.");
  }

  const params = new URLSearchParams({
    method: "SendMessage",
    send_to: `91${mobileNumber}`,
    msg: message || buildOtpMessage(config.messageTemplate, otp, config.appSignature),
    msg_type: "TEXT",
    userid,
    auth_scheme: "plain",
    password,
    v: "1.1",
    format: "json",
  });
  if (mask) params.set("mask", mask);
  if (dltTemplateId) params.set("dltTemplateId", dltTemplateId);
  if (principalEntityId) params.set("principalEntityId", principalEntityId);

  try {
    const response = await axios.get(`https://enterprise.smsgupshup.com/GatewayAPI/rest?${params.toString()}`, {
      timeout: 15000,
    });
    const status = String(response.data?.response?.status || response.data?.status || "").toLowerCase();
    if (status === "error") {
      throw new Error(response.data?.response?.details || response.data?.details || "Gupshup rejected OTP request.");
    }
    logSmsOtpSent(mobileNumber, "gupshup");
    return {
      success: true,
      provider: "gupshup",
      recipient: formatToE164(mobileNumber),
      data: response.data,
    };
  } catch (error) {
    const msg = error.response?.data?.response?.details || error.response?.data?.message || error.message || "Failed to deliver OTP via Gupshup.";
    console.error(`[Gupshup] Failed to send OTP to +91${mobileNumber}:`, msg);
    throw new Error(msg);
  }
};

/**
 * Send OTP via Textlocal India SMS API
 */
export const sendTextlocalOTP = async (phoneNumber, otp, message, options = {}) => {
  const cleanPhone = (phoneNumber || "").toString().replace(/\D/g, "");
  const mobileNumber = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
  if (!mobileNumber || mobileNumber.length < 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }
  if (isDummyPhoneNumber(mobileNumber)) {
    return { success: false, skipped: true, provider: "blocked_dummy", recipient: formatToE164(mobileNumber), message: "OTP SMS blocked for dummy phone number." };
  }

  const config = await getTextBeeConfig();
  const apiKey = (options.apiKey || config.textlocalApiKey || "").trim();
  const sender = (options.sender || config.textlocalSender || "TXTLCL").trim() || "TXTLCL";

  if (!apiKey) {
    throw new Error("Textlocal API key is not configured. Please set it in Super Admin > SMS Gateway.");
  }

  const params = new URLSearchParams({
    apikey: apiKey,
    numbers: `91${mobileNumber}`,
    sender,
    message: message || buildOtpMessage(config.messageTemplate, otp, config.appSignature),
  });

  try {
    const response = await axios.post("https://api.textlocal.in/send/", params.toString(), {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      timeout: 15000,
    });
    if (String(response.data?.status || "").toLowerCase() === "failure") {
      const errDetail = Array.isArray(response.data?.errors) && response.data.errors[0]?.message
        ? response.data.errors[0].message
        : "Textlocal rejected OTP request.";
      throw new Error(errDetail);
    }
    logSmsOtpSent(mobileNumber, "textlocal");
    return {
      success: true,
      provider: "textlocal",
      recipient: formatToE164(mobileNumber),
      data: response.data,
    };
  } catch (error) {
    const msg = error.response?.data?.errors?.[0]?.message || error.response?.data?.message || error.message || "Failed to deliver OTP via Textlocal.";
    console.error(`[Textlocal] Failed to send OTP to +91${mobileNumber}:`, msg);
    throw new Error(msg);
  }
};

/**
 * Send OTP via APITxT (https://apitxt.com/api/sendOTP) — Without-DLT OTP API.
 * Supports managed OTP route (default / empty channel), WhatsApp OTP ("whatsapp"), and Voice OTP ("voice").
 */
export const sendApitxtOTP = async (phoneNumber, otp, options = {}) => {
  const config = await getTextBeeConfig();
  const authKey = (options.authKey || config.apitxtAuthKey || "").trim();
  const rawChannel = (options.channel !== undefined ? options.channel : config.apitxtChannel || "")
    .toString()
    .trim()
    .toLowerCase();
  const channel = rawChannel === "whatsapp" || rawChannel === "voice" ? rawChannel : "";

  if (!authKey) {
    throw new Error("APITxT Auth Key is not configured. Please set it in Super Admin > SMS Gateway.");
  }

  const cleanPhone = (phoneNumber || "").toString().replace(/\D/g, "");
  const mobileNumber = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
  if (!mobileNumber || mobileNumber.length < 10) {
    throw new Error("Please enter a valid 10-digit mobile number.");
  }

  if (isDummyPhoneNumber(mobileNumber)) {
    console.warn(`[APITxT] Blocked OTP to dummy/placeholder number ${mobileNumber}.`);
    return {
      success: false,
      skipped: true,
      provider: "blocked_dummy",
      recipient: formatToE164(mobileNumber),
      message: "OTP blocked for dummy/placeholder phone number.",
    };
  }

  const mobileWithCc = cleanPhone.length === 12 && cleanPhone.startsWith("91") ? cleanPhone : `91${mobileNumber}`;
  const params = new URLSearchParams({
    authkey: authKey,
    mobile: mobileWithCc,
    otp: String(otp),
  });
  if (channel) {
    params.append("channel", channel);
  }

  console.log(`[APITxT] Sending OTP to +${mobileWithCc} (channel: ${channel || "managed-no-dlt"})...`);

  try {
    const response = await axios.post("https://apitxt.com/api/sendOTP", params.toString(), {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      timeout: 15000,
    });

    const data = response.data;
    const statusStr = String(data?.status || "").toLowerCase();
    if (statusStr === "error" || statusStr === "failed" || data?.success === false) {
      throw new Error(data?.message || data?.error || "APITxT rejected the OTP request.");
    }

    logSmsOtpSent(mobileNumber, "apitxt");
    return {
      success: true,
      provider: "apitxt",
      channel: channel || "managed",
      recipient: formatToE164(mobileNumber),
      data,
    };
  } catch (error) {
    const msg =
      error.response?.data?.message ||
      error.response?.data?.error ||
      error.message ||
      "Failed to deliver OTP via APITxT.";
    console.error(`[APITxT] Failed to send OTP to +${mobileWithCc}:`, msg);
    throw new Error(msg);
  }
};

/**
 * Primary OTP Sender: Dispatches OTP via the Super Admin selected operator:
 * textbee | hanuotp | apitxt | fast2sms | msg91 | 2factor | gupshup | textlocal.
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

  // Route strictly based on Super Admin selected operator
  switch (config.operator) {
    case "hanuotp":
      return await sendHanuOTP(mobileNumber, otp, {
        apiKey: config.hanuApiKey,
        templateId: config.hanuTemplateId,
      });
    case "apitxt":
      return await sendApitxtOTP(mobileNumber, otp, {
        authKey: config.apitxtAuthKey,
        channel: config.apitxtChannel,
      });
    case "fast2sms":
      return await sendFast2SmsOTP(mobileNumber, otp, {
        apiKey: config.fast2smsApiKey,
        route: config.fast2smsRoute,
        senderId: config.fast2smsSenderId,
        templateId: config.fast2smsTemplateId,
      });
    case "msg91":
      return await sendMsg91OTP(mobileNumber, otp, {
        authKey: config.msg91AuthKey,
        templateId: config.msg91TemplateId,
        senderId: config.msg91SenderId,
      });
    case "2factor":
      return await send2FactorOTP(mobileNumber, otp, {
        apiKey: config.twoFactorApiKey,
        templateName: config.twoFactorTemplateName,
      });
    case "gupshup":
      return await sendGupshupOTP(mobileNumber, otp, finalMessage, {
        userId: config.gupshupUserId,
        password: config.gupshupPassword,
        mask: config.gupshupMask,
        dltTemplateId: config.gupshupDltTemplateId,
        principalEntityId: config.gupshupPrincipalEntityId,
      });
    case "textlocal":
      return await sendTextlocalOTP(mobileNumber, otp, finalMessage, {
        apiKey: config.textlocalApiKey,
        sender: config.textlocalSender,
      });
    case "textbee":
    default: {
      if (config.isTextBeeConfigured) {
        const res = await sendCustomSMS(phoneNumber, finalMessage, {
          apiKey: config.apiKey,
          deviceId: config.deviceId,
          baseUrl: config.baseUrl,
        });
        logSmsOtpSent(mobileNumber, "textbee");
        return res;
      }
      throw new Error("SMS Gateway is not configured. Please configure your selected OTP operator in Super Admin > SMS Gateway.");
    }
  }
};
