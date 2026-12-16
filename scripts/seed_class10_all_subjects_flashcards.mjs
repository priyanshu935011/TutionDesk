import "dotenv/config";
import { supabase } from "../src/utils/supabase.js";
import { SCIENCE_CHAPTERS, COMPUTER_CHAPTERS } from "./class10_flashcards_data/science_computer.mjs";
import { SOCIAL_SCIENCE_CHAPTERS, HOME_SCIENCE_CHAPTERS } from "./class10_flashcards_data/social_home_science.mjs";
import { ENGLISH_CHAPTERS } from "./class10_flashcards_data/english.mjs";

const SUBJECT_BUNDLES = [
  { subject: "Social Science", code: "SST", chapters: SOCIAL_SCIENCE_CHAPTERS },
  { subject: "Home Science", code: "HSC", chapters: HOME_SCIENCE_CHAPTERS },
  { subject: "English", code: "ENG", chapters: ENGLISH_CHAPTERS },
  { subject: "Science", code: "SCI", chapters: SCIENCE_CHAPTERS },
  { subject: "Computer Applications", code: "CMP", chapters: COMPUTER_CHAPTERS },
];

const DECK_THEMES = [
  { set: 1, name: "Core Concepts & Definitions", difficulty: "easy" },
  { set: 2, name: "Key Terms & Highlights", difficulty: "easy" },
  { set: 3, name: "NCERT Foundation Practice", difficulty: "easy" },
  { set: 4, name: "Standard Board Questions", difficulty: "medium" },
  { set: 5, name: "Concept Identification Drills", difficulty: "medium" },
  { set: 6, name: "Important Principles & Facts", difficulty: "medium" },
  { set: 7, name: "Quick Recall & One-Liners", difficulty: "medium" },
  { set: 8, name: "Application & Analysis", difficulty: "hard" },
  { set: 9, name: "HOTS & Case-Study Revision", difficulty: "hard" },
  { set: 10, name: "Full-Chapter Exam Booster", difficulty: "mixed" },
];

/**
 * Builds 25 distinct, syllabus-accurate active-recall flashcards for a chapter & deck theme
 * from the chapter's curated NCERT Class 10 knowledge facts.
 */
function build25CardsForChapter(subject, topic, facts, setIdx) {
  const theme = DECK_THEMES[setIdx];
  const n = facts.length;
  const cards = [];

  for (let i = 0; i < 25; i++) {
    const fIdx = (i + setIdx * 3) % n;
    const altIdx = (fIdx + 1 + (setIdx % Math.max(1, n - 1))) % n;
    const [term, detail] = facts[fIdx];
    const [otherTerm, otherDetail] = facts[altIdx];
    const diff =
      theme.difficulty === "mixed"
        ? i % 3 === 0
          ? "easy"
          : i % 3 === 1
          ? "medium"
          : "hard"
        : theme.difficulty;

    // 10 distinct cognitive recall styles keyed by (setIdx, i) so every card across all 10 decks is distinct
    const pattern = (setIdx * 3 + Math.floor(i / Math.max(1, Math.min(n, 5))) + i) % 10;

    let question = "";
    let answer = "";
    let explanation = "";
    let card_type = "conceptual";

    switch (pattern) {
      case 0:
        question = `In "${topic}" (${subject}), define or explain: ${term}.`;
        answer = detail;
        explanation = `Key NCERT Class 10 ${subject} concept from ${topic}: ${term} — ${detail}.`;
        card_type = "definition";
        break;
      case 1:
        question = `Which concept/term in "${topic}" is described as: "${detail}"?`;
        answer = term;
        explanation = `This directly defines "${term}" in Class 10 ${subject} (${topic}).`;
        card_type = "factual";
        break;
      case 2:
        question = `Board Exam Quick Recall (${topic}): State the key point about ${term}.`;
        answer = `${term}: ${detail}`;
        explanation = `For Class 10 CBSE board answers in ${topic}, highlighting "${detail}" earns full credit for ${term}.`;
        card_type = "qa";
        break;
      case 3:
        question = `Compare "${term}" and "${otherTerm}" in the context of ${topic}.`;
        answer = `${term}: ${detail} | ${otherTerm}: ${otherDetail}`;
        explanation = `Both are high-yield concepts in ${topic}. Keep their distinct meanings clear for 2–3 mark board questions.`;
        card_type = "conceptual";
        break;
      case 4:
        question = `True or False (${topic}): ${term} refers to "${detail}".`;
        answer = `True`;
        explanation = `Correct — in ${topic} (${subject}), ${term} is accurately stated as: ${detail}.`;
        card_type = "true_false";
        break;
      case 5:
        question = `True or False (${topic}): ${term} is defined as "${otherDetail}".`;
        answer = `False — that describes ${otherTerm}.`;
        explanation = `In ${topic}, ${term} actually means: ${detail}. "${otherDetail}" belongs to ${otherTerm}.`;
        card_type = "true_false";
        break;
      case 6:
        question = `Fill in the blank (${topic}): ________ is known in Class 10 ${subject} for: ${detail}.`;
        answer = term;
        explanation = `The exact term from NCERT ${subject} (${topic}) is "${term}".`;
        card_type = "fill_blank";
        break;
      case 7:
        question = `Why is "${term}" significant in "${topic}"?`;
        answer = detail;
        explanation = `Understanding ${term} (${detail}) is essential for assertion-reason and case-based questions in ${topic}.`;
        card_type = "conceptual";
        break;
      case 8:
        question = `Case-Study Drill (${topic}): A board question tests your knowledge of ${term}. What exact fact must you recall?`;
        answer = detail;
        explanation = `Remember for ${topic}: ${term} → ${detail}.`;
        card_type = "qa";
        break;
      default:
        question = `Rapid Revision (${topic} · Set ${theme.set}): Summarize "${term}" in one crisp point.`;
        answer = detail;
        explanation = `High-yield exam takeaway for ${subject} — ${topic}: ${term} (${detail}).`;
        card_type = "qa";
        break;
    }

    cards.push({
      question,
      answer,
      explanation,
      card_type,
      difficulty: diff,
      topic,
    });
  }

  return cards;
}

async function withRetry(fn, label, retries = 4) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === retries) throw err;
      const delayMs = 800 * attempt;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

async function uploadDeckBatch(batchTasks) {
  if (!batchTasks.length) return { created: 0, cards: 0 };
  const now = new Date().toISOString();

  const prepared = batchTasks.map(({ subject, code, chapterIdx, chapterObj, setIdx }) => {
    const theme = DECK_THEMES[setIdx];
    const chCode = String(chapterIdx + 1).padStart(2, "0");
    const setCode = String(setIdx + 1).padStart(2, "0");
    const sku = `FC-C10-${code}-CH${chCode}-S${setCode}`;
    const topic = chapterObj.topic;
    const deckTitle = `${topic} — Flashcards Set ${theme.set}: ${theme.name}`;
    const cards = build25CardsForChapter(subject, topic, chapterObj.facts, setIdx);
    return { subject, topic, theme, sku, deckTitle, cards };
  });

  // 1. Bulk insert decks
  const savedDecks = await withRetry(async () => {
    const { data, error } = await supabase
      .from("flashcard_decks")
      .insert(
        prepared.map((p) => ({
          user_id: "store_catalog",
          institute_id: null,
          title: p.deckTitle,
          description: `25 high-yield Class 10 ${p.subject} flashcards for ${p.topic} (${p.theme.name}).`,
          subject: p.subject,
          chapter: p.topic,
          topic: p.topic,
          source_type: "store_catalog",
          difficulty: p.theme.difficulty,
          card_types: ["conceptual", "definition", "qa", "true_false", "fill_blank"],
          total_cards: p.cards.length,
          mastered_cards: 0,
          due_cards: p.cards.length,
          last_studied_at: null,
          created_at: now,
          updated_at: now,
        }))
      )
      .select("id, title");
    if (error || !data || data.length !== prepared.length) {
      throw new Error(error?.message || "Bulk deck insert mismatch");
    }
    return data;
  }, "decks");

  const deckIdByTitle = new Map(savedDecks.map((d) => [d.title, d.id]));

  // 2. Bulk insert all flashcards for this batch (250 cards in 1 request!)
  const allCardsPayload = [];
  for (const p of prepared) {
    const deckId = deckIdByTitle.get(p.deckTitle);
    p.cards.forEach((c, idx) => {
      allCardsPayload.push({
        deck_id: deckId,
        question: c.question,
        answer: c.answer,
        explanation: c.explanation,
        card_type: c.card_type,
        difficulty: c.difficulty,
        topic: p.topic,
        source_page: null,
        source_excerpt: `Class 10 ${p.subject} • ${p.topic}`,
        position: idx + 1,
        created_at: now,
        updated_at: now,
      });
    });
  }

  await withRetry(async () => {
    const { error } = await supabase.from("flashcards").insert(allCardsPayload);
    if (error) throw new Error(error.message);
  }, "cards");

  // 3. Bulk insert all Store products for this batch
  const productsPayload = prepared.map((p) => {
    const deckId = deckIdByTitle.get(p.deckTitle);
    return {
      title: p.deckTitle,
      description: `Master ${p.topic} (${p.subject}) with 25 active-recall flashcards covering ${p.theme.name}. Unlocks directly into your Flashcards library with spaced repetition.`,
      price: 0,
      mrp: 99,
      product_type: "flashcards",
      category: "Class 10",
      subject: p.subject,
      topic: p.topic,
      thumbnail: "",
      images: [],
      is_digital: true,
      is_free: true,
      status: "active",
      featured: p.theme.set === 1,
      test_series_ids: [],
      notes_pdf_url: "",
      notes_title: p.deckTitle,
      notes_type: "Flashcards",
      allow_preview: false,
      preview_pages: "",
      digital_file_url: `flashcard_deck:${deckId}`,
      bundle_items: [],
      stock_quantity: 9999,
      weight_kg: 0,
      sku: p.sku,
      rating: 4.9,
      students_enrolled: 0,
      created_at: now,
      updated_at: now,
    };
  });

  await withRetry(async () => {
    const { error } = await supabase.from("products").insert(productsPayload);
    if (error) throw new Error(error.message);
  }, "products");

  return { created: prepared.length, cards: allCardsPayload.length };
}

async function run() {
  console.log("🚀 Starting Class 10 All-Subjects Flashcards Seeder (Bulk Batch Mode — 10x fewer HTTP requests)...");

  // Fetch all existing Class 10 flashcard SKUs (paginated to handle >1000 rows safely)
  const existingSkus = new Set();
  let from = 0;
  const pageSize = 1000;
  while (true) {
    const { data, error } = await supabase
      .from("products")
      .select("sku")
      .eq("product_type", "flashcards")
      .like("sku", "FC-C10-%")
      .range(from, from + pageSize - 1);
    if (error) {
      console.error("Error fetching existing SKUs:", error);
      process.exit(1);
    }
    if (!data || data.length === 0) break;
    for (const row of data) {
      if (row.sku) existingSkus.add(String(row.sku).trim());
    }
    if (data.length < pageSize) break;
    from += pageSize;
  }
  console.log(`Found ${existingSkus.size} existing FC-C10-* flashcard products.`);

  const BATCH_SIZE = 10;
  let totalCreated = 0;
  let totalSkipped = 0;
  let totalFailed = 0;
  let totalCards = 0;

  for (const bundle of SUBJECT_BUNDLES) {
    const tasks = [];
    for (let chIdx = 0; chIdx < bundle.chapters.length; chIdx++) {
      const chCode = String(chIdx + 1).padStart(2, "0");
      for (let setIdx = 0; setIdx < DECK_THEMES.length; setIdx++) {
        const setCode = String(setIdx + 1).padStart(2, "0");
        const sku = `FC-C10-${bundle.code}-CH${chCode}-S${setCode}`;
        if (existingSkus.has(sku)) {
          totalSkipped++;
          continue;
        }
        tasks.push({
          subject: bundle.subject,
          code: bundle.code,
          chapterIdx: chIdx,
          chapterObj: bundle.chapters[chIdx],
          setIdx,
        });
      }
    }

    let subjectCreated = 0;
    for (let i = 0; i < tasks.length; i += BATCH_SIZE) {
      const chunk = tasks.slice(i, i + BATCH_SIZE);
      try {
        const res = await uploadDeckBatch(chunk);
        subjectCreated += res.created;
        totalCreated += res.created;
        totalCards += res.cards;
      } catch (err) {
        totalFailed += chunk.length;
        console.error(`❌ Batch failed (${bundle.subject}):`, err.message);
      }
    }

    console.log(
      `✅ ${bundle.subject} (${bundle.chapters.length} chapters): created ${subjectCreated} decks | cumulative: ${totalCreated} decks (${totalCards} cards), failed: ${totalFailed}`
    );
  }

  console.log(
    `\n🎉 ALL SUBJECTS COMPLETE! Created: ${totalCreated} decks (${totalCards} flashcards), Skipped: ${totalSkipped}, Failed: ${totalFailed}`
  );
  process.exit(totalFailed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
