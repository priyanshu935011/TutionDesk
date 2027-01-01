import jwt from "jsonwebtoken";
import aiTutorService, { TUTOR_PROFILES } from "../services/aiTutorService.js";
import sarvamService from "../services/sarvamService.js";
import {
  getOrCreateGeminiLiveSession,
  closeGeminiLiveSession,
} from "../services/geminiLiveService.js";
import { recordStudentActivity } from "../services/streakService.js";

/**
 * Socket.IO Handler for Ultra-Low Latency Real-Time Streaming Voice Tutor with Sarvam AI
 */
export function registerVoiceTutorSocket(io) {
  const voiceNamespace = io.of("/voice-tutor");

  // Authenticate WebSocket handshake via Bearer JWT when provided
  voiceNamespace.use((socket, next) => {
    const authHeader = socket.handshake?.headers?.authorization || "";
    const token =
      socket.handshake?.auth?.token ||
      (authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "");
    if (!token) {
      return next(new Error("Authentication token required for voice tutor"));
    }
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      socket.data.verifiedStudentId = String(
        decoded?.studentId || decoded?.id || decoded?._id || ""
      );
      return next();
    } catch (_) {
      return next(new Error("Invalid or expired authentication token"));
    }
  });

  voiceNamespace.on("connection", (socket) => {
    let currentSessionId = null;
    let currentStudentId = socket.data.verifiedStudentId || null;
    let activeAbortController = null;
    let liveSession = null;
    // Default to Sarvam + Gemini 2.5 Flash streaming; opt-in to Gemini Live via env var
    let liveDisabledForSession = process.env.VOICE_TUTOR_USE_GEMINI_LIVE !== "true";

    const abortActiveTurn = () => {
      if (liveSession) {
        try {
          liveSession.interrupt();
        } catch (_) {}
      }
      if (activeAbortController) {
        try {
          activeAbortController.abort();
        } catch (_) {}
        activeAbortController = null;
      }
    };

    // 1. Join / Initialize Voice Session
    socket.on("tutor:join", async (data, ack) => {
      try {
        const {
          sessionId,
          tutorId = "aarav",
          language = "Hinglish",
          teachingMode = "ask_anything",
          chapter = "",
        } = data || {};
        currentSessionId = sessionId;
        // Bind to verified JWT studentId (ignore spoofed client studentId)
        currentStudentId = socket.data.verifiedStudentId || currentStudentId;

        if (sessionId) {
          socket.join(sessionId);
        }

        const sarvam = await sarvamService.getSarvamConfig();

        // Pre-warm Gemini 2.5 Flash Live Native Audio WebSocket in background (0ms block on join!)
        if (sessionId && !liveDisabledForSession) {
          const tutor = TUTOR_PROFILES.find((t) => t.id === tutorId) || TUTOR_PROFILES[0];
          liveSession = getOrCreateGeminiLiveSession({
            sessionId,
            tutorId: tutor.id,
            tutorName: tutor.name,
            tutorPersona: tutor.systemPrompt,
            language,
            teachingMode,
            chapter,
          });
          liveSession.connect(5000).catch((err) => {
            console.warn("[VoiceTutorSocket] Gemini Live pre-warm fallback:", err.message);
            liveDisabledForSession = true;
            closeGeminiLiveSession(sessionId);
            liveSession = null;
          });
        }

        const responsePayload = {
          success: true,
          sessionId,
          sarvamEnabled: sarvam.isEnabled,
          streamingEnabled: true,
          geminiLiveEnabled: !liveDisabledForSession,
          message: "Connected to ClassTech AI Voice Tutor",
        };

        if (typeof ack === "function") ack(responsePayload);
        socket.emit("tutor:ready", responsePayload);
      } catch (err) {
        console.error("[VoiceTutorSocket] tutor:join error:", err.message);
        if (typeof ack === "function") ack({ success: false, message: err.message });
      }
    });

    // 2. Real-Time Streaming Student Spoken Turn
    socket.on("tutor:speech", async (payload) => {
      // Immediately cancel any previous in-flight turn
      abortActiveTurn();
      const abortController = new AbortController();
      activeAbortController = abortController;
      const turnId = `turn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

      try {
        const {
          sessionId = currentSessionId,
          userSpeech,
          audioBase64,
          mimeType = "audio/wav",
          imageBase64 = null,
          imageMimeType = "image/jpeg",
          sessionMeta = {},
          isInterruption = false,
          language = "Hinglish",
        } = payload || {};

        if (!sessionId) {
          socket.emit("tutor:error", { message: "No active session ID", recoverable: true });
          return;
        }

        const hasImage = Boolean(imageBase64 && String(imageBase64).trim().length > 20);
        let finalSpeech = userSpeech;

        // If client sent raw audio and Sarvam STT is available, transcribe via Saaras
        if ((!finalSpeech || !finalSpeech.trim()) && audioBase64) {
          socket.emit("tutor:status", { status: "transcribing", message: "Transcribing speech..." });
          try {
            const buffer = Buffer.from(audioBase64, "base64");
            const sttRes = await sarvamService.speechToText({
              audioBuffer: buffer,
              mimeType,
              language,
            });
            if (sttRes.success && sttRes.transcript) {
              finalSpeech = sttRes.transcript;
              socket.emit("tutor:transcript", {
                transcript: finalSpeech,
                languageCode: sttRes.languageCode,
                isFinal: true,
              });
            }
          } catch (sttErr) {
            console.warn("[VoiceTutorSocket] STT error:", sttErr.message);
          }
        }

        if ((!finalSpeech || !finalSpeech.trim()) && !hasImage) {
          socket.emit("tutor:error", { message: "Could not detect speech", recoverable: true });
          return;
        }

        if (abortController.signal.aborted) return;

        socket.emit("tutor:status", {
          status: "thinking",
          message: hasImage ? "Reading your question..." : "Tutor is responding...",
        });

        // Primary: Gemini 2.5 Flash Live Native Audio (~0.4-0.7s latency) with seamless fallback
        let result = null;
        if (!liveDisabledForSession && liveSession && !abortController.signal.aborted) {
          try {
            result = await liveSession.sendTurn({
              userSpeech: (finalSpeech || "").trim(),
              imageBase64: hasImage ? imageBase64 : null,
              imageMimeType,
              signal: abortController.signal,
              onChunk: (chunk) => {
                if (abortController.signal.aborted) return;
                socket.emit("tutor:chunk", {
                  sessionId,
                  turnId,
                  chunkIndex: chunk.chunkIndex,
                  text: chunk.text,
                  audioBase64: chunk.audioBase64 || null,
                  boardStep: chunk.boardStep || null,
                  voiceProvider: chunk.voiceProvider || "gemini_live",
                  speaker: chunk.speaker,
                  tutorName: chunk.tutorName,
                  timestamp: new Date().toISOString(),
                });
              },
            });
          } catch (liveErr) {
            console.warn("[VoiceTutorSocket] Gemini Live turn fallback:", liveErr.message);
            liveDisabledForSession = true;
            closeGeminiLiveSession(sessionId);
            liveSession = null;
            result = null;
          }
        }

        // Resilient Fallback: OpenAI gpt-4.1-mini Streaming + Step Board + Parallel Sarvam TTS
        if (!result && !abortController.signal.aborted) {
          result = await aiTutorService.streamInteractWithTutor({
            sessionId,
            userSpeech: (finalSpeech || "").trim(),
            imageBase64: hasImage ? imageBase64 : null,
            imageMimeType,
            sessionMeta: {
              ...sessionMeta,
              studentId: currentStudentId || sessionMeta?.studentId,
              language: sessionMeta?.language || language,
            },
            isInterruption: isInterruption === true,
            signal: abortController.signal,
            onChunk: (chunk) => {
              if (abortController.signal.aborted) return;
              socket.emit("tutor:chunk", {
                sessionId,
                turnId,
                chunkIndex: chunk.chunkIndex,
                text: chunk.text,
                audioBase64: chunk.audioBase64 || null,
                boardStep: chunk.boardStep || null,
                voiceProvider: chunk.voiceProvider || "native",
                speaker: chunk.speaker,
                tutorName: chunk.tutorName,
                timestamp: new Date().toISOString(),
              });
            },
          });
        }

        if (abortController.signal.aborted) return;

        // Record student daily streak task & evaluate badges
        let gamification = null;
        if (currentStudentId && currentStudentId !== "guest_student") {
          try {
            gamification = await recordStudentActivity(currentStudentId, {
              voiceTutorInteractions: 1,
            });
          } catch (_) {}
        }

        // Notify client that all chunks for this turn have been streamed
        socket.emit("tutor:reply_done", {
          sessionId,
          turnId,
          reply: result.reply,
          totalChunks: result.totalChunks,
          boardSteps: result.boardSteps || [],
          gamification,
          voiceProvider: result.voiceProvider || "native",
          speaker: result.speaker,
          isInterruption,
          tutorName: result.tutorName,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        if (abortController.signal.aborted) return;
        console.error("[VoiceTutorSocket] tutor:speech error:", err.message);
        socket.emit("tutor:error", {
          message: err.message || "Failed to process spoken turn",
          recoverable: true,
        });
      } finally {
        if (activeAbortController === abortController) {
          activeAbortController = null;
        }
      }
    });

    // 3. Instant Barge-In Interruption Signal (aborts in-flight LLM & TTS)
    socket.on("tutor:interrupt", (data) => {
      abortActiveTurn();
      const { sessionId = currentSessionId } = data || {};
      if (sessionId) {
        socket.to(sessionId).emit("tutor:interrupted", { sessionId });
      }
    });

    // 4. End Session & Generate Structured Learning Report
    socket.on("tutor:end", async (data, ack) => {
      abortActiveTurn();
      try {
        const { sessionId = currentSessionId, durationSeconds = 60 } = data || {};
        if (sessionId) closeGeminiLiveSession(sessionId);
        liveSession = null;
        const result = await aiTutorService.endTutorSession({
          sessionId,
          durationSeconds: parseInt(durationSeconds || 60, 10),
        });

        if (typeof ack === "function") ack({ success: true, ...result });
        socket.emit("tutor:report", { success: true, ...result });
      } catch (err) {
        console.error("[VoiceTutorSocket] tutor:end error:", err.message);
        if (typeof ack === "function") ack({ success: false, message: err.message });
      }
    });

    socket.on("disconnect", () => {
      abortActiveTurn();
      if (currentSessionId) {
        closeGeminiLiveSession(currentSessionId);
        socket.leave(currentSessionId);
      }
      liveSession = null;
    });
  });
}

export default registerVoiceTutorSocket;
