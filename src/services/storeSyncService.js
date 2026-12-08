import SystemSetting from "../models/SystemSetting.js";
import Product from "../models/Product.js";
import { supabase } from "../utils/supabase.js";

const PRICING_SETTING_KEY = "store_test_series_pricing";

export const DEFAULT_TEST_SERIES_PRICING = {
  Easy: { price: 29, mrp: 99 },
  Medium: { price: 49, mrp: 149 },
  Hard: { price: 79, mrp: 199 },
};

export function normalizeDifficultyPricing(raw = {}) {
  const result = {};
  for (const level of ["Easy", "Medium", "Hard"]) {
    const src = raw?.[level] || raw?.[level.toLowerCase()] || DEFAULT_TEST_SERIES_PRICING[level];
    const price = Math.max(0, Number(src?.price ?? DEFAULT_TEST_SERIES_PRICING[level].price) || 0);
    const rawMrp = Number(src?.mrp ?? DEFAULT_TEST_SERIES_PRICING[level].mrp);
    const mrp = Number.isFinite(rawMrp) ? Math.max(price, rawMrp) : Math.max(price, DEFAULT_TEST_SERIES_PRICING[level].mrp);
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

/**
 * Ensures a single TestSeries has a corresponding active Store Product.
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
  const category = String(testSeries.category || "General").trim() || "General";
  const subject = String(testSeries.subject || "").trim();
  const topic = String(testSeries.topic || "").trim();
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
 * Easy / Medium / Hard pricing, and optionally updates prices of all existing
 * single-test-series Store products to match the new global difficulty pricing.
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

  // 2. Fetch ALL existing `test_series` Store products
  const existingProducts = [];
  for (let offset = 0; offset < 5000; offset += pageSize) {
    const { data: chunk, error } = await supabase
      .from("products")
      .select("id, title, product_type, test_series_ids, price, mrp, is_free")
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
    const existing = tsIdToProduct.get(tsId);

    if (!existing) {
      toCreate.push({ ts, level, price, mrp });
    } else if (
      updateExistingPrices &&
      (Number(existing.price) !== price || Number(existing.mrp) !== mrp || Boolean(existing.is_free) !== (price === 0))
    ) {
      toUpdate.push({ productId: existing.id, price, mrp });
    } else {
      skippedCount += 1;
    }
  }

  // 3. Batch-create missing Store products (parallel batches of 10)
  let createdCount = 0;
  const BATCH_SIZE = 10;
  for (let i = 0; i < toCreate.length; i += BATCH_SIZE) {
    const batch = toCreate.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(({ ts, level, price, mrp }) =>
        Product.create({
          title: String(ts.title || "Practice Test Series").trim(),
          description:
            String(ts.description || "").trim() ||
            `${level} level ${ts.subject || ts.category || "Exam"} mock test series covering ${ts.topic || ts.title} with detailed step-by-step solutions.`,
          price,
          mrp,
          productType: "test_series",
          category: String(ts.category || "General").trim() || "General",
          subject: String(ts.subject || "").trim(),
          topic: String(ts.topic || "").trim(),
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

  // 4. Batch-update existing Store product prices if requested
  let updatedCount = 0;
  for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
    const batch = toUpdate.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(({ productId, price, mrp }) =>
        supabase
          .from("products")
          .update({
            price,
            mrp,
            is_free: price === 0,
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
    pricing,
  };
}
