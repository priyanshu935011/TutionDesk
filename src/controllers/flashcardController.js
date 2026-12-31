import crypto from "crypto";
import {
  getDashboardOverview,
  generateFlashcardsFromAi,
  getStudySessionCards,
  recordCardReview,
  toggleCardBookmark,
  incrementStudentFlashcardUsage,
  getStudentFlashcardQuota,
} from "../services/flashcardService.js";
import { recordStudentActivity } from "../services/streakService.js";
import { supabase } from "../utils/supabase.js";
import { getOrSetSWR, deleteCache } from "../utils/cache.js";

// Helper to extract all candidate student/user IDs safely (handles student.id vs user.id)
function getCandidateUserIdsFromReq(req) {
  const raw = [
    req.student?._id,
    req.student?.id,
    req.studentId,
    req.user?.studentId,
    req.headers["x-student-id"],
    req.user?._id,
    req.user?.id,
    req.headers["x-user-id"],
    req.query?.studentId,
    req.body?.studentId,
  ];
  const unique = [];
  for (const v of raw) {
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (!s || s === "null" || s === "undefined") continue;
    if (!unique.includes(s)) unique.push(s);
  }
  return unique.length > 0 ? unique : ["guest_student"];
}

// Helper to extract primary student/user id safely
function getUserIdFromReq(req) {
  return getCandidateUserIdsFromReq(req)[0];
}

function getInstituteIdFromReq(req) {
  return req.user?.institute || req.user?.instituteId || null;
}

/**
 * GET /api/flashcards/dashboard
 */
export const getDashboard = async (req, res) => {
  try {
    const candidateIds = getCandidateUserIdsFromReq(req);
    const userId = candidateIds[0];
    const instituteId = getInstituteIdFromReq(req);
    const forceRefresh = req.query?.refresh === "true" || req.query?.nocache === "true";
    const cacheKey = `student:flashcards:dashboard:${userId}`;

    const data = forceRefresh
      ? await (async () => {
          await deleteCache(cacheKey);
          return getOrSetSWR(cacheKey, () => getDashboardOverview(userId, instituteId, candidateIds), {
            ttlSeconds: 45,
            staleSeconds: 300,
          });
        })()
      : await getOrSetSWR(cacheKey, () => getDashboardOverview(userId, instituteId, candidateIds), {
          ttlSeconds: 45,
          staleSeconds: 300,
        });

    return res.json({
      success: true,
      data,
    });
  } catch (error) {
    console.error("[Flashcards] getDashboard error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to load flashcard dashboard",
    });
  }
};

/**
 * POST /api/flashcards/generate
 */
export const generateDeck = async (req, res) => {
  try {
    const userId = getUserIdFromReq(req);
    const instituteId = getInstituteIdFromReq(req);

    const {
      prompt,
      text,
      pdfBase64,
      imageBase64,
      fileMimeType,
      deckTitle,
      subject,
      chapter,
      topic,
      sourceType,
      cardCount,
      difficulty,
      cardTypes,
      customInstructions,
    } = req.body;

    if (!text && !pdfBase64 && !imageBase64 && !prompt) {
      return res.status(400).json({
        success: false,
        message: "Please provide either document content, uploaded file, or a topic prompt.",
      });
    }

    const result = await generateFlashcardsFromAi({
      prompt,
      text,
      pdfBase64,
      imageBase64,
      fileMimeType,
      deckTitle,
      subject,
      chapter,
      topic,
      sourceType,
      cardCount,
      difficulty,
      cardTypes,
      customInstructions,
      userId,
      instituteId,
    });

    try {
      await deleteCache(`student:flashcards:dashboard:${userId}`);
    } catch (_) {}

    return res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error("[Flashcards] generateDeck error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to generate AI flashcards",
    });
  }
};

/**
 * GET /api/flashcards/decks/:deckId/study
 */
export const getStudySession = async (req, res) => {
  try {
    const candidateIds = getCandidateUserIdsFromReq(req);
    const userId = candidateIds[0];
    const { deckId } = req.params;
    const { filter = "all" } = req.query;

    const data = await getStudySessionCards(deckId, userId, filter, candidateIds);
    return res.json({
      success: true,
      data,
    });
  } catch (error) {
    if (error?.passLocked) {
      return res.status(403).json({
        success: false,
        passLocked: true,
        message: error.message || "Your ClassTech Pass has expired. Renew your pass to unlock this deck.",
      });
    }
    console.error("[Flashcards] getStudySession error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to load study session",
    });
  }
};

/**
 * POST /api/flashcards/reviews
 */
export const submitCardReview = async (req, res) => {
  try {
    const userId = getUserIdFromReq(req);
    const { flashcardId, deckId, rating, timeTakenSeconds, sessionId } = req.body;

    if (!flashcardId || !rating) {
      return res.status(400).json({
        success: false,
        message: "flashcardId and rating (1-4) are required.",
      });
    }

    const result = await recordCardReview({
      userId,
      flashcardId,
      deckId,
      rating: Number(rating),
      timeTakenSeconds: Number(timeTakenSeconds) || 0,
      sessionId,
    });

    // Automatically credit student daily streak, revision cards & badges
    let gamification = null;
    try {
      gamification = await recordStudentActivity(req, {
        revisionCardsReviewed: 1,
        questionsSolved: 1,
      });
    } catch (e) {
      console.warn("[Flashcards] recordStudentActivity notice:", e.message);
    }

    try {
      await deleteCache(`student:flashcards:dashboard:${userId}`);
    } catch (_) {}

    return res.json({
      success: true,
      data: result,
      gamification,
    });
  } catch (error) {
    console.error("[Flashcards] submitCardReview error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to record recall rating",
    });
  }
};

/**
 * POST /api/flashcards/bookmarks/toggle
 */
export const toggleBookmark = async (req, res) => {
  try {
    const userId = getUserIdFromReq(req);
    const { flashcardId, deckId } = req.body;

    if (!flashcardId) {
      return res.status(400).json({
        success: false,
        message: "flashcardId is required.",
      });
    }

    const result = await toggleCardBookmark(userId, flashcardId, deckId);
    try {
      await deleteCache(`student:flashcards:dashboard:${userId}`);
    } catch (_) {}
    return res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error("[Flashcards] toggleBookmark error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to toggle bookmark",
    });
  }
};

/**
 * POST /api/flashcards/decks (Manual Creation)
 */
export const createDeckManual = async (req, res) => {
  try {
    const userId = getUserIdFromReq(req);
    const instituteId = getInstituteIdFromReq(req);
    const { title, subject, chapter, description, cards = [] } = req.body;

    if (!title || !subject) {
      return res.status(400).json({ success: false, message: "Title and subject are required." });
    }

    const nowIso = new Date().toISOString();
    const embeddedCards = cards.map((c, i) => ({
      id: crypto.randomUUID(),
      question: String(c.question || "").trim(),
      answer: String(c.answer || "").trim(),
      explanation: String(c.explanation || "").trim(),
      card_type: c.card_type || "qa",
      difficulty: c.difficulty || "medium",
      topic: String(c.topic || chapter || "").trim(),
      source_page: null,
      source_excerpt: "",
      position: i + 1,
    }));

    const deckPayload = {
      user_id: userId,
      institute_id: instituteId ? String(instituteId) : null,
      title: title.trim(),
      subject: subject.trim(),
      chapter: (chapter || "").trim(),
      description: (description || "").trim(),
      source_type: "manual",
      total_cards: embeddedCards.length,
      mastered_cards: 0,
      due_cards: embeddedCards.length,
      cards: embeddedCards,
      card_progress: {},
      source_deck_id: null,
      created_at: nowIso,
      updated_at: nowIso,
    };

    let savedDeck = null;
    let savedCards = [];

    try {
      const { data, error } = await supabase
        .from("flashcard_decks")
        .insert(deckPayload)
        .select("id, user_id, institute_id, title, subject, chapter, description, source_type, total_cards, mastered_cards, due_cards, created_at, updated_at")
        .single();
      if (error) throw error;
      savedDeck = data;
      savedCards = embeddedCards.map((c) => ({
        ...c,
        deck_id: savedDeck.id,
        created_at: nowIso,
      }));
    } catch (err) {
      savedDeck = { id: "deck_" + Date.now(), ...deckPayload };
      savedCards = embeddedCards;
    }

    if (cards.length > 0) {
      await incrementStudentFlashcardUsage(userId, cards.length);
    }
    const updatedQuota = await getStudentFlashcardQuota(userId);

    try {
      await deleteCache(`student:flashcards:dashboard:${userId}`);
    } catch (_) {}

    return res.json({
      success: true,
      data: {
        deck: savedDeck,
        cards: savedCards,
        quota: updatedQuota,
      },
    });
  } catch (error) {
    console.error("[Flashcards] createDeckManual error:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to create deck" });
  }
};

/**
 * DELETE /api/flashcards/decks/:deckId
 */
export const deleteDeck = async (req, res) => {
  try {
    const userId = getUserIdFromReq(req);
    const { deckId } = req.params;

    try {
      await supabase.from("flashcard_decks").delete().eq("id", deckId).eq("user_id", userId);
      await deleteCache(`student:flashcards:dashboard:${userId}`);
    } catch (_) {}

    return res.json({ success: true, message: "Deck deleted successfully" });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
