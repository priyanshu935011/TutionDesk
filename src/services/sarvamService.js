import axios from "axios";
import SystemSetting from "../models/SystemSetting.js";

const SARVAM_BASE_URL = "https://api.sarvam.ai";

/**
 * Fetch Sarvam AI configuration from SystemSetting or process.env
 */
export async function getSarvamConfig() {
  try {
    const setting = await SystemSetting.findOne({ key: "ai_global_settings" });
    const val = setting?.value || {};
    const apiKey = val.sarvamApiKey || process.env.SARVAM_API_KEY || "";
    const isEnabled = val.sarvamEnabled !== undefined ? Boolean(val.sarvamEnabled) : true;
    const defaultVoice = val.sarvamTtsVoice || "meera";
    const sttModel = val.sarvamSttModel || "saarika:v2";
    const ttsModel = val.sarvamTtsModel || "bulbul:v1";
    const pace = Number(val.sarvamPace ?? 1.05);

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
      defaultVoice: "meera",
      sttModel: "saarika:v2",
      ttsModel: "bulbul:v1",
      pace: 1.05,
    };
  }
}

/**
 * Convert tutor personality to Sarvam speaker
 */
export function getSpeakerForTutor(tutorId, gender = "male", preferredVoice = null) {
  if (preferredVoice) return preferredVoice;

  switch (String(tutorId).toLowerCase()) {
    case "anaya":
      return "meera"; // Warm, friendly female
    case "aarav":
      return "arvind"; // Clear, articulate male
    case "professor":
      return "amartya"; // Deep, academic male
    case "coach":
      return "arvind"; // Energetic male
    case "examiner":
      return "ratan"; // Firm, disciplined male
    default:
      return gender === "female" ? "meera" : "arvind";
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
      return "hi-IN"; // Sarvam Bulbul & Saarika handle Hinglish using hi-IN with auto code-switching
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
      return "hi-IN";
  }
}

/**
 * Text-to-Speech via Sarvam AI (Bulbul V3 / V1)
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
    .replace(/[*#`_~]/g, "") // Strip markdown symbols
    .replace(/\s+/g, " ")
    .trim();

  if (!cleanText) {
    return { success: false, message: "Empty text for speech synthesis" };
  }

  // Maximum characters per chunk for Sarvam TTS is 500-1000
  const speechText = cleanText.length > 800 ? cleanText.slice(0, 800) + "..." : cleanText;
  const targetLanguageCode = mapLanguageToCode(language);
  const selectedSpeaker = speaker || getSpeakerForTutor(tutorId, gender, config.defaultVoice);
  const speechPace = pace || config.pace || 1.05;

  try {
    const response = await axios.post(
      `${SARVAM_BASE_URL}/text-to-speech`,
      {
        inputs: [speechText],
        target_language_code: targetLanguageCode,
        speaker: selectedSpeaker,
        pitch: 0,
        pace: speechPace,
        loudness: 1.5,
        speech_sample_rate: 16000,
        enable_preprocessing: true,
        model: config.ttsModel || "bulbul:v1",
      },
      {
        headers: {
          "api-subscription-key": config.apiKey,
          "Content-Type": "application/json",
        },
        timeout: 10000,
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
        model: config.ttsModel || "bulbul:v1",
      };
    }

    return {
      success: false,
      message: "No audio generated in Sarvam response",
    };
  } catch (error) {
    const errorDetails = error.response?.data?.message || error.message;
    console.error("[SarvamService] textToSpeech error:", errorDetails);
    return {
      success: false,
      message: errorDetails,
      error: errorDetails,
    };
  }
}

/**
 * Speech-to-Text via Sarvam AI (Saarika V2)
 * High accuracy speech recognition for Indian accents & Hinglish
 */
export async function speechToText({
  audioBuffer,
  mimeType = "audio/wav",
  language = "Hinglish",
}) {
  const config = await getSarvamConfig();
  if (!config.apiKey) {
    return {
      success: false,
      reason: "NO_API_KEY",
      message: "Sarvam AI API key is not configured.",
    };
  }

  const languageCode = mapLanguageToCode(language);

  try {
    const FormDataModule = (await import("form-data")).default || (await import("form-data"));
    const form = new FormDataModule();
    const filename = mimeType.includes("mp3") ? "audio.mp3" : "audio.wav";
    form.append("file", audioBuffer, { filename, contentType: mimeType });
    form.append("model", config.sttModel || "saarika:v2");
    form.append("language_code", languageCode);
    form.append("with_diarization", "false");

    const response = await axios.post(`${SARVAM_BASE_URL}/speech-to-text`, form, {
      headers: {
        "api-subscription-key": config.apiKey,
        ...form.getHeaders(),
      },
      timeout: 15000,
    });

    const transcript = response.data?.transcript || "";
    return {
      success: true,
      transcript: transcript.trim(),
      languageCode: response.data?.language_code || languageCode,
    };
  } catch (error) {
    const errorDetails = error.response?.data?.message || error.message;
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

  try {
    const response = await axios.post(
      `${SARVAM_BASE_URL}/text-to-speech`,
      {
        inputs: ["ClassTech AI Voice Tutor connected successfully."],
        target_language_code: "hi-IN",
        speaker: "meera",
        pitch: 0,
        pace: 1.0,
        loudness: 1.5,
        speech_sample_rate: 16000,
        enable_preprocessing: true,
        model: "bulbul:v1",
      },
      {
        headers: {
          "api-subscription-key": apiKey.trim(),
          "Content-Type": "application/json",
        },
        timeout: 10000,
      }
    );

    if (response.data?.audios && response.data.audios.length > 0) {
      return {
        success: true,
        message: "Sarvam AI connection verified successfully! Voices and models are operational.",
        models: ["saarika:v2 (Speech-to-Text)", "bulbul:v1 (Text-to-Speech)"],
      };
    }

    return {
      success: false,
      message: "Sarvam returned unexpected response format.",
    };
  } catch (error) {
    const msg = error.response?.data?.message || error.message;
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
