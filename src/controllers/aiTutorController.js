import aiTutorService from "../services/aiTutorService.js";
import { recordStudentActivity } from "../services/streakService.js";

export async function getConfig(req, res) {
  try {
    const userId = req.user?._id || req.user?.id || req.query.userId || req.headers["x-user-id"];
    const studentId = req.query.studentId || req.user?.studentId || req.student?._id || req.student?.id;
    const config = await aiTutorService.getTutorConfig(userId, studentId);
    return res.json({ success: true, ...config });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

export async function startSession(req, res) {
  try {
    const userId = req.user?._id || req.user?.id || req.body.userId || req.headers["x-user-id"] || "guest_student";
    const studentId = req.body.studentId || req.user?.studentId || req.student?._id || req.student?.id;
    const {
      tutorId,
      subject,
      chapter,
      teachingMode,
      language,
      resumeMessages,
      previousDurationSeconds,
    } = req.body;

    const session = await aiTutorService.startTutorSession({
      userId,
      studentId,
      tutorId,
      subject: subject || "Auto-detect",
      chapter,
      teachingMode,
      language,
      resumeMessages,
      previousDurationSeconds,
    });

    // Credit student streak & badges for voice tutor activity
    let gamification = null;
    const activeStudentId = studentId || userId;
    if (activeStudentId && activeStudentId !== "guest_student") {
      try {
        gamification = await recordStudentActivity(req, { voiceTutorInteractions: 1 });
      } catch (_) {}
    }

    return res.json({ success: true, session, gamification });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      message: error.message,
      quotaExhausted: error.quotaExhausted || false,
    });
  }
}

export async function interact(req, res) {
  try {
    const { sessionId } = req.params;
    const {
      userSpeech,
      isInterruption,
      imageBase64,
      imageMimeType,
      sessionMeta,
    } = req.body;

    const hasImage = Boolean(imageBase64 && String(imageBase64).trim().length > 20);
    if ((!userSpeech || !userSpeech.trim()) && !hasImage) {
      return res.status(400).json({ success: false, message: "userSpeech or imageBase64 is required" });
    }

    const response = await aiTutorService.interactWithTutor({
      sessionId,
      userSpeech: (userSpeech || "").trim(),
      isInterruption: isInterruption === true,
      imageBase64: hasImage ? imageBase64 : null,
      imageMimeType: imageMimeType || "image/jpeg",
      sessionMeta: sessionMeta || {},
    });

    // Credit student streak & badges for voice tutor interaction
    let gamification = null;
    const activeStudentId = req.user?.studentId || req.user?.id || req.body?.studentId || req.body?.userId;
    if (activeStudentId && activeStudentId !== "guest_student") {
      try {
        gamification = await recordStudentActivity(req, { voiceTutorInteractions: 1 });
      } catch (_) {}
    }

    return res.json({ success: true, ...response, gamification });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

export async function endSession(req, res) {
  try {
    const { sessionId } = req.params;
    const { durationSeconds } = req.body;
    const userId = req.user?._id || req.user?.id || req.body.userId || req.headers["x-user-id"];
    const studentId = req.body.studentId || req.user?.studentId || req.student?._id || req.student?.id;

    const result = await aiTutorService.endTutorSession({
      sessionId,
      durationSeconds: parseInt(durationSeconds || 0, 10),
      userId,
      studentId,
    });

    return res.json({ success: true, ...result });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

export async function voicePreview(req, res) {
  try {
    const tutorId = req.body?.tutorId || req.query?.tutorId || "aarav";
    const language = req.body?.language || req.query?.language || "Hinglish";
    const result = await aiTutorService.getTutorVoicePreview({ tutorId, language });
    return res.json(result);
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
}

export default {
  getConfig,
  startSession,
  interact,
  endSession,
  voicePreview,
};
