import crypto from "crypto";
import { supabase } from "../utils/supabase.js";
import { callGeminiRaw, extractJsonFromText } from "./aiService.js";
import { autoIngestFromFlashcard } from "./mistakeBookService.js";
import { getStudentActiveQuotaConfig, getPeriodUsage, incrementPeriodUsage } from "./studentEntitlementService.js";
import { getStudentPassAccessState } from "./passAccessService.js";
import fs from "fs";
import path from "path";

const FALLBACK_DIR = process.env.FALLBACK_DIR || path.join(process.cwd(), "scratch", "data");
const FLASHCARD_FALLBACK_FILE = path.join(FALLBACK_DIR, "flashcards_fallback.json");

// Helper to ensure fallback JSON store exists
function getFallbackStore() {
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    if (fs.existsSync(FLASHCARD_FALLBACK_FILE)) {
      return JSON.parse(fs.readFileSync(FLASHCARD_FALLBACK_FILE, "utf-8"));
    }
  } catch (_) {}
  return { decks: {}, cards: {}, progress: {}, reviews: {}, sessions: {} };
}

function saveFallbackStore(store) {
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    fs.writeFileSync(FLASHCARD_FALLBACK_FILE, JSON.stringify(store, null, 2), "utf-8");
  } catch (err) {
    console.error("[Flashcards] Fallback store write error:", err);
  }
}

/**
 * SuperMemo SM-2 Algorithm Calculation
 * @param {number} rating - 1: Again, 2: Hard, 3: Good, 4: Easy
 * @param {number} prevReps - Previous consecutive repetitions
 * @param {number} prevInterval - Previous review interval in days
 * @param {number} prevEF - Previous ease factor (default 2.5)
 */
export function calculateSM2(rating, prevReps = 0, prevInterval = 0, prevEF = 2.5) {
  let reps = Number(prevReps) || 0;
  let interval = Number(prevInterval) || 0;
  let ef = Number(prevEF) || 2.5;
  let state = "learning";

  // Map 1..4 rating to SM-2 quality q (1->1, 2->3, 3->4, 4->5)
  const q = rating === 1 ? 1 : rating === 2 ? 3 : rating === 3 ? 4 : 5;

  // New Ease Factor formula
  ef = ef + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02));
  if (ef < 1.3) ef = 1.3;
  if (ef > 3.0) ef = 3.0;
  ef = Math.round(ef * 1000) / 1000;

  if (rating === 1) {
    // Again: Failure, reset repetitions, review today / next day
    reps = 0;
    interval = 1; // 1 day
    state = "relearning";
  } else if (rating === 2) {
    // Hard: Slightly lower interval growth
    reps += 1;
    interval = Math.max(1, Math.round(interval * 1.2));
    state = reps >= 3 ? "reviewing" : "learning";
  } else if (rating === 3) {
    // Good: Standard SM-2 interval progression
    if (reps === 0) {
      interval = 1;
    } else if (reps === 1) {
      interval = 6;
    } else {
      interval = Math.round(interval * ef);
    }
    reps += 1;
    state = reps >= 4 ? "mastered" : reps >= 2 ? "reviewing" : "learning";
  } else if (rating === 4) {
    // Easy: Accelerated mastery
    if (reps === 0) {
      interval = 4;
    } else if (reps === 1) {
      interval = 14;
    } else {
      interval = Math.round(interval * ef * 1.3);
    }
    reps += 1;
    state = "mastered";
  }

  const nextReviewAt = new Date(Date.now() + interval * 86400 * 1000);

  return {
    repetitions: reps,
    intervalDays: interval,
    easeFactor: ef,
    state,
    nextReviewAt,
  };
}

/**
 * Safely find a student record from Supabase across UUID id, phone, enrollment number, or email
 */
export async function findStudentRow(identifier) {
  if (!identifier || identifier === "guest_student") return null;
  const strId = String(identifier).trim();
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(strId);

  // 1. Try by UUID primary key
  if (isUuid) {
    try {
      const { data, error } = await supabase
        .from("students")
        .select("*")
        .eq("id", strId)
        .limit(1)
        .maybeSingle();
      if (data && !error) return data;
    } catch (_) {}
  }

  // 2. Try by phone or enrollment_number or email
  try {
    const { data, error } = await supabase
      .from("students")
      .select("*")
      .or(`enrollment_number.eq.${strId},phone.eq.${strId},email.eq.${strId}`)
      .limit(1);
    if (data && data.length > 0 && !error) return data[0];
  } catch (_) {}

  // 3. Try checking user_id if column exists
  try {
    const { data, error } = await supabase
      .from("students")
      .select("*")
      .eq("user_id", strId)
      .limit(1)
      .maybeSingle();
    if (data && !error) return data;
  } catch (_) {}

  return null;
}

/**
 * Fetch Flashcards Quota for a student
 */
export async function getStudentFlashcardQuota(userId) {
  const quotaConfig = await getStudentActiveQuotaConfig(userId);
  const configLimit = Number(quotaConfig.aiFlashcards.limit);
  const period = quotaConfig.aiFlashcards.period || "monthly";
  const isUnlimited = configLimit < 0;
  let limit = isUnlimited ? 99999 : configLimit;
  let created = 0;
  let planTier = quotaConfig.planTier || "free";

  if (!userId || userId === "guest_student") {
    const store = getFallbackStore();
    const guestQuota = (store.quotas && store.quotas["guest_student"]) || { limit, created: 0, planTier: "free" };
    return {
      limit,
      created: guestQuota.created,
      remaining: isUnlimited ? 99999 : Math.max(0, limit - guestQuota.created),
      planTier: guestQuota.planTier,
      period,
      isUnlimited,
    };
  }

  // Check period-scoped usage first
  const periodUsed = await getPeriodUsage(String(userId), "ai_flashcards_created", period);
  created = periodUsed;

  // Also check Supabase student row for plan_tier & legacy created count
  try {
    const studentRow = await findStudentRow(userId);
    if (studentRow) {
      if (studentRow.plan_tier) planTier = studentRow.plan_tier;
      if (periodUsed === 0 && studentRow.flashcards_created != null && period === "monthly") {
        created = Number(studentRow.flashcards_created || 0);
      }
    }
  } catch (err) {
    console.warn("[Flashcards] getStudentFlashcardQuota Supabase query error:", err.message);
  }

  return {
    limit,
    created,
    remaining: isUnlimited ? 99999 : Math.max(0, limit - created),
    planTier,
    period,
    isUnlimited,
  };
}

/**
 * Increment student flashcard usage count
 */
export async function incrementStudentFlashcardUsage(userId, count) {
  if (!count || count <= 0 || !userId) return;

  const numCount = Number(count) || 1;

  // 0. Record period-scoped usage (daily / monthly / yearly)
  try {
    const quotaConfig = await getStudentActiveQuotaConfig(userId);
    const period = quotaConfig.aiFlashcards.period || "monthly";
    await incrementPeriodUsage(String(userId), "ai_flashcards_created", period, numCount);
  } catch (_) {}

  // 1. Supabase direct student row update
  try {
    const studentRow = await findStudentRow(userId);
    if (studentRow && studentRow.id) {
      const cur = Number(studentRow.flashcards_created || 0);
      const newCreated = cur + numCount;
      const { error: upErr } = await supabase
        .from("students")
        .update({ flashcards_created: newCreated })
        .eq("id", studentRow.id);

      if (!upErr) {
        console.log(`[Flashcards] Updated student ${studentRow.id} flashcards_created from ${cur} to ${newCreated}`);
      }
    }

    // Try stored procedure if available
    await supabase.rpc("increment_student_flashcard_usage", {
      p_student_id: String(studentRow ? studentRow.id : userId),
      p_count: numCount,
    });
  } catch (err) {
    console.warn("[Flashcards] Supabase usage increment error:", err.message);
  }

  // 2. Always persist into fallback store quotas
  try {
    const store = getFallbackStore();
    store.quotas = store.quotas || {};
    const key = String(userId);
    const existing = store.quotas[key] || { limit: 25, created: 0, planTier: "free" };
    existing.created = (Number(existing.created) || 0) + numCount;
    store.quotas[key] = existing;
    saveFallbackStore(store);
  } catch (err) {
    console.warn("[Flashcards] Fallback store usage increment error:", err.message);
  }

  // 3. Mongoose update
  try {
    const mongoose = (await import("mongoose")).default;
    const Student = (await import("../models/Student.js")).default;
    let query = { $or: [{ phone: userId }, { email: userId }] };
    if (mongoose.Types.ObjectId.isValid(userId)) {
      query.$or.unshift({ _id: userId });
    }
    await Student.findOneAndUpdate(
      query,
      {
        $inc: {
          flashcards_created: numCount,
          flashcardsCreated: numCount,
        },
      }
    ).catch(() => null);
  } catch (_) {}
}

/**
 * Generate Flashcards using Gemini AI
 */
export async function generateFlashcardsFromAi({
  prompt,
  text,
  pdfBase64,
  imageBase64,
  fileMimeType = "application/pdf",
  deckTitle = "",
  subject = "",
  chapter = "",
  topic = "",
  sourceType = "ai_generated",
  cardCount = 20,
  difficulty = "mixed",
  cardTypes = ["qa"],
  customInstructions = "",
  userId,
  instituteId,
}) {
  const count = Math.min(50, Math.max(5, Number(cardCount) || 20));

  // Quota validation
  const quota = await getStudentFlashcardQuota(userId);
  if (quota.remaining <= 0) {
    throw new Error(
      `You have reached your AI Flashcards limit (${quota.created}/${quota.limit} created). Upgrade to ClassTech Premium to generate more revision cards.`
    );
  }
  if (count > quota.remaining) {
    throw new Error(
      `You requested ${count} flashcards, but only ${quota.remaining} card(s) remain in your quota (${quota.created}/${quota.limit} used). Please adjust the card count or upgrade to ClassTech Premium.`
    );
  }

  let systemInstruction = `You are a world-class cognitive learning specialist and master teacher creating active-recall flashcards for student revision using spaced repetition.
Your goal is to extract high-yield, conceptually sound flashcards that maximize retention, active recall, and deep conceptual understanding.`;

  const hasCustomTitle = Boolean(deckTitle && String(deckTitle).trim());
  const hasCustomSubject = Boolean(subject && String(subject).trim());
  const hasCustomChapter = Boolean(chapter && String(chapter).trim());

  let userPrompt = `Generate exactly ${count} active recall flashcards from the provided study material.
${hasCustomSubject ? `Subject: ${subject}` : "Subject: Automatically detect the most accurate academic subject (e.g. Physics, Chemistry, Biology, Mathematics, Computer Science, History, Economics, English, General Science) from the content."}
${hasCustomChapter ? `Chapter: ${chapter}` : "Chapter: Automatically detect a concise chapter or unit name from the content."}
${topic ? `Topic: ${topic}` : ""}
Difficulty preference: ${difficulty}
Target card types: ${Array.isArray(cardTypes) ? cardTypes.join(", ") : cardTypes}
${customInstructions ? `Specific instructions: ${customInstructions}` : ""}

Content / Context:
${text ? text.slice(0, 30000) : "Extract the most important concepts, formulas, definitions, and active recall questions from the attached document."}

RULES FOR FLASHCARDS:
1. Every question must be crisp, specific, and unambiguous. Avoid vague questions like "Tell me about X". Instead: "What is the primary function of X in Y?" or "How does X differ from Y?".
2. Every answer must be clear, precise, and immediately testable.
3. Every card must include an insightful "explanation" giving the mechanism, context, or formula derivation.
4. Clean mathematical & scientific symbols into readable Unicode (e.g. ², ³, √, ∫, ±, π, θ, λ, →, ⇌, ×, ÷). Do NOT use raw LaTeX dollar signs.
5. Provide a relevant subtopic tag for each card.
6. Provide a card_type for each card: "conceptual", "definition", "factual", "formula", "true_false", "fill_blank", or "qa".
7. Provide difficulty: "easy", "medium", or "hard".
8. ${hasCustomTitle ? `Use "${deckTitle}" as the deckTitle.` : "Generate a crisp, engaging 2-5 word deckTitle that clearly summarizes the material (e.g. 'Photosynthesis & Light Reactions' or 'Laws of Motion Mastery')."}

Respond strictly with valid JSON in this exact structure:
{
  "deckTitle": "${hasCustomTitle ? deckTitle : "Auto-detected concise 2-5 word deck title"}",
  "subject": "${hasCustomSubject ? subject : "Auto-detected academic subject"}",
  "chapter": "${hasCustomChapter ? chapter : "Auto-detected chapter or unit name"}",
  "cards": [
    {
      "question": "Clear question testing recall",
      "answer": "Concise, complete, accurate answer",
      "explanation": "Detailed conceptual explanation or step-by-step breakdown",
      "card_type": "conceptual",
      "difficulty": "medium",
      "topic": "${topic || (hasCustomSubject ? subject : "Auto-detected topic")}",
      "source_page": 1,
      "source_excerpt": "Key context citation"
    }
  ]
}`;

  const geminiPayload = {
    prompt: userPrompt,
    systemInstruction,
    temperature: 0.25,
    tool: "flashcards",
  };

  const fileData = pdfBase64 || imageBase64;
  if (fileData) {
    geminiPayload.imageBase64 = fileData;
    geminiPayload.imageMimeType = fileMimeType;
  }

  const rawAiResponse = await callGeminiRaw(geminiPayload);
  const parsed = extractJsonFromText(rawAiResponse);

  if (!parsed || !Array.isArray(parsed.cards) || parsed.cards.length === 0) {
    throw new Error("AI could not generate flashcards from the provided material. Please try with clearer text or a different file.");
  }

  const cleanSubject = (parsed.subject && String(parsed.subject).trim()) || (hasCustomSubject ? String(subject).trim() : "General");
  const cleanChapter = (parsed.chapter && String(parsed.chapter).trim()) || (hasCustomChapter ? String(chapter).trim() : "");
  const cleanDeckTitle =
    (parsed.deckTitle && String(parsed.deckTitle).trim()) ||
    (hasCustomTitle ? String(deckTitle).trim() : (cleanChapter ? `${cleanChapter} Revision` : `${cleanSubject} Revision`));
  const rawCards = parsed.cards;

  // Build embedded JSONB cards (1 deck = 1 row)
  const nowIso = new Date().toISOString();
  const embeddedCards = rawCards.map((c, idx) => ({
    id: crypto.randomUUID(),
    question: String(c.question || `Question ${idx + 1}`).trim(),
    answer: String(c.answer || "Answer not available").trim(),
    explanation: String(c.explanation || "").trim(),
    card_type: String(c.card_type || "conceptual").toLowerCase(),
    difficulty: String(c.difficulty || "medium").toLowerCase(),
    topic: String(c.topic || cleanChapter || cleanSubject).trim(),
    source_page: Number(c.source_page) || null,
    source_excerpt: String(c.source_excerpt || "").trim(),
    position: idx + 1,
  }));

  // Persist to Supabase (single INSERT into flashcard_decks)
  const deckPayload = {
    user_id: String(userId),
    institute_id: instituteId ? String(instituteId) : null,
    title: cleanDeckTitle,
    description: `AI-generated revision deck for ${cleanSubject} ${cleanChapter ? `· ${cleanChapter}` : ""}`.trim(),
    subject: cleanSubject,
    chapter: cleanChapter,
    topic: topic || "",
    source_type: sourceType,
    difficulty,
    card_types: Array.isArray(cardTypes) ? cardTypes : [cardTypes],
    total_cards: embeddedCards.length,
    mastered_cards: 0,
    due_cards: embeddedCards.length,
    last_studied_at: null,
    cards: embeddedCards,
    card_progress: {},
    source_deck_id: null,
    created_at: nowIso,
    updated_at: nowIso,
  };

  let savedDeck = null;
  let savedCards = [];

  try {
    const { data: deckData, error: deckError } = await supabase
      .from("flashcard_decks")
      .insert(deckPayload)
      .select("id, user_id, institute_id, title, description, subject, chapter, topic, source_type, difficulty, card_types, total_cards, mastered_cards, due_cards, last_studied_at, created_at, updated_at")
      .single();

    if (deckError) throw deckError;
    savedDeck = deckData;
    savedCards = embeddedCards.map((c) => ({
      ...c,
      deck_id: savedDeck.id,
      created_at: nowIso,
      updated_at: nowIso,
    }));
  } catch (dbErr) {
    console.warn("[Flashcards] Supabase write failed, falling back to local store:", dbErr.message);

    // Fallback in-memory / JSON store
    const store = getFallbackStore();
    const fallbackDeckId = "deck_" + Date.now() + "_" + Math.random().toString(36).substring(2, 8);
    savedDeck = { id: fallbackDeckId, ...deckPayload };
    store.decks[fallbackDeckId] = savedDeck;

    savedCards = rawCards.map((c, idx) => {
      const cId = "card_" + fallbackDeckId + "_" + (idx + 1);
      const cardObj = {
        id: cId,
        deck_id: fallbackDeckId,
        question: String(c.question || `Question ${idx + 1}`).trim(),
        answer: String(c.answer || "Answer not available").trim(),
        explanation: String(c.explanation || "").trim(),
        card_type: String(c.card_type || "conceptual").toLowerCase(),
        difficulty: String(c.difficulty || "medium").toLowerCase(),
        topic: String(c.topic || cleanChapter || cleanSubject).trim(),
        source_page: Number(c.source_page) || null,
        source_excerpt: String(c.source_excerpt || "").trim(),
        position: idx + 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      store.cards[cId] = cardObj;

      // Progress
      const pKey = `${userId}_${cId}`;
      store.progress[pKey] = {
        id: "prog_" + pKey,
        user_id: String(userId),
        flashcard_id: cId,
        deck_id: fallbackDeckId,
        state: "new",
        repetitions: 0,
        interval_days: 0,
        ease_factor: 2.5,
        last_rating: 0,
        next_review_at: new Date().toISOString(),
        last_reviewed_at: null,
        total_reviews: 0,
        correct_reviews: 0,
        consecutive_correct: 0,
        is_bookmarked: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      return cardObj;
    });

    saveFallbackStore(store);
  }

  if (savedCards.length > 0) {
    await incrementStudentFlashcardUsage(userId, savedCards.length);
  }
  const updatedQuota = await getStudentFlashcardQuota(userId);

  return {
    success: true,
    deck: savedDeck,
    cards: savedCards,
    totalCards: savedCards.length,
    quota: updatedQuota,
  };
}

/**
 * Helper: Resolve cards array for a deck (embedded JSONB, zero-copy source_deck_id, or legacy fallback)
 */
async function resolveDeckCards(deck) {
  if (!deck) return [];
  if (Array.isArray(deck.cards) && deck.cards.length > 0) {
    return deck.cards;
  }
  if (deck.source_deck_id) {
    const { data: srcDeck } = await supabase
      .from("flashcard_decks")
      .select("cards")
      .eq("id", deck.source_deck_id)
      .maybeSingle();
    if (Array.isArray(srcDeck?.cards) && srcDeck.cards.length > 0) {
      return srcDeck.cards;
    }
  }
  // Safe transition fallback if legacy flashcards table still has unmigrated rows
  const lookupDeckId = deck.source_deck_id || deck.id;
  const { data: legacyCards } = await supabase
    .from("flashcards")
    .select("id, question, answer, explanation, card_type, difficulty, topic, source_page, source_excerpt, position")
    .eq("deck_id", lookupDeckId)
    .order("position", { ascending: true });
  return legacyCards || [];
}

/**
 * Helper: Compute deck mastery & due stats from lazy card_progress JSONB map.
 * Cards absent from card_progress are treated as state="new" and immediately due.
 */
function computeDeckStatsFromProgress(totalCards, cardProgress, nowIso, todayStartIso = null) {
  const total = Math.max(0, Number(totalCards) || 0);
  const progMap = cardProgress && typeof cardProgress === "object" ? cardProgress : {};
  let mastered = 0;
  let notDue = 0;
  let completedToday = 0;

  for (const p of Object.values(progMap)) {
    if (!p || typeof p !== "object") continue;
    if (p.state === "mastered") mastered++;
    if (p.next_review_at && p.next_review_at > nowIso) notDue++;
    if (todayStartIso && p.last_reviewed_at && p.last_reviewed_at >= todayStartIso) {
      completedToday++;
    }
  }

  const due = Math.max(0, total - notDue);
  return { total, mastered, due, completedToday };
}

/**
 * Fetch Student Dashboard Data (single query on flashcard_decks, omitting heavy cards JSONB)
 */
export async function getDashboardOverview(userId, instituteId = null, candidateIds = null) {
  const uid = String(userId);
  const allUids = Array.from(
    new Set(
      [uid, ...(Array.isArray(candidateIds) ? candidateIds : [])]
        .filter(Boolean)
        .map((v) => String(v).trim())
        .filter(Boolean)
    )
  );
  const nowIso = new Date().toISOString();
  const todayStartIso = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();

  let decks = [];
  let totalCards = 0;
  let dueToday = 0;
  let masteredCards = 0;
  let completedToday = 0;

  try {
    // Single lightweight query — intentionally excludes heavy `cards` JSONB blob
    let deckQuery = supabase
      .from("flashcard_decks")
      .select(
        "id, user_id, institute_id, title, description, subject, chapter, topic, source_type, source_deck_id, difficulty, card_types, total_cards, mastered_cards, due_cards, last_studied_at, card_progress, is_public, metadata, created_at, updated_at"
      );
    deckQuery = allUids.length > 1 ? deckQuery.in("user_id", allUids) : deckQuery.eq("user_id", uid);
    const { data: deckRows, error: deckErr } = await deckQuery.order("created_at", { ascending: false });

    if (deckErr) throw deckErr;
    const rawDecks = deckRows || [];

    const hasAnyPassDeck = rawDecks.some((d) => Boolean(d?.metadata?.unlockedViaPass));
    let hasActivePass = true;
    if (hasAnyPassDeck) {
      try {
        const passAccess = await getStudentPassAccessState(allUids);
        hasActivePass = Boolean(passAccess?.hasActivePass);
      } catch (_) {
        hasActivePass = false;
      }
    }

    decks = rawDecks.map((d) => {
      const isPassLocked = Boolean(d?.metadata?.unlockedViaPass) && !hasActivePass;
      const stats = computeDeckStatsFromProgress(d.total_cards, d.card_progress, nowIso, todayStartIso);
      totalCards += stats.total;
      if (!isPassLocked) {
        dueToday += stats.due;
      }
      masteredCards += stats.mastered;
      completedToday += stats.completedToday;

      const masteryPct = stats.total > 0 ? Math.round((stats.mastered / stats.total) * 100) : 0;
      const { card_progress: _omitProg, ...deckMeta } = d;
      return {
        ...deckMeta,
        total_cards: stats.total,
        mastered_cards: stats.mastered,
        due_cards: stats.due,
        mastery_percentage: masteryPct,
        isPassLocked,
        passExpired: isPassLocked,
      };
    });
  } catch (err) {
    console.warn("[Flashcards] DB fetch failed, using fallback store:", err.message);
    const store = getFallbackStore();
    decks = Object.values(store.decks).filter(d => String(d.user_id) === uid);

    const progressList = Object.values(store.progress).filter(p => String(p.user_id) === uid);
    totalCards = progressList.length;
    for (const p of progressList) {
      if (p.next_review_at && p.next_review_at <= nowIso) dueToday++;
      if (p.state === "mastered") masteredCards++;
      if (p.last_reviewed_at && p.last_reviewed_at >= todayStartIso) completedToday++;
    }

    decks = decks.map(d => {
      const dProgs = progressList.filter(p => p.deck_id === d.id);
      const total = dProgs.length || d.total_cards || 0;
      const mastered = dProgs.filter(p => p.state === "mastered").length;
      const due = dProgs.filter(p => p.next_review_at && p.next_review_at <= nowIso).length;
      const masteryPct = total > 0 ? Math.round((mastered / total) * 100) : 0;
      return {
        ...d,
        total_cards: total,
        mastered_cards: mastered,
        due_cards: due,
        mastery_percentage: masteryPct,
      };
    });
  }

  const overallMastery = totalCards > 0 ? Math.round((masteredCards / totalCards) * 100) : 0;
  const targetDailyCards = dueToday + completedToday;
  const dailyProgressPercent = targetDailyCards > 0 ? Math.min(100, Math.round((completedToday / targetDailyCards) * 100)) : 0;

  const quota = await getStudentFlashcardQuota(uid);

  return {
    overview: {
      totalCards,
      dueToday,
      completedToday,
      masteredCards,
      overallMastery,
      dailyRevision: {
        completed: completedToday,
        target: targetDailyCards,
        percentage: dailyProgressPercent,
      },
    },
    quota,
    decks,
  };
}

/**
 * Fetch Cards for a Study Session (JSONB + Zero-Copy source_deck_id resolution)
 */
export async function getStudySessionCards(deckId, userId, filter = "all", candidateIds = null) {
  const uid = String(userId);
  const allUids = Array.from(
    new Set(
      [uid, ...(Array.isArray(candidateIds) ? candidateIds : [])]
        .filter(Boolean)
        .map((v) => String(v).trim())
        .filter(Boolean)
    )
  );
  const nowIso = new Date().toISOString();

  let cards = [];
  let deckInfo = null;

  try {
    if (deckId === "daily_revision") {
      deckInfo = {
        id: "daily_revision",
        title: "Daily Smart Revision",
        subject: "All Subjects",
        chapter: "Personalised Recall",
      };

      let udQuery = supabase
        .from("flashcard_decks")
        .select("id, title, subject, chapter, topic, source_deck_id, cards, card_progress, metadata");
      udQuery = allUids.length > 1 ? udQuery.in("user_id", allUids) : udQuery.eq("user_id", uid);
      const { data: userDecks, error: udErr } = await udQuery.order("updated_at", { ascending: false });

      if (udErr) throw udErr;
      let decksList = userDecks || [];
      if (decksList.some((d) => Boolean(d?.metadata?.unlockedViaPass))) {
        try {
          const passAccess = await getStudentPassAccessState(allUids);
          if (!passAccess?.hasActivePass) {
            decksList = decksList.filter((d) => !d?.metadata?.unlockedViaPass);
          }
        } catch (_) {
          decksList = decksList.filter((d) => !d?.metadata?.unlockedViaPass);
        }
      }

      // Batch-fetch catalog cards for any zero-copy store-unlocked decks in 1 query
      const sourceIds = [
        ...new Set(
          decksList
            .filter((d) => d.source_deck_id && (!Array.isArray(d.cards) || d.cards.length === 0))
            .map((d) => d.source_deck_id)
        ),
      ];
      const sourceCardsMap = new Map();
      if (sourceIds.length > 0) {
        const { data: srcDecks } = await supabase
          .from("flashcard_decks")
          .select("id, cards")
          .in("id", sourceIds);
        for (const sd of srcDecks || []) {
          sourceCardsMap.set(sd.id, Array.isArray(sd.cards) ? sd.cards : []);
        }
      }

      const dueCards = [];
      for (const d of decksList) {
        const dCards =
          Array.isArray(d.cards) && d.cards.length > 0
            ? d.cards
            : d.source_deck_id
            ? sourceCardsMap.get(d.source_deck_id) || []
            : [];
        const progMap = d.card_progress && typeof d.card_progress === "object" ? d.card_progress : {};

        for (const c of dCards) {
          const p = progMap[c.id] || {};
          const isDue = !p.next_review_at || p.next_review_at <= nowIso;
          if (!isDue) continue;
          dueCards.push({
            id: c.id,
            deck_id: d.id,
            question: c.question,
            answer: c.answer,
            explanation: c.explanation || "",
            card_type: c.card_type || "conceptual",
            difficulty: c.difficulty || "medium",
            topic: c.topic || d.topic || "",
            source_page: c.source_page ?? null,
            source_excerpt: c.source_excerpt || "",
            position: c.position ?? 0,
            progress: {
              state: p.state || "new",
              repetitions: p.repetitions || 0,
              intervalDays: p.interval_days || 0,
              easeFactor: p.ease_factor || 2.5,
              isBookmarked: Boolean(p.is_bookmarked),
              nextReviewAt: p.next_review_at || null,
            },
          });
        }
      }

      // Prioritize overdue cards (with earliest nextReviewAt) before brand-new cards
      dueCards.sort((a, b) => {
        const aT = a.progress.nextReviewAt || "9999";
        const bT = b.progress.nextReviewAt || "9999";
        return aT.localeCompare(bT);
      });
      cards = dueCards.slice(0, 50);
    } else {
      // Specific deck
      const { data: dData, error: dErr } = await supabase
        .from("flashcard_decks")
        .select("*")
        .eq("id", deckId)
        .single();

      if (dErr) throw dErr;
      if (dData?.metadata?.unlockedViaPass) {
        const passAccess = await getStudentPassAccessState(allUids);
        if (!passAccess?.hasActivePass) {
          const lockErr = new Error("Your ClassTech Pass has expired. Renew your pass to unlock this flashcard deck.");
          lockErr.passLocked = true;
          lockErr.statusCode = 403;
          throw lockErr;
        }
      }
      const { cards: _omitCards, card_progress: progMapRaw, ...deckMeta } = dData;
      deckInfo = deckMeta;

      const resolvedCards = await resolveDeckCards(dData);
      const progMap = progMapRaw && typeof progMapRaw === "object" ? progMapRaw : {};

      cards = resolvedCards
        .slice()
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((c) => {
          const p = progMap[c.id] || {};
          return {
            id: c.id,
            deck_id: dData.id,
            question: c.question,
            answer: c.answer,
            explanation: c.explanation || "",
            card_type: c.card_type || "conceptual",
            difficulty: c.difficulty || "medium",
            topic: c.topic || dData.topic || "",
            source_page: c.source_page ?? null,
            source_excerpt: c.source_excerpt || "",
            position: c.position ?? 0,
            progress: {
              state: p.state || "new",
              repetitions: p.repetitions || 0,
              intervalDays: p.interval_days || 0,
              easeFactor: p.ease_factor || 2.5,
              isBookmarked: Boolean(p.is_bookmarked),
              nextReviewAt: p.next_review_at || null,
            },
          };
        });
    }
  } catch (err) {
    if (err?.passLocked) throw err;
    console.warn("[Flashcards] DB fetch cards failed, trying fallback:", err.message);
    const store = getFallbackStore();

    deckInfo = store.decks[deckId] || { id: deckId, title: "Revision Deck", subject: "General" };
    const allCards = Object.values(store.cards).filter(c => c.deck_id === deckId);
    cards = allCards.map(c => {
      const pKey = `${uid}_${c.id}`;
      const p = store.progress[pKey] || {};
      return {
        ...c,
        progress: {
          state: p.state || "new",
          repetitions: p.repetitions || 0,
          intervalDays: p.interval_days || 0,
          easeFactor: p.ease_factor || 2.5,
          isBookmarked: p.is_bookmarked || false,
          nextReviewAt: p.next_review_at || null,
        },
      };
    });
  }

  // Filter if needed
  if (filter === "bookmarked") {
    cards = cards.filter(c => c.progress?.isBookmarked);
  } else if (filter === "due_today") {
    cards = cards.filter(c => !c.progress?.nextReviewAt || c.progress.nextReviewAt <= nowIso);
  }

  return {
    deck: deckInfo,
    cards,
    totalCards: cards.length,
  };
}

/**
 * Record a Card Review (SM-2 Recall Rating — updates deck.card_progress JSONB)
 */
export async function recordCardReview({
  userId,
  flashcardId,
  deckId,
  rating, // 1: Again, 2: Hard, 3: Good, 4: Easy
  timeTakenSeconds = 0,
  sessionId = null,
}) {
  const uid = String(userId);
  const numRating = Number(rating);
  const nowIso = new Date().toISOString();

  let deckRow = null;
  try {
    if (deckId) {
      const { data } = await supabase
        .from("flashcard_decks")
        .select("id, user_id, title, subject, total_cards, cards, card_progress, source_deck_id")
        .eq("id", deckId)
        .maybeSingle();
      deckRow = data || null;
    }
  } catch (_) {}

  const existingProgMap =
    deckRow?.card_progress && typeof deckRow.card_progress === "object"
      ? { ...deckRow.card_progress }
      : {};
  const currentProg = existingProgMap[flashcardId] || null;

  const prevReps = currentProg?.repetitions || 0;
  const prevInterval = currentProg?.interval_days || 0;
  const prevEF = currentProg?.ease_factor || 2.5;

  const sm2Result = calculateSM2(numRating, prevReps, prevInterval, prevEF);

  const ratingLabels = { 1: "Again", 2: "Hard", 3: "Good", 4: "Easy" };
  const ratingLabel = ratingLabels[numRating] || "Good";

  const updatedCardProg = {
    state: sm2Result.state,
    repetitions: sm2Result.repetitions,
    interval_days: sm2Result.intervalDays,
    ease_factor: sm2Result.easeFactor,
    last_rating: numRating,
    next_review_at: sm2Result.nextReviewAt.toISOString(),
    last_reviewed_at: nowIso,
    total_reviews: (currentProg?.total_reviews || 0) + 1,
    correct_reviews: (currentProg?.correct_reviews || 0) + (numRating >= 3 ? 1 : 0),
    consecutive_correct: numRating >= 3 ? (currentProg?.consecutive_correct || 0) + 1 : 0,
    is_bookmarked: Boolean(currentProg?.is_bookmarked),
  };

  try {
    if (deckRow) {
      existingProgMap[flashcardId] = updatedCardProg;
      const stats = computeDeckStatsFromProgress(deckRow.total_cards, existingProgMap, nowIso);
      const { error: upErr } = await supabase
        .from("flashcard_decks")
        .update({
          card_progress: existingProgMap,
          mastered_cards: stats.mastered,
          due_cards: stats.due,
          last_studied_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", deckRow.id);
      if (upErr) throw upErr;
    }

    // Log review event (powers streakService.js & study analytics)
    await supabase.from("flashcard_reviews").insert({
      user_id: uid,
      flashcard_id: flashcardId,
      deck_id: deckRow?.id || deckId,
      session_id: sessionId,
      rating: numRating,
      rating_label: ratingLabel,
      ease_factor: sm2Result.easeFactor,
      interval_days: sm2Result.intervalDays,
      time_taken_seconds: Number(timeTakenSeconds) || 0,
      created_at: nowIso,
    });

    // Auto-ingest into AI Mistake Notebook if student rated "Again" (1)
    if (numRating === 1 && deckRow) {
      (async () => {
        try {
          const deckCards = await resolveDeckCards(deckRow);
          const cData = deckCards.find((c) => String(c.id) === String(flashcardId));
          if (cData) {
            await autoIngestFromFlashcard({
              userId: uid,
              flashcardId,
              deckTitle: deckRow.title || "Flashcard Deck",
              question: cData.question,
              answer: cData.answer,
              explanation: cData.explanation || "",
              subject: deckRow.subject || "General",
              topic: cData.topic || "",
            });
          }
        } catch (_) {}
      })().catch(() => {});
    }
  } catch (err) {
    console.warn("[Flashcards] DB record review failed, updating fallback store:", err.message);
    const store = getFallbackStore();
    const pKey = `${uid}_${flashcardId}`;
    store.progress[pKey] = {
      ...(store.progress[pKey] || {}),
      user_id: uid,
      flashcard_id: flashcardId,
      deck_id: deckId,
      ...updatedCardProg,
      updated_at: nowIso,
    };
    saveFallbackStore(store);
  }

  return {
    success: true,
    rating: numRating,
    ratingLabel,
    nextReviewAt: sm2Result.nextReviewAt,
    intervalDays: sm2Result.intervalDays,
    state: sm2Result.state,
  };
}

/**
 * Toggle Card Bookmark (updates deck.card_progress JSONB)
 */
export async function toggleCardBookmark(userId, flashcardId, deckId) {
  const uid = String(userId);
  let isBookmarked = true;
  const nowIso = new Date().toISOString();

  try {
    let targetDeck = null;
    if (deckId) {
      const { data } = await supabase
        .from("flashcard_decks")
        .select("id, card_progress")
        .eq("id", deckId)
        .maybeSingle();
      targetDeck = data || null;
    }

    if (targetDeck) {
      const progMap =
        targetDeck.card_progress && typeof targetDeck.card_progress === "object"
          ? { ...targetDeck.card_progress }
          : {};
      const existing = progMap[flashcardId] || {
        state: "new",
        repetitions: 0,
        interval_days: 0,
        ease_factor: 2.5,
        last_rating: 0,
        next_review_at: null,
        last_reviewed_at: null,
        total_reviews: 0,
        correct_reviews: 0,
        consecutive_correct: 0,
        is_bookmarked: false,
      };
      isBookmarked = !Boolean(existing.is_bookmarked);
      progMap[flashcardId] = { ...existing, is_bookmarked: isBookmarked };

      const { error: upErr } = await supabase
        .from("flashcard_decks")
        .update({ card_progress: progMap, updated_at: nowIso })
        .eq("id", targetDeck.id);
      if (upErr) throw upErr;
    }
  } catch (err) {
    const store = getFallbackStore();
    const pKey = `${uid}_${flashcardId}`;
    isBookmarked = !store.progress[pKey]?.is_bookmarked;
    if (store.progress[pKey]) {
      store.progress[pKey].is_bookmarked = isBookmarked;
    } else {
      store.progress[pKey] = { user_id: uid, flashcard_id: flashcardId, deck_id: deckId, is_bookmarked: isBookmarked };
    }
    saveFallbackStore(store);
  }

  return { success: true, isBookmarked };
}

/**
 * Unlock a Store catalog flashcard deck (stored with user_id='store_catalog') into a student's
 * personal Flashcards library using ZERO-COPY source_deck_id reference (1 lightweight row, 0 duplicated cards).
 * Does NOT consume the student's AI flashcard generation quota.
 */
export async function cloneStoreFlashcardDeckForStudent({
  templateDeckId,
  studentId,
  instituteId = null,
  productTitle = "",
  subject = "",
  topic = "",
  unlockedViaPass = false,
}) {
  if (!templateDeckId || !studentId) return null;
  const cleanTemplateId = String(templateDeckId).replace(/^flashcard_deck:/i, "").trim();
  if (!cleanTemplateId) return null;
  const uid = String(studentId).trim();

  try {
    // 1. Fetch template deck metadata only (no need to pull 25-card JSONB blob)
    const { data: templateDeck, error: tDeckErr } = await supabase
      .from("flashcard_decks")
      .select("id, title, description, subject, chapter, topic, difficulty, card_types, total_cards")
      .eq("id", cleanTemplateId)
      .maybeSingle();

    if (tDeckErr || !templateDeck) {
      console.warn("[Flashcards] Store template deck not found:", cleanTemplateId);
      return null;
    }

    const deckTitle = String(productTitle || templateDeck.title || "Store Flashcard Deck").trim();

    // 2. Deduplicate: check by source_deck_id first, then fallback by title
    const { data: existingByRef } = await supabase
      .from("flashcard_decks")
      .select("id, user_id, title, subject, chapter, topic, source_type, source_deck_id, total_cards, mastered_cards, due_cards, metadata")
      .eq("user_id", uid)
      .eq("source_deck_id", cleanTemplateId)
      .maybeSingle();

    if (existingByRef) {
      // If previously claimed via Pass and now independently purchased, upgrade ownership permanently
      if (!unlockedViaPass && existingByRef.metadata?.unlockedViaPass) {
        await supabase
          .from("flashcard_decks")
          .update({ metadata: { ...(existingByRef.metadata || {}), unlockedViaPass: false } })
          .eq("id", existingByRef.id)
          .catch(() => {});
      }
      return existingByRef;
    }

    const { data: existingByTitle } = await supabase
      .from("flashcard_decks")
      .select("id, user_id, title, subject, chapter, topic, source_type, source_deck_id, total_cards, mastered_cards, due_cards, metadata")
      .eq("user_id", uid)
      .eq("source_type", "store_unlocked")
      .eq("title", deckTitle)
      .maybeSingle();

    if (existingByTitle) {
      if (!unlockedViaPass && existingByTitle.metadata?.unlockedViaPass) {
        await supabase
          .from("flashcard_decks")
          .update({ metadata: { ...(existingByTitle.metadata || {}), unlockedViaPass: false } })
          .eq("id", existingByTitle.id)
          .catch(() => {});
      }
      return existingByTitle;
    }

    // 3. Insert 1 lightweight zero-copy pointer row (cards: [], card_progress: {})
    const now = new Date().toISOString();
    const totalCards = Number(templateDeck.total_cards) || 25;
    const { data: newDeck, error: insertDeckErr } = await supabase
      .from("flashcard_decks")
      .insert({
        user_id: uid,
        institute_id: instituteId ? String(instituteId) : null,
        title: deckTitle,
        description: templateDeck.description || `Unlocked from ClassTech Store · ${subject || templateDeck.subject || ""}`.trim(),
        subject: subject || templateDeck.subject || "General",
        chapter: topic || templateDeck.chapter || "",
        topic: topic || templateDeck.topic || "",
        source_type: "store_unlocked",
        source_deck_id: cleanTemplateId,
        difficulty: templateDeck.difficulty || "mixed",
        card_types: Array.isArray(templateDeck.card_types) ? templateDeck.card_types : ["qa"],
        total_cards: totalCards,
        mastered_cards: 0,
        due_cards: totalCards,
        last_studied_at: null,
        cards: [],
        card_progress: {},
        metadata: {
          unlockedViaPass: Boolean(unlockedViaPass),
          sourceProductType: "store",
        },
        created_at: now,
        updated_at: now,
      })
      .select("id, user_id, title, subject, chapter, topic, source_type, source_deck_id, total_cards, mastered_cards, due_cards, metadata")
      .single();

    if (insertDeckErr || !newDeck) {
      throw insertDeckErr || new Error("Failed to insert student flashcard deck");
    }

    return newDeck;
  } catch (err) {
    console.warn("[Flashcards] cloneStoreFlashcardDeckForStudent warning:", err.message);
    return null;
  }
}

/**
 * High-speed BULK unlock of Store catalog flashcard decks for a Subject Bundle.
 * Replaces N * 4 sequential queries (e.g. 880 round-trips) with ~3 bulk queries (<300ms).
 */
export async function bulkCloneStoreFlashcardDecksForStudent({
  jobs = [],
  studentId,
  instituteId = null,
  unlockedViaPass = false,
}) {
  if (!Array.isArray(jobs) || jobs.length === 0 || !studentId) return 0;
  const uid = String(studentId).trim();

  // Deduplicate incoming jobs by cleanTemplateId
  const jobByTemplateId = new Map();
  for (const job of jobs) {
    const cleanId = String(job?.templateDeckId || "").replace(/^flashcard_deck:/i, "").trim();
    if (cleanId && !jobByTemplateId.has(cleanId)) {
      jobByTemplateId.set(cleanId, { ...job, cleanId });
    }
  }
  const templateIds = Array.from(jobByTemplateId.keys());
  if (templateIds.length === 0) return 0;

  try {
    // 1. Bulk-fetch all template decks + all existing student decks in parallel (2 queries total)
    const templateMap = new Map();
    const existingBySourceId = new Map();

    const chunkSize = 200;
    const fetchChunks = [];
    for (let i = 0; i < templateIds.length; i += chunkSize) {
      const slice = templateIds.slice(i, i + chunkSize);
      fetchChunks.push(
        supabase
          .from("flashcard_decks")
          .select("id, title, description, subject, chapter, topic, difficulty, card_types, total_cards")
          .in("id", slice)
          .then(({ data }) => {
            for (const row of data || []) templateMap.set(String(row.id), row);
          })
      );
      fetchChunks.push(
        supabase
          .from("flashcard_decks")
          .select("id, source_deck_id, metadata")
          .eq("user_id", uid)
          .in("source_deck_id", slice)
          .then(({ data }) => {
            for (const row of data || []) {
              if (row.source_deck_id) existingBySourceId.set(String(row.source_deck_id), row);
            }
          })
      );
    }
    await Promise.all(fetchChunks);

    // 2. If independently purchased (unlockedViaPass === false), bulk-upgrade any previously pass-locked decks
    if (!unlockedViaPass) {
      const idsToUpgrade = [];
      for (const existing of existingBySourceId.values()) {
        if (existing?.metadata?.unlockedViaPass) {
          idsToUpgrade.push(existing.id);
        }
      }
      if (idsToUpgrade.length > 0) {
        await supabase
          .from("flashcard_decks")
          .update({ metadata: { unlockedViaPass: false, sourceProductType: "store" } })
          .in("id", idsToUpgrade)
          .catch(() => {});
      }
    }

    // 3. Build rows to insert for decks the student does not yet own
    const now = new Date().toISOString();
    const rowsToInsert = [];
    for (const [cleanId, job] of jobByTemplateId.entries()) {
      if (existingBySourceId.has(cleanId)) continue;
      const tpl = templateMap.get(cleanId);
      if (!tpl) continue;
      const totalCards = Number(tpl.total_cards) || 25;
      rowsToInsert.push({
        user_id: uid,
        institute_id: instituteId ? String(instituteId) : null,
        title: String(job.productTitle || tpl.title || "Store Flashcard Deck").trim(),
        description: tpl.description || `Unlocked from ClassTech Store · ${job.subject || tpl.subject || ""}`.trim(),
        subject: job.subject || tpl.subject || "General",
        chapter: job.topic || tpl.chapter || "",
        topic: job.topic || tpl.topic || "",
        source_type: "store_unlocked",
        source_deck_id: cleanId,
        difficulty: tpl.difficulty || "mixed",
        card_types: Array.isArray(tpl.card_types) ? tpl.card_types : ["qa"],
        total_cards: totalCards,
        mastered_cards: 0,
        due_cards: totalCards,
        last_studied_at: null,
        cards: [],
        card_progress: {},
        metadata: {
          unlockedViaPass: Boolean(unlockedViaPass),
          sourceProductType: "store",
        },
        created_at: now,
        updated_at: now,
      });
    }

    // 4. Bulk insert in parallel chunks of 100
    const insertPromises = [];
    for (let i = 0; i < rowsToInsert.length; i += 100) {
      const batch = rowsToInsert.slice(i, i + 100);
      insertPromises.push(
        supabase.from("flashcard_decks").insert(batch).then(({ error }) => {
          if (error) console.warn("[Flashcards] bulk insert chunk warn:", error.message);
        })
      );
    }
    await Promise.all(insertPromises);

    return rowsToInsert.length;
  } catch (err) {
    console.warn("[Flashcards] bulkCloneStoreFlashcardDecksForStudent warning:", err.message);
    return 0;
  }
}


