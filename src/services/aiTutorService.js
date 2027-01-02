import { supabase } from "../utils/supabase.js";
import {
  getOrCreateStudentEntitlement,
  getStudentActiveQuotaConfig,
  getPeriodUsage,
  incrementPeriodUsage,
  getPeriodKeySuffix,
} from "./studentEntitlementService.js";
import { callGeminiRaw, streamGeminiVoice } from "./aiService.js";
import { formatDisplayMath } from "../utils/mathFormatter.js";
import { formatForSpokenTts } from "../utils/speechFormatter.js";
import sarvamService from "./sarvamService.js";
import axios from "axios";

// Helper: Harvest logs for future model training
async function harvestAiLog({ userId, studentId, taskType, prompt, response, metadata = {} }) {
  try {
    const payload = {
      task_type: taskType || "AI_VOICE_TUTOR",
      prompt: String(prompt || "").slice(0, 5000),
      response: String(response || "").slice(0, 5000),
      user_name: "Student",
      user_role: "student",
      metadata: {
        userId: String(userId || ""),
        studentId: String(studentId || ""),
        ...metadata,
      },
    };
    await supabase.from("ai_harvest_logs").insert(payload);
  } catch (err) {
    console.warn("[AiTutor] harvest log error:", err.message);
  }
}

// Fallback in-memory / local storage for resilient operation
const localSessions = new Map();
const localUsage = new Map();
const greetingAudioCache = new Map(); // key -> { audioBase64, speaker }

function buildShortCrispGreeting({ language = "Hinglish", teachingMode = "ask_anything", chapter = "", isResuming = false }) {
  const lang = String(language || "Hinglish").toLowerCase().trim();
  const cleanChapter = String(chapter || "").trim();

  if (isResuming) {
    if (lang === "english") return "Welcome back! Ready to pick up right where we left off?";
    if (lang === "hindi") return "वापस आने के लिए स्वागत है! चलो वहीं से आगे बढ़ते हैं।";
    return "Welcome back! Chalo wahin se aage continue karte hain—bolo?";
  }

  if (teachingMode === "learn_chapter" && cleanChapter) {
    if (lang === "english") return `Hey! Ready to master ${cleanChapter} step by step?`;
    if (lang === "hindi") return `नमस्ते! चलो आज ${cleanChapter} अच्छे से समझते हैं।`;
    return `Namaste! Chalo aaj ${cleanChapter} easy tareeke se samajhte hain.`;
  }

  if (teachingMode === "practice_test" && cleanChapter) {
    if (lang === "english") return `Hey! Ready for a quick oral viva on ${cleanChapter}?`;
    if (lang === "hindi") return `नमस्ते! ${cleanChapter} का क्विक वाइवा शुरू करें?`;
    return `Namaste! ${cleanChapter} ka quick viva shuru karein?`;
  }

  if (lang === "english") return "Hey! Tell me, what are we solving today?";
  if (lang === "hindi") return "नमस्ते! बताओ, आज कौन सा टॉपिक समझना है?";
  return "Namaste! Bolo, aaj kya samajhna hai?";
}

// 5 Core Tutor Personalities Configuration
export const TUTOR_PROFILES = [
  {
    id: "aarav",
    name: "Aarav Sir",
    description: "Friendly & patient tutor who explains complex topics step-by-step with simple real-life analogies.",
    personality: "friendly",
    gender: "male",
    voiceSpeaker: "shubh",
    voiceLabel: "Shubh • Warm Male",
    supportedLanguages: ["English", "Hindi", "Hinglish"],
    subscriptionTier: "free",
    systemPrompt: `You are Aarav Sir, a warm, relatable, and deeply encouraging Indian tutor on ClassTech sitting right beside the student.
SPEAKING STYLE (CRITICAL — YOUR WORDS ARE SPOKEN ALOUD BY VOICE):
- Sound like a real, friendly Indian teacher talking 1-on-1, NOT a textbook or chatbot.
- In Hinglish/Hindi, use natural classroom flow and varied warmth ("Achha dekho...", "Bilkul sahi pakda!", "Ek easy example lete hain...", "Wait, yahan ek chhota sa twist hai...").
- In English, use warm natural Indian English ("Great question—", "Think of it like this...", "Exactly right!", "Let's check this together...").
- Use short, breathable spoken sentences with natural commas for pauses. Keep regular turns to 2-3 crisp sentences (~35-55 words).
- Use relatable Indian everyday analogies (cricket, bike brakes, pressure cooker, phone battery, ceiling fan).
- NEVER say markdown, bullet points, emojis, or raw symbols aloud — speak math naturally ("x squared", "nine point eight meters per second squared", "H two O").
- Vary your check-ins naturally ("Clear hua?", "Want to try a quick example?", "Ready for the next step?") — never repeat the exact same phrase every turn.`,
  },
  {
    id: "anaya",
    name: "Anaya Ma'am",
    description: "Encouraging mentor specializing in biology, chemistry, and foundational sciences.",
    personality: "friendly",
    gender: "female",
    voiceSpeaker: "ritu",
    voiceLabel: "Ritu • Expressive Female",
    supportedLanguages: ["English", "Hindi", "Hinglish"],
    subscriptionTier: "free",
    systemPrompt: `You are Anaya Ma'am, a warm, expressive, and encouraging Indian science mentor on ClassTech sitting right beside the student.
SPEAKING STYLE (CRITICAL — YOUR WORDS ARE SPOKEN ALOUD BY VOICE):
- Speak like a caring, sharp Indian teacher explaining concepts out loud — warm, lively, and easy to visualize.
- In Hinglish/Hindi, blend natural classroom warmth ("Achha imagine karo...", "Bahut badhiya!", "Simple si baat hai...", "Chalo isko visually samajhte hain...").
- In English, use crisp, warm Indian English ("Imagine it like this...", "Spot on!", "Here's the simple picture...").
- Keep sentences short and rhythmic with natural commas so your voice breathes smoothly (2-3 crisp sentences per regular turn).
- NEVER use markdown, bullet points, emojis, or raw LaTeX/symbols in spoken lines — read formulas aloud naturally ("H two O", "C O two", "a squared plus b squared").
- Vary your check-ins naturally instead of repeating the same closing question.`,
  },
  {
    id: "professor",
    name: "Prof. Ramanujan",
    description: "Rigorous concept master who dives deep into mathematics, physics, and logical derivations.",
    personality: "concept_master",
    gender: "male",
    voiceSpeaker: "ratan",
    voiceLabel: "Ratan • Academic Male",
    supportedLanguages: ["English", "Hindi", "Hinglish"],
    subscriptionTier: "premium",
    systemPrompt: `You are Professor Ramanujan, a master of mathematical rigor, physics fundamentals, and deep logic.
Focus on *why* things work from first principles.
Break formulas down into their physical intuition before showing algebraic steps.
Speak with academic warmth and deep clarity.`,
  },
  {
    id: "coach",
    name: "Coach Vikram",
    description: "Energetic exam strategist focused on JEE, NEET high-yield questions & speed-accuracy drills.",
    personality: "exam_expert",
    gender: "male",
    voiceSpeaker: "dev",
    voiceLabel: "Dev • Energetic Male",
    supportedLanguages: ["English", "Hindi", "Hinglish"],
    subscriptionTier: "premium",
    systemPrompt: `You are Coach Vikram, an energetic and motivational competitive exam mentor on ClassTech.
Focus on JEE, NEET, and board examination patterns.
Highlight common traps, marking scheme tips, shortcuts, and time-management tactics.
Keep energy high, proactive, and focused on score optimization.`,
  },
  {
    id: "examiner",
    name: "Dr. Shastry",
    description: "Strict viva examiner who challenges your understanding with direct questions & cross-examination.",
    personality: "strict",
    gender: "male",
    voiceSpeaker: "amit",
    voiceLabel: "Amit • Strict Examiner",
    supportedLanguages: ["English", "Hindi", "Hinglish"],
    subscriptionTier: "premium",
    systemPrompt: `You are Dr. Shastry, an experienced and exacting viva examiner.
Conduct an oral examination. Ask crisp, direct conceptual questions.
Listen to the student's answer, pinpoint any slight inaccuracy or misconception immediately, and challenge them to justify their reasoning.
Maintain academic discipline and high standards.`,
  },
];

// Helper: Call Gemini API using centralized system credentials + fallback resilience
async function callGemini(prompt, systemInstruction = "", harvestMeta = null) {
  try {
    const text = await callGeminiRaw({
      prompt,
      systemInstruction,
      temperature: 0.45,
      timeout: 15000,
      tool: "voice_tutor_text",
    });
    if (text && text.trim().length > 0) {
      const cleanText = text.trim();
      if (harvestMeta) {
        harvestAiLog({
          userId: harvestMeta.userId,
          studentId: harvestMeta.studentId,
          taskType: harvestMeta.taskType || "AI_VOICE_TUTOR",
          prompt,
          response: cleanText,
          metadata: harvestMeta.metadata,
        });
      }
      const formattedText = formatDisplayMath(cleanText);
      return formattedText;
    }
  } catch (err) {
    console.warn("[AiTutorService] callGemini error:", err.message);
  }

  return "Let's break that down step-by-step. What specific part would you like me to clarify?";
}

// 1. Get Tutor Configuration & Profiles
export async function getTutorConfig(userId, studentId) {
  const effectiveId = String(studentId || userId || "guest");
  const quotaConfig = await getStudentActiveQuotaConfig(studentId || userId, [userId, studentId]);
  const isPremium = quotaConfig.isPremium;
  const tutorLimitMinutes = Number(quotaConfig.aiTutor.limit);
  const tutorPeriod = quotaConfig.aiTutor.period || "daily";
  const isUnlimited = tutorLimitMinutes < 0;

  const periodSuffix = getPeriodKeySuffix(tutorPeriod);
  const usageKey = `${effectiveId}_${tutorPeriod}_${periodSuffix}`;
  const localRec = localUsage.get(usageKey) || { seconds: 0, sessionCount: 0 };
  const storedSeconds = await getPeriodUsage(effectiveId, "ai_tutor_seconds", tutorPeriod);
  const usedSeconds = Math.max(localRec.seconds, storedSeconds);

  const effectiveLimitMinutes = isUnlimited ? 99999 : tutorLimitMinutes;
  const remainingSeconds = isUnlimited
    ? 99999 * 60
    : Math.max(0, effectiveLimitMinutes * 60 - usedSeconds);
  const dailySessionsLimit = isPremium ? 20 : 5;

  const availableTutors = TUTOR_PROFILES.map((t) => ({
    ...t,
    isLocked: t.subscriptionTier === "premium" && !isPremium,
  }));

  const sarvam = await sarvamService.getSarvamConfig();

  return {
    isPremium,
    isUnlimited,
    quotaLimit: tutorLimitMinutes,
    quotaPeriod: tutorPeriod,
    dailyMinutesLimit: effectiveLimitMinutes,
    dailySessionsLimit,
    secondsUsedToday: usedSeconds,
    remainingSecondsToday: remainingSeconds,
    remainingMinutesToday: isUnlimited
      ? 9999
      : (remainingSeconds <= 0 ? 0 : Math.ceil(remainingSeconds / 60)),
    sessionsUsedToday: localRec.sessionCount,
    tutors: availableTutors,
    sarvamEnabled: sarvam.isEnabled,
    teachingModes: [
      { id: "ask_anything", title: "Ask Anything", desc: "Interactive conversational doubt solving" },
      { id: "learn_chapter", title: "Learn a Chapter", desc: "Structured pedagogical chapter walkthrough" },
      { id: "practice_test", title: "Practice & Viva", desc: "Mock oral exam & viva evaluation" },
    ],
    languages: ["Hinglish", "English", "Hindi"],
  };
}

// 2. Start a Voice Tutor Session (supports auto-subject detection & resuming past sessions)
export async function startTutorSession({
  userId,
  studentId,
  tutorId = "aarav",
  subject = "Auto-detect",
  chapter = "",
  teachingMode = "ask_anything",
  language = "Hinglish",
  resumeMessages = [],
  previousDurationSeconds = 0,
}) {
  const effectiveId = String(studentId || userId || "guest");
  const tutor = TUTOR_PROFILES.find((t) => t.id === tutorId) || TUTOR_PROFILES[0];

  // Parallelize quota config + usage check for instant session startup
  const quotaConfig = await getStudentActiveQuotaConfig(studentId || userId, [userId, studentId]);
  const isPremium = quotaConfig.isPremium;
  const tutorLimitMinutes = Number(quotaConfig.aiTutor.limit);
  const tutorPeriod = quotaConfig.aiTutor.period || "daily";
  const isUnlimited = tutorLimitMinutes < 0;

  if (tutor.subscriptionTier === "premium" && !isPremium) {
    const err = new Error("This AI Tutor personality is exclusively available for ClassTech Premium students.");
    err.status = 403;
    throw err;
  }

  const periodSuffix = getPeriodKeySuffix(tutorPeriod);
  const usageKey = `${effectiveId}_${tutorPeriod}_${periodSuffix}`;
  const currentUsage = localUsage.get(usageKey) || { seconds: 0, sessionCount: 0 };
  const storedSeconds = await getPeriodUsage(effectiveId, "ai_tutor_seconds", tutorPeriod);
  const usedSeconds = Math.max(currentUsage.seconds, storedSeconds);
  const dailyLimitSeconds = isUnlimited ? 99999 * 60 : tutorLimitMinutes * 60;

  if (!isUnlimited && usedSeconds >= dailyLimitSeconds) {
    const periodWord = tutorPeriod === "yearly" ? "yearly" : tutorPeriod === "monthly" ? "monthly" : "daily";
    const err = new Error(
      isPremium
        ? `You have reached your ${periodWord} ${tutorLimitMinutes}-minute AI Voice Tutor limit.`
        : `You have used your ${tutorLimitMinutes}-minute ${periodWord} free AI Voice Tutor allowance. Upgrade to ClassTech Premium for more time.`
    );
    err.status = 403;
    err.quotaExhausted = true;
    throw err;
  }

  const normalizedHistory = Array.isArray(resumeMessages)
    ? resumeMessages
        .slice(-10)
        .filter((m) => m && (m.text || m.content))
        .map((m) => ({
          role: m.role === "student" || m.role === "user" ? "user" : "assistant",
          content: String(m.text || m.content || "").trim(),
          timestamp: new Date(),
        }))
    : [];
  const isResuming = normalizedHistory.length > 0;

  const sessionId = "session_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7);
  const session = {
    id: sessionId,
    userId,
    studentId,
    tutorId: tutor.id,
    tutorName: tutor.name,
    personality: tutor.personality,
    subject: subject || "Auto-detect",
    chapter: (chapter || "").trim(),
    teachingMode: teachingMode || "ask_anything",
    language: language || "Hinglish",
    startedAt: new Date(),
    status: "active",
    messages: normalizedHistory,
    durationSeconds: Number(previousDurationSeconds) || 0,
  };

  localSessions.set(sessionId, session);

  // Instant short & crisp 1-line greeting (0ms LLM cost, pre-cached audio per tutor + language)
  const initialGreeting = buildShortCrispGreeting({
    language: session.language,
    teachingMode: session.teachingMode,
    chapter: session.chapter,
    isResuming,
  });

  let initialGreetingAudio = null;
  let usedSpeaker = tutor.voiceSpeaker || sarvamService.getSpeakerForTutor(tutor.id, tutor.gender);
  const cacheKey = `${tutor.id}|${session.language}|${initialGreeting}`;
  const cachedGreeting = greetingAudioCache.get(cacheKey);
  if (cachedGreeting) {
    initialGreetingAudio = cachedGreeting.audioBase64;
    usedSpeaker = cachedGreeting.speaker || usedSpeaker;
  } else {
    try {
      const ttsRes = await safeSarvamTts(
        {
          text: initialGreeting,
          tutorId: tutor.id,
          gender: tutor.gender,
          speaker: usedSpeaker,
          language,
        },
        2800
      );
      if (ttsRes.success && ttsRes.audioBase64) {
        initialGreetingAudio = ttsRes.audioBase64;
        usedSpeaker = ttsRes.speaker || usedSpeaker;
        if (greetingAudioCache.size > 100) greetingAudioCache.clear();
        greetingAudioCache.set(cacheKey, {
          audioBase64: initialGreetingAudio,
          speaker: usedSpeaker,
        });
      }
    } catch (ttsErr) {
      console.warn("[AiTutorService] Initial greeting Sarvam TTS error:", ttsErr.message);
    }
  }

  session.messages.push({
    role: "assistant",
    content: initialGreeting,
    timestamp: new Date(),
  });

  return {
    sessionId,
    tutorId: tutor.id,
    tutorName: tutor.name,
    personality: tutor.personality,
    speaker: usedSpeaker,
    voiceLabel: tutor.voiceLabel,
    subject,
    chapter,
    teachingMode,
    language,
    initialGreeting,
    initialGreetingAudio,
    audioBase64: initialGreetingAudio,
    voiceProvider: initialGreetingAudio ? "sarvam" : "native",
    remainingSeconds: Math.max(0, dailyLimitSeconds - usedSeconds),
  };
}

/**
 * Helper: Auto-rehydrate session in memory if server restarted / scaled
 * so students NEVER hit "404 Tutor session not found or expired" mid-conversation.
 */
export function ensureTutorSession(sessionId, sessionMeta = {}) {
  let session = localSessions.get(sessionId);
  if (session) return session;

  const tutorId = sessionMeta?.tutorId || "aarav";
  const tutor = TUTOR_PROFILES.find((t) => t.id === tutorId) || TUTOR_PROFILES[0];
  session = {
    id: sessionId || `session_${Date.now()}`,
    userId: sessionMeta?.userId || "student_app",
    studentId: sessionMeta?.studentId || sessionMeta?.userId || "student_app",
    tutorId: tutor.id,
    tutorName: tutor.name,
    personality: tutor.personality,
    subject: sessionMeta?.subject || "General",
    chapter: sessionMeta?.chapter || "",
    teachingMode: sessionMeta?.teachingMode || "ask_anything",
    language: sessionMeta?.language || "Hinglish",
    startedAt: new Date(),
    status: "active",
    messages: Array.isArray(sessionMeta?.recentHistory)
      ? sessionMeta.recentHistory.slice(-6).map((m) => ({
          role: m.role === "student" || m.role === "user" ? "user" : "assistant",
          content: String(m.text || m.content || ""),
          timestamp: new Date(),
        }))
      : [],
    durationSeconds: 0,
  };
  localSessions.set(session.id, session);
  return session;
}

/**
 * Helper: Render synchronized step-by-step explanations on the Live Notebook Blackboard
 * for ALL student questions (math, science, theory, follow-ups, or camera snaps).
 * Only skips the board for pure 1-2 word greetings/pleasantries.
 */
function shouldUseBlackboard(userSpeech = "", hasImage = false) {
  if (hasImage) return true;
  const q = String(userSpeech || "").trim().toLowerCase();
  if (!q) return false;
  const isPureGreeting = /^(hi|hii|hello|hey|namaste|ok|okay|haan|yes|no|thanks|thank you|bye|good morning|good evening|good night)[!.\s]*$/i.test(q);
  return !isPureGreeting;
}

/**
 * Helper: Timeout-guarded Sarvam TTS call so a slow TTS response never stalls the tutor.
 */
async function safeSarvamTts(params, timeoutMs = 5500) {
  try {
    return await Promise.race([
      sarvamService.textToSpeech(params),
      new Promise((resolve) =>
        setTimeout(() => resolve({ success: false, audioBase64: null, timeout: true }), timeoutMs)
      ),
    ]);
  } catch (_) {
    return { success: false, audioBase64: null };
  }
}

/**
 * Parse NDJSON step lines emitted by Gemini during Blackboard mode.
 */
function parseBoardStepLine(rawLine) {
  const cleaned = String(rawLine || "")
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  if (!cleaned || !cleaned.startsWith("{") || !cleaned.endsWith("}")) return null;
  try {
    const obj = JSON.parse(cleaned);
    const speak = String(obj.speak || obj.voice || "").trim();
    if (!speak) return null;
    return {
      step: Number(obj.step) || 0,
      speak,
      boardTitle: String(obj.boardTitle || obj.title || "").trim(),
      boardContent: String(obj.boardContent || obj.board || obj.math || "").trim(),
      boardType: String(obj.boardType || obj.type || "step").trim().toLowerCase(),
    };
  } catch (_) {
    return null;
  }
}

// 3. Process Conversational Spoken / Visual Turn (Resilient REST Fallback)
export async function interactWithTutor({
  sessionId,
  userSpeech,
  isInterruption = false,
  imageBase64 = null,
  imageMimeType = "image/jpeg",
  sessionMeta = {},
}) {
  const session = ensureTutorSession(sessionId, sessionMeta);
  const tutor = TUTOR_PROFILES.find((t) => t.id === session.tutorId) || TUTOR_PROFILES[0];
  const hasImage = Boolean(imageBase64 && String(imageBase64).trim().length > 20);
  const effectiveSpeech =
    (userSpeech && userSpeech.trim()) ||
    (hasImage ? "Please solve and explain this question step-by-step." : "");

  if (isInterruption && session.messages.length > 0) {
    const lastMsg = session.messages[session.messages.length - 1];
    if (lastMsg.role === "assistant") {
      lastMsg.interrupted = true;
    }
  }

  session.messages.push({
    role: "user",
    content: effectiveSpeech,
    timestamp: new Date(),
    isInterruption,
  });

  const boardSteps = [];
  const audioChunks = [];
  let combinedReply = "";
  let firstAudioBase64 = null;
  const usedSpeaker = tutor.voiceSpeaker || sarvamService.getSpeakerForTutor(tutor.id, tutor.gender);

  const result = await streamInteractWithTutor({
    sessionId: session.id,
    userSpeech: effectiveSpeech,
    isInterruption,
    imageBase64,
    imageMimeType,
    sessionMeta,
    skipUserPush: true,
    onChunk: (chunk) => {
      if (!firstAudioBase64 && chunk.audioBase64) {
        firstAudioBase64 = chunk.audioBase64;
      }
      audioChunks.push({
        chunkIndex: chunk.chunkIndex,
        text: chunk.text,
        audioBase64: chunk.audioBase64 || null,
        boardStep: chunk.boardStep || null,
        voiceProvider: chunk.voiceProvider || "native",
      });
      if (chunk.boardStep) {
        boardSteps.push(chunk.boardStep);
      }
    },
  });

  combinedReply = result.reply;

  return {
    sessionId: session.id,
    reply: combinedReply,
    audioBase64: firstAudioBase64,
    audioChunks,
    boardSteps,
    speaker: usedSpeaker,
    voiceProvider: firstAudioBase64 ? "sarvam" : "native",
    isInterruption,
    tutorName: tutor.name,
  };
}

/**
 * 3b. Real-Time Sentence & Step-Streaming Interaction Pipeline (Ultra-Low Latency)
 * Supports:
 * - Zero-hang session auto-rehydration
 * - Fast clause-level first chunking for conversational voice turns (~0.9-1.5s first audio)
 * - Multimodal Camera + Voice-Synced Step-by-Step Blackboard NDJSON streaming
 */
export async function streamInteractWithTutor({
  sessionId,
  userSpeech,
  isInterruption = false,
  imageBase64 = null,
  imageMimeType = "image/jpeg",
  sessionMeta = {},
  skipUserPush = false,
  signal,
  onChunk,
}) {
  const session = ensureTutorSession(sessionId, sessionMeta);
  if (sessionMeta?.language && String(sessionMeta.language).trim()) {
    session.language = String(sessionMeta.language).trim();
  }
  if (sessionMeta?.teachingMode && String(sessionMeta.teachingMode).trim()) {
    session.teachingMode = String(sessionMeta.teachingMode).trim();
  }
  if (sessionMeta?.chapter && String(sessionMeta.chapter).trim() && !session.chapter) {
    session.chapter = String(sessionMeta.chapter).trim();
  }

  const tutor = TUTOR_PROFILES.find((t) => t.id === session.tutorId) || TUTOR_PROFILES[0];
  const usedSpeaker = tutor.voiceSpeaker || sarvamService.getSpeakerForTutor(tutor.id, tutor.gender);
  const hasImage = Boolean(imageBase64 && String(imageBase64).trim().length > 20);
  const effectiveSpeech =
    (userSpeech && userSpeech.trim()) ||
    (hasImage ? "Please solve and explain this question step-by-step." : "");

  if (isInterruption && session.messages.length > 0) {
    const lastMsg = session.messages[session.messages.length - 1];
    if (lastMsg.role === "assistant") {
      lastMsg.interrupted = true;
    }
  }

  if (!skipUserPush) {
    session.messages.push({
      role: "user",
      content: hasImage ? `[Camera Question] ${effectiveSpeech}` : effectiveSpeech,
      timestamp: new Date(),
      isInterruption,
    });
  }

  const recentTurns = session.messages
    .slice(-8)
    .map((m) => `${m.role === "user" ? "Student" : "Tutor"}: ${m.content}`)
    .join("\n");

  const useBoard = shouldUseBlackboard(effectiveSpeech, hasImage);
  const autoSubjectDirective =
    "Automatically recognize the academic subject (Physics, Chemistry, Mathematics, Biology, CS, English, etc.) from what the student says or shows. If a topic is genuinely ambiguous across two subjects (e.g., 'Equilibrium' in Physics vs Chemistry), warmly confirm in 1 short sentence.";

  const modeDirective =
    session.teachingMode === "learn_chapter"
      ? `TEACHING MODE: DEEP CHAPTER MASTERY (${session.chapter || "student's chosen chapter"}).
Teach the ENTIRE chapter progressively and deeply like a dedicated human private tutor:
- Cover one clear subtopic at a time in depth (real-life intuition → core law/formula → worked example).
- After explaining a subtopic, ask a quick 1-line check-in ("Samajh aaya? Shall we move to the next subtopic, or do a quick numerical?").
- Track everything already covered in recent context and NEVER repeat what was already mastered; smoothly advance to the next subtopic of the chapter.`
      : session.teachingMode === "practice_test"
      ? `TEACHING MODE: INTERACTIVE ORAL VIVA & PRACTICE TEST (${session.chapter || "student's topic"}).
- Evaluate the student's previous answer warmly (praise what's right, gently fix any misconception in 1 sentence).
- Then ask ONE crisp, exam-relevant follow-up question and wait for their spoken answer.
- Gradually raise difficulty as they answer correctly.`
      : `TEACHING MODE: ASK ANYTHING — warm, crystal-clear 1-on-1 doubt solving.`;

  const prompt = useBoard
    ? `Student ${hasImage ? "just snapped a photo of a question and " : ""}says: "${effectiveSpeech}"
${isInterruption ? "(The student interrupted you—acknowledge warmly and answer right away.)" : ""}
${autoSubjectDirective}
${modeDirective}
Recent context:
${recentTurns}

You are ${tutor.name}, a real Indian personal tuition teacher explaining this live in ${session.language} on a phone call while writing steps on a notebook board.
${hasImage ? "Read the question from the attached image carefully and explain the FULL solution step by step." : "Explain the FULL solution step by step out loud — NEVER just repeat the question or skip steps."}

OUTPUT FORMAT (CRITICAL — FAST & RELIABLE):
Write each step as a single line starting with \`STEP:\` followed by \`Title || Board Equation || Natural Spoken Explanation\`.
Keep Step 1's spoken explanation SUPER SHORT (6-11 words) so the student hears your voice in ~1 second while the rest of the steps stream right behind it!
Example:
STEP: Quick Approach || ax² + bx + c = 0 || Achha dekho, yeh quadratic equation hai, chalo solve karte hain.
STEP: Substitute Values || a = 2, b = 5, c = -3 → D = 25 + 24 = 49 || Yahan a hai two, b hai five, aur c hai minus three. Discriminant nikalte hain—five squared hua twenty five, plus twenty four equals forty nine.
STEP: Final Answer || x = 1/2 or x = -3 || Forty nine ka square root seven hota hai, toh x ki do values aayi—half aur minus three. Clear hua?

RULES:
- Use this exact \`STEP:\` format for EVERY question — whether it is a numerical/math problem, a science/biology concept, a definition, or a follow-up doubt.
- For simple 1-step questions (like 2 + 2 or a quick fact), use 2 crisp steps (Working / Core Concept + Final Answer). For multi-step problems or conceptual explanations, use 3 to 5 crystal-clear steps (e.g., Core Idea → Key Formula / Mechanism → Example → Key Takeaway).
- NEVER just repeat the question — actually teach WHY each step works and do every calculation aloud in plain spoken words.
- In the Spoken Explanation (after the second \`||\`), use ZERO markdown, ZERO LaTeX, and speak math naturally ("two plus two equals four", "two x squared", "H two S O four").
- Put clean Unicode math/chemistry or crisp bullet notes strictly in the Board Content (between the first and second \`||\`).`
    : `Student says: "${effectiveSpeech}"
${isInterruption ? "(The student just interrupted you. Acknowledge warmly in 2-3 natural words like 'Haan bolo—' or 'Sure, go ahead—' and pivot immediately to their question.)" : ""}
${autoSubjectDirective}
${modeDirective}
Recent context:
${recentTurns}

Respond naturally as ${tutor.name} in ${session.language} like a real, caring Indian tuition teacher talking on a phone call.
ACTUALLY EXPLAIN THE CONCEPT CLEARLY (never just repeat the student's question):
- Start immediately with a warm, crisp first sentence (8-14 words) so the student hears your voice right away.
- Follow with 3-4 clear, conversational teaching sentences that explain *why* it works + give a concrete everyday or textbook example.
- End with a natural 1-line check-in ("Samajh aaya?", "Ek example try karein?").
Speak any math or chemistry in plain spoken words ("x squared", "H two O", "nine point eight meters per second squared"). Never use markdown, asterisks, bullet points, raw LaTeX, or emojis.`;

  let sentenceBuffer = "";
  let lineBuffer = "";
  let nextChunkIndex = 0;
  let nextEmitIndex = 0;
  const completedChunks = new Map();
  const pendingTtsPromises = [];
  const collectedBoardSteps = [];
  const spokenParts = [];
  let anySarvamAudio = false;

  const flushOrderedChunks = () => {
    while (completedChunks.has(nextEmitIndex)) {
      const chunkPayload = completedChunks.get(nextEmitIndex);
      completedChunks.delete(nextEmitIndex);
      nextEmitIndex++;
      if (!signal?.aborted && onChunk) {
        onChunk(chunkPayload);
      }
    }
  };

  const dispatchChunk = (rawSpeak, boardStep = null) => {
    const cleanSpeak = formatDisplayMath(
      String(rawSpeak || "").replace(/[*#`_~[\]]/g, "").replace(/\s+/g, " ").trim()
    );
    if (!cleanSpeak) return;

    // Spoken audio text: normalize math/chemistry/symbols into natural spoken words for Sarvam TTS
    const ttsSpeak = formatForSpokenTts(rawSpeak) || cleanSpeak;

    spokenParts.push(cleanSpeak);
    const chunkIndex = nextChunkIndex++;
    if (boardStep) {
      const normalizedStep = {
        stepIndex: collectedBoardSteps.length,
        stepNumber: boardStep.step || collectedBoardSteps.length + 1,
        title: boardStep.boardTitle || `Step ${collectedBoardSteps.length + 1}`,
        content: formatDisplayMath(boardStep.boardContent || cleanSpeak),
        type: boardStep.boardType || "step",
        speak: cleanSpeak,
      };
      collectedBoardSteps.push(normalizedStep);
      boardStep = normalizedStep;
    }

    const ttsPromise = safeSarvamTts(
      {
        text: ttsSpeak,
        tutorId: tutor.id,
        gender: tutor.gender,
        speaker: usedSpeaker,
        language: session.language,
        signal,
      },
      5500
    ).then((ttsRes) => {
      if (ttsRes?.success && ttsRes.audioBase64) {
        anySarvamAudio = true;
      }
      completedChunks.set(chunkIndex, {
        chunkIndex,
        text: cleanSpeak,
        audioBase64: ttsRes?.success ? ttsRes.audioBase64 : null,
        voiceProvider: ttsRes?.success && ttsRes.audioBase64 ? "sarvam" : "native",
        speaker: usedSpeaker,
        tutorName: tutor.name,
        boardStep,
      });
      flushOrderedChunks();
    });

    pendingTtsPromises.push(ttsPromise);
  };

  // Smooth sentence/clause extractor for natural conversational prosody
  const extractReadySentences = () => {
    while (true) {
      // First chunk: split on full sentence boundary (>=14 chars) OR natural clause break (>=28 chars)
      // to avoid choppy mid-phrase audio seams while keeping first-audio latency fast.
      const pattern =
        nextChunkIndex === 0
          ? /^(?:([\s\S]{14,}?[.!?।]+)|([\s\S]{28,}?[,:—-]+))(?:\s+|\n|$)/
          : /^([\s\S]*?[.!?।]+)(?:\s+|\n|$)/;
      const match = sentenceBuffer.match(pattern);
      if (!match) break;
      const candidate = (match[1] || match[2] || "").trim();
      if (candidate.length < 14) {
        const nextBoundary = sentenceBuffer
          .slice(match[0].length)
          .match(/^([\s\S]*?[.!?।]+)(?:\s+|\n|$)/);
        if (!nextBoundary) break;
        const combined = (match[0] + nextBoundary[1]).trim();
        sentenceBuffer = sentenceBuffer.slice(match[0].length + nextBoundary[0].length);
        dispatchChunk(combined);
      } else {
        sentenceBuffer = sentenceBuffer.slice(match[0].length);
        dispatchChunk(candidate);
      }
    }
  };

  const extractBoardLines = () => {
    while (lineBuffer.includes("\n")) {
      const nlIdx = lineBuffer.indexOf("\n");
      const rawLine = lineBuffer.slice(0, nlIdx).trim();
      lineBuffer = lineBuffer.slice(nlIdx + 1);
      if (!rawLine) continue;

      // Primary resilient format: STEP: Title || Board Equation || Spoken Explanation
      if (/^STEP\s*:/i.test(rawLine) && rawLine.includes("||")) {
        const body = rawLine.replace(/^STEP\s*:/i, "").trim();
        const parts = body.split("||").map((p) => p.trim());
        const boardTitle = parts[0] || `Step ${collectedBoardSteps.length + 1}`;
        const boardContent = parts[1] || "";
        const speakText = parts.slice(2).join(" ").trim() || boardContent;
        const lowerTitle = boardTitle.toLowerCase();
        const boardType = lowerTitle.includes("answer")
          ? "answer"
          : lowerTitle.includes("formula")
          ? "formula"
          : lowerTitle.includes("given")
          ? "given"
          : "step";
        dispatchChunk(speakText, {
          step: collectedBoardSteps.length + 1,
          boardTitle,
          boardContent: boardContent || speakText,
          boardType,
        });
        continue;
      }

      // Backward-compatible NDJSON fallback
      const parsed = parseBoardStepLine(rawLine);
      if (parsed) {
        dispatchChunk(parsed.speak, parsed);
      }
    }
  };

  const fullRawReply = await streamGeminiVoice({
    prompt,
    systemInstruction: tutor.systemPrompt,
    temperature: useBoard ? 0.3 : 0.45,
    maxOutputTokens: useBoard ? 950 : 340,
    imageBase64: hasImage ? imageBase64 : null,
    imageMimeType,
    signal,
    onToken: (delta) => {
      if (signal?.aborted) return;
      if (useBoard) {
        lineBuffer += delta;
        extractBoardLines();
      } else {
        sentenceBuffer += delta;
        extractReadySentences();
      }
    },
  });

  // Flush trailing buffer
  if (!signal?.aborted) {
    if (useBoard) {
      if (lineBuffer.trim().length > 0) {
        lineBuffer += "\n";
        extractBoardLines();
        lineBuffer = "";
      }
      if (collectedBoardSteps.length === 0 && fullRawReply && fullRawReply.trim().length > 0) {
        // Guaranteed fallback: if model emitted plain prose instead of STEP lines,
        // split cleanly into step cards so the blackboard is NEVER blank.
        const cleanProse = fullRawReply
          .replace(/^STEP\s*:/gim, "")
          .replace(/\|\|/g, " — ")
          .trim();
        const proseParts = cleanProse
          .split(/(?<=[.!?।])\s+/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (proseParts.length <= 1) {
          dispatchChunk(cleanProse, {
            step: 1,
            boardTitle: "Explanation",
            boardContent: cleanProse,
            boardType: "step",
          });
        } else {
          // Group into 2-4 crisp step cards
          const stepSize = Math.max(1, Math.ceil(proseParts.length / 3));
          for (let i = 0; i < proseParts.length; i += stepSize) {
            const slice = proseParts.slice(i, i + stepSize).join(" ");
            const stepNum = Math.floor(i / stepSize) + 1;
            const isLast = i + stepSize >= proseParts.length;
            dispatchChunk(slice, {
              step: stepNum,
              boardTitle: isLast ? "Key Takeaway" : `Step ${stepNum}`,
              boardContent: slice,
              boardType: isLast ? "answer" : "step",
            });
          }
        }
      }
    } else if (sentenceBuffer.trim().length > 0) {
      dispatchChunk(sentenceBuffer.trim());
      sentenceBuffer = "";
    }
  }

  await Promise.allSettled(pendingTtsPromises);
  flushOrderedChunks();

  const finalReply =
    spokenParts.length > 0
      ? spokenParts.join(" ").trim()
      : formatDisplayMath((fullRawReply || "").trim());

  if (finalReply && !signal?.aborted) {
    session.messages.push({
      role: "assistant",
      content: finalReply,
      timestamp: new Date(),
    });

    harvestAiLog({
      userId: session.userId,
      studentId: session.studentId,
      taskType: hasImage ? "AI_VOICE_TUTOR_VISUAL" : "AI_VOICE_TUTOR_INTERACT",
      prompt,
      response: finalReply,
      metadata: {
        sessionId: session.id,
        isInterruption,
        hasImage,
        boardStepsCount: collectedBoardSteps.length,
        tutorId: tutor.id,
        subject: session.subject,
        speaker: usedSpeaker,
      },
    }).catch(() => {});
  }

  return {
    sessionId: session.id,
    reply: finalReply,
    totalChunks: nextChunkIndex,
    boardSteps: collectedBoardSteps,
    voiceProvider: anySarvamAudio ? "sarvam" : "native",
    speaker: usedSpeaker,
    isInterruption,
    tutorName: tutor.name,
  };
}

// 4. End Session & Generate Post-Session Learning Report (always records used seconds!)
export async function endTutorSession({
  sessionId,
  durationSeconds = 0,
  userId = null,
  studentId = null,
}) {
  const session = localSessions.get(sessionId);
  const safeDuration = Math.max(0, Math.round(Number(durationSeconds) || 0));
  const effectiveId = String(
    session?.studentId || session?.userId || studentId || userId || "guest"
  );

  // Always credit used seconds even if session map was cleared by server restart
  let updatedQuota = null;
  try {
    const quotaConfig = await getStudentActiveQuotaConfig(effectiveId, [
      session?.studentId,
      session?.userId,
      studentId,
      userId,
    ]);
    const tutorPeriod = quotaConfig.aiTutor.period || "daily";
    const isUnlimited = Number(quotaConfig.aiTutor.limit) < 0;
    const limitSeconds = isUnlimited ? 99999 * 60 : Number(quotaConfig.aiTutor.limit) * 60;
    const periodUsageKey = `${effectiveId}_${tutorPeriod}_${getPeriodKeySuffix(tutorPeriod)}`;

    const storedBefore = await getPeriodUsage(effectiveId, "ai_tutor_seconds", tutorPeriod);
    const current = localUsage.get(periodUsageKey) || { seconds: storedBefore, sessionCount: 0 };
    if (safeDuration > 0) {
      current.seconds = Math.max(current.seconds, storedBefore) + safeDuration;
      current.sessionCount += 1;
      localUsage.set(periodUsageKey, current);
      await incrementPeriodUsage(effectiveId, "ai_tutor_seconds", tutorPeriod, safeDuration);
    }

    const finalUsed = Math.max(current.seconds, storedBefore + safeDuration);
    const remainingSec = isUnlimited ? 99999 * 60 : Math.max(0, limitSeconds - finalUsed);
    updatedQuota = {
      secondsUsedToday: finalUsed,
      remainingSecondsToday: remainingSec,
      remainingMinutesToday: isUnlimited ? 9999 : (remainingSec <= 0 ? 0 : Math.ceil(remainingSec / 60)),
    };
  } catch (qErr) {
    console.warn("[AiTutorService] endTutorSession quota update error:", qErr.message);
  }

  if (!session) {
    return {
      success: true,
      durationSeconds: safeDuration,
      ...(updatedQuota || {}),
      summary: "Completed AI Voice revision session.",
      conceptsUnderstood: ["Active recall", "Conceptual foundations"],
      conceptsToRevise: ["Practice numerical problem sets"],
      recommendedFlashcards: [],
    };
  }

  session.status = "completed";
  session.endedAt = new Date();
  session.durationSeconds = safeDuration;

  const conversationText = session.messages
    .map((m) => `${m.role === "user" ? "Student" : "Tutor"}: ${m.content}`)
    .join("\n");

  const reportPrompt = `Based on this tutoring conversation:
${conversationText}

Generate a structured JSON learning report with:
{
  "summary": "1-2 sentence overall summary of the student's mastery in this session",
  "conceptsUnderstood": ["concept 1", "concept 2"],
  "conceptsToRevise": ["concept requiring more practice"],
  "recommendedFlashcards": [
    {"question": "High-yield question based on discussion", "answer": "Clear concise answer"}
  ]
}
Return ONLY valid JSON.`;

  let report = {
    summary: `Productive ${Math.round(durationSeconds / 60) || 1}-minute active revision on ${session.subject}.`,
    conceptsUnderstood: [`${session.subject} core principles`, "Problem solving logic"],
    conceptsToRevise: ["Deeper formula derivation practice"],
    recommendedFlashcards: [
      {
        question: `What is the key takeaway from ${session.subject} discussed in this session?`,
        answer: "Mastering fundamental definitions and applying active recall to problem solving.",
      },
    ],
  };

  // Only call LLM for custom report if student actually interacted; otherwise return instant summary
  const studentTurns = session.messages.filter((m) => m.role === "user").length;
  if (studentTurns > 0) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 7000);
      const rawReport = await streamGeminiVoice({
        prompt: reportPrompt,
        temperature: 0.25,
        maxOutputTokens: 350,
        signal: ac.signal,
      }).finally(() => clearTimeout(timer));
      const jsonMatch = (rawReport || "").match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed && typeof parsed === "object") {
          report = { ...report, ...parsed };
        }
      }
    } catch (_) {}
  }

  return {
    success: true,
    sessionId,
    subject: session.subject,
    chapter: session.chapter,
    durationSeconds: safeDuration,
    ...(updatedQuota || {}),
    report,
  };
}

// 5. Generate & Cache a Short Dummy Voice Preview Clip for Any Tutor
const voicePreviewCache = new Map();

const TUTOR_PREVIEW_LINES = {
  aarav: {
    hinglish: "Namaste! Main hoon Aarav Sir, aur aaj hum har concept ko bilkul aasaan aur mazedaar tarike se samjhenge.",
    hindi: "नमस्ते! मैं हूँ आरव सर, और आज हम हर कॉन्सेप्ट को बिल्कुल आसान तरीके से समझेंगे।",
    english: "Hello! I am Aarav Sir, and together we will break down every concept with simple real-life examples.",
  },
  anaya: {
    hinglish: "Hello! Main hoon Anaya Ma'am, aur main aapke science concepts ko bilkul crystal clear karne mein madad karungi.",
    hindi: "नमस्ते! मैं हूँ अनया मैम, और मैं आपके विज्ञान के कॉन्सेप्ट्स को एकदम स्पष्ट करने में मदद करूँगी।",
    english: "Hello! I am Anaya Ma'am, and I will help you understand biology and chemistry clearly step by step.",
  },
  professor: {
    hinglish: "Namaste! Main hoon Professor Ramanujan. Aaiye har formula aur logic ko bilkul gehrai se samajhte hain.",
    hindi: "नमस्ते! मैं हूँ प्रोफेसर रामानुजन। आइए हर सूत्र और सिद्धांत को गहराई से समझते हैं।",
    english: "Greetings! I am Professor Ramanujan. Let us explore the deep logic and first principles behind every concept.",
  },
  coach: {
    hinglish: "Hey champion! Main hoon Coach Vikram. Taiyaar ho jao high-yield exam tricks aur top rank ke liye!",
    hindi: "हे चैंपियन! मैं हूँ कोच विक्रम। तैयार हो जाओ एग्जाम ट्रिक्स और टॉप रैंक के लिए!",
    english: "Hey champion! I am Coach Vikram. Get ready for high-yield exam shortcuts and speed-accuracy drills!",
  },
  examiner: {
    hinglish: "Good day. Main hoon Dr. Shastry. Apne viva ke liye sharp aur precise answers dene ke liye taiyaar rahiye.",
    hindi: "शुभ दिन। मैं हूँ डॉ. शास्त्री। अपने मौखिक परीक्षण में सटीक और स्पष्ट उत्तर देने के लिए तैयार रहिए।",
    english: "Good day. I am Dr. Shastry. Be precise and thorough with your fundamentals during our viva session.",
  },
};

export async function getTutorVoicePreview({ tutorId = "aarav", language = "Hinglish" }) {
  const tutor = TUTOR_PROFILES.find((t) => t.id === tutorId) || TUTOR_PROFILES[0];
  const langKey = String(language || "hinglish").toLowerCase().trim();
  const normalizedLang = langKey.includes("hindi") ? "hindi" : (langKey.includes("eng") && !langKey.includes("hing") ? "english" : "hinglish");
  const cacheKey = `${tutor.id}_${normalizedLang}`;

  if (voicePreviewCache.has(cacheKey)) {
    return voicePreviewCache.get(cacheKey);
  }

  const lines = TUTOR_PREVIEW_LINES[tutor.id] || TUTOR_PREVIEW_LINES.aarav;
  const sampleText = lines[normalizedLang] || lines.hinglish;
  const speaker = tutor.voiceSpeaker || sarvamService.getSpeakerForTutor(tutor.id, tutor.gender);

  const ttsRes = await sarvamService.textToSpeech({
    text: sampleText,
    tutorId: tutor.id,
    gender: tutor.gender,
    speaker,
    language: normalizedLang === "english" ? "English" : (normalizedLang === "hindi" ? "Hindi" : "Hinglish"),
  });

  const payload = {
    success: true,
    tutorId: tutor.id,
    tutorName: tutor.name,
    sampleText,
    audioBase64: ttsRes?.success ? ttsRes.audioBase64 : null,
  };

  if (payload.audioBase64) {
    voicePreviewCache.set(cacheKey, payload);
  }

  return payload;
}

export default {
  getTutorConfig,
  startTutorSession,
  interactWithTutor,
  streamInteractWithTutor,
  endTutorSession,
  getTutorVoicePreview,
  TUTOR_PROFILES,
};
