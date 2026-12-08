import SystemSetting from "../models/SystemSetting.js";
import Product from "../models/Product.js";
import { supabase } from "../utils/supabase.js";

const PRICING_SETTING_KEY = "store_test_series_pricing";
const STORE_SETTINGS_KEY = "store_settings";

export const DEFAULT_TEST_SERIES_PRICING = {
  Easy: { price: 29, mrp: 99 },
  Medium: { price: 49, mrp: 149 },
  Hard: { price: 79, mrp: 199 },
};

const SUBJECT_EMOJI_MAP = {
  mathematics: "📐",
  maths: "📐",
  science: "🔬",
  physics: "⚛️",
  chemistry: "🧪",
  biology: "🧬",
  botany: "🌿",
  zoology: "🦋",
  english: "📖",
  "social science": "🌍",
  history: "🏛️",
  geography: "🗺️",
  civics: "⚖️",
  economics: "📊",
  "computer applications": "💻",
  "computer science": "💻",
  "home science": "🏠",
  hindi: "📝",
  reasoning: "🧠",
  "general knowledge": "🌐",
};

function getDefaultSubjectEmoji(subjectName) {
  const key = String(subjectName || "").trim().toLowerCase();
  return SUBJECT_EMOJI_MAP[key] || "📚";
}

/**
 * Strips trailing "(Set 1)", "(Set 2)", etc. from topic names so all sets of a chapter
 * group cleanly under one Topic inside Store Settings & Student Store.
 */
export function cleanStoreTopicName(rawTopic) {
  const cleaned = String(rawTopic || "")
    .replace(/\s*\(Set\s*\d+\)\s*$/i, "")
    .trim();
  return cleaned;
}

export function normalizeDifficultyPricing(raw = {}) {
  const result = {};
  for (const level of ["Easy", "Medium", "Hard"]) {
    const src = raw?.[level] || raw?.[level.toLowerCase()] || DEFAULT_TEST_SERIES_PRICING[level];
    const price = Math.max(0, Number(src?.price ?? DEFAULT_TEST_SERIES_PRICING[level].price) || 0);
    const rawMrp = Number(src?.mrp ?? DEFAULT_TEST_SERIES_PRICING[level].mrp);
    const mrp = Number.isFinite(rawMrp)
      ? Math.max(price, rawMrp)
      : Math.max(price, DEFAULT_TEST_SERIES_PRICING[level].mrp);
    result[level] = { price, mrp };
  }
  return result;
}

export async function getTestSeriesDifficultyPricing() {
  try {
    const setting = await SystemSetting.findOne({ key: PRICING_SETTING_KEY });
    if (setting?.value && typeof setting.value === "object") {
      return normalizeDifficultyPricing(setting.value);
    }
  } catch (err) {
    console.warn("[StoreSync] getTestSeriesDifficultyPricing warning:", err.message);
  }
  return { ...DEFAULT_TEST_SERIES_PRICING };
}

export async function saveTestSeriesDifficultyPricing(rawPricing) {
  const normalized = normalizeDifficultyPricing(rawPricing);
  await SystemSetting.findOneAndUpdate(
    { key: PRICING_SETTING_KEY },
    { key: PRICING_SETTING_KEY, value: normalized },
    { upsert: true, new: true }
  );
  return normalized;
}

function resolveDifficultyLevel(rawDifficulty) {
  const d = String(rawDifficulty || "Medium").trim().toLowerCase();
  if (d === "easy") return "Easy";
  if (d === "hard") return "Hard";
  return "Medium";
}

function extractIdsFromRaw(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((x) => String(x?._id || x?.id || x || "").trim()).filter(Boolean);
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t.startsWith("[")) {
      try {
        const parsed = JSON.parse(t);
        if (Array.isArray(parsed)) return extractIdsFromRaw(parsed);
      } catch (_) {}
    }
    return t ? [t] : [];
  }
  return [];
}

function getGoalTitleFromItem(g) {
  if (!g) return "";
  if (typeof g === "string") return g.trim();
  return String(g.title || "").trim();
}

/**
 * Ensures every (category/goal, subject, topic) pair exists in `store_settings`:
 * - Matches or creates the Goal in `goalsList` (skipping "General")
 * - Creates missing Subjects under `goalSubjects[canonicalGoal]`
 * - Creates missing Topics under `subjectObj.topics`
 * Returns a map of `rawCategoryLower -> canonicalGoalTitle` and counts of created items.
 */
export async function ensureGoalSubjectsAndTopicsInStoreSettings(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { subjectsCreated: 0, topicsCreated: 0, goalsCreated: 0, canonicalGoalMap: new Map() };
  }

  let setting = null;
  try {
    setting = await SystemSetting.findOne({ key: STORE_SETTINGS_KEY });
  } catch (_) {}

  const val = setting?.value && typeof setting.value === "object" ? { ...setting.value } : {};
  const goalsList = Array.isArray(val.goalsList) ? [...val.goalsList] : [];
  const goalSubjects =
    val.goalSubjects && typeof val.goalSubjects === "object" ? { ...val.goalSubjects } : {};

  // Build case-insensitive lookup of existing goals
  const canonicalGoalMap = new Map();
  for (const g of goalsList) {
    const title = getGoalTitleFromItem(g);
    if (title) canonicalGoalMap.set(title.toLowerCase(), title);
  }

  let goalsCreated = 0;
  let subjectsCreated = 0;
  let topicsCreated = 0;
  let dirty = false;

  for (const entry of entries) {
    const rawCat = String(entry?.category || "").trim();
    const rawSub = String(entry?.subject || "").trim();
    const rawTop = cleanStoreTopicName(entry?.topic || "");

    if (!rawCat || rawCat.toLowerCase() === "general") continue;

    // 1. Resolve or create Goal
    const catLower = rawCat.toLowerCase();
    let canonicalGoal = canonicalGoalMap.get(catLower);
    if (!canonicalGoal) {
      canonicalGoal = rawCat;
      goalsList.push({ title: canonicalGoal, desc: `${canonicalGoal} Preparation`, emoji: "🎯" });
      canonicalGoalMap.set(catLower, canonicalGoal);
      goalsCreated += 1;
      dirty = true;
    }

    if (!rawSub || rawSub.toLowerCase() === "general") continue;

    // 2. Resolve or create Subject under goalSubjects[canonicalGoal]
    // Find existing key in goalSubjects case-insensitively to avoid duplicate keys
    const existingGsKey =
      Object.keys(goalSubjects).find((k) => k.trim().toLowerCase() === catLower) || canonicalGoal;

    // If goalSubjects had a differently-cased key (e.g. "NEET" vs "Neet"), align under canonicalGoal
    if (!Array.isArray(goalSubjects[canonicalGoal])) {
      goalSubjects[canonicalGoal] = Array.isArray(goalSubjects[existingGsKey])
        ? [...goalSubjects[existingGsKey]]
        : [];
    }

    const subjectsArr = goalSubjects[canonicalGoal];
    let subIndex = subjectsArr.findIndex((s) => {
      const sName = typeof s === "object" ? s?.name : s;
      return String(sName || "").trim().toLowerCase() === rawSub.toLowerCase();
    });

    if (subIndex === -1) {
      subjectsArr.push({
        name: rawSub,
        emoji: getDefaultSubjectEmoji(rawSub),
        description: "Comprehensive syllabus modules & tests",
        topics: [],
      });
      subIndex = subjectsArr.length - 1;
      subjectsCreated += 1;
      dirty = true;
    } else if (typeof subjectsArr[subIndex] === "string") {
      subjectsArr[subIndex] = {
        name: subjectsArr[subIndex],
        emoji: getDefaultSubjectEmoji(subjectsArr[subIndex]),
        description: "Comprehensive syllabus modules & tests",
        topics: [],
      };
      dirty = true;
    }

    // 3. Resolve or create Topic under subjectObj.topics
    if (!rawTop || rawTop.toLowerCase() === "general") continue;

    const subObj = { ...subjectsArr[subIndex] };
    const topicsArr = Array.isArray(subObj.topics) ? [...subObj.topics] : [];
    const topicExists = topicsArr.some((tp) => {
      const tTitle = typeof tp === "object" ? tp?.title || tp?.name : tp;
      return String(tTitle || "").trim().toLowerCase() === rawTop.toLowerCase();
    });

    if (!topicExists) {
      topicsArr.push({ title: rawTop });
      subObj.topics = topicsArr;
      subjectsArr[subIndex] = subObj;
      topicsCreated += 1;
      dirty = true;
    }
  }

  if (dirty) {
    val.goalsList = goalsList;
    val.goalSubjects = goalSubjects;
    await SystemSetting.findOneAndUpdate(
      { key: STORE_SETTINGS_KEY },
      { key: STORE_SETTINGS_KEY, value: val },
      { upsert: true, new: true }
    );
  }

  return { goalsCreated, subjectsCreated, topicsCreated, canonicalGoalMap };
}

/**
 * Ensures a single TestSeries has a corresponding active Store Product,
 * AND auto-creates its Goal / Subject / Topic inside `store_settings`.
 * Idempotent: if a store product already links to `testSeries.id`, skips creating a duplicate.
 */
export async function ensureStoreProductForTestSeries(testSeries, pricingOverride = null) {
  const tsId = String(testSeries?._id || testSeries?.id || "").trim();
  if (!tsId) return { created: false, skipped: true };

  const pricing = pricingOverride
    ? normalizeDifficultyPricing(pricingOverride)
    : await getTestSeriesDifficultyPricing();

  const level = resolveDifficultyLevel(testSeries.difficulty);
  const { price, mrp } = pricing[level] || DEFAULT_TEST_SERIES_PRICING.Medium;

  const rawCategory = String(testSeries.category || "General").trim() || "General";
  const subject = String(testSeries.subject || "").trim();
  const topic = cleanStoreTopicName(testSeries.topic || "");

  // Ensure Goal -> Subject -> Topic exists in store_settings first
  const { canonicalGoalMap } = await ensureGoalSubjectsAndTopicsInStoreSettings([
    { category: rawCategory, subject, topic },
  ]);
  const category = canonicalGoalMap.get(rawCategory.toLowerCase()) || rawCategory;

  // Check if a store product already links to this testSeriesId
  try {
    const { data: existingProducts } = await supabase
      .from("products")
      .select("id, test_series_ids")
      .eq("product_type", "test_series")
      .limit(5000);

    const alreadyLinked = (existingProducts || []).some((p) =>
      extractIdsFromRaw(p.test_series_ids).includes(tsId)
    );
    if (alreadyLinked) {
      return { created: false, skipped: true };
    }
  } catch (err) {
    console.warn("[StoreSync] duplicate check warning:", err.message);
  }

  const title = String(testSeries.title || "Practice Test Series").trim();
  const description =
    String(testSeries.description || "").trim() ||
    `${level} level ${subject || category} mock test series covering ${topic || title} with detailed step-by-step solutions.`;

  const product = await Product.create({
    title,
    description,
    price,
    mrp,
    productType: "test_series",
    category,
    subject,
    topic,
    thumbnail: "",
    images: [],
    isDigital: true,
    isFree: price === 0,
    status: "active",
    featured: false,
    testSeriesIds: [tsId],
    sku: `TS-${tsId.slice(0, 8).toUpperCase()}`,
  });

  return { created: true, product };
}

/**
 * Syncs ALL test series in `test_series` into `products` (Store) using the global
 * Easy / Medium / Hard pricing:
 * - First ensures every Goal, Subject, and cleaned Topic exists in `store_settings.goalSubjects`
 * - Creates missing Store products with clean `category`, `subject`, and `topic`
 * - Backfills `category` / `subject` / cleaned `topic` (and prices when `updateExistingPrices` is true) on existing Store products
 */
export async function syncAllTestSeriesToStore({
  pricing: incomingPricing = null,
  updateExistingPrices = true,
} = {}) {
  const pricing = incomingPricing
    ? await saveTestSeriesDifficultyPricing(incomingPricing)
    : await getTestSeriesDifficultyPricing();

  // 1. Fetch ALL test series (lightweight metadata, paginated)
  const allTestSeries = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 5000; offset += pageSize) {
    const { data: chunk, error } = await supabase
      .from("test_series")
      .select("id, title, description, category, subject, topic, difficulty, is_published")
      .order("created_at", { ascending: false })
      .range(offset, offset + pageSize - 1);

    if (error) throw new Error(error.message);
    if (!chunk || chunk.length === 0) break;
    allTestSeries.push(...chunk);
    if (chunk.length < pageSize) break;
  }

  // 2. Ensure ALL Goals, Subjects & Topics exist in `store_settings` FIRST
  const taxonomySync = await ensureGoalSubjectsAndTopicsInStoreSettings(
    allTestSeries.map((ts) => ({
      category: ts.category,
      subject: ts.subject,
      topic: ts.topic,
    }))
  );

  // 3. Fetch ALL existing `test_series` Store products
  const existingProducts = [];
  for (let offset = 0; offset < 5000; offset += pageSize) {
    const { data: chunk, error } = await supabase
      .from("products")
      .select("id, title, product_type, category, subject, topic, test_series_ids, price, mrp, is_free")
      .eq("product_type", "test_series")
      .range(offset, offset + pageSize - 1);

    if (error) throw new Error(error.message);
    if (!chunk || chunk.length === 0) break;
    existingProducts.push(...chunk);
    if (chunk.length < pageSize) break;
  }

  // Map testSeriesId -> existing product row
  const tsIdToProduct = new Map();
  for (const prod of existingProducts) {
    const ids = extractIdsFromRaw(prod.test_series_ids);
    for (const tid of ids) {
      if (!tsIdToProduct.has(tid)) {
        tsIdToProduct.set(tid, prod);
      }
    }
  }

  const toCreate = [];
  const toUpdate = [];
  let skippedCount = 0;

  for (const ts of allTestSeries) {
    const tsId = String(ts.id);
    const level = resolveDifficultyLevel(ts.difficulty);
    const { price, mrp } = pricing[level] || DEFAULT_TEST_SERIES_PRICING.Medium;
    const rawCat = String(ts.category || "General").trim() || "General";
    const canonicalCat = taxonomySync.canonicalGoalMap.get(rawCat.toLowerCase()) || rawCat;
    const cleanSub = String(ts.subject || "").trim();
    const cleanTop = cleanStoreTopicName(ts.topic || "");
    const existing = tsIdToProduct.get(tsId);

    if (!existing) {
      toCreate.push({ ts, level, price, mrp, category: canonicalCat, subject: cleanSub, topic: cleanTop });
    } else {
      const patch = {};
      if (String(existing.subject || "").trim() !== cleanSub) patch.subject = cleanSub;
      if (String(existing.topic || "").trim() !== cleanTop) patch.topic = cleanTop;
      if (
        updateExistingPrices &&
        (Number(existing.price) !== price || Number(existing.mrp) !== mrp || Boolean(existing.is_free) !== (price === 0))
      ) {
        patch.price = price;
        patch.mrp = mrp;
        patch.is_free = price === 0;
      }

      if (Object.keys(patch).length > 0) {
        toUpdate.push({ productId: existing.id, patch });
      } else {
        skippedCount += 1;
      }
    }
  }

  // 4. Batch-create missing Store products (parallel batches of 10)
  let createdCount = 0;
  const BATCH_SIZE = 10;
  for (let i = 0; i < toCreate.length; i += BATCH_SIZE) {
    const batch = toCreate.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(({ ts, level, price, mrp, category, subject, topic }) =>
        Product.create({
          title: String(ts.title || "Practice Test Series").trim(),
          description:
            String(ts.description || "").trim() ||
            `${level} level ${subject || category} mock test series covering ${topic || ts.title} with detailed step-by-step solutions.`,
          price,
          mrp,
          productType: "test_series",
          category,
          subject,
          topic,
          thumbnail: "",
          images: [],
          isDigital: true,
          isFree: price === 0,
          status: "active",
          featured: false,
          testSeriesIds: [String(ts.id)],
          sku: `TS-${String(ts.id).slice(0, 8).toUpperCase()}`,
        })
      )
    );
    createdCount += results.filter((r) => r.status === "fulfilled").length;
  }

  // 5. Batch-update existing Store products (subject/topic cleanup + optional price updates)
  let updatedCount = 0;
  for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
    const batch = toUpdate.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(({ productId, patch }) =>
        supabase
          .from("products")
          .update({
            ...patch,
            updated_at: new Date().toISOString(),
          })
          .eq("id", productId)
      )
    );
    updatedCount += results.filter((r) => r.status === "fulfilled" && !r.value?.error).length;
  }

  return {
    totalTestSeries: allTestSeries.length,
    createdCount,
    updatedCount,
    skippedCount,
    goalsCreated: taxonomySync.goalsCreated,
    subjectsCreated: taxonomySync.subjectsCreated,
    topicsCreated: taxonomySync.topicsCreated,
    pricing,
  };
}
