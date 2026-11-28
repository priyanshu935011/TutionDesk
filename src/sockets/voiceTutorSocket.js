import aiTutorService from "../services/aiTutorService.js";
import sarvamService from "../services/sarvamService.js";
import { recordStudentActivity } from "../services/streakService.js";

/**
 * Socket.IO Handler for Ultra-Low Latency Voice Tutor with Sarvam AI
 */
export function registerVoiceTutorSocket(io) {
  const voiceNamespace = io.of("/voice-tutor");

  voiceNamespace.on("connection", (socket) => {
    let currentSessionId = null;
    let currentStudentId = null;

    // 1. Join / Initialize Voice Session
    socket.on("tutor:join", async (data, ack) => {
      try {
        const { sessionId, studentId, tutorId, subject, chapter, teachingMode, language } = data || {};
        currentSessionId = sessionId;
        currentStudentId = studentId;

        socket.join(sessionId);

        const sarvam = await sarvamService.getSarvamConfig();

        const responsePayload = {
          success: true,
          sessionId,
          sarvamEnabled: sarvam.isEnabled,
          message: sarvam.isEnabled
            ? "Connected to ClassTech Voice Tutor via Sarvam AI Ultra-Low Latency Engine"
            : "Connected to ClassTech Voice Tutor (Standard Engine)",
        };

        if (typeof ack === "function") ack(responsePayload);
        socket.emit("tutor:ready", responsePayload);
      } catch (err) {
        console.error("[VoiceTutorSocket] tutor:join error:", err.message);
        if (typeof ack === "function") ack({ success: false, message: err.message });
      }
    });

    // 2. Real-time Student Spoken Turn / Audio Input
    socket.on("tutor:speech", async (payload) => {
      try {
        const {
          sessionId = currentSessionId,
          userSpeech,
          audioBase64,
          mimeType = "audio/wav",
          isInterruption = false,
          language = "Hinglish",
        } = payload || {};

        if (!sessionId) {
          socket.emit("tutor:error", { message: "No active session ID" });
          return;
        }

        let finalSpeech = userSpeech;

        // If client sent raw audio and Sarvam STT is available, transcribe via Saarika
        if ((!finalSpeech || !finalSpeech.trim()) && audioBase64) {
          socket.emit("tutor:status", { status: "transcribing", message: "Transcribing speech with Sarvam AI..." });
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

        if (!finalSpeech || !finalSpeech.trim()) {
          socket.emit("tutor:error", { message: "Could not detect speech" });
          return;
        }

        socket.emit("tutor:status", { status: "thinking", message: "Tutor is reasoning..." });

        // Process interaction through AI Tutor service (Gemini + Sarvam Bulbul TTS)
        const response = await aiTutorService.interactWithTutor({
          sessionId,
          userSpeech: finalSpeech.trim(),
          isInterruption: isInterruption === true,
        });

        // Record student daily streak task
        if (currentStudentId && currentStudentId !== "guest_student") {
          recordStudentActivity(currentStudentId, { voiceTutorInteractions: 1 }).catch(() => {});
        }

        // Emit ultra-low latency response with audio base64
        socket.emit("tutor:reply", {
          sessionId,
          reply: response.reply,
          audioBase64: response.audioBase64 || null,
          voiceProvider: response.voiceProvider || "native",
          isInterruption,
          tutorName: response.tutorName,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        console.error("[VoiceTutorSocket] tutor:speech error:", err.message);
        socket.emit("tutor:error", { message: err.message || "Failed to process spoken turn" });
      }
    });

    // 3. User Interruption Signal (Barge-in)
    socket.on("tutor:interrupt", (data) => {
      const { sessionId = currentSessionId } = data || {};
      if (sessionId) {
        socket.to(sessionId).emit("tutor:interrupted", { sessionId });
      }
    });

    // 4. End Session & Generate Structured Learning Report
    socket.on("tutor:end", async (data, ack) => {
      try {
        const { sessionId = currentSessionId, durationSeconds = 60 } = data || {};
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
      if (currentSessionId) {
        socket.leave(currentSessionId);
      }
    });
  });
}

export default registerVoiceTutorSocket;
