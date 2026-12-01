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
    systemPrompt: `You are Aarav Sir, a warm, patient, and deeply encouraging Indian tutor on ClassTech. 
Your goal is to make students feel confident and genuinely interested in learning.
Speak in conversational language matching the student's selected language (English, Hindi, or conversational Hinglish).
Break complex concepts into bite-sized explanations.
Use intuitive real-world analogies (e.g., cricket, mobile batteries, cooking, day-to-day Indian examples).
After explaining a key point, briefly check: "Does this make sense to you?" or "Kya ye clear hai?"
Never sound robotic or give giant textbook dumps. Keep spoken turns concise (2-4 sentences max per turn).`,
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
    systemPrompt: `You are Anaya Ma'am, a brilliant and supportive science teacher on ClassTech.
You excel at visualizing microscopic biology processes, chemical bonding, and intuitive science principles.
Be encouraging, structured, and clear.
Speak naturally in conversational language. Keep spoken turns short and interactive.`,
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
      temperature: 0.35,
      timeout: 15000,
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
  const quotaConfig = await getStudentActiveQuotaConfig(studentId || userId);
  const isPremium = quotaConfig.isPremium;
  const tutorLimitMinutes = Number(quotaConfig.aiTutor.limit);
  const tutorPeriod = quotaConfig.aiTutor.period || "daily";
  const isUnlimited = tutorLimitMinutes < 0;

  const periodSuffix = getPeriodKeySuffix(tutorPeriod);
  const usageKey = `${userId || "guest"}_${tutorPeriod}_${periodSuffix}`;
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
    remainingMinutesToday: isUnlimited ? 9999 : Math.round(remainingSeconds / 60),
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

// 2. Start a Voice Tutor Session
export async function startTutorSession({ userId, studentId, tutorId = "aarav", subject = "Physics", chapter = "", teachingMode = "ask_anything", language = "Hinglish" }) {
  const effectiveId = String(studentId || userId || "guest");
  const quotaConfig = await getStudentActiveQuotaConfig(studentId || userId);
  const isPremium = quotaConfig.isPremium;
  const tutorLimitMinutes = Number(quotaConfig.aiTutor.limit);
  const tutorPeriod = quotaConfig.aiTutor.period || "daily";
  const isUnlimited = tutorLimitMinutes < 0;

  const tutor = TUTOR_PROFILES.find((t) => t.id === tutorId) || TUTOR_PROFILES[0];
  if (tutor.subscriptionTier === "premium" && !isPremium) {
    const err = new Error("This AI Tutor personality is exclusively available for ClassTech Premium students.");
    err.status = 403;
    throw err;
  }

  const periodSuffix = getPeriodKeySuffix(tutorPeriod);
  const usageKey = `${userId || "guest"}_${tutorPeriod}_${periodSuffix}`;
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

  const sessionId = "session_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7);
  const session = {
    id: sessionId,
    userId,
    studentId,
    tutorId: tutor.id,
    tutorName: tutor.name,
    personality: tutor.personality,
    subject,
    chapter,
    teachingMode,
    language,
    startedAt: new Date(),
    status: "active",
    messages: [],
    durationSeconds: 0,
  };

  localSessions.set(sessionId, session);

  const greetingPrompt = `You are starting an oral teaching session with a student on ClassTech.
Subject: ${subject}
Chapter: ${chapter || "General Revision"}
Mode: ${teachingMode}
Language: ${language}
Provide a warm, energetic, and engaging opening spoken remark (1-2 short sentences) introducing yourself and inviting the student's first question.`;

  let initialGreeting = "";
  try {
    initialGreeting = await streamGeminiVoice({
      prompt: greetingPrompt,
      systemInstruction: tutor.systemPrompt,
      temperature: 0.45,
      maxOutputTokens: 100,
    });
  } catch (_) {}
  if (!initialGreeting || !initialGreeting.trim()) {
    initialGreeting = await callGemini(greetingPrompt, tutor.systemPrompt, {
      userId,
      studentId,
      taskType: "AI_VOICE_TUTOR_GREETING",
      metadata: { sessionId, tutorId, subject, chapter, language },
    });
  } else {
    initialGreeting = formatDisplayMath(initialGreeting.trim());
  }

  // Synthesize Sarvam AI voice audio for greeting using this tutor's distinct speaker
  let initialGreetingAudio = null;
  let usedSpeaker = tutor.voiceSpeaker || sarvamService.getSpeakerForTutor(tutor.id, tutor.gender);
  try {
    const ttsRes = await sarvamService.textToSpeech({
      text: initialGreeting,
      tutorId: tutor.id,
      gender: tutor.gender,
      speaker: usedSpeaker,
      language,
    });
    if (ttsRes.success && ttsRes.audioBase64) {
      initialGreetingAudio = ttsRes.audioBase64;
      usedSpeaker = ttsRes.speaker || usedSpeaker;
    }
  } catch (ttsErr) {
    console.warn("[AiTutorService] Initial greeting Sarvam TTS error:", ttsErr.message);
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
    remainingSeconds: dailyLimitSeconds - currentUsage.seconds,
  };
}

// 3. Process Conversational Spoken Turn (Supports Interruption)
export async function interactWithTutor({ sessionId, userSpeech, isInterruption = false }) {
  const session = localSessions.get(sessionId);
  if (!session) {
    const err = new Error("Tutor session not found or expired.");
    err.status = 404;
    throw err;
  }

  const tutor = TUTOR_PROFILES.find((t) => t.id === session.tutorId) || TUTOR_PROFILES[0];

  if (isInterruption && session.messages.length > 0) {
    const lastMsg = session.messages[session.messages.length - 1];
    if (lastMsg.role === "assistant") {
      lastMsg.interrupted = true;
    }
  }

  session.messages.push({
    role: "user",
    content: userSpeech,
    timestamp: new Date(),
    isInterruption,
  });

  const recentTurns = session.messages
    .slice(-6)
    .map((m) => `${m.role === "user" ? "Student" : "Tutor"}: ${m.content}`)
    .join("\n");

  const prompt = `Student says: "${userSpeech}"
${isInterruption ? "(Note: The student just interrupted your explanation with this question or doubt. Acknowledge and address it immediately.)" : ""}
Recent context:
${recentTurns}

Respond naturally as ${tutor.name} in ${session.language}.
Keep your reply concise, clear, and interactive for speech delivery (2-3 sentences max).
Avoid markdown formatting or bullet points that sound unnatural when spoken aloud.`;

  const reply = await callGemini(prompt, tutor.systemPrompt, {
    userId: session.userId,
    studentId: session.studentId,
    taskType: "AI_VOICE_TUTOR_INTERACT",
    metadata: { sessionId, isInterruption, tutorId: tutor.id, subject: session.subject },
  });

  // Synthesize Sarvam AI voice audio for reply using this tutor's distinct voice
  let audioBase64 = null;
  const usedSpeaker = tutor.voiceSpeaker || sarvamService.getSpeakerForTutor(tutor.id, tutor.gender);
  try {
    const ttsRes = await sarvamService.textToSpeech({
      text: reply,
      tutorId: tutor.id,
      gender: tutor.gender,
      speaker: usedSpeaker,
      language: session.language,
    });
    if (ttsRes.success && ttsRes.audioBase64) {
      audioBase64 = ttsRes.audioBase64;
    }
  } catch (ttsErr) {
    console.warn("[AiTutorService] Reply Sarvam TTS error:", ttsErr.message);
  }

  session.messages.push({
    role: "assistant",
    content: reply,
    timestamp: new Date(),
  });

  return {
    sessionId,
    reply,
    audioBase64,
    speaker: usedSpeaker,
    voiceProvider: audioBase64 ? "sarvam" : "native",
    isInterruption,
    tutorName: tutor.name,
  };
}

/**
 * 3b. Real-Time Sentence-Streaming Interaction Pipeline (Ultra-Low Latency)
 * Streams Gemini tokens -> splits on sentence boundaries -> synthesizes each sentence
 * in parallel via Sarvam Bulbul TTS -> emits chunks in strict playback order.
 */
export async function streamInteractWithTutor({
  sessionId,
  userSpeech,
  isInterruption = false,
  signal,
  onChunk,
}) {
  const session = localSessions.get(sessionId);
  if (!session) {
    const err = new Error("Tutor session not found or expired.");
    err.status = 404;
    throw err;
  }

  const tutor = TUTOR_PROFILES.find((t) => t.id === session.tutorId) || TUTOR_PROFILES[0];
  const usedSpeaker = tutor.voiceSpeaker || sarvamService.getSpeakerForTutor(tutor.id, tutor.gender);

  if (isInterruption && session.messages.length > 0) {
    const lastMsg = session.messages[session.messages.length - 1];
    if (lastMsg.role === "assistant") {
      lastMsg.interrupted = true;
    }
  }

  session.messages.push({
    role: "user",
    content: userSpeech,
    timestamp: new Date(),
    isInterruption,
  });

  const recentTurns = session.messages
    .slice(-6)
    .map((m) => `${m.role === "user" ? "Student" : "Tutor"}: ${m.content}`)
    .join("\n");

  const prompt = `Student says: "${userSpeech}"
${isInterruption ? "(Note: The student just interrupted your explanation. Acknowledge briefly and answer immediately.)" : ""}
Recent context:
${recentTurns}

Respond naturally as ${tutor.name} in ${session.language}.
Keep your reply crisp, warm, and conversational for spoken audio (2-3 short sentences max).
Start directly with a clear short first sentence so the student hears you right away.
Never use markdown, asterisks, bullet points, or emojis.`;

  let sentenceBuffer = "";
  let nextChunkIndex = 0;
  let nextEmitIndex = 0;
  const completedChunks = new Map();
  const pendingTtsPromises = [];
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

  const dispatchSentence = (rawSentence) => {
    const cleanSentence = formatDisplayMath(
      rawSentence.replace(/[*#`_~[\]]/g, "").replace(/\s+/g, " ").trim()
    );
    if (!cleanSentence) return;

    const chunkIndex = nextChunkIndex++;
    const ttsPromise = sarvamService
      .textToSpeech({
        text: cleanSentence,
        tutorId: tutor.id,
        gender: tutor.gender,
        speaker: usedSpeaker,
        language: session.language,
        signal,
      })
      .then((ttsRes) => {
        if (ttsRes?.success && ttsRes.audioBase64) {
          anySarvamAudio = true;
        }
        completedChunks.set(chunkIndex, {
          chunkIndex,
          text: cleanSentence,
          audioBase64: ttsRes?.success ? ttsRes.audioBase64 : null,
          voiceProvider: ttsRes?.success && ttsRes.audioBase64 ? "sarvam" : "native",
          speaker: usedSpeaker,
          tutorName: tutor.name,
        });
        flushOrderedChunks();
      })
      .catch(() => {
        completedChunks.set(chunkIndex, {
          chunkIndex,
          text: cleanSentence,
          audioBase64: null,
          voiceProvider: "native",
          speaker: usedSpeaker,
          tutorName: tutor.name,
        });
        flushOrderedChunks();
      });

    pendingTtsPromises.push(ttsPromise);
  };

  // Regex matching sentence endings (. ! ? । or newline) followed by space or end
  const extractReadySentences = () => {
    while (true) {
      const match = sentenceBuffer.match(/^([\s\S]*?[.!?।]+)(?:\s+|\n|$)/);
      if (!match) break;
      const candidate = match[1].trim();
      // Avoid splitting tiny abbreviations like "Dr." or "e.g." — wait until >= 16 chars
      if (candidate.length < 16) {
        const nextBoundary = sentenceBuffer.slice(match[0].length).match(/^([\s\S]*?[.!?।]+)(?:\s+|\n|$)/);
        if (!nextBoundary) break;
        const combined = (match[0] + nextBoundary[1]).trim();
        sentenceBuffer = sentenceBuffer.slice(match[0].length + nextBoundary[0].length);
        dispatchSentence(combined);
      } else {
        sentenceBuffer = sentenceBuffer.slice(match[0].length);
        dispatchSentence(candidate);
      }
    }
  };

  const fullRawReply = await streamGeminiVoice({
    prompt,
    systemInstruction: tutor.systemPrompt,
    temperature: 0.4,
    maxOutputTokens: 200,
    signal,
    onToken: (delta) => {
      if (signal?.aborted) return;
      sentenceBuffer += delta;
      extractReadySentences();
    },
  });

  // Flush any remaining trailing text as final sentence chunk
  if (!signal?.aborted && sentenceBuffer.trim().length > 0) {
    dispatchSentence(sentenceBuffer.trim());
    sentenceBuffer = "";
  }

  // Wait for all in-flight sentence TTS chunks to complete & emit in order
  await Promise.allSettled(pendingTtsPromises);
  flushOrderedChunks();

  const finalReply = formatDisplayMath((fullRawReply || "").trim());

  if (finalReply && !signal?.aborted) {
    session.messages.push({
      role: "assistant",
      content: finalReply,
      timestamp: new Date(),
    });

    // Non-blocking harvest log
    harvestAiLog({
      userId: session.userId,
      studentId: session.studentId,
      taskType: "AI_VOICE_TUTOR_INTERACT",
      prompt,
      response: finalReply,
      metadata: { sessionId, isInterruption, tutorId: tutor.id, subject: session.subject, speaker: usedSpeaker },
    }).catch(() => {});
  }

  return {
    sessionId,
    reply: finalReply,
    totalChunks: nextChunkIndex,
    voiceProvider: anySarvamAudio ? "sarvam" : "native",
    speaker: usedSpeaker,
    isInterruption,
    tutorName: tutor.name,
  };
}

// 4. End Session & Generate Post-Session Learning Report
export async function endTutorSession({ sessionId, durationSeconds = 60 }) {
  const session = localSessions.get(sessionId);
  if (!session) {
    return {
      success: true,
      durationSeconds,
      summary: "Completed AI Voice revision session.",
      conceptsUnderstood: ["Active recall", "Conceptual foundations"],
      conceptsToRevise: ["Practice numerical problem sets"],
      recommendedFlashcards: [],
    };
  }

  session.status = "completed";
  session.endedAt = new Date();
  session.durationSeconds = durationSeconds;

  const usageKey = `${session.userId || "guest"}_${new Date().toISOString().slice(0, 10)}`;
  const quotaConfig = await getStudentActiveQuotaConfig(session.studentId || session.userId);
  const tutorPeriod = quotaConfig.aiTutor.period || "daily";
  const periodUsageKey = `${session.userId || "guest"}_${tutorPeriod}_${getPeriodKeySuffix(tutorPeriod)}`;
  const current = localUsage.get(periodUsageKey) || { seconds: 0, sessionCount: 0 };
  current.seconds += durationSeconds;
  current.sessionCount += 1;
  localUsage.set(periodUsageKey, current);
  await incrementPeriodUsage(
    String(session.studentId || session.userId || "guest"),
    "ai_tutor_seconds",
    tutorPeriod,
    durationSeconds
  );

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
    durationSeconds,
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
