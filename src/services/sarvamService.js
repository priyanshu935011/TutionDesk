import axios from "axios";
import SystemSetting from "../models/SystemSetting.js";

const SARVAM_BASE_URL = "https://api.sarvam.ai";

const VALID_BULBUL_SPEAKERS = [
  "shubh", "aditya", "rahul", "rohan", "amit", "dev", "ratan", "varun", "manan", "sumit", "kabir", "aayan", "ashutosh", "advait", "anand", "tarun", "sunny", "mani", "gokul", "vijay", "mohit", "rehan", "soham",
  "ritu", "priya", "neha", "pooja", "simran", "kavya", "ishita", "shreya", "roopa", "tanya", "shruti", "suhani", "kavitha", "rupali",
];

// Dedicated distinct speaker & pace per AI Tutor persona
export const TUTOR_VOICE_MAP = {
  aarav: { speaker: "shubh", pace: 1.0 },       // Friendly, warm young male
  anaya: { speaker: "ritu", pace: 0.99 },       // Encouraging, expressive female
  professor: { speaker: "ratan", pace: 0.95 },  // Deep, academic scholarly male
  coach: { speaker: "dev", pace: 1.06 },        // Energetic, crisp exam coach
  examiner: { speaker: "amit", pace: 0.98 },    // Firm, authoritative viva examiner
};

// In-memory 60s config cache to eliminate DB latency on every voice turn
let _sarvamConfigCache = null;
let _sarvamConfigCacheTime = 0;
const CACHE_TTL_MS = 60_000;

export function clearSarvamConfigCache() {
  _sarvamConfigCache = null;
  _sarvamConfigCacheTime = 0;
}

/**
 * Fetch Sarvam AI configuration from memory cache, SystemSetting, or process.env
 */
export async function getSarvamConfig() {
  const now = Date.now();
  if (_sarvamConfigCache && now - _sarvamConfigCacheTime < CACHE_TTL_MS) {
    return _sarvamConfigCache;
  }

  try {
    const setting = await SystemSetting.findOne({ key: "ai_global_settings" });
    const val = setting?.value || {};
    const apiKey = val.sarvamApiKey || process.env.SARVAM_API_KEY || "";
    const isEnabled = val.sarvamEnabled !== undefined ? Boolean(val.sarvamEnabled) : true;

    let defaultVoice = (val.sarvamTtsVoice || "shubh").toLowerCase().trim();
    if (!VALID_BULBUL_SPEAKERS.includes(defaultVoice)) {
      defaultVoice = "shubh";
    }

    const sttModel = (val.sarvamSttModel === "saaras:v4" || val.sarvamSttModel === "saaras:v3") ? val.sarvamSttModel : "saaras:v4";
    const ttsModel = (val.sarvamTtsModel === "bulbul:v3" || val.sarvamTtsModel === "bulbul:v4-flash") ? val.sarvamTtsModel : "bulbul:v3";
    const pace = Number(val.sarvamPace ?? 1.0);

    const cfg = {
      apiKey: apiKey.trim(),
      isEnabled: isEnabled && Boolean(apiKey.trim()),
      defaultVoice,
      sttModel,
      ttsModel,
      pace,
    };

    _sarvamConfigCache = cfg;
    _sarvamConfigCacheTime = now;
    return cfg;
  } catch (error) {
    console.warn("[SarvamService] getSarvamConfig fallback error:", error.message);
    const envKey = (process.env.SARVAM_API_KEY || "").trim();
    return {
      apiKey: envKey,
      isEnabled: Boolean(envKey),
      defaultVoice: "shubh",
      sttModel: "saaras:v4",
      ttsModel: "bulbul:v3",
      pace: 1.0,
    };
  }
}

/**
 * Resolve distinct Sarvam Bulbul speaker for a given tutor persona.
 * Persona-specific voices take priority so every tutor sounds genuinely distinct.
 */
export function getSpeakerForTutor(tutorId, gender = "male", fallbackVoice = null) {
  const key = String(tutorId || "").toLowerCase().trim();
  if (key && TUTOR_VOICE_MAP[key]) {
    return TUTOR_VOICE_MAP[key].speaker;
  }

  if (fallbackVoice && VALID_BULBUL_SPEAKERS.includes(String(fallbackVoice).toLowerCase().trim())) {
    return String(fallbackVoice).toLowerCase().trim();
  }

  return gender === "female" ? "ritu" : "shubh";
}

export function getPaceForTutor(tutorId, globalPace = 1.0) {
  const key = String(tutorId || "").toLowerCase().trim();
  const basePace = TUTOR_VOICE_MAP[key]?.pace ?? 1.0;
  const combined = Number((basePace * (Number(globalPace) || 1.0)).toFixed(2));
  return Math.min(1.5, Math.max(0.75, combined));
}

/**
 * Map ClassTech language name to Sarvam Indic language code
 */
export function mapLanguageToCode(language) {
  const lang = (language || "hinglish").toLowerCase().trim();
  switch (lang) {
    case "hindi":
    case "hi":
      return "hi-IN";
    case "hinglish":
      return "hi-IN"; // Sarvam Bulbul & Saaras handle Hinglish naturally via hi-IN with code-switching
    case "english":
    case "en":
      return "en-IN";
    case "bengali":
    case "bn":
      return "bn-IN";
    case "tamil":
    case "ta":
      return "ta-IN";
    case "telugu":
    case "te":
      return "te-IN";
    case "marathi":
    case "mr":
      return "mr-IN";
    case "gujarati":
    case "gu":
      return "gu-IN";
    case "kannada":
    case "kn":
      return "kn-IN";
    case "malayalam":
    case "ml":
      return "ml-IN";
    case "punjabi":
    case "pa":
      return "pa-IN";
    case "odia":
    case "or":
      return "od-IN";
    default:
      return "en-IN";
  }
}

/**
 * Text-to-Speech via Sarvam AI (Bulbul V3)
 * Optimized for ultra-low latency sentence-chunked streaming at 16kHz
 */
export async function textToSpeech({
  text,
  tutorId,
  gender,
  speaker,
  language = "Hinglish",
  pace,
  signal,
}) {
  const config = await getSarvamConfig();
  if (!config.apiKey || !config.isEnabled) {
    return {
      success: false,
      reason: "NO_API_KEY",
      message: "Sarvam AI API key is not configured or disabled.",
    };
  }

  const cleanText = (text || "")
    .replace(/[*#`_~[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleanText) {
    return { success: false, message: "Empty text for speech synthesis" };
  }

  const speechText = cleanText.length > 1500 ? cleanText.slice(0, 1500) + "..." : cleanText;
  const targetLanguageCode = mapLanguageToCode(language);
  const selectedSpeaker = speaker || getSpeakerForTutor(tutorId, gender, config.defaultVoice);
  const speechPace = pace || getPaceForTutor(tutorId, config.pace);
  const model = "bulbul:v3";

  try {
    const basePayload = {
      text: speechText,
      language_code: targetLanguageCode,
      speaker: selectedSpeaker,
      model,
      pace: Number(speechPace) || 1.0,
      speech_sample_rate: 16000, // 16kHz cuts synthesis & transfer size by ~60% for low latency
    };
    const enhancedPayload = {
      ...basePayload,
      enable_preprocessing: true,
      temperature: 0.65,
    };

    let response;
    try {
      response = await axios.post(
        `${SARVAM_BASE_URL}/text-to-speech`,
        enhancedPayload,
        {
          headers: {
            "api-subscription-key": config.apiKey,
            "Content-Type": "application/json",
          },
          timeout: 12000,
          signal,
        }
      );
    } catch (firstErr) {
      if (firstErr.name === "CanceledError" || firstErr.code === "ERR_CANCELED") {
        throw firstErr;
      }
      // Graceful fallback if Sarvam rejects optional expressiveness params
      if (firstErr.response?.status === 400 || firstErr.response?.status === 422) {
        response = await axios.post(
          `${SARVAM_BASE_URL}/text-to-speech`,
          basePayload,
          {
            headers: {
              "api-subscription-key": config.apiKey,
              "Content-Type": "application/json",
            },
            timeout: 12000,
            signal,
          }
        );
      } else {
        throw firstErr;
      }
    }

    const audios = response.data?.audios;
    if (Array.isArray(audios) && audios.length > 0 && audios[0]) {
      return {
        success: true,
        audioBase64: audios[0],
        mimeType: "audio/wav",
        speaker: selectedSpeaker,
        languageCode: targetLanguageCode,
        model,
      };
    }

    return {
      success: false,
      message: "No audio generated in Sarvam response",
    };
  } catch (error) {
    if (error.name === "CanceledError" || error.code === "ERR_CANCELED") {
      return { success: false, canceled: true, message: "TTS aborted" };
    }
    const errorData = error.response?.data;
    const errorDetails = errorData?.error?.message || errorData?.detail || errorData?.message || error.message;
    console.error("[SarvamService] textToSpeech error:", errorDetails);
    return {
      success: false,
      message: errorDetails,
      error: errorDetails,
    };
  }
}

/**
 * Speech-to-Text via Sarvam AI (Saaras V4)
 */
export async function speechToText({
  audioBuffer,
  mimeType = "audio/wav",
  language = "Hinglish",
  model = "saaras:v4",
}) {
  const config = await getSarvamConfig();
  if (!config.apiKey) {
    return { success: false, message: "Sarvam AI API key is not configured." };
  }

  try {
    const formData = new FormData();
    const blob = new Blob([audioBuffer], { type: mimeType });
    formData.append("file", blob, "speech.wav");
    formData.append("model", config.sttModel || model || "saaras:v4");
    formData.append("mode", "transcribe");

    const response = await axios.post(`${SARVAM_BASE_URL}/speech-to-text`, formData, {
      headers: {
        "api-subscription-key": config.apiKey,
      },
      timeout: 15000,
    });

    const transcript = response.data?.transcript || "";
    return {
      success: true,
      transcript: transcript.trim(),
      languageCode: response.data?.language_code || "hi-IN",
    };
  } catch (error) {
    const errorData = error.response?.data;
    const errorDetails = errorData?.error?.message || errorData?.detail || errorData?.message || error.message;
    console.error("[SarvamService] speechToText error:", errorDetails);
    return {
      success: false,
      message: errorDetails,
    };
  }
}

/**
 * Test Sarvam AI API Key
 */
export async function testSarvamCredentials(apiKey) {
  if (!apiKey || !apiKey.trim()) {
    return { success: false, message: "API key is required" };
  }

  const startTime = Date.now();
  try {
    const response = await axios.post(
      `${SARVAM_BASE_URL}/text-to-speech`,
      {
        text: "ClassTech AI Voice Tutor connected successfully.",
        language_code: "en-IN",
        speaker: "shubh",
        model: "bulbul:v3",
        pace: 1.0,
        speech_sample_rate: 16000,
      },
      {
        headers: {
          "api-subscription-key": apiKey.trim(),
          "Content-Type": "application/json",
        },
        timeout: 10000,
      }
    );

    const latencyMs = Date.now() - startTime;

    if (response.data?.audios && response.data.audios.length > 0) {
      return {
        success: true,
        message: "Sarvam AI connection verified! Bulbul v3 & Indic speech engine operational.",
        latencyMs,
        models: ["saaras:v4 (Speech-to-Text)", "bulbul:v3 (Text-to-Speech)"],
      };
    }

    return {
      success: false,
      message: "Sarvam returned unexpected response format.",
    };
  } catch (error) {
    const errorData = error.response?.data;
    const msg = errorData?.error?.message || errorData?.detail || errorData?.message || error.message;
    return {
      success: false,
      message: `Sarvam verification failed: ${msg}`,
    };
  }
}

export default {
  getSarvamConfig,
  clearSarvamConfigCache,
  textToSpeech,
  speechToText,
  testSarvamCredentials,
  getSpeakerForTutor,
  getPaceForTutor,
  mapLanguageToCode,
  TUTOR_VOICE_MAP,
};
