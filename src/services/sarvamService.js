import axios from "axios";
import SystemSetting from "../models/SystemSetting.js";

const SARVAM_BASE_URL = "https://api.sarvam.ai";

const VALID_BULBUL_SPEAKERS = [
  "shubh", "aditya", "rahul", "rohan", "amit", "dev", "ratan", "varun", "manan", "sumit", "kabir", "aayan", "ashutosh", "advait", "anand", "tarun", "sunny", "mani", "gokul", "vijay", "mohit", "rehan", "soham",
  "ritu", "priya", "neha", "pooja", "simran", "kavya", "ishita", "shreya", "roopa", "tanya", "shruti", "suhani", "kavitha", "rupali"
];

/**
 * Fetch Sarvam AI configuration from SystemSetting or process.env
 */
export async function getSarvamConfig() {
  try {
    const setting = await SystemSetting.findOne({ key: "ai_global_settings" });
    const val = setting?.value || {};
    const apiKey = val.sarvamApiKey || process.env.SARVAM_API_KEY || "";
    const isEnabled = val.sarvamEnabled !== undefined ? Boolean(val.sarvamEnabled) : true;
    
    // Validate speaker voice
    let defaultVoice = (val.sarvamTtsVoice || "shubh").toLowerCase().trim();
    if (!VALID_BULBUL_SPEAKERS.includes(defaultVoice)) {
      defaultVoice = "shubh";
    }

    const sttModel = (val.sarvamSttModel === "saaras:v4" || val.sarvamSttModel === "saaras:v3") ? val.sarvamSttModel : "saaras:v4";
    const ttsModel = (val.sarvamTtsModel === "bulbul:v3" || val.sarvamTtsModel === "bulbul:v4-flash") ? val.sarvamTtsModel : "bulbul:v3";
    const pace = Number(val.sarvamPace ?? 1.0);

    return {
      apiKey: apiKey.trim(),
      isEnabled: isEnabled && Boolean(apiKey.trim()),
      defaultVoice,
      sttModel,
      ttsModel,
      pace,
    };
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
 * Convert tutor personality to Sarvam Bulbul speaker
 */
export function getSpeakerForTutor(tutorId, gender = "male", preferredVoice = null) {
  if (preferredVoice && VALID_BULBUL_SPEAKERS.includes(String(preferredVoice).toLowerCase().trim())) {
    return String(preferredVoice).toLowerCase().trim();
  }

  switch (String(tutorId).toLowerCase()) {
    case "anaya":
      return "ritu"; // Warm, friendly female
    case "aarav":
      return "shubh"; // Clear, engaging male
    case "professor":
      return "ratan"; // Academic, deep male
    case "coach":
      return "dev"; // Energetic, dynamic male
    case "examiner":
      return "amit"; // Firm, focused male
    default:
      return gender === "female" ? "ritu" : "shubh";
  }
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
 * Text-to-Speech via Sarvam AI (Bulbul V3 / V4)
 * Ultra-low latency voice synthesis for natural Indic & Hinglish speech
 */
export async function textToSpeech({
  text,
  tutorId,
  gender,
  speaker,
  language = "Hinglish",
  pace,
}) {
  const config = await getSarvamConfig();
  if (!config.apiKey) {
    return {
      success: false,
      reason: "NO_API_KEY",
      message: "Sarvam AI API key is not configured.",
    };
  }

  const cleanText = (text || "")
    .replace(/[*#`_~[\]]/g, "") // Strip markdown symbols
    .replace(/\s+/g, " ")
    .trim();

  if (!cleanText) {
    return { success: false, message: "Empty text for speech synthesis" };
  }

  // Maximum characters per chunk for Sarvam TTS is 2500
  const speechText = cleanText.length > 1500 ? cleanText.slice(0, 1500) + "..." : cleanText;
  const targetLanguageCode = mapLanguageToCode(language);
  const selectedSpeaker = speaker || getSpeakerForTutor(tutorId, gender, config.defaultVoice);
  const speechPace = pace || config.pace || 1.0;
  const model = config.ttsModel && config.ttsModel.startsWith("bulbul:") ? config.ttsModel : "bulbul:v3";

  try {
    const payload = {
      text: speechText,
      language_code: targetLanguageCode,
      speaker: selectedSpeaker,
      model,
      pace: Number(speechPace) || 1.0,
      speech_sample_rate: 22050,
    };

    const response = await axios.post(
      `${SARVAM_BASE_URL}/text-to-speech`,
      payload,
      {
        headers: {
          "api-subscription-key": config.apiKey,
          "Content-Type": "application/json",
        },
        timeout: 12000,
      }
    );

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
 * High accuracy speech recognition for Indian accents & Hinglish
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
        speech_sample_rate: 22050,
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
  textToSpeech,
  speechToText,
  testSarvamCredentials,
  getSpeakerForTutor,
  mapLanguageToCode,
};
