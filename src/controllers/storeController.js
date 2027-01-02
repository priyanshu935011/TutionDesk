import crypto from "crypto";
import axios from "axios";
import mongoose from "../utils/idValidator.js";
import Product from "../models/Product.js";
import StudentPass from "../models/StudentPass.js";
import { verifyJwtToken } from "../utils/jwtHelper.js";
import Order from "../models/Order.js";
import StudentAddress from "../models/StudentAddress.js";
import TestSeries from "../models/TestSeries.js";
import { supabase } from "../utils/supabase.js";
import Note from "../models/Note.js";
import Student from "../models/Student.js";
import SystemSetting from "../models/SystemSetting.js";
import cloudinary from "../utils/cloudinary.js";
import { getCashfreeConfig, checkCashfreeOrderStatus, verifyCashfreeOrderWithRetry } from "./paymentController.js";
import { fulfillStudentPremiumPayment } from "./studentD2cController.js";
import { callGeminiApi, extractJsonFromText } from "../services/aiService.js";
import { clearCachePattern, deleteCache, getOrSetSWR } from "../utils/cache.js";
import { captureEvent } from "../utils/telemetry.js";
import {
  getStudentPassAccessState,
  getEffectivePurchasedProductIds,
  invalidateStudentPassCaches,
} from "../services/passAccessService.js";
import {
  getTestSeriesDifficultyPricing,
  syncAllTestSeriesToStore,
} from "../services/storeSyncService.js";
import {
  cloneStoreFlashcardDeckForStudent,
  bulkCloneStoreFlashcardDecksForStudent,
} from "../services/flashcardService.js";

const getBaseUrl = (environment) => {
  return environment === "production"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";
};

export const optimizeCloudinaryUrl = (url) => {
  if (!url || typeof url !== "string") return url;
  if (!url.includes("res.cloudinary.com") || url.includes("/upload/w_") || url.includes("/upload/c_") || url.includes("/upload/f_")) {
    return url;
  }
  return url.replace("/upload/", "/upload/w_500,c_scale,f_auto,q_auto/");
};

// -------------------------------------------------------------
// SUPER ADMIN: PRODUCTS MANAGEMENT
// -------------------------------------------------------------

export const extractCleanIds = (raw) => {
  if (!raw) return [];
  const results = [];
  const processItem = (item) => {
    if (!item) return;
    if (Array.isArray(item)) {
      item.forEach(processItem);
      return;
    }
    if (typeof item === "object") {
      const id = item._id || item.id;
      if (id) processItem(id);
      return;
    }
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (!trimmed) return;
      if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed);
          processItem(parsed);
          return;
        } catch (_) {}
      }
      const clean = trimmed.replace(/^[\["']+|[\]"']+$/g, "").trim();
      if (clean && !results.includes(clean)) {
        results.push(clean);
      }
    }
  };
  processItem(raw);
  return results;
};

export const parseGoalCategories = (rawCategories, fallbackCategory = "") => {
  const results = [];
  const seen = new Set();

  const addToken = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      val.forEach(addToken);
      return;
    }
    if (typeof val === "object") {
      addToken(val.title || val.name || "");
      return;
    }
    const str = String(val).trim();
    if (!str) return;
    if (str.startsWith("[") && str.endsWith("]")) {
      try {
        const parsed = JSON.parse(str);
        if (Array.isArray(parsed)) {
          parsed.forEach(addToken);
          return;
        }
      } catch (_) {}
    }
    str.split(",").forEach((part) => {
      const clean = part.replace(/^["'\[\]]+|["'\[\]]+$/g, "").trim();
      const key = clean.toLowerCase();
      if (clean && !seen.has(key)) {
        seen.add(key);
        results.push(clean);
      }
    });
  };

  addToken(rawCategories);
  if (results.length === 0) {
    addToken(fallbackCategory);
  }
  return results;
};

export const serializeGoalCategories = (goals) => {
  const clean = parseGoalCategories(goals);
  return clean.length > 0 ? clean.join(", ") : "General";
};

export const productMatchesCategory = (productCategory, targetCategory) => {
  const target = String(targetCategory || "").trim().toLowerCase();
  if (!target || target === "all" || target === "all categories") return true;
  const goals = parseGoalCategories(productCategory);
  return goals.some((g) => g.toLowerCase() === target);
};

export const inferProductDifficulty = (row = {}) => {
  const explicit = String(row.difficulty || "").trim();
  if (explicit) {
    const low = explicit.toLowerCase();
    if (low === "easy") return "Easy";
    if (low === "medium" || low === "moderate") return "Medium";
    if (low === "hard" || low === "difficult") return "Hard";
  }
  const pType = String(row.product_type || row.productType || "").toLowerCase();
  if (pType && pType !== "test_series") return "";
  const haystack = `${row.title || ""} ${row.description || ""}`;
  if (/\(\s*hard\b|\bhard\s*(?:practice|test|level|difficulty)\b/i.test(haystack)) return "Hard";
  if (/\(\s*medium\b|\bmedium\s*(?:practice|test|level|difficulty)\b|\bmoderate\b/i.test(haystack)) return "Medium";
  if (/\(\s*easy\b|\beasy\s*(?:practice|test|level|difficulty)\b/i.test(haystack)) return "Easy";
  if (/\bhard\b/i.test(String(row.title || ""))) return "Hard";
  if (/\bmedium\b/i.test(String(row.title || ""))) return "Medium";
  if (/\beasy\b/i.test(String(row.title || ""))) return "Easy";
  return "";
};

const seededShuffle = (arr, seedInput) => {
  const out = [...arr];
  let s = (Math.abs(parseInt(seedInput, 10) || 1) % 2147483647) || 1;
  const nextRand = () => {
    s = (s * 48271) % 2147483647;
    return (s - 1) / 2147483646;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

const gcd = (a, b) => {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x;
};

const pickCoprimeStep = (seedNum, mod) => {
  if (mod <= 2) return 1;
  let step = (seedNum % (mod - 1)) + 1;
  while (gcd(step, mod) !== 1) {
    step = (step % (mod - 1)) + 1;
  }
  return step;
};

const formatProductTypeLabel = (rawType = "") => {
  const key = String(rawType || "").trim().toLowerCase();
  if (!key || key === "notes") return "Chapter Notes";
  if (key === "flashcards" || key === "flashcard") return "Flashcards";
  if (key === "pyqs" || key === "pyq") return "PYQs";
  if (key === "mind_maps" || key === "mindmaps" || key === "mind_map") return "Mind Maps";
  if (key === "formulas" || key === "formula") return "Formulas";
  if (key === "test_series") return "Test Series";
  if (key === "bundle") return "Bundle";
  if (key === "digital") return "Digital Notes";
  return key
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
};

const extractFlashcardDeckId = (item = {}) => {
  const url = String(item.digitalFileUrl || item.digital_file_url || "").trim();
  if (url.toLowerCase().startsWith("flashcard_deck:")) {
    return url.slice("flashcard_deck:".length).trim();
  }
  return "";
};

const resolveUnlockedNotePdfUrl = (item = {}) => {
  const pType = String(item.productType || item.product_type || "").toLowerCase();
  if (pType === "flashcards" || pType === "flashcard" || extractFlashcardDeckId(item)) {
    return "";
  }
  if (item.notesPdfUrl) return item.notesPdfUrl;
  if (pType !== "test_series" && pType !== "offline" && item.digitalFileUrl) {
    return item.digitalFileUrl;
  }
  return "";
};

const resolveUnlockedNoteType = (item = {}) => {
  const explicit = String(item.notesType || item.notes_type || "").trim();
  const pType = String(item.productType || item.product_type || "").toLowerCase();
  if (explicit && (explicit.toLowerCase() !== "chapter notes" || pType === "notes" || !pType)) {
    return explicit;
  }
  return formatProductTypeLabel(pType);
};

const mapSupabaseProductRow = (r) => ({
  _id: r.id,
  id: r.id,
  title: r.title || "",
  description: r.description || "",
  price: Number(r.price ?? 0),
  mrp: Number(r.mrp ?? r.price ?? 0),
  productType: r.product_type || "test_series",
  difficulty: inferProductDifficulty(r),
  category: r.category || "General",
  categories: parseGoalCategories(r.category),
  subject: r.subject || "",
  topic: r.topic || "",
  thumbnail: optimizeCloudinaryUrl(r.thumbnail || ""),
  images: Array.isArray(r.images) ? r.images.map(optimizeCloudinaryUrl) : [],
  isDigital: r.is_digital !== false,
  isFree: Boolean(r.is_free) || Number(r.price ?? 0) === 0,
  status: r.status || "active",
  featured: Boolean(r.featured),
  testSeriesIds: extractCleanIds(r.test_series_ids),
  notesPdfUrl: r.notes_pdf_url || "",
  notesTitle: r.notes_title || "",
  notesType: r.notes_type || "Chapter Notes",
  allowPreview: Boolean(r.allow_preview),
  previewPages: r.preview_pages || "",
  digitalFileUrl: r.digital_file_url || "",
  bundleItems: extractCleanIds(r.bundle_items),
  stockQuantity: r.stock_quantity ?? 100,
  weightKg: r.weight_kg ?? 0.5,
  sku: r.sku || "",
  rating: r.rating !== undefined && r.rating !== null ? Number(r.rating) : null,
  studentsEnrolled: r.students_enrolled !== undefined && r.students_enrolled !== null ? Number(r.students_enrolled) : null,
  createdBy: r.created_by || null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const fetchAllProductsPaginated = async ({ type, status, search, sortFeaturedFirst = false } = {}) => {
  const allRows = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 5000; offset += pageSize) {
    let q = supabase.from("products").select("*");
    if (sortFeaturedFirst) {
      q = q.order("featured", { ascending: false }).order("created_at", { ascending: false });
    } else {
      q = q.order("created_at", { ascending: false });
    }
    if (type && type !== "all") q = q.eq("product_type", type);
    if (status && status !== "all") q = q.eq("status", status);
    if (search && search.trim()) q = q.ilike("title", `%${search.trim()}%`);

    const { data: chunk, error } = await q.range(offset, offset + pageSize - 1);
    if (error) throw error;
    if (!chunk || chunk.length === 0) break;
    allRows.push(...chunk);
    if (chunk.length < pageSize) break;
  }
  return allRows.map(mapSupabaseProductRow);
};

export const getAdminProducts = async (req, res) => {
  try {
    const { type, category, status, search } = req.query;
    const isPaginated =
      req.query.paginated === "true" ||
      req.query.page !== undefined ||
      req.query.limit !== undefined;

    if (isPaginated) {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
      const offset = (page - 1) * limit;
      const safeSearch = String(search || "").replace(/[%(),]/g, " ").trim();
      const safeCategory = String(category || "").replace(/[%(),]/g, " ").trim();

      let q = supabase
        .from("products")
        .select("*", { count: "exact" })
        .order("created_at", { ascending: false });

      if (type && type !== "all") q = q.eq("product_type", type);
      if (status && status !== "all") q = q.eq("status", status);
      if (safeCategory && safeCategory.toLowerCase() !== "all") {
        q = q.ilike("category", `%${safeCategory}%`);
      }
      if (safeSearch) {
        q = q.or(
          [
            `title.ilike.%${safeSearch}%`,
            `subject.ilike.%${safeSearch}%`,
            `topic.ilike.%${safeSearch}%`,
            `category.ilike.%${safeSearch}%`,
            `sku.ilike.%${safeSearch}%`,
          ].join(",")
        );
      }

      const { data: rows, error, count } = await q.range(offset, offset + limit - 1);
      if (error) throw error;

      const mapped = (rows || []).map(mapSupabaseProductRow);
      const total = Number(count ?? mapped.length);
      return res.json({
        products: mapped,
        total,
        page,
        limit,
        hasMore: offset + mapped.length < total,
      });
    }

    const products = await fetchAllProductsPaginated({ type, status, search });
    const filteredProducts =
      category && category !== "all"
        ? products.filter((p) => productMatchesCategory(p.category, category))
        : products;

    res.json({ products: filteredProducts });
  } catch (err) {
    console.error("getAdminProducts error:", err);
    res.status(500).json({ message: "Failed to fetch products", error: err.message });
  }
};

export const getLockedTestSeries = async (req, res) => {
  try {
    // Lightweight column projection (exclude `questions` JSONB) to avoid Postgres 57014 timeouts
    const { data: rows, error } = await supabase
      .from("test_series")
      .select("id, title, category, subject, topic, difficulty, total_marks, is_locked, is_global")
      .order("title", { ascending: true })
      .limit(2000);

    if (error) throw error;

    res.json({
      testSeries: (rows || []).map((t) => ({
        id: t.id,
        _id: t.id,
        title: t.title,
        category: t.category,
        subject: t.subject || "General",
        topic: t.topic || "General",
        difficulty: t.difficulty || "Medium",
        totalMarks: t.total_marks,
        questionsCount: Math.round((Number(t.total_marks) || 0) / 4),
        isLocked: !!t.is_locked,
        isGlobal: !!t.is_global,
      })),
    });
  } catch (err) {
    console.error("getLockedTestSeries error:", err);
    res.status(500).json({ message: "Failed to fetch test series", error: err.message });
  }
};

export const getAdminTestSeriesPricing = async (req, res) => {
  try {
    const pricing = await getTestSeriesDifficultyPricing();
    return res.json({ success: true, pricing });
  } catch (err) {
    console.error("getAdminTestSeriesPricing error:", err);
    return res.status(500).json({ message: "Failed to fetch pricing", error: err.message });
  }
};

export const syncAdminTestSeriesToStore = async (req, res) => {
  try {
    const { pricing, updateExistingPrices = true } = req.body || {};
    const result = await syncAllTestSeriesToStore({
      pricing,
      updateExistingPrices: updateExistingPrices !== false,
    });
    return res.json({
      success: true,
      message: `Synced ${result.totalTestSeries} test series: ${result.createdCount} added to Store, ${result.updatedCount} prices updated.`,
      ...result,
    });
  } catch (err) {
    console.error("syncAdminTestSeriesToStore error:", err);
    return res.status(500).json({ message: "Failed to sync test series to store", error: err.message });
  }
};

export const getAdminFlashcardsPricing = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "store_settings" });
    const saved = setting?.value?.flashcardsGlobalPricing || {};
    const pricing = {
      price: Number(saved.price ?? 0),
      mrp: Number(saved.mrp ?? 99),
      isFree: saved.isFree !== undefined ? Boolean(saved.isFree) : Number(saved.price ?? 0) <= 0,
    };
    const { count } = await supabase
      .from("products")
      .select("id", { count: "exact", head: true })
      .eq("product_type", "flashcards");
    return res.json({
      success: true,
      pricing,
      totalFlashcardsProducts: count || 0,
    });
  } catch (err) {
    console.error("getAdminFlashcardsPricing error:", err);
    return res.status(500).json({ message: "Failed to fetch flashcards pricing", error: err.message });
  }
};

export const updateAdminFlashcardsPricing = async (req, res) => {
  try {
    const { price = 0, mrp = 99, isFree, updateExistingPrices = true } = req.body || {};
    const resolvedIsFree = isFree === true || isFree === "true" || Number(price) <= 0;
    const resolvedPrice = resolvedIsFree ? 0 : Math.max(0, Number(price) || 0);
    const resolvedMrp = Math.max(resolvedPrice, Number(mrp) || resolvedPrice);

    const nextPricing = {
      price: resolvedPrice,
      mrp: resolvedMrp,
      isFree: resolvedIsFree,
      updatedAt: new Date().toISOString(),
    };

    let setting = await SystemSetting.findOne({ key: "store_settings" });
    if (!setting) {
      setting = await SystemSetting.create({
        key: "store_settings",
        value: { flashcardsGlobalPricing: nextPricing },
      });
    } else {
      setting.value = { ...(setting.value || {}), flashcardsGlobalPricing: nextPricing };
      await setting.save();
    }

    let updatedCount = 0;
    if (updateExistingPrices !== false) {
      const { data: updatedRows, error: updErr } = await supabase
        .from("products")
        .update({
          price: resolvedPrice,
          mrp: resolvedMrp,
          is_free: resolvedIsFree,
          updated_at: new Date().toISOString(),
        })
        .eq("product_type", "flashcards")
        .select("id");

      if (updErr) throw updErr;
      updatedCount = Array.isArray(updatedRows) ? updatedRows.length : 0;
      await clearCachePattern("store:*").catch(() => {});
    }

    return res.json({
      success: true,
      message:
        updateExistingPrices !== false
          ? `Global flashcards pricing saved and applied to ${updatedCount} flashcard product(s).`
          : "Global flashcards pricing saved for future products.",
      pricing: nextPricing,
      updatedCount,
    });
  } catch (err) {
    console.error("updateAdminFlashcardsPricing error:", err);
    return res.status(500).json({ message: "Failed to update flashcards pricing", error: err.message });
  }
};

export const getMindmapById = async (req, res) => {
  try {
    const id = String(req.params.id || "").replace(/^mindmap:/i, "").trim();
    if (!id) {
      return res.status(400).json({ message: "Mindmap ID is required" });
    }
    const cacheKey = `store:mindmap:${id}`;
    const mindmap = await getOrSetSWR(
      cacheKey,
      async () => {
        const { data, error } = await supabase
          .from("mindmaps")
          .select("*")
          .eq("id", id)
          .maybeSingle();
        if (error) throw error;
        return data || null;
      },
      600
    );
    if (!mindmap) {
      return res.status(404).json({ message: "Mind map not found" });
    }
    return res.json({ success: true, mindmap });
  } catch (err) {
    console.error("getMindmapById error:", err);
    return res.status(500).json({ message: "Failed to load mind map", error: err.message });
  }
};

export const upsertAdminMindmap = async (req, res) => {
  try {
    const id = req.params.id ? String(req.params.id).trim() : null;
    const { title, goal = "Class 10", subject = "", topic = "", treeData, tree_data } = req.body || {};
    const tree = treeData || tree_data;
    if (!title || !tree || typeof tree !== "object") {
      return res.status(400).json({ message: "title and treeData object are required" });
    }
    const countNodes = (node) => {
      if (!node || typeof node !== "object") return 0;
      const kids = Array.isArray(node.children) ? node.children : [];
      return 1 + kids.reduce((acc, c) => acc + countNodes(c), 0);
    };
    const now = new Date().toISOString();
    const payload = {
      title: String(title).trim(),
      goal: String(goal || "Class 10").trim(),
      subject: String(subject || "").trim(),
      topic: String(topic || "").trim(),
      tree_data: tree,
      node_count: countNodes(tree),
      updated_at: now,
    };

    let saved;
    if (id) {
      const { data, error } = await supabase
        .from("mindmaps")
        .update(payload)
        .eq("id", id)
        .select("*")
        .single();
      if (error) throw error;
      saved = data;
      await deleteCache(`store:mindmap:${id}`).catch(() => {});
    } else {
      const { data, error } = await supabase
        .from("mindmaps")
        .insert({ ...payload, created_at: now })
        .select("*")
        .single();
      if (error) throw error;
      saved = data;
    }

    return res.json({ success: true, mindmap: saved });
  } catch (err) {
    console.error("upsertAdminMindmap error:", err);
    return res.status(500).json({ message: "Failed to save mind map", error: err.message });
  }
};

export const getAdminMindmapsPricing = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "store_settings" });
    const saved = setting?.value?.mindmapsGlobalPricing || {};
    const pricing = {
      price: Number(saved.price ?? 0),
      mrp: Number(saved.mrp ?? 49),
      isFree: saved.isFree !== undefined ? Boolean(saved.isFree) : Number(saved.price ?? 0) <= 0,
    };
    const { count } = await supabase
      .from("products")
      .select("id", { count: "exact", head: true })
      .eq("product_type", "mind_maps");
    return res.json({
      success: true,
      pricing,
      totalMindmapsProducts: count || 0,
    });
  } catch (err) {
    console.error("getAdminMindmapsPricing error:", err);
    return res.status(500).json({ message: "Failed to fetch mind maps pricing", error: err.message });
  }
};

export const updateAdminMindmapsPricing = async (req, res) => {
  try {
    const { price = 0, mrp = 49, isFree, updateExistingPrices = true } = req.body || {};
    const resolvedIsFree = isFree === true || isFree === "true" || Number(price) <= 0;
    const resolvedPrice = resolvedIsFree ? 0 : Math.max(0, Number(price) || 0);
    const resolvedMrp = Math.max(resolvedPrice, Number(mrp) || resolvedPrice);

    const nextPricing = {
      price: resolvedPrice,
      mrp: resolvedMrp,
      isFree: resolvedIsFree,
      updatedAt: new Date().toISOString(),
    };

    let setting = await SystemSetting.findOne({ key: "store_settings" });
    if (!setting) {
      setting = await SystemSetting.create({
        key: "store_settings",
        value: { mindmapsGlobalPricing: nextPricing },
      });
    } else {
      setting.value = { ...(setting.value || {}), mindmapsGlobalPricing: nextPricing };
      await setting.save();
    }

    let updatedCount = 0;
    if (updateExistingPrices !== false) {
      const { data: updatedRows, error: updErr } = await supabase
        .from("products")
        .update({
          price: resolvedPrice,
          mrp: resolvedMrp,
          is_free: resolvedIsFree,
          updated_at: new Date().toISOString(),
        })
        .eq("product_type", "mind_maps")
        .select("id");

      if (updErr) throw updErr;
      updatedCount = Array.isArray(updatedRows) ? updatedRows.length : 0;
      await clearCachePattern("store:*").catch(() => {});
    }

    return res.json({
      success: true,
      message:
        updateExistingPrices !== false
          ? `Global mind maps pricing saved and applied to ${updatedCount} mind map product(s).`
          : "Global mind maps pricing saved for future products.",
      pricing: nextPricing,
      updatedCount,
    });
  } catch (err) {
    console.error("updateAdminMindmapsPricing error:", err);
    return res.status(500).json({ message: "Failed to update mind maps pricing", error: err.message });
  }
};

export const getAdminProductTypesPricing = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "store_settings" });
    const val = setting?.value || {};
    const saved = { ...(val.productTypesGlobalPricing || {}) };
    if (!saved.flashcards && val.flashcardsGlobalPricing) {
      saved.flashcards = val.flashcardsGlobalPricing;
    }
    if (!saved.mind_maps && val.mindmapsGlobalPricing) {
      saved.mind_maps = val.mindmapsGlobalPricing;
    }

    // Count all products grouped by product_type and notes_type (paginated to handle >1000 rows)
    const countsByType = {};
    const countsByNotesType = {};
    const pageSize = 1000;
    let from = 0;
    while (true) {
      const { data: rows, error } = await supabase
        .from("products")
        .select("product_type, notes_type")
        .range(from, from + pageSize - 1);
      if (error) throw error;
      if (!rows || rows.length === 0) break;
      for (const r of rows) {
        const pt = String(r.product_type || "other").trim();
        countsByType[pt] = (countsByType[pt] || 0) + 1;
        if (pt === "notes" && r.notes_type) {
          const nt = String(r.notes_type).trim();
          countsByNotesType[nt] = (countsByNotesType[nt] || 0) + 1;
        }
      }
      if (rows.length < pageSize) break;
      from += pageSize;
    }

    return res.json({
      success: true,
      pricingByType: saved,
      countsByType,
      countsByNotesType,
    });
  } catch (err) {
    console.error("getAdminProductTypesPricing error:", err);
    return res.status(500).json({ message: "Failed to fetch product types pricing", error: err.message });
  }
};

export const updateAdminProductTypesPricing = async (req, res) => {
  try {
    const {
      productType,
      notesType = "",
      price = 0,
      mrp = 49,
      isFree,
      updateExistingPrices = true,
    } = req.body || {};

    const cleanType = String(productType || "").trim();
    const cleanNotesType = String(notesType || "").trim();
    if (!cleanType) {
      return res.status(400).json({ message: "productType is required" });
    }

    const resolvedIsFree = isFree === true || isFree === "true" || Number(price) <= 0;
    const resolvedPrice = resolvedIsFree ? 0 : Math.max(0, Number(price) || 0);
    const resolvedMrp = Math.max(resolvedPrice, Number(mrp) || resolvedPrice);

    const nextPricing = {
      price: resolvedPrice,
      mrp: resolvedMrp,
      isFree: resolvedIsFree,
      updatedAt: new Date().toISOString(),
    };

    const pricingKey = cleanNotesType ? `${cleanType}::${cleanNotesType}` : cleanType;

    let setting = await SystemSetting.findOne({ key: "store_settings" });
    const prevVal = setting?.value || {};
    const nextMap = { ...(prevVal.productTypesGlobalPricing || {}), [pricingKey]: nextPricing };
    const nextVal = { ...prevVal, productTypesGlobalPricing: nextMap };
    if (cleanType === "flashcards" && !cleanNotesType) {
      nextVal.flashcardsGlobalPricing = nextPricing;
    }
    if (cleanType === "mind_maps" && !cleanNotesType) {
      nextVal.mindmapsGlobalPricing = nextPricing;
    }

    if (!setting) {
      setting = await SystemSetting.create({ key: "store_settings", value: nextVal });
    } else {
      setting.value = nextVal;
      await setting.save();
    }

    let updatedCount = 0;
    if (updateExistingPrices !== false) {
      let query = supabase
        .from("products")
        .update({
          price: resolvedPrice,
          mrp: resolvedMrp,
          is_free: resolvedIsFree,
          updated_at: new Date().toISOString(),
        })
        .eq("product_type", cleanType);

      if (cleanNotesType) {
        query = query.eq("notes_type", cleanNotesType);
      }

      const { data: updatedRows, error: updErr } = await query.select("id");
      if (updErr) throw updErr;
      updatedCount = Array.isArray(updatedRows) ? updatedRows.length : 0;
      await clearCachePattern("store:*").catch(() => {});
    }

    const label = cleanNotesType || cleanType.replace(/_/g, " ");
    return res.json({
      success: true,
      message:
        updateExistingPrices !== false
          ? `Global pricing for "${label}" saved and applied to ${updatedCount} product(s).`
          : `Global pricing for "${label}" saved for future products.`,
      pricingKey,
      pricing: nextPricing,
      updatedCount,
    });
  } catch (err) {
    console.error("updateAdminProductTypesPricing error:", err);
    return res.status(500).json({ message: "Failed to update product type pricing", error: err.message });
  }
};

export const createAdminProduct = async (req, res) => {
  try {
    const {
      title,
      description,
      price,
      mrp,
      productType,
      category,
      categories,
      subject,
      topic,
      thumbnail,
      images,
      isDigital,
      isFree,
      status,
      featured,
      testSeriesIds,
      notesPdfUrl,
      notesTitle,
      notesType,
      allowPreview,
      previewPages,
      digitalFileUrl,
      bundleItems,
      stockQuantity,
      weightKg,
      sku,
      rating,
      studentsEnrolled,
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ message: "Product title is required" });
    }
    if (price === undefined || price === null || isNaN(Number(price))) {
      return res.status(400).json({ message: "A valid price is required" });
    }

    let resolvedThumbnail = thumbnail || "";
    const thumbFile = req.files?.thumbnailFile?.[0] || (req.file?.fieldname === "thumbnailFile" ? req.file : null);
    if (thumbFile && thumbFile.buffer) {
      try {
        const b64 = `data:${thumbFile.mimetype || "image/jpeg"};base64,${thumbFile.buffer.toString("base64")}`;
        const uploadRes = await cloudinary.uploader.upload(b64, {
          resource_type: "image",
          folder: "store_thumbnails",
        });
        resolvedThumbnail = uploadRes.secure_url || uploadRes.url || resolvedThumbnail;
      } catch (thumbErr) {
        console.warn("Cloudinary thumbnail upload warning:", thumbErr.message);
      }
    }

    let resolvedPdfUrl = notesPdfUrl || "";
    // Handle PDF upload if multipart file was provided
    const pdfFile = req.files?.notesFile?.[0] || (req.file?.fieldname === "notesFile" ? req.file : null);
    if (pdfFile && pdfFile.buffer) {
      try {
        const b64 = `data:${pdfFile.mimetype || "application/pdf"};base64,${pdfFile.buffer.toString("base64")}`;
        const uploadRes = await cloudinary.uploader.upload(b64, {
          resource_type: "raw",
          folder: "store_notes",
        });
        resolvedPdfUrl = uploadRes.secure_url || uploadRes.url || resolvedPdfUrl;
      } catch (uploadErr) {
        console.warn("Cloudinary notes upload warning:", uploadErr.message);
      }
    }

    const resolvedProductType = productType || "test_series";
    const resolvedIsDigital =
      isDigital !== undefined ? (isDigital === true || isDigital === "true") : resolvedProductType !== "offline";
    const resolvedIsFree = isFree === true || isFree === "true" || Number(price) === 0;

    const parsedTestSeriesIds = extractCleanIds(testSeriesIds);
    const parsedBundleItems = extractCleanIds(bundleItems);

    const parsedRating =
      rating !== undefined && rating !== null && String(rating).trim() !== "" && !isNaN(Number(rating))
        ? Math.max(0, Math.min(5, parseFloat(Number(rating).toFixed(1))))
        : null;
    const parsedStudentsEnrolled =
      studentsEnrolled !== undefined && studentsEnrolled !== null && String(studentsEnrolled).trim() !== "" && !isNaN(Number(studentsEnrolled))
        ? Math.max(0, parseInt(studentsEnrolled, 10))
        : null;

    const resolvedGoals = parseGoalCategories(categories, category);
    const resolvedCategoryStr = serializeGoalCategories(resolvedGoals);

    const product = await Product.create({
      title: title.trim(),
      description: description || "",
      price: resolvedIsFree ? 0 : Number(price),
      mrp: Number(mrp || price),
      productType: resolvedProductType,
      category: resolvedCategoryStr,
      subject: (subject || "").trim(),
      topic: (topic || "").trim(),
      thumbnail: resolvedThumbnail || "",
      images: Array.isArray(images) ? images : [],
      isDigital: resolvedIsDigital,
      isFree: resolvedIsFree,
      status: status || "active",
      featured: featured === true || featured === "true",
      testSeriesIds: parsedTestSeriesIds,
      notesPdfUrl: resolvedPdfUrl,
      notesTitle: notesTitle || title.trim(),
      notesType: (notesType && String(notesType).trim()) || "Chapter Notes",
      allowPreview: allowPreview === true || allowPreview === "true",
      previewPages: String(previewPages || "").trim(),
      digitalFileUrl: digitalFileUrl || "",
      bundleItems: parsedBundleItems,
      stockQuantity: Number(stockQuantity || 100),
      weightKg: Number(weightKg || 0.5),
      sku: sku || `SKU-${Date.now().toString().slice(-6)}`,
      rating: parsedRating,
      studentsEnrolled: parsedStudentsEnrolled,
      createdBy: req.user?._id || null,
    });

    res.status(201).json({
      message: "Product created successfully",
      product,
    });
  } catch (err) {
    console.error("createAdminProduct error:", err);
    res.status(500).json({ message: "Failed to create product", error: err.message });
  }
};

export const updateAdminProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = { ...req.body };

    // Handle optional thumbnail image upload
    const thumbFile = req.files?.thumbnailFile?.[0] || (req.file?.fieldname === "thumbnailFile" ? req.file : null);
    if (thumbFile && thumbFile.buffer) {
      try {
        const b64 = `data:${thumbFile.mimetype || "image/jpeg"};base64,${thumbFile.buffer.toString("base64")}`;
        const uploadRes = await cloudinary.uploader.upload(b64, {
          resource_type: "image",
          folder: "store_thumbnails",
        });
        updateData.thumbnail = uploadRes.secure_url || uploadRes.url;
      } catch (uploadErr) {
        console.warn("Cloudinary thumbnail upload warning:", uploadErr.message);
      }
    }

    // Handle optional PDF notes file replacement
    const pdfFile = req.files?.notesFile?.[0] || (req.file?.fieldname === "notesFile" ? req.file : null);
    if (pdfFile && pdfFile.buffer) {
      try {
        const b64 = `data:${pdfFile.mimetype || "application/pdf"};base64,${pdfFile.buffer.toString("base64")}`;
        const uploadRes = await cloudinary.uploader.upload(b64, {
          resource_type: "raw",
          folder: "store_notes",
        });
        updateData.notesPdfUrl = uploadRes.secure_url || uploadRes.url;
      } catch (uploadErr) {
        console.warn("Cloudinary notes upload warning:", uploadErr.message);
      }
    }

    if (updateData.categories !== undefined || updateData.category !== undefined) {
      const resolvedGoals = parseGoalCategories(updateData.categories, updateData.category);
      updateData.category = serializeGoalCategories(resolvedGoals);
      delete updateData.categories;
    }

    if (updateData.testSeriesIds !== undefined) {
      updateData.testSeriesIds = extractCleanIds(updateData.testSeriesIds);
    }

    if (updateData.bundleItems !== undefined) {
      updateData.bundleItems = extractCleanIds(updateData.bundleItems);
    }

    if (updateData.isDigital !== undefined) {
      updateData.isDigital = updateData.isDigital === true || updateData.isDigital === "true";
    }
    if (updateData.featured !== undefined) {
      updateData.featured = updateData.featured === true || updateData.featured === "true";
    }
    if (updateData.allowPreview !== undefined) {
      updateData.allowPreview = updateData.allowPreview === true || updateData.allowPreview === "true";
    }
    if (updateData.previewPages !== undefined) {
      updateData.previewPages = String(updateData.previewPages || "").trim();
    }
    if (updateData.isFree !== undefined) {
      updateData.isFree = updateData.isFree === true || updateData.isFree === "true" || Number(updateData.price) === 0;
      if (updateData.isFree) updateData.price = 0;
    }
    if (updateData.topic !== undefined) {
      updateData.topic = (updateData.topic || "").trim();
    }

    if (updateData.price !== undefined) updateData.price = Number(updateData.price);
    if (updateData.mrp !== undefined) updateData.mrp = Number(updateData.mrp);
    if (updateData.stockQuantity !== undefined) updateData.stockQuantity = Number(updateData.stockQuantity);
    if (updateData.weightKg !== undefined) updateData.weightKg = Number(updateData.weightKg);

    if (updateData.rating !== undefined) {
      updateData.rating =
        updateData.rating !== null && String(updateData.rating).trim() !== "" && !isNaN(Number(updateData.rating))
          ? Math.max(0, Math.min(5, parseFloat(Number(updateData.rating).toFixed(1))))
          : null;
    }
    if (updateData.studentsEnrolled !== undefined) {
      updateData.studentsEnrolled =
        updateData.studentsEnrolled !== null && String(updateData.studentsEnrolled).trim() !== "" && !isNaN(Number(updateData.studentsEnrolled))
          ? Math.max(0, parseInt(updateData.studentsEnrolled, 10))
          : null;
    }

    const product = await Product.findByIdAndUpdate(id, updateData, { new: true });
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    res.json({ message: "Product updated successfully", product });
  } catch (err) {
    console.error("updateAdminProduct error:", err);
    res.status(500).json({ message: "Failed to update product", error: err.message });
  }
};

export const deleteAdminProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const product = await Product.findByIdAndDelete(id);
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }
    res.json({ message: "Product deleted successfully" });
  } catch (err) {
    console.error("deleteAdminProduct error:", err);
    res.status(500).json({ message: "Failed to delete product", error: err.message });
  }
};

export const generateProductDescription = async (req, res) => {
  try {
    const { title, productType, category, details } = req.body;
    if (!title) {
      return res.status(400).json({ message: "Product title is required to generate description" });
    }

    const prompt = `You are a high-performing e-commerce copywriter specialized in educational courses, test series, notes, and study books.
Write an enticing, structured, and conversion-focused product description for:
- Title: "${title}"
- Product Type: "${productType || "Test Series"}"
- Target Category / Exam: "${category || "General"}"
- Additional Context / Details: "${details || "High-quality academic preparation material"}"

Include:
1. An engaging 2-3 sentence overview highlighting student benefit and exam readiness.
2. "Key Highlights" (4-5 bullet points covering syllabus coverage, real exam pattern, question variety, and self-assessment).
3. "Who is this for?" (1 sentence specifying target grade/aspirants).
4. "What you receive" (clarity on instant digital access or physical doorstep delivery).

Keep the tone encouraging, professional, and crisp. Use clean markdown formatting with headers and bold text.`;

    const generated = await callGeminiApi({
      prompt,
      systemInstruction: "You are an elite educational copywriter for student test series and study material stores.",
      temperature: 0.4,
    });

    res.json({ description: generated || "" });
  } catch (err) {
    console.error("generateProductDescription error:", err);
    res.status(500).json({ message: "Failed to generate AI description", error: err.message });
  }
};

// -------------------------------------------------------------
// SUPER ADMIN: ORDERS & FULFILLMENT
// -------------------------------------------------------------

export const getAdminOrders = async (req, res) => {
  try {
    const { paymentStatus, fulfillmentStatus, search } = req.query;
    const filter = {};

    if (paymentStatus && paymentStatus !== "all") filter.paymentStatus = paymentStatus;
    if (fulfillmentStatus && fulfillmentStatus !== "all") filter.fulfillmentStatus = fulfillmentStatus;
    if (search && search.trim()) {
      filter.$or = [
        { orderNumber: { $regex: search.trim(), $options: "i" } },
        { studentName: { $regex: search.trim(), $options: "i" } },
        { studentPhone: { $regex: search.trim(), $options: "i" } },
        { studentEmail: { $regex: search.trim(), $options: "i" } },
      ];
    }

    const orders = await Order.find(filter).sort({ createdAt: -1 });
    res.json({ orders: orders || [] });
  } catch (err) {
    console.error("getAdminOrders error:", err);
    res.status(500).json({ message: "Failed to fetch orders", error: err.message });
  }
};

export const updateOrderTracking = async (req, res) => {
  try {
    const { id } = req.params;
    const { carrier, trackingNumber, trackingUrl, fulfillmentStatus, adminNotes } = req.body;

    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    if (carrier !== undefined) order.carrier = carrier;
    if (trackingNumber !== undefined) order.trackingNumber = trackingNumber;
    if (trackingUrl !== undefined) order.trackingUrl = trackingUrl;
    if (adminNotes !== undefined) order.adminNotes = adminNotes;

    if (fulfillmentStatus) {
      order.fulfillmentStatus = fulfillmentStatus;
      if (fulfillmentStatus === "shipped" && !order.shippedAt) {
        order.shippedAt = new Date();
      }
      if (fulfillmentStatus === "delivered" && !order.deliveredAt) {
        order.deliveredAt = new Date();
      }
    }

    await order.save();
    res.json({ message: "Order tracking updated successfully", order });
  } catch (err) {
    console.error("updateOrderTracking error:", err);
    res.status(500).json({ message: "Failed to update tracking", error: err.message });
  }
};

// -------------------------------------------------------------
// SUPER ADMIN: ANALYTICS & TRANSACTIONS
// -------------------------------------------------------------

export const getAdminAnalytics = async (req, res) => {
  try {
    const { period, startDate, endDate } = req.query; // "day", "week", "month", "year", "custom"
    const now = new Date();
    let filterStart = new Date();

    if (period === "day") {
      filterStart.setHours(0, 0, 0, 0);
    } else if (period === "week") {
      filterStart.setDate(now.getDate() - 7);
    } else if (period === "year") {
      filterStart.setFullYear(now.getFullYear() - 1);
    } else if (period === "custom" && startDate) {
      filterStart = new Date(startDate);
    } else {
      // default "month"
      filterStart.setDate(now.getDate() - 30);
    }

    let filterEnd = now;
    if (period === "custom" && endDate) {
      filterEnd = new Date(endDate);
      filterEnd.setHours(23, 59, 59, 999);
    }

    const allOrders = await Order.find({
      paymentStatus: "paid",
    });

    const filteredOrders = (allOrders || []).filter((o) => {
      const orderDate = new Date(o.createdAt || o.created_at);
      return orderDate >= filterStart && orderDate <= filterEnd;
    });

    let totalRevenue = 0;
    let digitalSales = 0;
    let offlineSales = 0;
    const productSalesMap = {};

    filteredOrders.forEach((o) => {
      const amt = Number(o.totalAmount || 0);
      totalRevenue += amt;

      let isOrderOffline = false;
      (o.items || []).forEach((item) => {
        if (item.isDigital === false || item.productType === "offline") {
          isOrderOffline = true;
        }
        const title = item.title || "Unknown Product";
        productSalesMap[title] = (productSalesMap[title] || 0) + (Number(item.price) * Number(item.quantity || 1));
      });

      if (isOrderOffline) {
        offlineSales += amt;
      } else {
        digitalSales += amt;
      }
    });

    const totalOrders = filteredOrders.length;
    const averageOrderValue = totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;

    // Top products
    const topProducts = Object.entries(productSalesMap)
      .map(([title, revenue]) => ({ title, revenue }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 5);

    res.json({
      period: period || "month",
      totalRevenue,
      totalOrders,
      averageOrderValue,
      digitalSales,
      offlineSales,
      topProducts,
    });
  } catch (err) {
    console.error("getAdminAnalytics error:", err);
    res.status(500).json({ message: "Failed to calculate analytics", error: err.message });
  }
};

export const getAdminTransactions = async (req, res) => {
  try {
    const orders = await Order.find({}).sort({ createdAt: -1 });
    const transactions = (orders || []).map((o) => ({
      id: o._id || o.id,
      orderNumber: o.orderNumber,
      studentName: o.studentName,
      studentPhone: o.studentPhone,
      amount: o.totalAmount,
      currency: o.currency || "INR",
      paymentStatus: o.paymentStatus,
      paymentMethod: o.paymentMethod || "cashfree",
      cfOrderId: o.cfOrderId,
      cfPaymentId: o.cfPaymentId,
      createdAt: o.createdAt || o.created_at,
    }));

    res.json({ transactions });
  } catch (err) {
    console.error("getAdminTransactions error:", err);
    res.status(500).json({ message: "Failed to fetch transactions", error: err.message });
  }
};

const getCachedStoreSettingsDoc = () =>
  getOrSetSWR(
    "store:settings:v1",
    async () => {
      const setting = await SystemSetting.findOne({ key: "store_settings" });
      return setting ? { value: setting.value || {} } : { value: {} };
    },
    { ttlSeconds: 300, staleSeconds: 3600 }
  );

export const getStoreSettings = async (req, res) => {
  try {
    const setting = await getCachedStoreSettingsDoc();
    const defaults = {
      isStoreVisibleInDashboard: true,
      isStoreEnabled: true,
      storeName: "ClassTech Store",
      searchPlaceholder: "Search for Study Material",
      logoUrl: "",
      defaultGoal: "NEET",
      productCategories: [
        { value: "test_series", label: "Test Series", icon: "fi fi-rr-list-check", isDigital: true, isSystem: true },
        { value: "notes", label: "Study Notes", icon: "fi fi-rr-document", isDigital: true, isSystem: true },
        { value: "flashcards", label: "Flashcards", icon: "fi fi-rr-bolt", isDigital: true, isSystem: true },
        { value: "pyqs", label: "PYQs", icon: "fi fi-rr-time-past", isDigital: true, isSystem: false },
        { value: "mind_maps", label: "Mind Maps", icon: "fi fi-rr-sitemap", isDigital: true, isSystem: false },
        { value: "formulas", label: "Formulas", icon: "fi fi-rr-calculator", isDigital: true, isSystem: false },
        { value: "bundle", label: "Combo Bundle", icon: "fi fi-rr-box-alt", isDigital: true, isSystem: true },
        { value: "digital", label: "Other Digital", icon: "fi fi-rr-file", isDigital: true, isSystem: false },
        { value: "offline", label: "Physical Book", icon: "fi fi-rr-truck-side", isDigital: false, isSystem: true },
      ],
      goalsList: [
        { title: "NEET", desc: "UG Medical Entrance", emoji: "🔬" },
        { title: "JEE", desc: "Main & Advanced Engineering", emoji: "⚛️" },
        { title: "Class 10", desc: "Board Exam Prep & Foundation", emoji: "🎓" },
        { title: "Class 12", desc: "Board + CUET Preparation", emoji: "📚" },
        { title: "UG Entrance", desc: "CUET, Nursing & Defense", emoji: "🏛️" },
        { title: "All Categories", desc: "Explore entire store catalog", emoji: "✨" },
      ],
      goalSubjects: {
        "NEET": [
          { name: "Physics", emoji: "⚡", description: "Mechanics, Electrodynamics & Modern Physics" },
          { name: "Chemistry", emoji: "🧪", description: "Organic, Inorganic & Physical Chemistry" },
          { name: "Botany", emoji: "🌿", description: "Plant Physiology, Genetics & Ecology" },
          { name: "Zoology", emoji: "🧬", description: "Human Physiology, Animal Kingdom & Biotech" },
        ],
        "JEE": [
          { name: "Physics", emoji: "⚡", description: "Mechanics, Optics & Thermodynamics" },
          { name: "Chemistry", emoji: "🧪", description: "Physical, Organic & Inorganic" },
          { name: "Mathematics", emoji: "📐", description: "Calculus, Algebra, Coordinate Geometry & Vectors" },
        ],
        "Class 10": [
          { name: "Science", emoji: "🔬", description: "Physics, Chemistry & Biology" },
          { name: "Mathematics", emoji: "📐", description: "Standard & Basic Mathematics" },
          { name: "Social Science", emoji: "🌍", description: "History, Civics, Geography & Economics" },
          { name: "English", emoji: "📖", description: "Literature & Grammar" },
        ],
        "Class 12": [
          { name: "Physics", emoji: "⚡", description: "CBSE & State Board Modules" },
          { name: "Chemistry", emoji: "🧪", description: "CBSE & State Board Modules" },
          { name: "Mathematics", emoji: "📐", description: "Calculus, Vectors & Probability" },
          { name: "Biology", emoji: "🌿", description: "Genetics, Biotech & Reproduction" },
        ],
        "UG Entrance": [
          { name: "General Test", emoji: "🧠", description: "Logical Reasoning & Quantitative Aptitude" },
          { name: "English / Language", emoji: "📖", description: "Reading Comprehension & Vocabulary" },
          { name: "Domain Subjects", emoji: "📚", description: "Commerce, Humanities & Science Domains" },
        ],
        "All Categories": [
          { name: "Physics", emoji: "⚡", description: "All levels" },
          { name: "Chemistry", emoji: "🧪", description: "All levels" },
          { name: "Mathematics", emoji: "📐", description: "All levels" },
          { name: "Biology", emoji: "🌿", description: "All levels" },
        ],
      },
      flashSaleEnabled: true,
      flashSaleTitle: "FLASH SALE",
      flashSaleSubtitle: "STARTS ON 30TH OCT",
      flashSaleHours: 17,
      flashSaleMinutes: 29,
      flashSaleSeconds: 38,
      quickCategories: [
        { emoji: "🎓", title: "UG Entrance\nExams", filterType: "category", filterValue: "UG Entrance", isActive: true },
        { emoji: "🏛️", title: "PG/Govt\nEntrance...", filterType: "category", filterValue: "Govt Exams", isActive: true },
        { emoji: "🏫", title: "School Prep\nBooks", filterType: "category", filterValue: "School Prep", isActive: true },
        { emoji: "✏️", title: "Stationery &\nKits", filterType: "type", filterValue: "offline", isActive: true },
        { emoji: "📝", title: "Test Series\nPacks", filterType: "type", filterValue: "test_series", isActive: true },
        { emoji: "📄", title: "Revision\nPDF Notes", filterType: "type", filterValue: "notes", isActive: true },
      ],
      slides: [
        {
          id: "slide_1",
          headline: "NEET\nMODULES",
          tag: "COMPLETE THEORY & MCQ SETS",
          buttonText: "Order Today!",
          category: "NEET",
          productType: "all",
          theme: "emerald",
          isActive: true,
        },
        {
          id: "slide_2",
          headline: "ALL-INDIA\nTEST SERIES",
          tag: "EXAM MOCKS WITH INSTANT RANK",
          buttonText: "Explore Tests",
          category: "All",
          productType: "test_series",
          theme: "royal_violet",
          isActive: true,
        },
        {
          id: "slide_3",
          headline: "TOPPER'S\nREVISION PDF",
          tag: "HANDWRITTEN CHAPTER MINDMAPS",
          buttonText: "View Notes",
          category: "All",
          productType: "notes",
          theme: "amber",
          isActive: true,
        },
      ],
      dealOfTheDayEnabled: true,
      dealOfTheDayTitle: "Deal of the Day",
      dealBadgeText: "MULTICOLOUR EDITION",
      deliveryFeeOffline: 50,
      freeDeliveryThreshold: 499,
      supportEmail: "support@classtech.in",
      supportPhone: "919999999999",
      classtechPass: {
        isEnabled: true,
        title: "ClassTech All-Access Pass",
        tagline: "Unlock Every Test Series & Notes Library with 1-Click",
        description: "Get unrestricted 1-click access to all test series, chapter questions, and handwritten notes across NEET, JEE, and Board exams for 1 full year.",
        price: 999,
        originalPrice: 2999,
        validityDays: 365,
        posterUrl: "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?w=1200&q=80",
        features: [
          "Instant 1-Click unlock on all Store Test Series",
          "Unlimited access to all Handwritten Notes & Mindmaps",
          "Detailed AI test analytics and solutions",
          "Valid for 365 days across all subjects",
        ],
      },
    };

    const saved = setting?.value || {};
    const mergedPass = { ...(defaults.classtechPass || {}), ...(saved.classtechPass || {}) };
    const merged = { ...defaults, ...saved, classtechPass: mergedPass };
    res.json({ settings: merged });
  } catch (err) {
    console.error("getStoreSettings error:", err);
    res.status(500).json({ message: "Failed to get store settings", error: err.message });
  }
};

export const updateStoreSettings = async (req, res) => {
  try {
    const { settings } = req.body;
    let setting = await SystemSetting.findOne({ key: "store_settings" });
    if (!setting) {
      setting = await SystemSetting.create({
        key: "store_settings",
        value: settings,
      });
    } else {
      setting.value = { ...setting.value, ...settings };
      await setting.save();
    }
    await deleteCache("store:settings:v1").catch(() => {});
    res.json({ message: "Store settings updated successfully", settings: setting.value });
  } catch (err) {
    console.error("updateStoreSettings error:", err);
    res.status(500).json({ message: "Failed to update store settings", error: err.message });
  }
};

export const uploadStoreBanner = async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ message: "No image file provided" });
    }
    const b64 = `data:${req.file.mimetype || "image/jpeg"};base64,${req.file.buffer.toString("base64")}`;
    const uploadRes = await cloudinary.uploader.upload(b64, {
      resource_type: "image",
      folder: "store_banners",
    });
    return res.json({
      success: true,
      imageUrl: uploadRes.secure_url || uploadRes.url,
    });
  } catch (err) {
    console.error("uploadStoreBanner error:", err);
    return res.status(500).json({ message: "Failed to upload banner image", error: err.message });
  }
};

// -------------------------------------------------------------
// STUDENT & PUBLIC: STORE FRONT
// -------------------------------------------------------------

export const getStudentIdFromReq = (req) => {
  let studentId = req.student?._id || req.student?.id || req.user?._id || req.user?.id;
  if (!studentId && req.headers?.authorization?.startsWith("Bearer ")) {
    try {
      const token = req.headers.authorization.split(" ")[1];
      const decoded = verifyJwtToken(token);
      if (decoded) {
        studentId = decoded.studentId || decoded.id || decoded._id;
      }
    } catch (_) {}
  }
  if (!studentId && req.headers?.["x-student-id"]) {
    studentId = req.headers["x-student-id"];
  }
  return studentId ? String(studentId) : null;
};

export const getStudentActivePass = async (studentId) => {
  if (!studentId) return null;
  try {
    const now = new Date();
    const passes = await StudentPass.find({
      studentId: String(studentId),
      status: "active",
    });
    const active = (passes || []).find((p) => {
      const exp = new Date(p.validUntil);
      return !isNaN(exp.getTime()) && exp > now;
    });
    return active || null;
  } catch (err) {
    console.warn("getStudentActivePass error:", err.message);
    return null;
  }
};

export const getStudentPurchasedProductIds = async (req) => {
  try {
    const studentId = getStudentIdFromReq(req);
    if (!studentId) return new Set();

    const candidateIds = [studentId, String(studentId)];
    if (req.student?._id) candidateIds.push(req.student._id, String(req.student._id));
    if (req.student?.id) candidateIds.push(req.student.id, String(req.student.id));
    if (Array.isArray(req.students)) {
      req.students.forEach((s) => {
        if (s?._id) candidateIds.push(s._id, String(s._id));
        if (s?.id) candidateIds.push(s.id, String(s.id));
      });
    }

    const accessState = await getStudentPassAccessState(candidateIds);
    return getEffectivePurchasedProductIds(accessState);
  } catch (err) {
    console.warn("getStudentPurchasedProductIds error:", err.message);
    return new Set();
  }
};

export const getStoreProducts = async (req, res) => {
  try {
    const { category, type, search, subject, topic, price, sort, page, limit, seed, cursor } = req.query;
    const cursorVal = cursor && String(cursor).trim() ? String(cursor).trim() : "";

    const requestedCategory =
      category &&
      category !== "All" &&
      category !== "All Categories" &&
      category !== "all" &&
      category.trim() !== ""
        ? category.trim()
        : "";
    const subjectFilter = subject && subject.trim() && subject.trim().toLowerCase() !== "all" ? subject.trim() : "";
    const topicFilter = topic && topic.trim() && topic.trim().toLowerCase() !== "all" ? topic.trim() : "";
    const searchFilter = search && search.trim() ? search.trim() : "";
    const typeFilter = type && type.trim() && type.trim().toLowerCase() !== "all" ? type.trim().toLowerCase() : "";
    const priceFilter = price && price.trim() && price.trim().toLowerCase() !== "all" ? price.trim().toLowerCase() : "";
    const sortFilter = sort && sort.trim() ? sort.trim().toLowerCase() : "recommended";
    const rawSeedNum = seed !== undefined && String(seed).trim() !== "" ? Math.abs(parseInt(seed, 10) || 0) : 0;
    // Bucket any client seed into 1..5 so CDN & Redis SWR hit rate stays >95% even for older APKs
    const seedNum = rawSeedNum > 0 ? ((rawSeedNum - 1) % 5) + 1 : 0;
    const useSeededShuffle = seedNum > 0 && sortFilter === "recommended" && !searchFilter;

    // Slim list-card projection (~65-75% smaller JSON payload than SELECT *; full details load on /products/:id)
    const PRODUCT_CARD_COLUMNS =
      "id, title, price, mrp, product_type, category, subject, topic, thumbnail, is_digital, is_free, status, featured, test_series_ids, notes_type, bundle_items, rating, students_enrolled, created_at";

    const isPaginated = page !== undefined || limit !== undefined;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 24));

    let products = [];
    let totalCount = 0;
    let hasMore = false;
    const categoriesSet = new Set(["All"]);

    const applyProductFilters = (baseQuery) => {
      let q = baseQuery.eq("status", "active");
      if (requestedCategory) {
        const escapedCat = requestedCategory.replace(/[%_]/g, "\\$&");
        q = q.ilike("category", `%${escapedCat}%`);
      }
      if (subjectFilter) {
        const escapedSub = subjectFilter.replace(/[%_]/g, "\\$&");
        q = q.ilike("subject", escapedSub);
      }
      if (topicFilter) {
        const escapedTopic = topicFilter.replace(/[%_]/g, "\\$&");
        q = q.ilike("topic", `%${escapedTopic}%`);
      }

      if (typeFilter === "free") {
        q = q.or("is_free.eq.true,price.eq.0");
      } else if (typeFilter === "test_series" || typeFilter === "test series") {
        q = q.eq("product_type", "test_series");
      } else if (typeFilter === "notes") {
        q = q.eq("product_type", "notes");
      } else if (typeFilter === "formulas") {
        q = q.or("product_type.eq.formulas,notes_type.ilike.%formula%");
      } else if (typeFilter === "diagrams") {
        q = q.ilike("notes_type", "%diagram%");
      } else if (typeFilter === "pyqs") {
        q = q.or("product_type.eq.pyqs,notes_type.ilike.%pyq%");
      } else if (typeFilter === "derivations") {
        q = q.ilike("notes_type", "%derivation%");
      } else if (typeFilter === "reactions") {
        q = q.ilike("notes_type", "%reaction%");
      } else if (typeFilter === "case_study" || typeFilter === "case study") {
        q = q.ilike("notes_type", "%case-study%");
      } else if (typeFilter === "bundle" || typeFilter === "bundles") {
        q = q.eq("product_type", "bundle");
      } else if (typeFilter) {
        q = q.eq("product_type", typeFilter);
      }

      if (priceFilter === "free") {
        q = q.or("is_free.eq.true,price.eq.0");
      } else if (priceFilter === "paid") {
        q = q.gt("price", 0).eq("is_free", false);
      } else if (priceFilter === "under_99") {
        q = q.gt("price", 0).lte("price", 99);
      } else if (priceFilter === "100_to_499") {
        q = q.gte("price", 100).lte("price", 499);
      } else if (priceFilter === "above_500") {
        q = q.gt("price", 499);
      }

      if (searchFilter) {
        const cleanSearch = searchFilter.replace(/[%_,()]/g, " ").trim();
        if (cleanSearch) {
          q = q.or(
            `title.ilike.%${cleanSearch}%,description.ilike.%${cleanSearch}%,subject.ilike.%${cleanSearch}%,topic.ilike.%${cleanSearch}%,category.ilike.%${cleanSearch}%`
          );
        }
      }
      return q;
    };

    if (isPaginated) {
      const canCachePaginatedQuery = !searchFilter && !cursorVal;

      const executePaginatedQuery = async () => {
        let localFrom = (pageNum - 1) * limitNum;
        let localTo = localFrom + limitNum - 1;
        let localKnownTotal = null;

        if (useSeededShuffle) {
          // Lightweight HEAD count query (cached inside SWR so cache hits do 0 DB queries)
          const { count: exactCount, error: countErr } = await applyProductFilters(
            supabase.from("products").select("id", { count: "exact", head: true })
          );
          if (!countErr && typeof exactCount === "number") {
            localKnownTotal = exactCount;
            const totalPages = Math.max(1, Math.ceil(exactCount / limitNum));
            if (pageNum > totalPages) {
              return { products: [], totalCount: exactCount, hasMore: false };
            }
            const step = pickCoprimeStep(seedNum, totalPages);
            const mappedPageIdx = (seedNum + (pageNum - 1) * step) % totalPages;
            localFrom = mappedPageIdx * limitNum;
            localTo = localFrom + limitNum - 1;
          }
        }

        let query = applyProductFilters(
          supabase
            .from("products")
            .select(PRODUCT_CARD_COLUMNS, { count: localKnownTotal === null ? "exact" : undefined })
        );

        if (sortFilter === "price_asc") {
          query = query.order("price", { ascending: true }).order("created_at", { ascending: false });
        } else if (sortFilter === "price_desc") {
          query = query.order("price", { ascending: false }).order("created_at", { ascending: false });
        } else if (sortFilter === "newest") {
          query = query.order("created_at", { ascending: false });
        } else if (useSeededShuffle) {
          // Stable deterministic base ordering by id so bijective page mapping never shifts mid-session
          query = query.order("id", { ascending: true });
        } else {
          query = query.order("featured", { ascending: false }).order("created_at", { ascending: false });
        }

        if (cursorVal && !useSeededShuffle && sortFilter === "newest") {
          query = query.lt("created_at", cursorVal);
        }

        let { data: rows, count, error } =
          cursorVal && !useSeededShuffle && sortFilter === "newest"
            ? await query.limit(limitNum)
            : await query.range(localFrom, localTo);
        if (error) {
          throw new Error(error.message);
        }

        // Fallback: if exact topic column returned 0 rows on page 1, also match topic name in title
        if ((!rows || rows.length === 0) && topicFilter && pageNum === 1) {
          const escapedTopic = topicFilter.replace(/[%_]/g, "\\$&");
          let fbQuery = supabase
            .from("products")
            .select(PRODUCT_CARD_COLUMNS, { count: "exact" })
            .eq("status", "active");
          if (requestedCategory) {
            const escapedCat = requestedCategory.replace(/[%_]/g, "\\$&");
            fbQuery = fbQuery.ilike("category", `%${escapedCat}%`);
          }
          if (subjectFilter) {
            const escapedSub = subjectFilter.replace(/[%_]/g, "\\$&");
            fbQuery = fbQuery.ilike("subject", escapedSub);
          }
          fbQuery = fbQuery
            .ilike("title", `%${escapedTopic}%`)
            .order("featured", { ascending: false })
            .order("created_at", { ascending: false });
          const fbRes = await fbQuery.range(localFrom, localTo);
          if (!fbRes.error && fbRes.data && fbRes.data.length > 0) {
            rows = fbRes.data;
            count = fbRes.count;
          }
        }

        const mapped = (rows || []).map(mapSupabaseProductRow);
        const finalProducts = useSeededShuffle ? seededShuffle(mapped, seedNum + pageNum * 31) : mapped;
        const finalTotal = localKnownTotal ?? count ?? finalProducts.length;
        return {
          products: finalProducts,
          totalCount: finalTotal,
          hasMore: pageNum * limitNum < finalTotal,
        };
      };

      const cacheKey = `store:list:${requestedCategory.toLowerCase()}:${subjectFilter.toLowerCase()}:${topicFilter.toLowerCase()}:${typeFilter}:${priceFilter}:${sortFilter}:${seedNum}:${pageNum}:${limitNum}`;
      const result = canCachePaginatedQuery
        ? await getOrSetSWR(cacheKey, executePaginatedQuery, { ttlSeconds: 180, staleSeconds: 1800 })
        : await executePaginatedQuery();

      products = result.products || [];
      totalCount = result.totalCount ?? products.length;
      hasMore = Boolean(result.hasMore);
      products.forEach((p) => {
        parseGoalCategories(p.category).forEach((g) => categoriesSet.add(g));
      });
    } else {
      const rawActiveProducts = await fetchAllProductsPaginated({
        status: "active",
        type,
        search,
        sortFeaturedFirst: true,
      });
      const subjectLower = subjectFilter.toLowerCase();
      const topicLower = topicFilter.toLowerCase();
      products = rawActiveProducts.filter((p) => {
        if (requestedCategory && !productMatchesCategory(p.category, requestedCategory)) return false;
        if (subjectLower && String(p.subject || "").trim().toLowerCase() !== subjectLower) return false;
        if (topicLower && String(p.topic || "").trim().toLowerCase() !== topicLower) return false;
        return true;
      });
      totalCount = products.length;
      hasMore = false;
      rawActiveProducts.forEach((p) => {
        parseGoalCategories(p.category).forEach((g) => categoriesSet.add(g));
      });
    }

    const studentId = getStudentIdFromReq(req);
    const [activePass, purchasedSet, setting] = await Promise.all([
      getStudentActivePass(studentId),
      getStudentPurchasedProductIds(req),
      getOrSetSWR(
        "store:settings:doc",
        () => SystemSetting.findOne({ key: "store_settings" }),
        { ttlSeconds: 300, staleSeconds: 3600 }
      ),
    ]);
    const hasActivePass = !!activePass;

    // Also include goals from store_settings in categories list
    if (Array.isArray(setting?.value?.goalsList)) {
      setting.value.goalsList.forEach((g) => {
        if (g?.title) categoriesSet.add(String(g.title).trim());
      });
    }

    const formattedProducts = (products || []).map((p) => {
      const pObj = typeof p.toObject === "function" ? p.toObject() : { ...p };
      const pidStr = String(pObj._id || pObj.id || "");
      pObj.categories = parseGoalCategories(pObj.category);
      pObj.isPurchased = purchasedSet.has(pidStr);
      pObj.thumbnail = optimizeCloudinaryUrl(pObj.thumbnail);
      if (Array.isArray(pObj.images)) {
        pObj.images = pObj.images.map(optimizeCloudinaryUrl);
      }
      return pObj;
    });

    const passDefaults = {
      isEnabled: true,
      title: "ClassTech All-Access Pass",
      tagline: "Unlock Every Test Series & Notes Library with 1-Click",
      description: "Get unrestricted 1-click access to all test series, chapter questions, and handwritten notes across NEET, JEE, and Board exams for 1 full year.",
      price: 999,
      originalPrice: 2999,
      validityDays: 365,
      posterUrl: "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?w=1200&q=80",
      features: [
        "Instant 1-Click unlock on all Store Test Series",
        "Unlimited access to all Handwritten Notes & Mindmaps",
        "Detailed AI test analytics and solutions",
        "Valid for 365 days across all subjects",
      ],
    };
    const savedPass = setting?.value?.classtechPass || {};
    const passConfig = { ...passDefaults, ...savedPass };

    const lastFormatted = formattedProducts.length > 0 ? formattedProducts[formattedProducts.length - 1] : null;
    res.json({
      products: formattedProducts,
      total: totalCount,
      page: isPaginated ? pageNum : 1,
      limit: isPaginated ? limitNum : formattedProducts.length,
      hasMore,
      nextCursor: hasMore && (lastFormatted?.createdAt || lastFormatted?.created_at) ? (lastFormatted.createdAt || lastFormatted.created_at) : null,
      categories: Array.from(categoriesSet),
      hasActivePass,
      studentPass: activePass || null,
      classtechPass: passConfig,
    });
  } catch (err) {
    console.error("getStoreProducts error:", err);
    res.status(500).json({ message: "Failed to fetch store products", error: err.message });
  }
};

export const getStoreProductById = async (req, res) => {
  try {
    const { id } = req.params;
    const studentId = getStudentIdFromReq(req);

    // Run cached static product + lightweight attached test series in parallel with user state & cached store settings
    const [staticBundle, activePass, purchasedSet, setting] = await Promise.all([
      getOrSetSWR(
        `store:product:detail:${id}`,
        async () => {
          const { data: prodRow, error: prodErr } = await supabase
            .from("products")
            .select("*")
            .eq("id", id)
            .maybeSingle();

          let productDoc = prodRow ? mapSupabaseProductRow(prodRow) : null;
          if (!productDoc && !prodErr) {
            productDoc = await Product.findById(id);
          }
          if (!productDoc || productDoc.status === "archived") {
            return null;
          }

          const pObj = typeof productDoc.toObject === "function" ? productDoc.toObject() : { ...productDoc };
          const cleanTestSeriesIds = extractCleanIds(pObj.testSeriesIds || pObj.test_series_ids);

          // Lightweight column select ONLY — never fetch heavy `questions` JSONB
          let attachedTestSeries = [];
          if (cleanTestSeriesIds.length > 0) {
            const { data: tsRows } = await supabase
              .from("test_series")
              .select("id, title, category, total_marks, duration_minutes, difficulty")
              .in("id", cleanTestSeriesIds);
            attachedTestSeries = (tsRows || []).map((r) => ({
              _id: r.id,
              id: r.id,
              title: r.title || "",
              category: r.category || "General",
              totalMarks: r.total_marks ?? 100,
              durationMinutes: r.duration_minutes ?? 60,
              difficulty: r.difficulty || "Medium",
            }));
          }

          pObj.difficulty =
            inferProductDifficulty(pObj) ||
            inferProductDifficulty({ difficulty: attachedTestSeries?.[0]?.difficulty, title: attachedTestSeries?.[0]?.title });
          pObj.allowPreview = pObj.allowPreview === true || pObj.allow_preview === true;
          pObj.previewPages = String(pObj.previewPages ?? pObj.preview_pages ?? "").trim();
          pObj.thumbnail = optimizeCloudinaryUrl(pObj.thumbnail);
          if (Array.isArray(pObj.images)) {
            pObj.images = pObj.images.map(optimizeCloudinaryUrl);
          }

          return { product: pObj, attachedTestSeries };
        },
        { ttlSeconds: 300, staleSeconds: 3600 }
      ),
      getStudentActivePass(studentId),
      getStudentPurchasedProductIds(req),
      getOrSetSWR(
        "store:settings:doc",
        () => SystemSetting.findOne({ key: "store_settings" }),
        { ttlSeconds: 300, staleSeconds: 3600 }
      ),
    ]);

    if (!staticBundle || !staticBundle.product) {
      return res.status(404).json({ message: "Product not found" });
    }

    const hasActivePass = !!activePass;
    const pidStr = String(staticBundle.product._id || staticBundle.product.id || "");
    const pObj = {
      ...staticBundle.product,
      isPurchased: purchasedSet.has(pidStr),
    };

    const passDefaults = {
      isEnabled: true,
      title: "ClassTech All-Access Pass",
      tagline: "Unlock Every Test Series & Notes Library with 1-Click",
      description: "Get unrestricted 1-click access to all test series, chapter questions, and handwritten notes across NEET, JEE, and Board exams for 1 full year.",
      price: 999,
      originalPrice: 2999,
      validityDays: 365,
      posterUrl: "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?w=1200&q=80",
      features: [
        "Instant 1-Click unlock on all Store Test Series",
        "Unlimited access to all Handwritten Notes & Mindmaps",
        "Detailed AI test analytics and solutions",
        "Valid for 365 days across all subjects",
      ],
    };
    const savedPass = setting?.value?.classtechPass || {};
    const passConfig = { ...passDefaults, ...savedPass };

    res.json({
      product: pObj,
      attachedTestSeries: staticBundle.attachedTestSeries,
      hasActivePass,
      studentPass: activePass || null,
      classtechPass: passConfig,
    });
  } catch (err) {
    console.error("getStoreProductById error:", err);
    res.status(500).json({ message: "Failed to fetch product details", error: err.message });
  }
};

// -------------------------------------------------------------
// STUDENT: SAVED ADDRESSES
// -------------------------------------------------------------

export const getStudentAddresses = async (req, res) => {
  try {
    const studentId = req.student?._id || req.user?._id;
    if (!studentId) {
      return res.status(401).json({ message: "Unauthorized student" });
    }

    const addresses = await StudentAddress.find({ studentId }).sort({ isDefault: -1, createdAt: -1 });
    res.json({ addresses: addresses || [] });
  } catch (err) {
    console.error("getStudentAddresses error:", err);
    res.status(500).json({ message: "Failed to fetch saved addresses", error: err.message });
  }
};

export const createStudentAddress = async (req, res) => {
  try {
    const studentId = req.student?._id || req.user?._id;
    if (!studentId) {
      return res.status(401).json({ message: "Unauthorized student" });
    }

    const {
      fullName,
      phone,
      alternatePhone,
      addressLine1,
      addressLine2,
      city,
      state,
      pincode,
      landmark,
      isDefault,
    } = req.body;

    if (!fullName || !phone || !addressLine1 || !city || !state || !pincode) {
      return res.status(400).json({ message: "Please provide all required address fields." });
    }

    // If marked default, unset other defaults
    if (isDefault) {
      const existing = await StudentAddress.find({ studentId });
      for (const addr of existing || []) {
        if (addr.isDefault) {
          addr.isDefault = false;
          await addr.save();
        }
      }
    }

    const newAddress = await StudentAddress.create({
      studentId,
      fullName: fullName.trim(),
      phone: phone.trim(),
      alternatePhone: (alternatePhone || "").trim(),
      addressLine1: addressLine1.trim(),
      addressLine2: (addressLine2 || "").trim(),
      city: city.trim(),
      state: state.trim(),
      pincode: pincode.trim(),
      landmark: (landmark || "").trim(),
      isDefault: isDefault === true,
    });

    res.status(201).json({ message: "Address saved successfully", address: newAddress });
  } catch (err) {
    console.error("createStudentAddress error:", err);
    res.status(500).json({ message: "Failed to save address", error: err.message });
  }
};

export const updateStudentAddress = async (req, res) => {
  try {
    const studentId = req.student?._id || req.user?._id;
    const { id } = req.params;

    const address = await StudentAddress.findById(id);
    if (!address || String(address.studentId) !== String(studentId)) {
      return res.status(404).json({ message: "Address not found" });
    }

    if (req.body.isDefault) {
      const existing = await StudentAddress.find({ studentId });
      for (const addr of existing || []) {
        if (String(addr._id || addr.id) !== String(id) && addr.isDefault) {
          addr.isDefault = false;
          await addr.save();
        }
      }
    }

    Object.assign(address, req.body);
    await address.save();

    res.json({ message: "Address updated successfully", address });
  } catch (err) {
    console.error("updateStudentAddress error:", err);
    res.status(500).json({ message: "Failed to update address", error: err.message });
  }
};

export const deleteStudentAddress = async (req, res) => {
  try {
    const studentId = req.student?._id || req.user?._id;
    const { id } = req.params;

    const address = await StudentAddress.findById(id);
    if (!address || String(address.studentId) !== String(studentId)) {
      return res.status(404).json({ message: "Address not found" });
    }

    await StudentAddress.findByIdAndDelete(id);
    res.json({ message: "Address deleted successfully" });
  } catch (err) {
    console.error("deleteStudentAddress error:", err);
    res.status(500).json({ message: "Failed to delete address", error: err.message });
  }
};

// -------------------------------------------------------------
// STUDENT: CHECKOUT & PAYMENT INTEGRATION (CASHFREE)
// -------------------------------------------------------------

/**
 * Unlocks all Notes PDFs, Mind Maps, and Flashcard Decks belonging to a Subject Bundle
 * into the student's library (Test Series are already unlocked via the bundle's test_series_ids).
 */
async function unlockSubjectBundleResources({ item, order, studentId, createdBy, publicIdPrefix }) {
  try {
    const bundleMeta = Array.isArray(item?.bundleItems)
      ? item.bundleItems.find((b) => b && b.type === "subject_bundle")
      : null;
    const isSubjectBundle =
      Boolean(bundleMeta) ||
      (String(item?.productType || item?.product_type || "").toLowerCase() === "bundle" &&
        Boolean(item?.subject) &&
        Boolean(item?.category));
    if (!isSubjectBundle) return;

    const goal = String(bundleMeta?.goal || item?.category || "").trim();
    const subject = String(bundleMeta?.subject || item?.subject || "").trim();
    if (!goal || !subject) return;

    const allChildProducts = [];
    let from = 0;
    while (true) {
      const { data, error } = await supabase
        .from("products")
        .select("id, title, product_type, notes_type, notes_pdf_url, digital_file_url, topic, subject, category")
        .eq("status", "active")
        .neq("product_type", "bundle")
        .ilike("category", `%${goal}%`)
        .ilike("subject", subject)
        .range(from, from + 999);
      if (error || !data || data.length === 0) break;
      for (const row of data) {
        if (productMatchesCategory(row.category, goal)) {
          allChildProducts.push(row);
        }
      }
      if (data.length < 1000) break;
      from += 1000;
    }

    if (allChildProducts.length === 0) return;

    // Fetch existing student note URLs to avoid duplicates
    const existingUrls = new Set();
    try {
      const { data: existingNotes } = await supabase
        .from("notes")
        .select("file_url")
        .contains("student_ids", [String(studentId)]);
      for (const n of existingNotes || []) {
        if (n?.file_url) existingUrls.add(String(n.file_url).trim());
      }
    } catch (_) {}

    const notesToInsert = [];
    const flashcardJobs = [];

    for (const child of allChildProducts) {
      const mappedChild = {
        title: child.title,
        productType: child.product_type,
        notesType: child.notes_type,
        notesPdfUrl: child.notes_pdf_url,
        digitalFileUrl: child.digital_file_url,
        subject: child.subject,
        topic: child.topic,
      };
      const fcDeckId = extractFlashcardDeckId(mappedChild);
      if (fcDeckId) {
        flashcardJobs.push({
          templateDeckId: fcDeckId,
          studentId,
          instituteId: order.instituteId || null,
          productTitle: child.title,
          subject: child.subject || subject,
          topic: child.topic || "",
          unlockedViaPass: publicIdPrefix === "store_pass",
        });
        continue;
      }

      const unlockedUrl = resolveUnlockedNotePdfUrl(mappedChild);
      if (unlockedUrl && !existingUrls.has(unlockedUrl.trim())) {
        existingUrls.add(unlockedUrl.trim());
        const resolvedType = resolveUnlockedNoteType(mappedChild);
        notesToInsert.push({
          institute_id: order.instituteId || null,
          created_by: createdBy || studentId,
          title: child.title || "Bundle Notes",
          file_url: unlockedUrl.trim(),
          pdf_public_id: `${publicIdPrefix}_${order.orderNumber}`,
          target_type: "student",
          student_ids: [String(studentId)],
          notes_type: resolvedType,
          subject: child.subject || subject,
          topic: child.topic || "",
          is_purchased: true,
        });
      }
    }

    // Run notes bulk insert and flashcards bulk clone IN PARALLEL for sub-second bundle unlock!
    const notesInsertTask = (async () => {
      const chunkPromises = [];
      for (let i = 0; i < notesToInsert.length; i += 100) {
        const chunk = notesToInsert.slice(i, i + 100);
        chunkPromises.push(
          (async () => {
            try {
              const { error: insErr } = await supabase.from("notes").insert(chunk);
              if (insErr) {
                console.warn("[StoreBundleUnlock] bulk notes insert error, falling back:", insErr.message);
                for (const row of chunk) {
                  await Note.create({
                    institute: row.institute_id,
                    createdBy: row.created_by,
                    title: row.title,
                    pdfUrl: row.file_url,
                    pdfPublicId: row.pdf_public_id,
                    targetType: "student",
                    students: [studentId],
                    notesType: row.notes_type,
                    subject: row.subject,
                    topic: row.topic,
                    isPurchased: true,
                  }).catch(() => {});
                }
              }
            } catch (_) {}
          })()
        );
      }
      await Promise.all(chunkPromises);
    })();

    const flashcardsInsertTask = bulkCloneStoreFlashcardDecksForStudent({
      jobs: flashcardJobs,
      studentId,
      instituteId: order.instituteId || null,
      unlockedViaPass: publicIdPrefix === "store_pass",
    });

    const [, insertedDecksCount] = await Promise.all([notesInsertTask, flashcardsInsertTask]);

    console.log(
      `[StoreBundleUnlock] Unlocked ${notesToInsert.length} notes/mindmaps & ${insertedDecksCount}/${flashcardJobs.length} flashcard decks for ${goal} · ${subject}`
    );
  } catch (err) {
    console.warn("[StoreBundleUnlock] warning:", err.message);
  }
}

export const storeCheckout = async (req, res) => {
  try {
    const studentId = req.student?._id || req.user?._id;
    if (!studentId) {
      return res.status(401).json({ message: "Unauthorized student" });
    }

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({ message: "Student record not found" });
    }

    const { items, shippingAddress } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: "Cart items cannot be empty" });
    }

    // Check if student has already purchased any item
    const purchasedSet = await getStudentPurchasedProductIds(req);
    for (const cartItem of items) {
      const prodId = String(cartItem.productId || cartItem.id || "");
      if (purchasedSet.has(prodId)) {
        return res.status(400).json({
          message: `You have already purchased "${cartItem.title || "this product"}". Duplicate purchase is not allowed.`,
        });
      }
    }

    // Verify products and calculate total
    let totalAmount = 0;
    const formattedItems = [];
    let hasOfflineItem = false;

    for (const cartItem of items) {
      const prodId = cartItem.productId || cartItem.id;
      const product = await Product.findById(prodId);
      if (!product || product.status !== "active") {
        return res.status(400).json({ message: `Product "${cartItem.title || prodId}" is currently unavailable.` });
      }

      const qty = Math.max(1, Number(cartItem.quantity || 1));
      const price = Number(product.price);
      totalAmount += price * qty;

      if (!product.isDigital || product.productType === "offline") {
        hasOfflineItem = true;
      }

      formattedItems.push({
        productId: product._id || product.id,
        title: product.title,
        price,
        quantity: qty,
        productType: product.productType,
        isDigital: product.isDigital,
        testSeriesIds: (product.testSeriesIds || []).map(String),
        notesPdfUrl: product.notesPdfUrl || "",
        notesTitle: product.notesTitle || product.title,
        notesType: product.notesType || product.notes_type || "Chapter Notes",
        subject: product.subject || "",
        topic: product.topic || "",
        digitalFileUrl: product.digitalFileUrl || "",
        category: product.category || "",
        bundleItems: product.bundleItems || [],
      });
    }

    // If offline items exist, validate shipping address
    if (hasOfflineItem) {
      if (!shippingAddress || !shippingAddress.fullName || !shippingAddress.phone || !shippingAddress.addressLine1 || !shippingAddress.pincode) {
        return res.status(400).json({
          message: "Shipping address with full name, phone, address line, and pincode is required for physical delivery items.",
        });
      }
    }

    // Generate unique order number
    const orderNumber = `ORD-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const studentPhone = String(student.phone || student.mobileNumber || "9999999999").replace(/\D/g, "").slice(-10);
    const studentEmail = student.email || "student@classtech.in";
    const studentName = student.name || "Student";

    // Free product checkout bypass - No Cashfree payment gateway needed
    if (totalAmount <= 0) {
      const order = await Order.create({
        orderNumber,
        studentId: student._id || student.id,
        studentName,
        studentEmail,
        studentPhone: studentPhone.length === 10 ? studentPhone : "9999999999",
        instituteId: student.institute || student.user || null,
        items: formattedItems,
        totalAmount: 0,
        currency: "INR",
        paymentStatus: "paid",
        paymentMethod: "free",
        cfOrderId: `free_${orderNumber}`,
        fulfillmentStatus: "fulfilled",
        shippingAddress: shippingAddress || {},
      });

      // Grant instant digital access to student (flashcards -> Flashcards library; other non-test-series -> Notes)
      for (const item of formattedItems) {
        const fcDeckId = extractFlashcardDeckId(item);
        if (fcDeckId) {
          await cloneStoreFlashcardDeckForStudent({
            templateDeckId: fcDeckId,
            studentId: order.studentId,
            instituteId: order.instituteId || null,
            productTitle: item.title,
            subject: item.subject || "",
            topic: item.topic || "",
          });
          continue;
        }

        const unlockedPdfUrl = resolveUnlockedNotePdfUrl(item);
        if (unlockedPdfUrl) {
          const resolvedType = resolveUnlockedNoteType(item);
          try {
            await Note.create({
              institute: order.instituteId || null,
              createdBy: student._id || student.id,
              title: item.notesTitle || item.title,
              pdfUrl: unlockedPdfUrl,
              pdfPublicId: `store_free_${order.orderNumber}`,
              targetType: "student",
              students: [order.studentId],
              category: "Store Notes",
              type: resolvedType,
              notesType: resolvedType,
              subject: item.subject || "",
              topic: item.topic || "",
              isPurchased: true,
            });
          } catch (nErr) {
            console.warn("Failed to create note record for free item:", nErr.message);
          }
        }

        if (Array.isArray(item.bundleItems)) {
          for (const bItem of item.bundleItems) {
            if (bItem.type === "notes" && bItem.url) {
              try {
                await Note.create({
                  institute: order.instituteId || null,
                  createdBy: student._id || student.id,
                  title: bItem.title || "Bundle Notes",
                  pdfUrl: bItem.url,
                  pdfPublicId: `store_bundle_${order.orderNumber}`,
                  targetType: "student",
                  students: [order.studentId],
                  category: "Store Notes",
                  type: "Chapter Notes",
                  isPurchased: true,
                });
              } catch (_) {}
            }
          }
        }

        await unlockSubjectBundleResources({
          item,
          order,
          studentId: order.studentId,
          createdBy: student._id || student.id,
          publicIdPrefix: "store_bundle",
        });
      }

      // Invalidate student caches so notes, tests, and flashcards update instantly
      try {
        const sId = String(order.studentId || studentId || "");
        if (sId) {
          await deleteCache(`student:test_series:${sId}`);
          await deleteCache(`student:notes:${sId}`);
          await deleteCache(`student:flashcards:dashboard:${sId}`);
          await deleteCache(`student:purchased_product_ids:${sId}`);
        }
        await clearCachePattern(`student:test_series:*`);
        await clearCachePattern(`student:notes:*`);
        await clearCachePattern(`student:flashcards:dashboard:*`);
        await clearCachePattern(`student:purchased_product_ids:*`);
      } catch (_) {}

      return res.json({
        success: true,
        isFree: true,
        orderNumber,
        orderId: order._id || order.id,
        cfOrderId: order.cfOrderId,
        totalAmount: 0,
        paymentStatus: "paid",
        message: "Free resources claimed and unlocked successfully!",
        order,
      });
    }

    const cfOrderId = "store_" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);

    // Create Cashfree Order
    const config = await getCashfreeConfig();
    const { appId, secretKey, environment } = config;
    const baseUrl = getBaseUrl(environment);

    const headers = {
      "Content-Type": "application/json",
      "x-api-version": "2023-08-01",
      "x-client-id": appId,
      "x-client-secret": secretKey,
    };

    const rawFrontendUrl = process.env.FRONTEND_URL || "https://app.classtech.in";
    const secureFrontendUrl = rawFrontendUrl.startsWith("http://")
      ? rawFrontendUrl.replace(/^http:\/\//, "https://")
      : rawFrontendUrl.startsWith("https://")
      ? rawFrontendUrl
      : `https://${rawFrontendUrl}`;

    const payload = {
      order_id: cfOrderId,
      order_amount: totalAmount,
      order_currency: "INR",
      customer_details: {
        customer_id: String(student._id || student.id),
        customer_name: studentName,
        customer_email: studentEmail,
        customer_phone: studentPhone.length === 10 ? studentPhone : "9999999999",
      },
      order_meta: {
        return_url: `${secureFrontendUrl}/store/order-status?order_id=${cfOrderId}`,
      },
      order_note: `ClassTech Store Order #${orderNumber}`,
    };

    let paymentSessionId = "";
    try {
      const cfRes = await axios.post(`${baseUrl}/orders`, payload, { headers });
      paymentSessionId = cfRes.data?.payment_session_id || "";
    } catch (cfErr) {
      console.error("Cashfree create order error:", cfErr.response?.data || cfErr.message);
      return res.status(500).json({
        message: "Failed to initiate Cashfree payment gateway",
        details: cfErr.response?.data?.message || cfErr.message,
      });
    }

    // Save initial Order
    const order = await Order.create({
      orderNumber,
      studentId: student._id || student.id,
      studentName,
      studentEmail,
      studentPhone,
      instituteId: student.institute || student.user || null,
      items: formattedItems,
      totalAmount,
      currency: "INR",
      paymentStatus: "pending",
      paymentMethod: "cashfree",
      cfOrderId,
      fulfillmentStatus: "unfulfilled",
      shippingAddress: shippingAddress || {},
    });

    res.json({
      success: true,
      orderNumber,
      orderId: order._id || order.id,
      cfOrderId,
      paymentSessionId,
      totalAmount,
      environment: (environment || "SANDBOX").toUpperCase(),
    });
  } catch (err) {
    console.error("storeCheckout error:", err);
    res.status(500).json({ message: "Failed to create checkout session", error: err.message });
  }
};

export const verifyStorePayment = async (req, res) => {
  try {
    const studentId = req.student?._id || req.user?._id;
    const { orderId, cfOrderId } = req.body;

    const queryConditions = [];
    if (orderId) {
      queryConditions.push({ _id: orderId });
      queryConditions.push({ orderNumber: orderId });
    }
    if (cfOrderId) {
      queryConditions.push({ cfOrderId });
    }

    if (queryConditions.length === 0) {
      return res.status(400).json({ message: "orderId or cfOrderId is required." });
    }

    const order = await Order.findOne({ $or: queryConditions });

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    // Idempotency: If already verified, return success immediately
    if (order.paymentStatus === "paid") {
      return res.json({
        success: true,
        message: "Payment verified successfully! Your digital items are now unlocked.",
        order,
      });
    }

    const config = await getCashfreeConfig();
    const cfStatus = await verifyCashfreeOrderWithRetry(order.cfOrderId || cfOrderId, config, {
      maxAttempts: 4,
      delayMs: 1500,
    });

    const isPaid =
      order.paymentStatus === "paid" ||
      cfStatus?.status === "success" ||
      cfStatus?.status === "paid" ||
      cfStatus?.status === "PAID" ||
      cfStatus?.order_status === "PAID" ||
      cfStatus?.rawData?.order_status === "PAID" ||
      (Array.isArray(cfStatus?.rawData?.payments) &&
        cfStatus.rawData.payments.some(
          (p) => String(p?.payment_status || "").toUpperCase() === "SUCCESS"
        ));

    if (isPaid) {
      order.paymentStatus = "paid";
      order.cfPaymentId =
        cfStatus?.payment_id ||
        cfStatus?.cf_payment_id ||
        cfStatus?.rawData?.payments?.find(
          (p) => String(p?.payment_status || "").toUpperCase() === "SUCCESS"
        )?.cf_payment_id ||
        order.cfOrderId;

      let hasOffline = false;

      // Grant instant digital access to student
      for (const item of order.items || []) {
        if (item.isDigital === false || item.productType === "offline") {
          hasOffline = true;
          continue;
        }

        // 0. If it's a Flashcards deck product, clone into student's Flashcards library
        const fcDeckId = extractFlashcardDeckId(item);
        if (fcDeckId) {
          await cloneStoreFlashcardDeckForStudent({
            templateDeckId: fcDeckId,
            studentId: order.studentId,
            instituteId: order.instituteId || null,
            productTitle: item.title,
            subject: item.subject || "",
            topic: item.topic || "",
          });
          continue;
        }

        // 1. If it includes PDF notes or any non-test-series digital resource, unlock in Notes
        const unlockedPdfUrl = resolveUnlockedNotePdfUrl(item);
        if (unlockedPdfUrl) {
          const resolvedType = resolveUnlockedNoteType(item);
          try {
            await Note.create({
              institute: order.instituteId || null,
              createdBy: req.user?._id || order.studentId,
              title: item.notesTitle || item.title,
              pdfUrl: unlockedPdfUrl,
              pdfPublicId: `store_purchased_${order.orderNumber}`,
              targetType: "student",
              students: [order.studentId],
              category: "Store Notes",
              type: resolvedType,
              notesType: resolvedType,
              subject: item.subject || "",
              topic: item.topic || "",
              isPurchased: true,
            });
          } catch (nErr) {
            console.warn("Failed to create note record for purchased item:", nErr.message);
          }
        }

        // 2. If it's a bundle with items
        if (Array.isArray(item.bundleItems)) {
          for (const bItem of item.bundleItems) {
            if (bItem.type === "notes" && bItem.url) {
              try {
                await Note.create({
                  institute: order.instituteId || null,
                  createdBy: req.user?._id || order.studentId,
                  title: bItem.title || "Bundle Notes",
                  pdfUrl: bItem.url,
                  pdfPublicId: `store_bundle_${order.orderNumber}`,
                  targetType: "student",
                  students: [order.studentId],
                  category: "Store Notes",
                  type: "Chapter Notes",
                  isPurchased: true,
                });
              } catch (_) {}
            }
          }
        }

        await unlockSubjectBundleResources({
          item,
          order,
          studentId: order.studentId,
          createdBy: req.user?._id || order.studentId,
          publicIdPrefix: "store_bundle",
        });
      }

      order.fulfillmentStatus = hasOffline ? "processing" : "fulfilled";
      await order.save();

      // Invalidate student caches so notes, tests, and flashcards update instantly
      try {
        const sId = String(order.studentId || studentId || "");
        if (sId) {
          await deleteCache(`student:test_series:${sId}`);
          await deleteCache(`student:notes:${sId}`);
          await deleteCache(`student:flashcards:dashboard:${sId}`);
          await deleteCache(`student:purchased_product_ids:${sId}`);
        }
        await clearCachePattern(`student:test_series:*`);
        await clearCachePattern(`student:notes:*`);
        await clearCachePattern(`student:flashcards:dashboard:*`);
        await clearCachePattern(`student:purchased_product_ids:*`);
      } catch (_) {}

      return res.json({
        success: true,
        message: "Payment verified successfully! Your digital items are now unlocked.",
        order,
      });
    }

    return res.status(400).json({
      success: false,
      message: "Payment is not marked as completed by Cashfree.",
      status: cfStatus?.status || cfStatus?.order_status || "PENDING",
    });
  } catch (err) {
    console.error("verifyStorePayment error:", err);
    res.status(500).json({ message: "Failed to verify store payment", error: err.message });
  }
};

/**
 * Shared idempotent Store Product / Bundle fulfillment helper.
 */
export const fulfillStoreOrderByRecord = async (order, cfStatus = {}, actorUserId = null) => {
  if (!order) return { fulfilled: false };
  if (order.paymentStatus === "paid") return { fulfilled: true, alreadyPaid: true, order };

  order.paymentStatus = "paid";
  order.cfPaymentId =
    cfStatus?.payment_id ||
    cfStatus?.cf_payment_id ||
    cfStatus?.rawData?.payments?.find(
      (p) => String(p?.payment_status || "").toUpperCase() === "SUCCESS"
    )?.cf_payment_id ||
    order.cfOrderId;

  let hasOffline = false;
  for (const item of order.items || []) {
    if (item.isDigital === false || item.productType === "offline") {
      hasOffline = true;
      continue;
    }

    const fcDeckId = extractFlashcardDeckId(item);
    if (fcDeckId) {
      await cloneStoreFlashcardDeckForStudent({
        templateDeckId: fcDeckId,
        studentId: order.studentId,
        instituteId: order.instituteId || null,
        productTitle: item.title,
        subject: item.subject || "",
        topic: item.topic || "",
      });
      continue;
    }

    const unlockedPdfUrl = resolveUnlockedNotePdfUrl(item);
    if (unlockedPdfUrl) {
      const resolvedType = resolveUnlockedNoteType(item);
      try {
        await Note.create({
          institute: order.instituteId || null,
          createdBy: actorUserId || order.studentId,
          title: item.notesTitle || item.title,
          pdfUrl: unlockedPdfUrl,
          pdfPublicId: `store_purchased_${order.orderNumber}`,
          targetType: "student",
          students: [order.studentId],
          category: "Store Notes",
          type: resolvedType,
          notesType: resolvedType,
          subject: item.subject || "",
          topic: item.topic || "",
          isPurchased: true,
        });
      } catch (nErr) {
        console.warn("Failed to create note record for purchased item:", nErr.message);
      }
    }

    if (Array.isArray(item.bundleItems)) {
      for (const bItem of item.bundleItems) {
        if (bItem.type === "notes" && bItem.url) {
          try {
            await Note.create({
              institute: order.instituteId || null,
              createdBy: actorUserId || order.studentId,
              title: bItem.title || "Bundle Notes",
              pdfUrl: bItem.url,
              pdfPublicId: `store_bundle_${order.orderNumber}`,
              targetType: "student",
              students: [order.studentId],
              category: "Store Notes",
              type: "Chapter Notes",
              isPurchased: true,
            });
          } catch (_) {}
        }
      }
    }

    await unlockSubjectBundleResources({
      item,
      order,
      studentId: order.studentId,
      createdBy: actorUserId || order.studentId,
      publicIdPrefix: "store_bundle",
    });
  }

  order.fulfillmentStatus = hasOffline ? "processing" : "fulfilled";
  await order.save();

  try {
    const sId = String(order.studentId || "");
    if (sId) {
      await deleteCache(`student:test_series:${sId}`);
      await deleteCache(`student:notes:${sId}`);
      await deleteCache(`student:flashcards:dashboard:${sId}`);
      await deleteCache(`student:purchased_product_ids:${sId}`);
    }
    await clearCachePattern(`student:test_series:*`);
    await clearCachePattern(`student:notes:*`);
    await clearCachePattern(`student:flashcards:dashboard:*`);
    await clearCachePattern(`student:purchased_product_ids:*`);
  } catch (_) {}

  return { fulfilled: true, order };
};

/**
 * Shared idempotent ClassTech All-Access Pass fulfillment helper.
 */
export const fulfillPassOrderByRecord = async (order, cfStatus = {}) => {
  if (!order) return { fulfilled: false };
  const sId = String(order.studentId || "");
  if (order.paymentStatus === "paid") {
    const activePass = sId ? await getStudentActivePass(sId) : null;
    return { fulfilled: true, alreadyPaid: true, order, pass: activePass };
  }

  order.paymentStatus = "paid";
  order.cfPaymentId =
    cfStatus?.payment_id ||
    cfStatus?.cf_payment_id ||
    cfStatus?.rawData?.payments?.find(
      (p) => String(p?.payment_status || "").toUpperCase() === "SUCCESS"
    )?.cf_payment_id ||
    order.cfOrderId;
  order.fulfillmentStatus = "fulfilled";
  await order.save();

  const setting = await SystemSetting.findOne({ key: "store_settings" });
  const passConfig = setting?.value?.classtechPass || {
    validityDays: 365,
    title: "ClassTech All-Access Pass",
  };
  const validityDays = Number(passConfig.validityDays || 365);
  const validUntil = new Date(Date.now() + validityDays * 24 * 60 * 60 * 1000);

  const studentPass = await StudentPass.create({
    studentId: sId,
    passTitle: passConfig.title || "ClassTech All-Access Pass",
    price: Number(order.totalAmount || 999),
    validityDays,
    orderId: order.orderNumber,
    cfOrderId: order.cfOrderId,
    paymentId: order.cfPaymentId,
    status: "active",
    validFrom: new Date(),
    validUntil,
    claimedProducts: [],
  });

  if (sId) await invalidateStudentPassCaches(sId);
  return { fulfilled: true, order, pass: studentPass };
};

/**
 * POST /api/store/student/reconcile-pending-orders
 * Automatically reconciles any pending/processing Student Premium, Pass, or Store
 * orders from the last 24 hours (or a specific `cfOrderId`) against Cashfree.
 */
export const reconcilePendingStudentOrders = async (req, res) => {
  try {
    const studentId =
      req.headers["x-student-id"] ||
      req.body?.studentId ||
      req.student?._id ||
      req.student?.id ||
      req.user?.studentId ||
      req.user?._id ||
      req.user?.id;

    if (!studentId) {
      return res.status(401).json({ success: false, message: "Unauthorized student" });
    }

    const candidateIds = [studentId, String(studentId)];
    if (req.student?._id) candidateIds.push(String(req.student._id));
    if (req.student?.id) candidateIds.push(String(req.student.id));
    if (req.user?.studentId) candidateIds.push(String(req.user.studentId));
    if (req.user?._id) candidateIds.push(String(req.user._id));
    if (req.user?.id) candidateIds.push(String(req.user.id));
    const uniqueIds = [...new Set(candidateIds.filter(Boolean).map(String))];
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const uuidIds = uniqueIds.filter((id) => uuidRegex.test(id));
    const targetCfOrderId = String(req.body?.cfOrderId || "").trim();
    const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    let config = null;
    try {
      config = await getCashfreeConfig();
    } catch (_) {
      return res.json({
        success: true,
        unlockedCount: 0,
        unlocked: [],
        failedCount: 0,
        processingOrders: [],
        pendingPremiumOrder: null,
        pendingStoreOrder: null,
      });
    }

    const [rawOrders, cfRows] = await Promise.all([
      Order.find({ studentId: { $in: uniqueIds } }).sort({ createdAt: -1 }).catch(() => []),
      uuidIds.length > 0
        ? supabase
            .from("cashfree_payments")
            .select("id, order_id, cf_order_id, plan, type, amount, currency, purpose, status, student_id, metadata, created_at")
            .in("student_id", uuidIds)
            .order("created_at", { ascending: false })
            .limit(12)
            .then((r) => r.data || [])
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const unlocked = [];
    let failedCount = 0;
    const processingOrders = [];
    let checkedCount = 0;
    const MAX_CHECKS = 6;

    // 1. Reconcile pending Store & Pass orders
    for (const ord of rawOrders || []) {
      const st = String(ord.paymentStatus || "pending").toLowerCase();
      if (st !== "pending" && st !== "processing") continue;
      const cfId = String(ord.cfOrderId || "").trim();
      if (!cfId) continue;
      if (targetCfOrderId && cfId !== targetCfOrderId) continue;
      const createdIso = new Date(ord.createdAt || 0).toISOString();
      if (!targetCfOrderId && createdIso < cutoffIso) continue;
      if (checkedCount >= MAX_CHECKS) break;
      checkedCount++;

      const items = Array.isArray(ord.items) ? ord.items : [];
      const isPass =
        String(ord.orderNumber || "").toUpperCase().startsWith("PASS") ||
        cfId.startsWith("pass_") ||
        items.some((it) => String(it?.productType || "").toLowerCase() === "pass");

      const cfStatus = await checkCashfreeOrderStatus(cfId, config);
      if (cfStatus?.status === "success") {
        if (isPass) {
          await fulfillPassOrderByRecord(ord, cfStatus);
          unlocked.push({ category: "pass", cfOrderId: cfId, title: "ClassTech All-Access Pass" });
        } else {
          await fulfillStoreOrderByRecord(ord, cfStatus, req.user?._id || studentId);
          unlocked.push({
            category: "product",
            cfOrderId: cfId,
            title: items[0]?.title || "Store Order",
          });
        }
      } else if (cfStatus?.status === "failed") {
        ord.paymentStatus = "failed";
        await ord.save().catch(() => {});
        failedCount++;
      } else {
        processingOrders.push({
          orderCategory: isPass ? "pass" : "product",
          orderNumber: ord.orderNumber || cfId,
          cfOrderId: cfId,
          amount: Number(ord.totalAmount || 0),
          title: isPass
            ? "ClassTech All-Access Pass"
            : items[0]?.title || "Store Order",
          createdAt: ord.createdAt,
        });
      }
    }

    // 2. Reconcile pending ClassTech Premium orders in cashfree_payments
    for (const row of cfRows || []) {
      const st = String(row.status || "pending").toLowerCase();
      if (st !== "pending" && st !== "processing") continue;
      const cfId = String(row.cf_order_id || row.order_id || "").trim();
      if (!cfId) continue;
      if (targetCfOrderId && cfId !== targetCfOrderId) continue;
      if (!targetCfOrderId && String(row.created_at || "") < cutoffIso) continue;
      if (checkedCount >= MAX_CHECKS) break;
      checkedCount++;

      const cfStatus = await checkCashfreeOrderStatus(cfId, config);
      const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
      const title = meta.packageName || row.purpose || "ClassTech Premium";

      if (cfStatus?.status === "success") {
        await supabase
          .from("cashfree_payments")
          .update({ status: "success", updated_at: new Date().toISOString() })
          .eq("id", row.id);
        await fulfillStudentPremiumPayment({
          studentId: String(row.student_id || studentId),
          packageId: meta.packageId || null,
          cfOrderId: cfId,
          extraStudentIds: uniqueIds,
        });
        unlocked.push({ category: "premium", cfOrderId: cfId, title });
      } else if (cfStatus?.status === "failed") {
        await supabase
          .from("cashfree_payments")
          .update({ status: "failed", updated_at: new Date().toISOString() })
          .eq("id", row.id);
        failedCount++;
      } else {
        processingOrders.push({
          orderCategory: "premium",
          orderNumber: `PREM-${cfId.replace(/[^a-zA-Z0-9]/g, "").slice(-8).toUpperCase()}`,
          cfOrderId: cfId,
          amount: Number(row.amount || 0),
          title,
          createdAt: row.created_at,
        });
      }
    }

    const pendingPremiumOrder =
      processingOrders.find((o) => o.orderCategory === "premium") || null;
    const pendingStoreOrder =
      processingOrders.find((o) => o.orderCategory === "product" || o.orderCategory === "pass") || null;

    return res.json({
      success: true,
      unlockedCount: unlocked.length,
      unlocked,
      failedCount,
      processingOrders,
      pendingPremiumOrder,
      pendingStoreOrder,
    });
  } catch (err) {
    console.error("reconcilePendingStudentOrders error:", err);
    return res.status(500).json({ success: false, message: "Could not reconcile pending orders." });
  }
};

export const getStudentOrders = async (req, res) => {
  try {
    const studentId =
      req.headers["x-student-id"] ||
      req.query.studentId ||
      req.student?._id ||
      req.student?.id ||
      req.user?.studentId ||
      req.user?._id ||
      req.user?.id;

    if (!studentId) {
      return res.status(401).json({ message: "Unauthorized student" });
    }

    const candidateIds = [studentId, String(studentId)];
    if (req.student?._id) candidateIds.push(req.student._id, String(req.student._id));
    if (req.student?.id) candidateIds.push(req.student.id, String(req.student.id));
    if (req.user?.studentId) candidateIds.push(req.user.studentId, String(req.user.studentId));
    if (req.user?._id) candidateIds.push(req.user._id, String(req.user._id));
    if (req.user?.id) candidateIds.push(req.user.id, String(req.user.id));
    if (Array.isArray(req.students)) {
      req.students.forEach((s) => {
        if (s._id) candidateIds.push(s._id, String(s._id));
        if (s.id) candidateIds.push(s.id, String(s.id));
      });
    }
    const uniqueIds = [...new Set(candidateIds.filter(Boolean).map(String))];
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const uuidIds = uniqueIds.filter((id) => uuidRegex.test(id));

    const normalizeStatus = (raw) => {
      const s = String(raw || "pending").trim().toLowerCase();
      if (s === "paid" || s === "success" || s === "completed" || s === "active") return "success";
      if (s === "failed") return "failed";
      if (s === "cancelled" || s === "canceled" || s === "expired") return "cancelled";
      if (s === "refunded") return "refunded";
      return "processing";
    };

    // Fetch Store/Pass orders, ClassTech Premium gateway records, and StudentPasses in parallel
    const [rawOrders, cfRowsRes, passRows] = await Promise.all([
      Order.find({ studentId: { $in: uniqueIds } }).sort({ createdAt: -1 }).catch(() => []),
      uuidIds.length > 0
        ? supabase
            .from("cashfree_payments")
            .select("id, order_id, cf_order_id, plan, type, amount, currency, purpose, status, student_id, metadata, created_at")
            .in("student_id", uuidIds)
            .order("created_at", { ascending: false })
            .then((r) => r.data || [])
            .catch(() => [])
        : Promise.resolve([]),
      StudentPass.find({ studentId: { $in: uniqueIds } }).catch(() => []),
    ]);

    const seenCfIds = new Set();
    const unifiedOrders = [];

    // 1. Store Products, Bundles & Pass Orders
    for (const ord of rawOrders || []) {
      const plain = typeof ord.toObject === "function" ? ord.toObject() : { ...ord };
      const items = Array.isArray(plain.items) ? plain.items : [];
      const cfId = String(plain.cfOrderId || plain.cf_order_id || "").trim();
      if (cfId) seenCfIds.add(cfId);

      const isPassOrder =
        String(plain.orderNumber || "").toUpperCase().startsWith("PASS") ||
        cfId.startsWith("pass_") ||
        items.some((it) => String(it?.productType || "").toLowerCase() === "pass");

      unifiedOrders.push({
        ...plain,
        orderCategory: isPassOrder ? "pass" : "product",
        paymentStatus: normalizeStatus(plain.paymentStatus || plain.payment_status),
        createdAt: plain.createdAt || plain.created_at || new Date().toISOString(),
      });
    }

    // 2. ClassTech Premium Subscriptions from cashfree_payments
    for (const row of cfRowsRes || []) {
      const cfId = String(row.cf_order_id || row.order_id || "").trim();
      if (cfId && seenCfIds.has(cfId)) continue;
      if (cfId) seenCfIds.add(cfId);

      const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
      const billingCycle = String(meta.billingCycle || row.plan || "monthly").toLowerCase();
      const cycleLabel = billingCycle === "yearly" ? "Yearly" : "Monthly";
      const title = meta.packageName || row.purpose || `ClassTech Premium (${cycleLabel})`;
      const shortCode = (cfId || String(row.id || "")).replace(/[^a-zA-Z0-9]/g, "").slice(-8).toUpperCase();

      unifiedOrders.push({
        _id: row.id,
        id: row.id,
        orderNumber: `PREM-${shortCode || "ORDER"}`,
        orderCategory: "premium",
        paymentStatus: normalizeStatus(row.status),
        totalAmount: Number(row.amount || 0),
        currency: row.currency || "INR",
        cfOrderId: cfId,
        createdAt: row.created_at || new Date().toISOString(),
        items: [
          {
            title,
            price: Number(row.amount || 0),
            productType: "premium",
            billingCycle,
            isDigital: true,
          },
        ],
      });
    }

    // 3. Any standalone ClassTech Pass records not already represented in orders
    for (const p of passRows || []) {
      const plain = typeof p.toObject === "function" ? p.toObject() : { ...p };
      const cfId = String(plain.cfOrderId || plain.cf_order_id || "").trim();
      if (cfId && seenCfIds.has(cfId)) continue;
      if (cfId) seenCfIds.add(cfId);

      unifiedOrders.push({
        _id: plain._id || plain.id,
        id: plain._id || plain.id,
        orderNumber: plain.orderId || `PASS-${String(plain._id || plain.id || "").slice(-8).toUpperCase()}`,
        orderCategory: "pass",
        paymentStatus: normalizeStatus(plain.status || "success"),
        totalAmount: Number(plain.price || 0),
        currency: "INR",
        cfOrderId: cfId,
        createdAt: plain.createdAt || plain.created_at || plain.validFrom || new Date().toISOString(),
        items: [
          {
            title: plain.passTitle || "ClassTech All-Access Pass",
            price: Number(plain.price || 0),
            productType: "pass",
            isDigital: true,
          },
        ],
      });
    }

    unifiedOrders.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    res.json({ success: true, orders: unifiedOrders });
  } catch (err) {
    console.error("getStudentOrders error:", err);
    res.status(500).json({ message: "Failed to fetch student orders", error: err.message });
  }
};

// -------------------------------------------------------------
// CLASSTECH PASS (ALL-ACCESS PASS): STUDENT & PUBLIC
// -------------------------------------------------------------

export const getClassTechPassDetails = async (req, res) => {
  try {
    const studentId = getStudentIdFromReq(req);
    const [setting, activePass] = await Promise.all([
      getCachedStoreSettingsDoc(),
      getStudentActivePass(studentId),
    ]);
    const passDefaults = {
      isEnabled: true,
      title: "ClassTech All-Access Pass",
      tagline: "Unlock Every Test Series & Notes Library with 1-Click",
      description: "Get unrestricted 1-click access to all test series, chapter questions, and handwritten notes across NEET, JEE, and Board exams for 1 full year.",
      price: 999,
      originalPrice: 2999,
      validityDays: 365,
      posterUrl: "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?w=1200&q=80",
      features: [
        "Instant 1-Click unlock on all Store Test Series",
        "Unlimited access to all Handwritten Notes & Mindmaps",
        "Detailed AI test analytics and solutions",
        "Valid for 365 days across all subjects",
      ],
    };

    const savedPass = setting?.value?.classtechPass || {};
    const pass = { ...passDefaults, ...savedPass };

    res.json({
      success: true,
      pass,
      hasActivePass: !!activePass,
      activePass: activePass || null,
    });
  } catch (err) {
    console.error("getClassTechPassDetails error:", err);
    res.status(500).json({ message: "Failed to get ClassTech Pass details", error: err.message });
  }
};

export const getStudentPassStatus = async (req, res) => {
  try {
    const studentId = getStudentIdFromReq(req);
    if (!studentId) {
      return res.status(401).json({ message: "Unauthorized student" });
    }

    const activePass = await getStudentActivePass(studentId);
    if (!activePass) {
      return res.json({
        hasActivePass: false,
        activePass: null,
        daysRemaining: 0,
      });
    }

    const now = new Date();
    const expiry = new Date(activePass.validUntil);
    const diffMs = expiry.getTime() - now.getTime();
    const daysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));

    res.json({
      hasActivePass: true,
      activePass,
      daysRemaining,
      expiryDate: activePass.validUntil,
      claimedCount: Array.isArray(activePass.claimedProducts) ? activePass.claimedProducts.length : 0,
    });
  } catch (err) {
    console.error("getStudentPassStatus error:", err);
    res.status(500).json({ message: "Failed to fetch student pass status", error: err.message });
  }
};

export const claimProductWithPass = async (req, res) => {
  try {
    const studentId = getStudentIdFromReq(req);
    if (!studentId) {
      return res.status(401).json({ message: "Unauthorized student. Please log in." });
    }

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({ message: "Student record not found" });
    }

    const activePass = await getStudentActivePass(studentId);
    if (!activePass) {
      return res.status(403).json({
        message: "You need an active ClassTech Pass to claim this product for free.",
        needsPass: true,
      });
    }

    const { productId } = req.body;
    if (!productId) {
      return res.status(400).json({ message: "productId is required" });
    }

    const product = await Product.findById(productId);
    if (!product || product.status !== "active") {
      return res.status(404).json({ message: "Product is currently unavailable or archived" });
    }

    // Check if already claimed / purchased
    const purchasedSet = await getStudentPurchasedProductIds(req);
    const prodIdStr = String(product._id || product.id);
    if (purchasedSet.has(prodIdStr)) {
      return res.json({
        success: true,
        alreadyOwned: true,
        message: `"${product.title}" is already in your tests & notes library!`,
        product: {
          ...(typeof product.toObject === "function" ? product.toObject() : product),
          isPurchased: true,
        },
      });
    }

    const orderNumber = `PASS-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const studentPhone = String(student.phone || student.mobileNumber || "9999999999").replace(/\D/g, "").slice(-10);
    const studentEmail = student.email || "student@classtech.in";
    const studentName = student.name || "Student";

    const formattedItem = {
      productId: product._id || product.id,
      title: product.title,
      price: 0,
      quantity: 1,
      productType: product.productType,
      isDigital: product.isDigital,
      testSeriesIds: (product.testSeriesIds || []).map(String),
      notesPdfUrl: product.notesPdfUrl || "",
      notesTitle: product.notesTitle || product.title,
      notesType: product.notesType || product.notes_type || "Chapter Notes",
      subject: product.subject || "",
      topic: product.topic || "",
      category: product.category || "",
      digitalFileUrl: product.digitalFileUrl || "",
      bundleItems: product.bundleItems || [],
    };

    // Create free Order granted via ClassTech Pass
    const order = await Order.create({
      orderNumber,
      studentId: student._id || student.id,
      studentName,
      studentEmail,
      studentPhone: studentPhone.length === 10 ? studentPhone : "9999999999",
      instituteId: student.institute || student.user || null,
      items: [formattedItem],
      totalAmount: 0,
      currency: "INR",
      paymentStatus: "paid",
      paymentMethod: "classtech_pass",
      cfOrderId: `pass_${orderNumber}`,
      fulfillmentStatus: "fulfilled",
      shippingAddress: {},
    });

    // If Flashcards deck product, clone directly into student's Flashcards library
    const fcDeckId = extractFlashcardDeckId(product);
    if (fcDeckId) {
      await cloneStoreFlashcardDeckForStudent({
        templateDeckId: fcDeckId,
        studentId: order.studentId,
        instituteId: order.instituteId || null,
        productTitle: product.title,
        subject: product.subject || "",
        topic: product.topic || "",
        unlockedViaPass: true,
      });
    }

    // If PDF notes or any non-test-series digital category, unlock in Notes page
    const unlockedPdfUrl = resolveUnlockedNotePdfUrl(product);
    if (unlockedPdfUrl) {
      const resolvedType = resolveUnlockedNoteType(product);
      try {
        await Note.create({
          institute: order.instituteId || null,
          createdBy: student._id || student.id,
          title: product.notesTitle || product.title,
          pdfUrl: unlockedPdfUrl,
          pdfPublicId: `store_pass_${order.orderNumber}`,
          targetType: "student",
          students: [order.studentId],
          category: "Store Notes",
          type: resolvedType,
          notesType: resolvedType,
          subject: product.subject || "",
          topic: product.topic || "",
          isPurchased: true,
        });
      } catch (nErr) {
        console.warn("Failed to create note record for claimed item:", nErr.message);
      }
    }

    // If bundle items
    if (Array.isArray(product.bundleItems)) {
      for (const bItem of product.bundleItems) {
        if (bItem.type === "notes" && bItem.url) {
          try {
            await Note.create({
              institute: order.instituteId || null,
              createdBy: student._id || student.id,
              title: bItem.title || "Bundle Notes",
              pdfUrl: bItem.url,
              pdfPublicId: `store_pass_${order.orderNumber}`,
              targetType: "student",
              students: [order.studentId],
              category: "Store Notes",
              type: "Chapter Notes",
              isPurchased: true,
            });
          } catch (_) {}
        }
      }
    }

    await unlockSubjectBundleResources({
      item: product,
      order,
      studentId: order.studentId,
      createdBy: student._id || student.id,
      publicIdPrefix: "store_pass",
    });

    // Track claimed item on StudentPass
    try {
      const passId = activePass._id || activePass.id;
      if (passId) {
        const passDoc = await StudentPass.findById(passId);
        if (passDoc) {
          const currentClaimed = Array.isArray(passDoc.claimedProducts) ? passDoc.claimedProducts : [];
          if (!currentClaimed.includes(prodIdStr)) {
            passDoc.claimedProducts = [...currentClaimed, prodIdStr];
            await passDoc.save();
          }
        }
      }
    } catch (_) {}

    // Invalidate caches so tests, notes, and flashcards lists update immediately
    try {
      const sId = String(student._id || student.id || "");
      if (sId) {
        await deleteCache(`student:test_series:${sId}`);
        await deleteCache(`student:notes:${sId}`);
        await deleteCache(`student:flashcards:dashboard:${sId}`);
        await deleteCache(`student:purchased_product_ids:${sId}`);
      }
      await clearCachePattern(`student:test_series:*`);
      await clearCachePattern(`student:notes:*`);
      await clearCachePattern(`student:flashcards:dashboard:*`);
      await clearCachePattern(`student:purchased_product_ids:*`);
    } catch (_) {}

    // Server-verified PostHog event for pass claim / bundle claim (non-blocking)
    const claimedType = String(product.productType || product.product_type || "").toLowerCase();
    captureEvent(
      claimedType === "bundle" ? "server_bundle_claimed" : "server_pass_product_claimed",
      {
        product_type: claimedType || "resource",
        subject: product.subject || "",
        goal: product.category || "",
        method: "classtech_pass",
      },
      String(order.studentId || student._id || student.id)
    ).catch(() => {});

    return res.json({
      success: true,
      message: `"${product.title}" added to your library successfully!`,
      orderId: order._id || order.id,
      orderNumber,
      product: {
        ...(typeof product.toObject === "function" ? product.toObject() : product),
        isPurchased: true,
      },
    });
  } catch (err) {
    console.error("claimProductWithPass error:", err);
    res.status(500).json({ message: "Failed to claim product with pass", error: err.message });
  }
};

export const passCheckout = async (req, res) => {
  try {
    const studentId = getStudentIdFromReq(req);
    if (!studentId) {
      return res.status(401).json({ message: "Unauthorized student. Please log in." });
    }

    let student = await Student.findById(studentId);
    if (!student && req.student) {
      student = req.student;
    }
    if (!student) {
      student = await Student.findOne({ $or: [{ user: studentId }, { _id: studentId }] });
    }
    if (!student) {
      const u = await User.findById(studentId);
      if (u) {
        student = await Student.findOne({ $or: [{ email: u.email }, { phone: u.phone }] });
        if (!student) {
          student = await Student.create({
            user: u._id,
            name: u.name || "Student",
            phone: u.phone || "9999999999",
            email: u.email,
            parentName: "Parent",
            parentPhone: u.phone || "9999999999",
            enrollmentNumber: `STU-PASS-${Date.now().toString().slice(-6)}`,
          });
        }
      }
    }

    if (!student) {
      return res.status(404).json({ message: "Student record not found" });
    }

    // Check if student already has active pass
    const existingActivePass = await getStudentActivePass(studentId);
    if (existingActivePass) {
      return res.status(400).json({
        message: "You already have an active ClassTech Pass! Unlimited access is currently active.",
        pass: existingActivePass,
      });
    }

    // Get current pass configuration
    const setting = await SystemSetting.findOne({ key: "store_settings" });
    const passConfig = setting?.value?.classtechPass || {
      isEnabled: true,
      title: "ClassTech All-Access Pass",
      price: 999,
      validityDays: 365,
    };

    if (!passConfig.isEnabled) {
      return res.status(400).json({ message: "ClassTech Pass is currently not available for purchase." });
    }

    const price = Number(passConfig.price ?? 999);
    const validityDays = Number(passConfig.validityDays ?? 365);
    const orderNumber = `PASS-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const studentPhone = String(student.phone || student.mobileNumber || "9999999999").replace(/\D/g, "").slice(-10);
    const studentEmail = student.email || "student@classtech.in";
    const studentName = student.name || "Student";

    // If price is 0, instant activation
    if (price <= 0) {
      const validUntil = new Date(Date.now() + validityDays * 24 * 60 * 60 * 1000);
      const studentPass = await StudentPass.create({
        studentId: String(student._id || student.id),
        passTitle: passConfig.title || "ClassTech All-Access Pass",
        price: 0,
        validityDays,
        orderId: orderNumber,
        status: "active",
        validFrom: new Date(),
        validUntil,
        claimedProducts: [],
      });

      await Order.create({
        orderNumber,
        studentId: student._id || student.id,
        studentName,
        studentEmail,
        studentPhone: studentPhone.length === 10 ? studentPhone : "9999999999",
        instituteId: student.institute || student.user || null,
        items: [
          {
            title: passConfig.title || "ClassTech All-Access Pass",
            price: 0,
            quantity: 1,
            productType: "classtech_pass",
            isDigital: true,
          },
        ],
        totalAmount: 0,
        currency: "INR",
        paymentStatus: "paid",
        paymentMethod: "free",
        cfOrderId: `free_${orderNumber}`,
        fulfillmentStatus: "fulfilled",
      });

      return res.json({
        success: true,
        isFree: true,
        orderNumber,
        message: "ClassTech Pass activated successfully!",
        pass: studentPass,
      });
    }

    const cfOrderId = "pass_" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
    const config = await getCashfreeConfig();
    const { appId, secretKey, environment } = config;
    const baseUrl = getBaseUrl(environment);

    const headers = {
      "Content-Type": "application/json",
      "x-api-version": "2023-08-01",
      "x-client-id": appId,
      "x-client-secret": secretKey,
    };

    const rawFrontendUrl = process.env.FRONTEND_URL || "https://app.classtech.in";
    const secureFrontendUrl = rawFrontendUrl.startsWith("http://")
      ? rawFrontendUrl.replace(/^http:\/\//, "https://")
      : rawFrontendUrl.startsWith("https://")
      ? rawFrontendUrl
      : `https://${rawFrontendUrl}`;

    const cleanCustId = String(student._id || student.id || studentId).replace(/[^a-zA-Z0-9_-]/g, "");
    const cleanCustPhone = studentPhone.length === 10 ? studentPhone : "9876543210";
    const cleanCustEmail = studentEmail && studentEmail.includes("@") ? studentEmail.trim() : "student@classtech.in";
    const cleanCustName = (studentName || "ClassTech Learner").trim();

    const payload = {
      order_id: cfOrderId,
      order_amount: price,
      order_currency: "INR",
      customer_details: {
        customer_id: cleanCustId,
        customer_name: cleanCustName,
        customer_email: cleanCustEmail,
        customer_phone: cleanCustPhone,
      },
      order_meta: {
        return_url: `${secureFrontendUrl}/store/pass/verify?order_id=${cfOrderId}`,
      },
      order_note: `ClassTech Pass Subscription #${orderNumber}`,
    };

    let paymentSessionId = "";
    try {
      const cfRes = await axios.post(`${baseUrl}/orders`, payload, { headers });
      paymentSessionId = cfRes.data?.payment_session_id || "";
    } catch (cfErr) {
      console.error("Cashfree Pass Order Error:", cfErr.response?.data || cfErr.message);
      return res.status(500).json({
        message: cfErr.response?.data?.message || "Failed to initiate Cashfree payment session for ClassTech Pass",
        error: cfErr.response?.data?.message || cfErr.message,
      });
    }

    if (!paymentSessionId) {
      return res.status(500).json({
        message: "Payment gateway did not return a session token. Please verify Cashfree API credentials.",
      });
    }

    const order = await Order.create({
      orderNumber,
      studentId: student._id || student.id,
      studentName,
      studentEmail,
      studentPhone: studentPhone.length === 10 ? studentPhone : "9999999999",
      instituteId: student.institute || student.user || null,
      items: [
        {
          title: passConfig.title || "ClassTech All-Access Pass",
          price,
          quantity: 1,
          productType: "classtech_pass",
          isDigital: true,
        },
      ],
      totalAmount: price,
      currency: "INR",
      paymentStatus: "pending",
      paymentMethod: "cashfree",
      cfOrderId,
      cfPaymentSessionId: paymentSessionId,
      fulfillmentStatus: "pending",
    });

    res.json({
      success: true,
      orderNumber,
      orderId: order._id || order.id,
      cfOrderId,
      paymentSessionId,
      totalAmount: price,
      environment,
    });
  } catch (err) {
    console.error("passCheckout error:", err);
    res.status(500).json({ message: "Failed to initiate pass checkout", error: err.message });
  }
};

export const verifyPassPayment = async (req, res) => {
  try {
    const studentId = getStudentIdFromReq(req);
    const { orderId, cfOrderId } = req.body;

    const queryConditions = [];
    if (orderId) {
      queryConditions.push({ _id: orderId });
      queryConditions.push({ orderNumber: orderId });
    }
    if (cfOrderId) {
      queryConditions.push({ cfOrderId });
    }

    if (queryConditions.length === 0) {
      return res.status(400).json({ message: "orderId or cfOrderId is required." });
    }

    const order = await Order.findOne({ $or: queryConditions });
    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    const sId = String(order.studentId || studentId);

    // If order already paid, return pass
    if (order.paymentStatus === "paid") {
      let activePass = await getStudentActivePass(sId);
      return res.json({
        success: true,
        message: "ClassTech Pass already active!",
        order,
        pass: activePass,
      });
    }

    const config = await getCashfreeConfig();
    const cfStatus = await verifyCashfreeOrderWithRetry(order.cfOrderId || cfOrderId, config, {
      maxAttempts: 4,
      delayMs: 1500,
    });

    const isPaid =
      order.paymentStatus === "paid" ||
      cfStatus?.status === "success" ||
      cfStatus?.status === "paid" ||
      cfStatus?.status === "PAID" ||
      cfStatus?.order_status === "PAID" ||
      cfStatus?.rawData?.order_status === "PAID" ||
      (Array.isArray(cfStatus?.rawData?.payments) &&
        cfStatus.rawData.payments.some(
          (p) => String(p?.payment_status || "").toUpperCase() === "SUCCESS"
        ));

    if (isPaid) {
      order.paymentStatus = "paid";
      order.cfPaymentId =
        cfStatus?.payment_id ||
        cfStatus?.cf_payment_id ||
        cfStatus?.rawData?.payments?.find(
          (p) => String(p?.payment_status || "").toUpperCase() === "SUCCESS"
        )?.cf_payment_id ||
        order.cfOrderId;
      order.fulfillmentStatus = "fulfilled";
      await order.save();

      // Get settings for validity days
      const setting = await SystemSetting.findOne({ key: "store_settings" });
      const passConfig = setting?.value?.classtechPass || { validityDays: 365, title: "ClassTech All-Access Pass" };
      const validityDays = Number(passConfig.validityDays || 365);
      const validUntil = new Date(Date.now() + validityDays * 24 * 60 * 60 * 1000);

      // Create or update StudentPass
      let studentPass = await StudentPass.create({
        studentId: sId,
        passTitle: passConfig.title || "ClassTech All-Access Pass",
        price: Number(order.totalAmount || 999),
        validityDays,
        orderId: order.orderNumber,
        cfOrderId: order.cfOrderId,
        paymentId: order.cfPaymentId,
        status: "active",
        validFrom: new Date(),
        validUntil,
        claimedProducts: [],
      });

      // Invalidate pass & store ownership caches (Pass is independent of ClassTech Premium AI tier)
      await invalidateStudentPassCaches(sId);

      return res.json({
        success: true,
        message: "Congratulations! ClassTech All-Access Pass is now active!",
        order,
        pass: studentPass,
      });
    }

    return res.status(400).json({
      success: false,
      message: "Payment could not be verified or is still processing.",
      cfStatus,
    });
  } catch (err) {
    console.error("verifyPassPayment error:", err);
    res.status(500).json({ message: "Failed to verify pass payment", error: err.message });
  }
};

// -------------------------------------------------------------
// SUPER ADMIN: CLASSTECH PASS MANAGEMENT
// -------------------------------------------------------------

export const getAdminClassTechPass = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "store_settings" });
    const defaults = {
      isEnabled: true,
      title: "ClassTech All-Access Pass",
      tagline: "Unlock Every Test Series & Notes Library with 1-Click",
      description: "Get unrestricted 1-click access to all test series, chapter questions, and handwritten notes across NEET, JEE, and Board exams for 1 full year.",
      price: 999,
      originalPrice: 2999,
      validityDays: 365,
      posterUrl: "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?w=1200&q=80",
      features: [
        "Instant 1-Click unlock on all Store Test Series",
        "Unlimited access to all Handwritten Notes & Mindmaps",
        "Detailed AI test analytics and solutions",
        "Valid for 365 days across all subjects",
      ],
    };

    const savedPass = setting?.value?.classtechPass || {};
    const pass = { ...defaults, ...savedPass };

    // Subscriber stats
    const now = new Date();
    const allPasses = await StudentPass.find({});
    const activeCount = (allPasses || []).filter((p) => p.status === "active" && new Date(p.validUntil) > now).length;
    const totalRevenue = (allPasses || []).reduce((acc, p) => acc + (Number(p.price) || 0), 0);

    res.json({
      pass,
      metrics: {
        totalPassesSold: allPasses.length,
        activeSubscribers: activeCount,
        totalPassRevenue: totalRevenue,
      },
    });
  } catch (err) {
    console.error("getAdminClassTechPass error:", err);
    res.status(500).json({ message: "Failed to fetch pass settings", error: err.message });
  }
};

export const updateAdminClassTechPass = async (req, res) => {
  try {
    const { pass } = req.body;
    if (!pass || typeof pass !== "object") {
      return res.status(400).json({ message: "Invalid pass payload" });
    }

    let setting = await SystemSetting.findOne({ key: "store_settings" });
    if (!setting) {
      setting = await SystemSetting.create({
        key: "store_settings",
        value: {},
      });
    }

    const currentVal = setting.value || {};
    const currentPass = currentVal.classtechPass || {};
    const updatedPass = {
      ...currentPass,
      ...pass,
      price: Number(pass.price ?? currentPass.price ?? 999),
      originalPrice: Number(pass.originalPrice ?? currentPass.originalPrice ?? 2999),
      validityDays: Number(pass.validityDays ?? currentPass.validityDays ?? 365),
      isEnabled: pass.isEnabled !== undefined ? Boolean(pass.isEnabled) : (currentPass.isEnabled ?? true),
      features: Array.isArray(pass.features) ? pass.features : (currentPass.features || []),
      posterUrl: pass.posterUrl !== undefined ? String(pass.posterUrl).trim() : (currentPass.posterUrl || ""),
      title: pass.title ? String(pass.title).trim() : (currentPass.title || "ClassTech All-Access Pass"),
      tagline: pass.tagline ? String(pass.tagline).trim() : (currentPass.tagline || ""),
      description: pass.description ? String(pass.description).trim() : (currentPass.description || ""),
    };

    setting.value = {
      ...currentVal,
      classtechPass: updatedPass,
    };
    await setting.save();
    await deleteCache("store:settings:v1").catch(() => {});

    res.json({
      success: true,
      message: "ClassTech Pass settings updated successfully!",
      pass: updatedPass,
    });
  } catch (err) {
    console.error("updateAdminClassTechPass error:", err);
    res.status(500).json({ message: "Failed to update pass settings", error: err.message });
  }
};

export const uploadPassPoster = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: "No image file provided" });
    }

    const b64 = Buffer.from(req.file.buffer).toString("base64");
    const dataUri = `data:${req.file.mimetype};base64,${b64}`;

    const uploadRes = await cloudinary.uploader.upload(dataUri, {
      folder: "classtech_store/passes",
      resource_type: "image",
    });

    const posterUrl = uploadRes.secure_url || uploadRes.url;

    // Save directly to store_settings
    let setting = await SystemSetting.findOne({ key: "store_settings" });
    if (!setting) {
      setting = await SystemSetting.create({ key: "store_settings", value: {} });
    }

    const currentVal = setting.value || {};
    const currentPass = currentVal.classtechPass || {};
    currentPass.posterUrl = posterUrl;
    setting.value = { ...currentVal, classtechPass: currentPass };
    await setting.save();

    res.json({
      success: true,
      message: "Pass poster uploaded successfully!",
      posterUrl,
    });
  } catch (err) {
    console.error("uploadPassPoster error:", err);
    res.status(500).json({ message: "Failed to upload poster", error: err.message });
  }
};

/**
 * GET /api/store/admin/stats
 * Lightweight server-side count aggregation for Super Admin Store overview cards
 * (never loads full product rows into memory).
 */
export const getAdminStoreStats = async (req, res) => {
  try {
    const forceRefresh = req.query?.refresh === "true";
    const cacheKey = "store:admin:overview_stats";
    if (forceRefresh) {
      try {
        await deleteCache(cacheKey);
      } catch (_) {}
    }

    const stats = await getOrSetSWR(
      cacheKey,
      async () => {
        // 1. Read configured goals from store_settings
        const { data: stRow } = await supabase
          .from("system_settings")
          .select("value")
          .eq("key", "store_settings")
          .maybeSingle();

        const stVal = stRow?.value || {};
        const goalNamesMap = new Map(); // lower -> display label
        if (Array.isArray(stVal.goalsList)) {
          for (const g of stVal.goalsList) {
            const title = String(g?.title || "").trim();
            if (!title) continue;
            const key = title.toLowerCase();
            // Prefer canonical uppercase for NEET
            if (!goalNamesMap.has(key)) {
              goalNamesMap.set(key, key === "neet" ? "NEET" : title);
            }
          }
        }
        if (stVal.goalSubjects && typeof stVal.goalSubjects === "object") {
          for (const rawName of Object.keys(stVal.goalSubjects)) {
            const name = String(rawName || "").trim();
            if (!name) continue;
            const key = name.toLowerCase();
            if (!goalNamesMap.has(key)) {
              goalNamesMap.set(key, key === "neet" ? "NEET" : name);
            }
          }
        }
        const uniqueGoals = Array.from(goalNamesMap.values());

        const countProducts = async (applyFilter) => {
          let q = supabase.from("products").select("*", { count: "exact", head: true });
          if (applyFilter) q = applyFilter(q);
          const { count } = await q;
          return Number(count || 0);
        };

        // 2. Parallel head-only counts by status, pricing, and product_type
        const [
          totalProducts,
          activeProducts,
          freeProducts,
          testSeriesCount,
          flashcardsCount,
          mindmapsCount,
          notesCount,
          pyqsCount,
          formulasCount,
          bundleCount,
          offlineCount,
          activePassesRes,
          paidOrders,
        ] = await Promise.all([
          countProducts(),
          countProducts((q) => q.eq("status", "active")),
          countProducts((q) => q.eq("is_free", true)),
          countProducts((q) => q.eq("product_type", "test_series")),
          countProducts((q) => q.eq("product_type", "flashcards")),
          countProducts((q) => q.eq("product_type", "mind_maps")),
          countProducts((q) => q.eq("product_type", "notes")),
          countProducts((q) => q.eq("product_type", "pyqs")),
          countProducts((q) => q.eq("product_type", "formulas")),
          countProducts((q) => q.eq("product_type", "bundle")),
          countProducts((q) => q.eq("product_type", "offline")),
          supabase
            .from("student_passes")
            .select("*", { count: "exact", head: true })
            .eq("status", "active")
            .gte("expires_at", new Date().toISOString()),
          Order.find({ paymentStatus: "paid" }).catch(() => []),
        ]);

        // 3. Parallel head-only counts per Goal (case-insensitive exact match)
        const byGoal = await Promise.all(
          uniqueGoals.map(async (goalLabel) => {
            const count = await countProducts((q) => q.ilike("category", goalLabel));
            return { goal: goalLabel, count };
          })
        );
        byGoal.sort((a, b) => b.count - a.count || a.goal.localeCompare(b.goal));

        // 4. Aggregate purchased / claimed items from orders
        let totalOrders = 0;
        let paidOrderCount = 0;
        let freeClaimCount = 0;
        let totalItemsPurchasedOrClaimed = 0;
        let totalRevenue = 0;

        for (const o of paidOrders || []) {
          totalOrders++;
          const amt = Number(o.totalAmount || o.total_amount || 0);
          totalRevenue += amt;
          if (amt > 0) paidOrderCount++;
          else freeClaimCount++;
          const items = Array.isArray(o.items) ? o.items : [];
          if (items.length > 0) {
            for (const it of items) {
              totalItemsPurchasedOrClaimed += Math.max(1, Number(it?.quantity || 1));
            }
          } else {
            totalItemsPurchasedOrClaimed += 1;
          }
        }

        const knownTypeSum =
          testSeriesCount +
          flashcardsCount +
          mindmapsCount +
          notesCount +
          pyqsCount +
          formulasCount +
          bundleCount +
          offlineCount;

        return {
          totalProducts,
          activeProducts,
          freeProducts,
          paidProducts: Math.max(0, totalProducts - freeProducts),
          byType: {
            test_series: testSeriesCount,
            flashcards: flashcardsCount,
            mind_maps: mindmapsCount,
            notes: notesCount,
            pyqs: pyqsCount,
            formulas: formulasCount,
            bundle: bundleCount,
            offline: offlineCount,
            other: Math.max(0, totalProducts - knownTypeSum),
          },
          byGoal,
          purchases: {
            totalOrders,
            paidOrders: paidOrderCount,
            freeClaims: freeClaimCount,
            totalItemsPurchasedOrClaimed,
            totalRevenue,
            activePasses: Number(activePassesRes?.count || 0),
          },
          generatedAt: new Date().toISOString(),
        };
      },
      { ttlSeconds: 30, staleSeconds: 120 }
    );

    return res.json({ success: true, stats });
  } catch (err) {
    console.error("getAdminStoreStats error:", err);
    return res.status(500).json({ success: false, message: "Failed to load store stats", error: err.message });
  }
};
