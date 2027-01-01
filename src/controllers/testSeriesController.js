import fs from "fs";
import path from "path";
import TestSeriesFolder from "../models/TestSeriesFolder.js";
import TestSeries from "../models/TestSeries.js";
import TestSeriesCategory from "../models/TestSeriesCategory.js";
import InstituteTestSeriesAccess from "../models/InstituteTestSeriesAccess.js";
import TestSeriesAttempt from "../models/TestSeriesAttempt.js";
import Institute from "../models/Institute.js";
import Student from "../models/Student.js";
import Batch from "../models/Batch.js";
import User from "../models/User.js";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import StudentPass from "../models/StudentPass.js";
import { callGeminiApi, extractJsonFromText } from "../services/aiService.js";
import { isTeacherOfBatch } from "./teacherController.js";
import { logTeacherActivity } from "../utils/teacherActivityLogger.js";
import mongoose, { toValidUUID } from "../utils/supabaseModel.js";
import { supabase } from "../utils/supabase.js";
import { getCache, setCache, deleteCache, clearCachePattern, getOrSetSWR } from "../utils/cache.js";
import { queryPg } from "../config/pgPool.js";
import { sendStudentNotification } from "../services/notificationService.js";
import { autoIngestFromTestAttempt } from "../services/mistakeBookService.js";
import { formatDisplayMath } from "../utils/mathFormatter.js";
import {
  getStudentPassAccessState,
  isTestSeriesPassLocked,
  normalizeStudentIds,
} from "../services/passAccessService.js";

const DEFAULT_CATEGORIES = [
  { name: "Class 10", icon: "🎓" },
  { name: "Class 11", icon: "📚" },
  { name: "Class 12", icon: "🏆" },
  { name: "JEE Main & Advanced", icon: "⚛️" },
  { name: "NEET", icon: "🩺" },
  { name: "Bank & SSC", icon: "🏛️" },
  { name: "CUET", icon: "🎯" },
  { name: "Foundation", icon: "🌱" },
  { name: "Olympiad", icon: "🥇" },
  { name: "General", icon: "📝" },
];

// Helper to sanitize questions for student taking test (hide answers)
function sanitizeQuestionsForStudent(questions = []) {
  return questions.map((q) => ({
    id: q.id,
    type: q.type,
    question: q.question,
    questionImageUrl: q.questionImageUrl || "",
    passageId: q.passageId || "",
    passageTitle: q.passageTitle || "",
    passageText: q.passageText || "",
    passageImageUrl: q.passageImageUrl || "",
    options: (q.options || []).map((opt) => ({
      id: opt.id,
      text: opt.text || "",
      imageUrl: opt.imageUrl || "",
    })),
    marks: q.marks,
    negativeMarks: q.negativeMarks,
  }));
}

// -------------------------------------------------------------
// CATEGORIES, SUBJECTS & TOPICS TAXONOMY
// -------------------------------------------------------------

const FALLBACK_DIR = process.env.FALLBACK_DIR || path.join(process.cwd(), "scratch", "data");
const TAXONOMY_FILE = path.join(FALLBACK_DIR, "category_taxonomy.json");

export function readCategoryTaxonomy() {
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    if (!fs.existsSync(TAXONOMY_FILE)) {
      fs.writeFileSync(TAXONOMY_FILE, JSON.stringify({}, null, 2));
      return {};
    }
    return JSON.parse(fs.readFileSync(TAXONOMY_FILE, "utf8")) || {};
  } catch (e) {
    return {};
  }
}

export function writeCategoryTaxonomy(data) {
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    fs.writeFileSync(TAXONOMY_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.warn("Could not write category_taxonomy.json:", e.message);
  }
}

export const getCategories = async (req, res) => {
  try {
    let dbCategories = await TestSeriesCategory.find({}).sort({ name: 1 });

    // Seed defaults into database if table is empty
    if (!dbCategories || dbCategories.length === 0) {
      try {
        for (const item of DEFAULT_CATEGORIES) {
          await TestSeriesCategory.create(item);
        }
        dbCategories = await TestSeriesCategory.find({}).sort({ name: 1 });
      } catch (_) {}
    }

    const taxonomy = readCategoryTaxonomy();

    // Aggregate exact test counts + distinct subjects/topics WITHOUT loading full test_series rows
    const testsTaxonomy = {};
    const categoryCounts = {}; // catKey -> { total, unlocked, locked }
    const subjectCounts = {}; // `${catKey}||${subLower}` -> total
    const topicCounts = {}; // `${catKey}||${subLower}||${topLower}` -> total

    const addAggRow = (catRaw, subRaw, topRaw, isLocked, cnt) => {
      const catKey = String(catRaw || "General").toLowerCase().trim();
      const subName = String(subRaw || "General").trim();
      const topName = String(topRaw || "General").trim();
      const subLower = subName.toLowerCase();
      const topLower = topName.toLowerCase();
      const n = Number(cnt || 1);

      if (!testsTaxonomy[catKey]) testsTaxonomy[catKey] = {};
      if (!testsTaxonomy[catKey][subName]) testsTaxonomy[catKey][subName] = new Set();
      if (topName) testsTaxonomy[catKey][subName].add(topName);

      if (!categoryCounts[catKey]) categoryCounts[catKey] = { total: 0, unlocked: 0, locked: 0 };
      categoryCounts[catKey].total += n;
      if (isLocked) categoryCounts[catKey].locked += n;
      else categoryCounts[catKey].unlocked += n;

      const sk = `${catKey}||${subLower}`;
      subjectCounts[sk] = (subjectCounts[sk] || 0) + n;

      const tk = `${catKey}||${subLower}||${topLower}`;
      topicCounts[tk] = (topicCounts[tk] || 0) + n;
    };

    let usedPgAgg = false;
    try {
      const pgRes = await queryPg(
        `SELECT COALESCE(NULLIF(TRIM(category), ''), 'General') AS category,
                COALESCE(NULLIF(TRIM(subject), ''), 'General') AS subject,
                COALESCE(NULLIF(TRIM(topic), ''), 'General') AS topic,
                COALESCE(is_locked, false) AS is_locked,
                COUNT(*)::int AS cnt
         FROM test_series
         GROUP BY 1, 2, 3, 4`
      );
      if (pgRes && Array.isArray(pgRes.rows)) {
        usedPgAgg = true;
        for (const r of pgRes.rows) {
          addAggRow(r.category, r.subject, r.topic, Boolean(r.is_locked), r.cnt);
        }
      }
    } catch (_) {}

    if (!usedPgAgg) {
      try {
        let from = 0;
        while (true) {
          const { data: rows, error: sbErr } = await supabase
            .from("test_series")
            .select("category, subject, topic, is_locked")
            .range(from, from + 999);
          if (sbErr || !rows || rows.length === 0) break;
          for (const t of rows) {
            addAggRow(t.category, t.subject, t.topic, Boolean(t.is_locked), 1);
          }
          if (rows.length < 1000) break;
          from += 1000;
        }
      } catch (_) {}
    }

    const categories = (dbCategories || []).map((c) => {
      const catName = c.name;
      const catKey = String(catName).toLowerCase().trim();
      const taxData = taxonomy[catKey] || {};
      const taxSubjects = Array.isArray(taxData.subjects)
        ? taxData.subjects
        : Array.isArray(c.subjects)
        ? c.subjects
        : [];

      // Build subject map
      const subjectMap = new Map();

      // 1. Add configured subjects from taxonomy
      taxSubjects.forEach((sub) => {
        if (!sub || !sub.name) return;
        const sName = String(sub.name).trim();
        const sLower = sName.toLowerCase();
        const topics = Array.isArray(sub.topics) ? [...sub.topics] : [];
        subjectMap.set(sLower, {
          name: sName,
          icon: sub.icon || "📚",
          topics: topics.map((t) => String(t).trim()).filter(Boolean),
          testCount: subjectCounts[`${catKey}||${sLower}`] || 0,
        });
      });

      // 2. Merge subjects & topics discovered from existing tests
      if (testsTaxonomy[catKey]) {
        for (const [sName, topSet] of Object.entries(testsTaxonomy[catKey])) {
          const sLower = sName.toLowerCase();
          if (!subjectMap.has(sLower)) {
            subjectMap.set(sLower, {
              name: sName,
              icon: "📚",
              topics: Array.from(topSet),
              testCount: subjectCounts[`${catKey}||${sLower}`] || 0,
            });
          } else {
            const existingSub = subjectMap.get(sLower);
            const topicSet = new Set(existingSub.topics);
            topSet.forEach((t) => topicSet.add(t));
            existingSub.topics = Array.from(topicSet);
            existingSub.testCount = subjectCounts[`${catKey}||${sLower}`] || existingSub.testCount || 0;
          }
        }
      }

      // Attach per-topic counts onto each subject
      const subjectsWithCounts = Array.from(subjectMap.values()).map((sub) => {
        const sLower = sub.name.toLowerCase();
        const tCounts = {};
        (sub.topics || []).forEach((tp) => {
          const tLower = String(tp).toLowerCase().trim();
          tCounts[tLower] = topicCounts[`${catKey}||${sLower}||${tLower}`] || 0;
        });
        return {
          ...sub,
          topicCounts: tCounts,
        };
      });

      const catStats = categoryCounts[catKey] || { total: 0, unlocked: 0, locked: 0 };

      return {
        id: c._id || c.id,
        name: c.name,
        icon: c.icon || "📝",
        testCount: catStats.total,
        unlockedCount: catStats.unlocked,
        lockedCount: catStats.locked,
        subjects: subjectsWithCounts,
      };
    });

    res.json({
      categories: categories.map((c) => c.name),
      categoryList: categories,
    });
  } catch (error) {
    console.error("Error fetching categories:", error);
    res.status(500).json({ message: "Failed to fetch categories" });
  }
};

export const createCategory = async (req, res) => {
  try {
    const { name, icon } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ message: "Category name is required" });
    }

    const cleanName = name.trim();
    const existing = await TestSeriesCategory.findOne({ name: cleanName });
    if (existing) {
      return res.status(400).json({ message: "Category with this name already exists" });
    }

    const newCat = await TestSeriesCategory.create({
      name: cleanName,
      icon: icon ? icon.trim() : "📝",
      subjects: [],
    });

    const catKey = cleanName.toLowerCase().trim();
    const taxonomy = readCategoryTaxonomy();
    if (!taxonomy[catKey]) {
      taxonomy[catKey] = { name: cleanName, subjects: [] };
      writeCategoryTaxonomy(taxonomy);
    }

    res.status(201).json({
      message: "Category created successfully",
      category: {
        id: newCat._id || newCat.id,
        name: newCat.name,
        icon: newCat.icon,
        subjects: [],
      },
    });
  } catch (error) {
    console.error("Error creating category:", error);
    res.status(500).json({ message: "Failed to create category" });
  }
};

export const updateCategory = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, icon } = req.body;

    const cat = await TestSeriesCategory.findOne({
      $or: [{ _id: id }, { id: id }, { name: id }],
    });
    if (!cat) {
      return res.status(404).json({ message: "Category not found" });
    }

    const oldName = cat.name;
    const newName = name ? name.trim() : oldName;
    const newIcon = icon ? icon.trim() : cat.icon || "📝";

    if (newName.toLowerCase() !== oldName.toLowerCase()) {
      const existing = await TestSeriesCategory.findOne({ name: newName });
      if (existing && String(existing._id || existing.id) !== String(cat._id || cat.id)) {
        return res.status(400).json({ message: "Category with this name already exists" });
      }
    }

    cat.name = newName;
    cat.icon = newIcon;
    await cat.save();

    // If name changed, cascade update to TestSeries and TestSeriesFolder
    if (newName !== oldName) {
      try {
        await TestSeries.updateMany({ category: oldName }, { $set: { category: newName } });
        await TestSeriesFolder.updateMany({ category: oldName }, { $set: { category: newName } });
      } catch (cErr) {
        console.warn("Cascade category rename error:", cErr.message);
      }

      // Update taxonomy file
      const taxonomy = readCategoryTaxonomy();
      const oldKey = oldName.toLowerCase().trim();
      const newKey = newName.toLowerCase().trim();
      if (taxonomy[oldKey]) {
        taxonomy[newKey] = { ...taxonomy[oldKey], name: newName };
        delete taxonomy[oldKey];
        writeCategoryTaxonomy(taxonomy);
      }
    }

    try {
      await clearCachePattern("student:test_series:*");
    } catch (_) {}

    res.json({
      message: "Category updated successfully",
      category: {
        id: cat._id || cat.id,
        name: cat.name,
        icon: cat.icon,
      },
    });
  } catch (error) {
    console.error("Error updating category:", error);
    res.status(500).json({ message: "Failed to update category" });
  }
};

export const deleteCategory = async (req, res) => {
  try {
    const { id } = req.params;
    const cat = await TestSeriesCategory.findOne({
      $or: [{ _id: id }, { id: id }, { name: id }],
    });
    if (!cat) {
      return res.status(404).json({ message: "Category not found" });
    }

    const catKey = cat.name.toLowerCase().trim();
    await TestSeriesCategory.deleteOne({
      $or: [{ _id: id }, { id: id }, { name: id }],
    });

    const taxonomy = readCategoryTaxonomy();
    if (taxonomy[catKey]) {
      delete taxonomy[catKey];
      writeCategoryTaxonomy(taxonomy);
    }

    res.json({ message: "Category deleted successfully" });
  } catch (error) {
    console.error("Error deleting category:", error);
    res.status(500).json({ message: "Failed to delete category" });
  }
};

// -------------------------------------------------------------
// SUBJECTS CRUD INSIDE CATEGORY
// -------------------------------------------------------------

export const addSubject = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, icon } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ message: "Subject name is required" });
    }

    const cat = await TestSeriesCategory.findOne({
      $or: [{ _id: id }, { id: id }, { name: id }],
    });
    if (!cat) {
      return res.status(404).json({ message: "Category not found" });
    }

    const cleanSubName = name.trim();
    const cleanIcon = icon ? icon.trim() : "📚";
    const catKey = cat.name.toLowerCase().trim();

    const taxonomy = readCategoryTaxonomy();
    if (!taxonomy[catKey]) {
      taxonomy[catKey] = { name: cat.name, subjects: [] };
    }
    if (!Array.isArray(taxonomy[catKey].subjects)) {
      taxonomy[catKey].subjects = [];
    }

    const exists = taxonomy[catKey].subjects.some(
      (s) => s.name.toLowerCase() === cleanSubName.toLowerCase()
    );
    if (exists) {
      return res.status(400).json({ message: "Subject already exists in this category" });
    }

    const newSubject = {
      name: cleanSubName,
      icon: cleanIcon,
      topics: [],
    };
    taxonomy[catKey].subjects.push(newSubject);
    writeCategoryTaxonomy(taxonomy);

    try {
      cat.subjects = taxonomy[catKey].subjects;
      await cat.save();
    } catch (_) {}

    res.status(201).json({
      message: "Subject added successfully",
      subject: newSubject,
    });
  } catch (error) {
    console.error("Error adding subject:", error);
    res.status(500).json({ message: "Failed to add subject" });
  }
};

export const updateSubject = async (req, res) => {
  try {
    const { id, subjectName } = req.params;
    const { name: newName, icon: newIcon } = req.body;

    const cat = await TestSeriesCategory.findOne({
      $or: [{ _id: id }, { id: id }, { name: id }],
    });
    if (!cat) {
      return res.status(404).json({ message: "Category not found" });
    }

    const oldSubject = decodeURIComponent(subjectName).trim();
    const cleanNewName = newName ? newName.trim() : oldSubject;
    const catKey = cat.name.toLowerCase().trim();

    const taxonomy = readCategoryTaxonomy();
    if (!taxonomy[catKey] || !Array.isArray(taxonomy[catKey].subjects)) {
      taxonomy[catKey] = { name: cat.name, subjects: [] };
    }

    let subObj = taxonomy[catKey].subjects.find(
      (s) => s.name.toLowerCase() === oldSubject.toLowerCase()
    );
    if (!subObj) {
      subObj = { name: cleanNewName, icon: newIcon || "📚", topics: [] };
      taxonomy[catKey].subjects.push(subObj);
    } else {
      subObj.name = cleanNewName;
      if (newIcon) subObj.icon = newIcon.trim();
    }

    writeCategoryTaxonomy(taxonomy);

    try {
      cat.subjects = taxonomy[catKey].subjects;
      await cat.save();
    } catch (_) {}

    // Cascade update to TestSeries if subject name changed
    if (cleanNewName.toLowerCase() !== oldSubject.toLowerCase()) {
      try {
        await TestSeries.updateMany(
          { category: cat.name, subject: oldSubject },
          { $set: { subject: cleanNewName } }
        );
      } catch (cErr) {
        console.warn("Cascade subject rename error:", cErr.message);
      }
    }

    res.json({
      message: "Subject updated successfully",
      subject: subObj,
    });
  } catch (error) {
    console.error("Error updating subject:", error);
    res.status(500).json({ message: "Failed to update subject" });
  }
};

const resolveCategoryDocOrName = async (rawId) => {
  const decoded = decodeURIComponent(String(rawId || "")).trim();
  if (!decoded) return { cat: null, catName: "", catKey: "" };
  const decodedLower = decoded.toLowerCase();
  try {
    const allCats = await TestSeriesCategory.find({});
    const matched = (allCats || []).find(
      (c) =>
        String(c._id || "") === decoded ||
        String(c.id || "") === decoded ||
        String(c.name || "").trim().toLowerCase() === decodedLower
    );
    if (matched) {
      return {
        cat: matched,
        catName: String(matched.name || decoded).trim(),
        catKey: String(matched.name || decoded).trim().toLowerCase(),
      };
    }
  } catch (_) {}
  return { cat: null, catName: decoded, catKey: decodedLower };
};

export const deleteSubject = async (req, res) => {
  try {
    const { id, subjectName } = req.params;
    const { deleteTests } = req.query;

    const { cat, catName, catKey } = await resolveCategoryDocOrName(id);
    if (!catName) {
      return res.status(400).json({ message: "Category is required" });
    }

    const targetSub = decodeURIComponent(subjectName).trim();

    const taxonomy = readCategoryTaxonomy();
    if (taxonomy[catKey] && Array.isArray(taxonomy[catKey].subjects)) {
      taxonomy[catKey].subjects = taxonomy[catKey].subjects.filter(
        (s) => s.name.toLowerCase() !== targetSub.toLowerCase()
      );
      writeCategoryTaxonomy(taxonomy);
    }

    if (cat) {
      try {
        cat.subjects = taxonomy[catKey]?.subjects || [];
        await cat.save();
      } catch (_) {}
    }

    // Permanently delete all test series belonging to this category + subject (case-insensitive)
    // unless caller explicitly asks to keep tests (`deleteTests=false`).
    if (deleteTests === "false" || deleteTests === false) {
      try {
        await TestSeries.updateMany(
          { category: catName, subject: targetSub },
          { $set: { subject: "General" } }
        );
      } catch (_) {}
    } else {
      try {
        const allCatTests = await TestSeries.find({});
        const idsToDelete = (allCatTests || [])
          .filter(
            (t) =>
              String(t.category || "").trim().toLowerCase() === catKey &&
              String(t.subject || "General").trim().toLowerCase() === targetSub.toLowerCase()
          )
          .map((t) => t._id || t.id)
          .filter(Boolean);

        if (idsToDelete.length > 0) {
          await TestSeries.deleteMany({ _id: { $in: idsToDelete } });
        }
      } catch (delErr) {
        console.warn("deleteSubject cascading test deletion warning:", delErr.message);
      }
    }

    res.json({ message: "Subject deleted successfully" });
  } catch (error) {
    console.error("Error deleting subject:", error);
    res.status(500).json({ message: "Failed to delete subject" });
  }
};

// -------------------------------------------------------------
// CHAPTERS / TOPICS CRUD INSIDE SUBJECT & CATEGORY
// -------------------------------------------------------------

export const addTopic = async (req, res) => {
  try {
    const { id, subjectName } = req.params;
    const { name } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ message: "Chapter/Topic name is required" });
    }

    const cat = await TestSeriesCategory.findOne({
      $or: [{ _id: id }, { id: id }, { name: id }],
    });
    if (!cat) {
      return res.status(404).json({ message: "Category not found" });
    }

    const targetSub = decodeURIComponent(subjectName).trim();
    const cleanTopic = name.trim();
    const catKey = cat.name.toLowerCase().trim();

    const taxonomy = readCategoryTaxonomy();
    if (!taxonomy[catKey]) taxonomy[catKey] = { name: cat.name, subjects: [] };
    if (!Array.isArray(taxonomy[catKey].subjects)) taxonomy[catKey].subjects = [];

    let subObj = taxonomy[catKey].subjects.find(
      (s) => s.name.toLowerCase() === targetSub.toLowerCase()
    );
    if (!subObj) {
      subObj = { name: targetSub, icon: "📚", topics: [] };
      taxonomy[catKey].subjects.push(subObj);
    }
    if (!Array.isArray(subObj.topics)) subObj.topics = [];

    const exists = subObj.topics.some((t) => t.toLowerCase() === cleanTopic.toLowerCase());
    if (exists) {
      return res.status(400).json({ message: "Topic already exists in this subject" });
    }

    subObj.topics.push(cleanTopic);
    writeCategoryTaxonomy(taxonomy);

    try {
      cat.subjects = taxonomy[catKey].subjects;
      await cat.save();
    } catch (_) {}

    res.status(201).json({
      message: "Chapter/Topic added successfully",
      topic: cleanTopic,
    });
  } catch (error) {
    console.error("Error adding topic:", error);
    res.status(500).json({ message: "Failed to add topic" });
  }
};

export const updateTopic = async (req, res) => {
  try {
    const { id, subjectName, topicName } = req.params;
    const { name: newTopicName } = req.body;

    if (!newTopicName || !newTopicName.trim()) {
      return res.status(400).json({ message: "New chapter/topic name is required" });
    }

    const cat = await TestSeriesCategory.findOne({
      $or: [{ _id: id }, { id: id }, { name: id }],
    });
    if (!cat) {
      return res.status(404).json({ message: "Category not found" });
    }

    const targetSub = decodeURIComponent(subjectName).trim();
    const oldTopic = decodeURIComponent(topicName).trim();
    const cleanNewTopic = newTopicName.trim();
    const catKey = cat.name.toLowerCase().trim();

    const taxonomy = readCategoryTaxonomy();
    if (taxonomy[catKey] && Array.isArray(taxonomy[catKey].subjects)) {
      const subObj = taxonomy[catKey].subjects.find(
        (s) => s.name.toLowerCase() === targetSub.toLowerCase()
      );
      if (subObj && Array.isArray(subObj.topics)) {
        subObj.topics = subObj.topics.map((t) =>
          t.toLowerCase() === oldTopic.toLowerCase() ? cleanNewTopic : t
        );
        writeCategoryTaxonomy(taxonomy);
      }
    }

    try {
      cat.subjects = taxonomy[catKey]?.subjects || [];
      await cat.save();
    } catch (_) {}

    // Cascade update to TestSeries
    if (cleanNewTopic.toLowerCase() !== oldTopic.toLowerCase()) {
      try {
        await TestSeries.updateMany(
          { category: cat.name, subject: targetSub, topic: oldTopic },
          { $set: { topic: cleanNewTopic } }
        );
      } catch (cErr) {
        console.warn("Cascade topic rename error:", cErr.message);
      }
    }

    res.json({
      message: "Chapter/Topic updated successfully",
      topic: cleanNewTopic,
    });
  } catch (error) {
    console.error("Error updating topic:", error);
    res.status(500).json({ message: "Failed to update topic" });
  }
};

export const deleteTopic = async (req, res) => {
  try {
    const { id, subjectName, topicName } = req.params;
    const { deleteTests } = req.query;

    const { cat, catName, catKey } = await resolveCategoryDocOrName(id);
    if (!catName) {
      return res.status(400).json({ message: "Category is required" });
    }

    const targetSub = decodeURIComponent(subjectName).trim();
    const targetTopic = decodeURIComponent(topicName).trim();

    const taxonomy = readCategoryTaxonomy();
    if (taxonomy[catKey] && Array.isArray(taxonomy[catKey].subjects)) {
      const subObj = taxonomy[catKey].subjects.find(
        (s) => s.name.toLowerCase() === targetSub.toLowerCase()
      );
      if (subObj && Array.isArray(subObj.topics)) {
        subObj.topics = subObj.topics.filter(
          (t) => t.toLowerCase() !== targetTopic.toLowerCase()
        );
        writeCategoryTaxonomy(taxonomy);
      }
    }

    if (cat) {
      try {
        cat.subjects = taxonomy[catKey]?.subjects || [];
        await cat.save();
      } catch (_) {}
    }

    if (deleteTests === "false" || deleteTests === false) {
      try {
        await TestSeries.updateMany(
          { category: catName, subject: targetSub, topic: targetTopic },
          { $set: { topic: "General" } }
        );
      } catch (_) {}
    } else {
      try {
        const allTests = await TestSeries.find({});
        const idsToDelete = (allTests || [])
          .filter(
            (t) =>
              String(t.category || "").trim().toLowerCase() === catKey &&
              String(t.subject || "General").trim().toLowerCase() === targetSub.toLowerCase() &&
              String(t.topic || "General").trim().toLowerCase() === targetTopic.toLowerCase()
          )
          .map((t) => t._id || t.id)
          .filter(Boolean);

        if (idsToDelete.length > 0) {
          await TestSeries.deleteMany({ _id: { $in: idsToDelete } });
        }
      } catch (delErr) {
        console.warn("deleteTopic cascading test deletion warning:", delErr.message);
      }
    }

    res.json({ message: "Chapter/Topic deleted successfully" });
  } catch (error) {
    console.error("Error deleting topic:", error);
    res.status(500).json({ message: "Failed to delete topic" });
  }
};

export const getFolders = async (req, res) => {
  try {
    const { category, parentFolder } = req.query;
    const filter = {};

    if (category) filter.category = category;
    if (parentFolder !== undefined) {
      filter.parentFolder = parentFolder === "null" || !parentFolder ? null : parentFolder;
    }

    // Role check: super admin sees all global; teachers see allowed categories or own institute
    const isSuperAdmin = req.user?.role === "super_admin" || req.user?.role === "tech_admin";
    if (!isSuperAdmin) {
      const instituteId = req.user?.institute?._id || req.user?.institute || req.instituteId;
      const institute = await Institute.findById(instituteId);
      const allowedCategories = institute?.allowedTestSeriesCategories || [];

      filter.$or = [
        { isGlobal: true, category: { $in: allowedCategories.length > 0 ? allowedCategories : DEFAULT_CATEGORIES } },
        { institute: instituteId },
      ];
    }

    const folders = await TestSeriesFolder.find(filter).sort({ name: 1 });
    res.json({ folders });
  } catch (error) {
    console.error("Error fetching folders:", error);
    res.status(500).json({ message: "Failed to fetch folders" });
  }
};

export const createFolder = async (req, res) => {
  try {
    const { name, parentFolder, category, isGlobal } = req.body;
    if (!name) {
      return res.status(400).json({ message: "Folder name is required" });
    }

    let path = name.trim();
    let resolvedCategory = category ? category.trim() : "General";

    if (parentFolder) {
      const parent = await TestSeriesFolder.findById(parentFolder);
      if (parent) {
        path = `${parent.path} / ${name.trim()}`;
        if (!category && parent.category) {
          resolvedCategory = parent.category;
        }
      }
    }

    const isSuperAdmin = req.user?.role === "super_admin" || req.user?.role === "tech_admin";
    const instituteId = !isSuperAdmin
      ? req.user?.institute?._id || req.user?.institute || req.instituteId
      : null;

    const folder = await TestSeriesFolder.create({
      name: name.trim(),
      parentFolder: parentFolder || null,
      category: resolvedCategory,
      path,
      isGlobal: isSuperAdmin ? (isGlobal !== false) : false,
      institute: instituteId,
      createdBy: req.user?._id,
    });

    res.status(201).json({ folder });
  } catch (error) {
    console.error("Error creating folder:", error);
    res.status(500).json({ message: "Failed to create folder" });
  }
};

export const updateFolder = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, category } = req.body;

    const folder = await TestSeriesFolder.findById(id);
    if (!folder) {
      return res.status(404).json({ message: "Folder not found" });
    }

    if (name) folder.name = name.trim();
    if (category) folder.category = category.trim();

    // Recompute path
    if (folder.parentFolder) {
      const parent = await TestSeriesFolder.findById(folder.parentFolder);
      folder.path = parent ? `${parent.path} / ${folder.name}` : folder.name;
    } else {
      folder.path = folder.name;
    }

    await folder.save();
    res.json({ folder });
  } catch (error) {
    console.error("Error updating folder:", error);
    res.status(500).json({ message: "Failed to update folder" });
  }
};

export const deleteFolder = async (req, res) => {
  try {
    const { id } = req.params;
    const folder = await TestSeriesFolder.findById(id);
    if (!folder) {
      return res.status(404).json({ message: "Folder not found" });
    }

    // Delete subfolders as well
    await TestSeriesFolder.deleteMany({
      $or: [{ _id: id }, { parentFolder: id }, { path: new RegExp(`^${folder.path}`) }],
    });

    res.json({ message: "Folder and nested items removed successfully" });
  } catch (error) {
    console.error("Error deleting folder:", error);
    res.status(500).json({ message: "Failed to delete folder" });
  }
};

// -------------------------------------------------------------
// TEST SERIES CRUD
// -------------------------------------------------------------

export const getTestSeriesList = async (req, res) => {
  try {
    const { folder, category, subject, topic, search } = req.query;
    const isSuperAdmin = req.user?.role === "super_admin" || req.user?.role === "tech_admin";
    const isPaginated =
      req.query.paginated === "true" ||
      req.query.page !== undefined ||
      req.query.limit !== undefined;

    if (isSuperAdmin) {
      // Select lightweight metadata columns ONLY (exclude heavy `questions` JSONB)
      // to prevent Postgres 57014 statement timeouts and cut Supabase egress by >95%.
      const lightCols =
        "id, title, description, folder_id, folder_path, category, subject, topic, difficulty, duration_minutes, total_marks, passing_marks, instructions, is_global, is_locked, institute_id, created_by, is_published, created_at, updated_at";

      const formatRow = (r) => ({
        _id: r.id,
        id: r.id,
        title: r.title || "",
        description: r.description || "",
        folder: r.folder_id || null,
        folderPath: r.folder_path || "",
        category: r.category || "General",
        subject: r.subject || "General",
        topic: r.topic || "General",
        difficulty: r.difficulty || "Medium",
        durationMinutes: r.duration_minutes ?? 60,
        totalMarks: r.total_marks ?? 100,
        passingMarks: r.passing_marks ?? 40,
        instructions: r.instructions || "",
        isGlobal: r.is_global !== false,
        isLocked: Boolean(r.is_locked),
        institute: r.institute_id || null,
        createdBy: r.created_by || null,
        isPublished: r.is_published !== false,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        questions: [],
      });

      if (isPaginated) {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
        const offset = (page - 1) * limit;
        const safeSearch = String(search || "").replace(/[%(),]/g, " ").trim();

        let q = supabase
          .from("test_series")
          .select(lightCols, { count: "exact" })
          .order("created_at", { ascending: false });

        if (folder) q = q.eq("folder_id", folder);
        if (category && category !== "All") q = q.ilike("category", category.trim());
        if (subject && subject !== "All") q = q.ilike("subject", subject.trim());
        if (topic && topic !== "All") q = q.ilike("topic", topic.trim());
        if (safeSearch) {
          q = q.or(
            [
              `title.ilike.%${safeSearch}%`,
              `subject.ilike.%${safeSearch}%`,
              `topic.ilike.%${safeSearch}%`,
              `category.ilike.%${safeSearch}%`,
              `difficulty.ilike.%${safeSearch}%`,
            ].join(",")
          );
        }

        const { data: rows, error, count } = await q.range(offset, offset + limit - 1);
        if (error) throw error;

        const formatted = (rows || []).map(formatRow);
        const total = Number(count ?? formatted.length);
        return res.json({
          testSeries: formatted,
          total,
          page,
          limit,
          hasMore: offset + formatted.length < total,
        });
      }

      const allRows = [];
      const pageSize = 1000;
      for (let offset = 0; offset < 5000; offset += pageSize) {
        let q = supabase
          .from("test_series")
          .select(lightCols)
          .order("created_at", { ascending: false })
          .range(offset, offset + pageSize - 1);

        if (folder) q = q.eq("folder_id", folder);
        if (category && category !== "All") q = q.ilike("category", category.trim());
        if (subject && subject !== "All") q = q.ilike("subject", subject.trim());
        if (topic && topic !== "All") q = q.ilike("topic", topic.trim());
        if (search && search.trim()) q = q.ilike("title", `%${search.trim()}%`);

        const { data: chunk, error: chunkErr } = await q;
        if (chunkErr) throw chunkErr;
        if (!chunk || chunk.length === 0) break;
        allRows.push(...chunk);
        if (chunk.length < pageSize) break;
      }

      return res.json({ testSeries: allRows.map(formatRow) });
    }

    // Teacher Request
    const instituteId = req.user?.institute?._id || req.user?.institute || req.instituteId;
    const instStr = String(instituteId || "").trim();
    const instUuid = toValidUUID(instStr);
    const userId = String(req.user?._id || req.user?.id || "").trim();
    const userUuid = toValidUUID(userId);

    const institute = await Institute.findById(instituteId);

    const isFeatureEnabled =
      institute?.testSeriesFeatureEnabled === true ||
      (Array.isArray(institute?.allowedFeatures) && institute.allowedFeatures.includes("test_series"));

    if (!isFeatureEnabled) {
      return res.json({
        enabled: false,
        testSeries: [],
        message: "Test Series feature is not enabled for your institute.",
      });
    }

    // Attach institute access info first so added Library tests are included in My Tests
    const accessRecords = await InstituteTestSeriesAccess.find({
      $or: [
        { institute: instStr },
        { institute_id: instStr },
        { institute: instUuid },
        { institute_id: instUuid },
      ],
    });
    const accessMap = new Map();
    const addedLibraryIds = [];
    accessRecords.forEach((acc) => {
      const seriesId = String(acc.test_series_id || acc.testSeries || acc.test_series || "").trim();
      if (seriesId) {
        accessMap.set(seriesId, acc);
        addedLibraryIds.push(seriesId);
      }
    });

    const allowedSeriesIds = Array.isArray(institute?.allowedTestSeries)
      ? institute.allowedTestSeries.map(String).filter(Boolean)
      : [];
    const allowedCategories = Array.isArray(institute?.allowedTestSeriesCategories)
      ? institute.allowedTestSeriesCategories
      : [];

    const combinedAllowedIds = Array.from(new Set([...allowedSeriesIds, ...addedLibraryIds]));

    let globalTestCondition = null;
    if (combinedAllowedIds.length > 0 && req.query.onlyMyTests === "true") {
      globalTestCondition = {
        isGlobal: true,
        _id: { $in: combinedAllowedIds },
      };
    } else if (req.query.onlyMyTests === "true") {
      globalTestCondition = null;
    } else if (combinedAllowedIds.length > 0 && allowedSeriesIds.length > 0) {
      globalTestCondition = {
        isGlobal: true,
        _id: { $in: combinedAllowedIds },
      };
    } else if (allowedCategories.length > 0) {
      globalTestCondition = {
        $or: [
          { isGlobal: true, category: { $in: allowedCategories }, isLocked: { $ne: true } },
          ...(addedLibraryIds.length > 0 ? [{ isGlobal: true, _id: { $in: addedLibraryIds } }] : []),
        ],
      };
    } else if (addedLibraryIds.length > 0) {
      globalTestCondition = {
        isGlobal: true,
        _id: { $in: addedLibraryIds },
      };
    } else {
      globalTestCondition = null;
    }

    // Query global tests (only institute's added/allowed tests — full catalog is browsed via Library tab)
    let globalTests = [];
    // Parallelize globalTests, customTests, hired teachers, and (for hired teacher) batches
    const customQuery = {
      $or: [
        { institute: instStr },
        { institute_id: instStr },
        { institute: instUuid },
        { institute_id: instUuid },
        { createdBy: userId },
        { created_by: userId },
        { createdBy: userUuid },
        { created_by: userUuid },
      ],
    };
    if (folder) customQuery.folder = folder;
    if (category && category !== "All") customQuery.category = category;
    if (search) customQuery.title = { $regex: search, $options: "i" };

    const globalQuery = globalTestCondition ? { ...globalTestCondition } : null;
    if (globalQuery) {
      if (folder) globalQuery.folder = folder;
      if (category && category !== "All") globalQuery.category = category;
      if (search) globalQuery.title = { $regex: search, $options: "i" };
    }

    const listSelect =
      "title description category subject topic folder folderPath durationMinutes totalMarks passingMarks isGlobal isPublished institute institute_id createdBy created_by createdAt updatedAt questionsCount questions";

    const [fetchedGlobalTests, customTests, teachersList, allInstBatches] = await Promise.all([
      globalQuery ? TestSeries.find(globalQuery).select(listSelect).sort({ createdAt: -1 }) : Promise.resolve([]),
      TestSeries.find(customQuery).select(listSelect).sort({ createdAt: -1 }),
      instStr ? User.find({ institute: instStr, role: "teacher" }).select("name _id id").catch(() => []) : Promise.resolve([]),
      req.user?.role === "teacher" && req.user.institute
        ? Batch.find({ user: { $in: [instStr, req.user._id, req.user.id].filter(Boolean) } })
            .select("_id status teacher teachers")
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    globalTests = fetchedGlobalTests || [];

    // Combine custom tests (top) and added/allowed global tests (deduplicated)
    const testMap = new Map();
    for (const t of customTests) {
      const idStr = String(t._id || t.id);
      if (idStr) testMap.set(idStr, t);
    }
    for (const t of globalTests) {
      const idStr = String(t._id || t.id);
      if (idStr && !testMap.has(idStr)) testMap.set(idStr, t);
    }
    const tests = Array.from(testMap.values());

    let hiredTeacherMap = {};
    for (const teacher of teachersList || []) {
      const tId = String(teacher._id || teacher.id);
      const tUuid = toValidUUID(tId);
      if (teacher.name) {
        hiredTeacherMap[tId] = teacher.name;
        if (tUuid) hiredTeacherMap[tUuid] = teacher.name;
      }
    }

    const enrichedTests = tests.map((t) => {
      const tObj = t.toObject ? t.toObject() : { ...t };
      const tId = String(t._id || t.id);
      const access = accessMap.get(tId);
      const isOwnTest =
        !t.isGlobal ||
        String(t.institute_id || t.institute) === instStr ||
        String(t.institute_id || t.institute) === instUuid ||
        String(t.created_by || t.createdBy) === userId ||
        String(t.created_by || t.createdBy) === userUuid;

      tObj.questionsCount = Array.isArray(tObj.questions)
        ? tObj.questions.length
        : Number(tObj.questionsCount || tObj.questions_count || 0);
      // Strip giant questions array from list responses (detail endpoint returns full questions)
      delete tObj.questions;

      tObj.access = access
        ? {
            isEnabled: access.isEnabled ?? access.is_enabled ?? true,
            assignedBatches: access.assignedBatches ?? access.assigned_batches ?? [],
          }
        : { isEnabled: isOwnTest ? true : false, assignedBatches: [] };

      const creator = String(t.created_by || t.createdBy || "").trim();
      const teacherName = hiredTeacherMap[creator] || null;
      if (teacherName) {
        tObj.uploadedByTeacherName = teacherName;
        tObj.isCreatedByHiredTeacher = true;
      }

      return tObj;
    });

    let finalTests = enrichedTests;
    if (req.user?.role === "teacher" && req.user.institute) {
      try {
        const myActiveBatches = (allInstBatches || []).filter((b) => isTeacherOfBatch(b, req.user));
        const myBatchIds = new Set(myActiveBatches.map((b) => String(b._id || b.id)));
        finalTests = enrichedTests.filter((t) => {
          const creator = String(t.created_by || t.createdBy || "").trim();
          if (creator === userId || creator === userUuid) return true;
          const assigned = Array.isArray(t.access?.assignedBatches) ? t.access.assignedBatches : [];
          if (assigned.length === 0) return true;
          return assigned.some((bId) => myBatchIds.has(String(bId)));
        });
      } catch (_) {}
    }

    if (isPaginated) {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
      const offset = (page - 1) * limit;
      const paged = finalTests.slice(offset, offset + limit);
      return res.json({
        enabled: true,
        allowedCategories,
        testSeries: paged,
        total: finalTests.length,
        page,
        limit,
        hasMore: offset + paged.length < finalTests.length,
      });
    }

    res.json({
      enabled: true,
      allowedCategories,
      testSeries: finalTests,
      total: finalTests.length,
      hasMore: false,
    });
  } catch (error) {
    console.error("Error fetching test series:", error);
    res.status(500).json({ message: "Failed to fetch test series" });
  }
};

export const getTestSeriesById = async (req, res) => {
  try {
    const { id } = req.params;
    const test = await TestSeries.findById(id);
    if (!test) {
      return res.status(404).json({ message: "Test series not found" });
    }

    let access = null;
    const instituteId = req.user?.institute?._id || req.user?.institute || req.instituteId;
    if (instituteId) {
      access = await InstituteTestSeriesAccess.findOne({
        institute: instituteId,
        testSeries: id,
      });
    }

    res.json({ testSeries: test, access });
  } catch (error) {
    console.error("Error fetching test series by id:", error);
    res.status(500).json({ message: "Failed to fetch test series" });
  }
};

export const createTestSeries = async (req, res) => {
  try {
    const {
      title,
      description,
      folder,
      category,
      subject,
      topic,
      difficulty,
      isLocked,
      durationMinutes,
      totalMarks,
      passingMarks,
      instructions,
      questions,
      isGlobal,
    } = req.body;

    if (!title) {
      return res.status(400).json({ message: "Title is required" });
    }

    let folderPath = "";
    let resolvedCategory = category || "General";

    if (folder) {
      const folderDoc = await TestSeriesFolder.findById(folder);
      if (folderDoc) {
        folderPath = folderDoc.path;
        if (!category && folderDoc.category) {
          resolvedCategory = folderDoc.category;
        }
      }
    }

    const isSuperAdmin = req.user?.role === "super_admin" || req.user?.role === "tech_admin";
    const instituteId = !isSuperAdmin
      ? req.user?.institute?._id || req.user?.institute || req.instituteId
      : null;

    // Validate and format questions with real-world superscripts
    const formattedQuestions = (Array.isArray(questions) ? questions : []).map((q, idx) => ({
      id: q.id || `q_${Date.now()}_${idx}`,
      type: q.type || "single_choice",
      question: formatDisplayMath(q.question || ""),
      questionImageUrl: q.questionImageUrl || "",
      passageId: String(q.passageId || "").trim(),
      passageTitle: String(q.passageTitle || "").trim(),
      passageText: formatDisplayMath(q.passageText || ""),
      passageImageUrl: String(q.passageImageUrl || "").trim(),
      options: (Array.isArray(q.options) ? q.options : []).map((opt, oIdx) => ({
        id: opt.id || `opt_${oIdx + 1}`,
        text: formatDisplayMath(opt.text || ""),
        imageUrl: opt.imageUrl || "",
      })),
      correctAnswers: Array.isArray(q.correctAnswers) ? q.correctAnswers : (q.correctAnswer ? [q.correctAnswer] : []),
      marks: Number(q.marks || 4),
      negativeMarks: Number(q.negativeMarks || 0),
      explanation: formatDisplayMath(q.explanation || ""),
    }));

    const calculatedTotalMarks =
      totalMarks !== undefined && Number(totalMarks) > 0
        ? Number(totalMarks)
        : formattedQuestions.reduce((acc, q) => acc + q.marks, 0);

    const testSeries = await TestSeries.create({
      title: title.trim(),
      description: description || "",
      folder: folder || null,
      folder_id: folder || null,
      folderPath,
      category: resolvedCategory,
      subject: (subject || "General").trim(),
      topic: (topic || "General").trim(),
      difficulty: ["Easy", "Medium", "Hard"].includes(difficulty) ? difficulty : "Medium",
      isLocked: isLocked === true || isLocked === "true",
      durationMinutes: Number(durationMinutes || 60),
      totalMarks: calculatedTotalMarks || 100,
      passingMarks: Number(passingMarks || 40),
      instructions: instructions || "",
      questions: formattedQuestions,
      isGlobal: isSuperAdmin ? (isGlobal !== false) : false,
      institute: instituteId ? String(instituteId) : null,
      institute_id: instituteId ? String(instituteId) : null,
      createdBy: req.user?._id ? String(req.user._id) : null,
      created_by: req.user?._id ? String(req.user._id) : null,
      isPublished: true,
    });

    if (!isSuperAdmin && instituteId) {
      try {
        const rawAssignedBatches = Array.isArray(req.body.assignedBatches)
          ? req.body.assignedBatches
          : (Array.isArray(req.body.batches) ? req.body.batches : []);
        await InstituteTestSeriesAccess.create({
          institute: String(instituteId),
          institute_id: String(instituteId),
          testSeries: String(testSeries._id || testSeries.id),
          test_series_id: String(testSeries._id || testSeries.id),
          isEnabled: true,
          assignedBatches: rawAssignedBatches,
          assignedBy: req.user?._id ? String(req.user._id) : null,
        });

        sendStudentNotification({
          batchIds: rawAssignedBatches,
          instituteId,
          title: "New Test Series Available",
          message: `New test series "${testSeries.title}" has been published.`,
          type: "test_series",
          actionUrl: "/student/test-series",
          data: {
            testSeriesId: String(testSeries._id || testSeries.id),
            title: testSeries.title,
            subject: testSeries.subject,
            durationMinutes: testSeries.durationMinutes,
          },
        });
      } catch (accErr) {
        console.warn("Could not auto-create InstituteTestSeriesAccess:", accErr?.message);
      }
    }

    if (req.user && (req.user.role === "teacher" || req.user.institute)) {
      try {
        const teacherId = req.user._id || req.user.id;
        await logTeacherActivity(teacherId, {
          type: "test_series",
          title: `Created test series: ${testSeries.title || "Untitled Test"}`,
          details: `${testSeries.category || "General"} • ${formattedQuestions.length} questions`,
        });
      } catch (logErr) {
        console.warn("logTeacherActivity warning in createTestSeries:", logErr.message);
      }
    }

    res.status(201).json({ testSeries });
  } catch (error) {
    console.error("Error creating test series:", error);
    res.status(500).json({ message: "Failed to create test series" });
  }
};

export const updateTestSeries = async (req, res) => {
  try {
    const { id } = req.params;
    const test = await TestSeries.findById(id);
    if (!test) {
      return res.status(404).json({ message: "Test series not found" });
    }

    const isSuperAdmin = req.user?.role === "super_admin";
    if ((test.isGlobal || !test.institute) && !isSuperAdmin) {
      return res.status(403).json({
        message: "You cannot edit test series uploaded by the ClassTech team.",
      });
    }

    const {
      title,
      description,
      folder,
      category,
      subject,
      topic,
      difficulty,
      isLocked,
      durationMinutes,
      totalMarks,
      passingMarks,
      instructions,
      questions,
      isPublished,
    } = req.body;

    if (title) test.title = title.trim();
    if (description !== undefined) test.description = description;
    if (folder !== undefined) {
      test.folder = folder || null;
      if (folder) {
        const fDoc = await TestSeriesFolder.findById(folder);
        if (fDoc) test.folderPath = fDoc.path;
      } else {
        test.folderPath = "";
      }
    }
    if (category) test.category = category;
    if (subject !== undefined) test.subject = String(subject).trim();
    if (topic !== undefined) test.topic = String(topic).trim();
    if (difficulty && ["Easy", "Medium", "Hard"].includes(difficulty)) test.difficulty = difficulty;
    if (isLocked !== undefined) test.isLocked = isLocked === true || isLocked === "true";
    if (durationMinutes !== undefined) test.durationMinutes = Number(durationMinutes);
    if (passingMarks !== undefined) test.passingMarks = Number(passingMarks);
    if (instructions !== undefined) test.instructions = instructions;
    if (isPublished !== undefined) test.isPublished = Boolean(isPublished);

    if (Array.isArray(questions)) {
      test.questions = questions.map((q, idx) => ({
        id: q.id || `q_${Date.now()}_${idx}`,
        type: q.type || "single_choice",
        question: formatDisplayMath(q.question || ""),
        questionImageUrl: q.questionImageUrl || "",
        passageId: String(q.passageId || "").trim(),
        passageTitle: String(q.passageTitle || "").trim(),
        passageText: formatDisplayMath(q.passageText || ""),
        passageImageUrl: String(q.passageImageUrl || "").trim(),
        options: (Array.isArray(q.options) ? q.options : []).map((opt, oIdx) => ({
          id: opt.id || `opt_${oIdx + 1}`,
          text: formatDisplayMath(opt.text || ""),
          imageUrl: opt.imageUrl || "",
        })),
        correctAnswers: Array.isArray(q.correctAnswers) ? q.correctAnswers : (q.correctAnswer ? [q.correctAnswer] : []),
        marks: Number(q.marks || 4),
        negativeMarks: Number(q.negativeMarks || 0),
        explanation: formatDisplayMath(q.explanation || ""),
      }));
    }

    test.totalMarks =
      totalMarks !== undefined && Number(totalMarks) > 0
        ? Number(totalMarks)
        : test.questions.reduce((acc, q) => acc + q.marks, 0);

    await test.save();
    res.json({ testSeries: test });
  } catch (error) {
    console.error("Error updating test series:", error);
    res.status(500).json({ message: "Failed to update test series" });
  }
};

export const deleteTestSeries = async (req, res) => {
  try {
    const { id } = req.params;
    const test = await TestSeries.findById(id);
    if (!test) {
      return res.status(404).json({ message: "Test series not found" });
    }

    const isSuperAdmin = req.user?.role === "super_admin";
    if ((test.isGlobal || !test.institute) && !isSuperAdmin) {
      return res.status(403).json({
        message: "You cannot delete test series uploaded by the ClassTech team.",
      });
    }

    await TestSeries.findByIdAndDelete(id);
    await InstituteTestSeriesAccess.deleteMany({ testSeries: id });
    await TestSeriesAttempt.deleteMany({ testSeries: id });

    res.json({ message: "Test series deleted successfully" });
  } catch (error) {
    console.error("Error deleting test series:", error);
    res.status(500).json({ message: "Failed to delete test series" });
  }
};

// -------------------------------------------------------------
// TEACHER BATCH ASSIGNMENT & ANALYTICS
// -------------------------------------------------------------

export const assignTestSeries = async (req, res) => {
  try {
    const { id } = req.params; // testSeriesId
    const { isEnabled, assignedBatches } = req.body;
    const instituteId = req.user?.institute?._id || req.user?.institute || req.instituteId;

    if (!instituteId) {
      return res.status(400).json({ message: "Institute ID required" });
    }

    let access = await InstituteTestSeriesAccess.findOne({
      institute: instituteId,
      testSeries: id,
    });

    const resolvedEnabled = isEnabled !== undefined ? Boolean(isEnabled) : true;

    if (!access) {
      access = new InstituteTestSeriesAccess({
        institute: instituteId,
        testSeries: id,
        isEnabled: resolvedEnabled,
        assignedBatches: Array.isArray(assignedBatches) ? assignedBatches : [],
        assignedBy: req.user?._id,
      });
    } else {
      access.isEnabled = resolvedEnabled;
      if (assignedBatches !== undefined) {
        access.assignedBatches = Array.isArray(assignedBatches) ? assignedBatches : [];
      }
      access.assignedBy = req.user?._id;
    }

    await access.save();
    try {
      await clearCachePattern("student:test_series:*");
    } catch (_) {}

    if (access.isEnabled) {
      try {
        const testDoc = await TestSeries.findById(id).select("title subject durationMinutes");
        const testTitle = testDoc?.title || "Test Series";
        sendStudentNotification({
          batchIds: access.assignedBatches && access.assignedBatches.length > 0 ? access.assignedBatches : [],
          instituteId,
          title: "New Test Series Available",
          message: `Test Series "${testTitle}" is now available for you to attempt.`,
          type: "test_series",
          actionUrl: "/student/test-series",
          data: {
            testSeriesId: String(id),
            title: testTitle,
            subject: testDoc?.subject || "",
            durationMinutes: testDoc?.durationMinutes || 60,
          },
        });
      } catch (nErr) {
        console.warn("assignTestSeries notification error:", nErr.message);
      }
    }

    res.json({
      message: "Test series assignment updated",
      access: {
        isEnabled: access.isEnabled,
        assignedBatches: access.assignedBatches,
      },
    });
  } catch (error) {
    console.error("Error assigning test series:", error);
    res.status(500).json({ message: "Failed to update assignment" });
  }
};

export const getTestSeriesAnalytics = async (req, res) => {
  try {
    const { id } = req.params; // testSeriesId
    const instituteId = req.user?.institute?._id || req.user?.institute || req.instituteId;

    const test = await TestSeries.findById(id).select("title totalMarks passingMarks durationMinutes questions");
    if (!test) {
      return res.status(404).json({ message: "Test series not found" });
    }

    const attempts = await TestSeriesAttempt.find({
      testSeries: id,
      ...(instituteId ? { institute: instituteId } : {}),
    }).sort({ submittedAt: -1 });

    const totalAttempts = attempts.length;
    let totalScoreSum = 0;
    let totalTimeSum = 0;
    let passCount = 0;

    attempts.forEach((att) => {
      totalScoreSum += att.score || 0;
      totalTimeSum += att.timeTakenSeconds || 0;
      if (att.isPassed) passCount++;
    });

    const averageScore = totalAttempts > 0 ? Number((totalScoreSum / totalAttempts).toFixed(1)) : 0;
    const averagePercentage =
      totalAttempts > 0 && test.totalMarks > 0
        ? Number(((averageScore / test.totalMarks) * 100).toFixed(1))
        : 0;
    const averageTimeTakenSeconds = totalAttempts > 0 ? Math.round(totalTimeSum / totalAttempts) : 0;

    res.json({
      test: {
        id: test._id,
        title: test.title,
        totalMarks: test.totalMarks,
        passingMarks: test.passingMarks,
        durationMinutes: test.durationMinutes,
        questionsCount: test.questions?.length || 0,
      },
      summary: {
        totalAttempts,
        passCount,
        failCount: totalAttempts - passCount,
        averageScore,
        averagePercentage,
        averageTimeTakenSeconds,
      },
      attempts: attempts.map((att) => ({
        id: att._id,
        studentId: att.student,
        studentName: att.studentName || "Student",
        studentEmail: att.studentEmail,
        studentPhone: att.studentPhone,
        batchName: att.batchName || "-",
        score: att.score,
        totalMarks: att.totalMarks,
        percentage: att.percentage,
        isPassed: att.isPassed,
        timeTakenSeconds: att.timeTakenSeconds,
        correctAnswersCount: att.correctAnswersCount,
        wrongAnswersCount: att.wrongAnswersCount,
        unansweredCount: att.unansweredCount,
        submittedAt: att.submittedAt,
        answers: att.answers,
      })),
    });
  } catch (error) {
    console.error("Error fetching test analytics:", error);
    res.status(500).json({ message: "Failed to fetch test analytics" });
  }
};

// -------------------------------------------------------------
// STUDENT ACTIONS
// -------------------------------------------------------------

const resolveStudentContext = async (req) => {
  const requestedStudentId =
    req.headers?.["x-student-id"] ||
    req.query?.studentId ||
    req.body?.studentId;

  let student = null;
  if (requestedStudentId) {
    if (Array.isArray(req.students)) {
      student = req.students.find((s) => String(s._id || s.id) === String(requestedStudentId));
    }
    if (!student) {
      try {
        student = await Student.findById(requestedStudentId);
      } catch (_) {}
    }
  }

  if (!student) {
    student = req.student || (Array.isArray(req.students) && req.students[0]) || null;
    if (!student && req.user?._id) {
      try {
        student = await Student.findById(req.user._id);
      } catch (_) {}
    }
  }

  return student;
};

const collectStudentIdsForRequest = (req, student) => {
  const ids = [
    student?._id,
    student?.id,
    student?.studentId,
  ];
  if (Array.isArray(req?.students)) {
    req.students.forEach((s) => {
      if (s?._id) ids.push(s._id);
      if (s?.id) ids.push(s.id);
    });
  }
  return normalizeStudentIds(ids);
};

const isTestLockedForStudentRequest = async (req, student, testSeriesId) => {
  if (!student || !testSeriesId) return false;
  const uniqueIds = collectStudentIdsForRequest(req, student);
  if (uniqueIds.length === 0) return false;
  const accessState = await getStudentPassAccessState(uniqueIds, student?.goal || "NEET");
  if (accessState.hasActivePass) return false;
  if (!accessState.passClaimedTestIds.has(String(testSeriesId))) return false;
  if (accessState.directlyPurchasedTestIds.has(String(testSeriesId))) return false;

  // Check if institute explicitly assigned this test series to the student's batch
  let instituteAssignedSet = null;
  try {
    const instId = student.user || student.institute;
    if (instId) {
      const institute = await Institute.findById(instId);
      const isFeatureEnabled = Boolean(
        institute?.testSeriesFeatureEnabled === true ||
          (Array.isArray(institute?.allowedFeatures) && institute.allowedFeatures.includes("test_series"))
      );
      if (isFeatureEnabled) {
        const studentBatchIds = [];
        if (student.batch) studentBatchIds.push(String(student.batch._id || student.batch));
        if (Array.isArray(student.batches)) student.batches.forEach((b) => studentBatchIds.push(String(b._id || b)));
        if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));
        const accessRecords = await InstituteTestSeriesAccess.find({
          institute: instId,
          isEnabled: true,
        });
        const assigned = (accessRecords || [])
          .filter((acc) => {
            if (!acc.assignedBatches || acc.assignedBatches.length === 0) return true;
            return acc.assignedBatches.some((bId) => studentBatchIds.includes(String(bId)));
          })
          .map((acc) => String(acc.testSeries));
        instituteAssignedSet = new Set(assigned);
      }
    }
  } catch (_) {}

  return isTestSeriesPassLocked(accessState, testSeriesId, instituteAssignedSet);
};

export const getStudentTests = async (req, res) => {
  try {
    const student = await resolveStudentContext(req);
    if (!student) {
      return res.status(404).json({ message: "Student record not found" });
    }

    const studentId = student._id || student.id;
    const isRefresh = req.query.nocache === "true" || req.query.refresh === "true";
    const cacheKey = `student:test_series:${studentId}`;

    if (isRefresh) {
      if (studentId) {
        try {
          await deleteCache(cacheKey);
        } catch (_) {}
      }
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.setHeader("Surrogate-Control", "no-store");
    } else if (studentId) {
      try {
        const cached = await getCache(cacheKey);
        if (cached) {
          return res.json(cached);
        }
      } catch (_) {}
    }

    const instId = student.user || student.institute;
    const uniqueStudentIds = collectStudentIdsForRequest(req, student);
    const studentCandidateIds = [
      student._id,
      student.id,
      student.studentId,
      student._id ? String(student._id) : null,
      student.id ? String(student.id) : null,
    ].filter(Boolean);

    // Parallelize independent institute, pass-access, and attempts queries (~3x faster)
    const [institute, passAccess, studentAttempts] = await Promise.all([
      instId ? Institute.findById(instId) : Promise.resolve(null),
      getStudentPassAccessState(uniqueStudentIds, student?.goal || "NEET"),
      TestSeriesAttempt.find({
        $or: [
          { student: { $in: studentCandidateIds } },
          { student_id: { $in: studentCandidateIds } },
          { studentId: { $in: studentCandidateIds } },
        ],
      }).catch((attErr) => {
        console.warn("Could not fetch student attempts:", attErr.message);
        return [];
      }),
    ]);

    const isFeatureEnabled =
      Boolean(
        institute?.testSeriesFeatureEnabled === true ||
        (Array.isArray(institute?.allowedFeatures) && institute.allowedFeatures.includes("test_series"))
      );

    const {
      hasActivePass,
      purchasedTestIds,
      purchasedOrderedTestIds,
      directlyPurchasedTestIds,
      passClaimedTestIds,
      productMetadataByTestId,
    } = passAccess;

    if (!isFeatureEnabled && purchasedTestIds.size === 0 && studentAttempts.length === 0) {
      return res.json({
        enabled: false,
        testSeries: [],
        message: "Test Series feature is not enabled for your institute.",
      });
    }

    // Collect all batch IDs student is enrolled in
    const studentBatchIds = [];
    if (student.batch) studentBatchIds.push(String(student.batch));
    if (Array.isArray(student.batches)) student.batches.forEach((b) => studentBatchIds.push(String(b._id || b)));
    if (Array.isArray(student.enrolledBatchIds)) student.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));

    // Find enabled assignments for this institute where assignedBatches intersects student batches
    let matchingTestIds = [];
    if (isFeatureEnabled && instId) {
      const accessRecords = await InstituteTestSeriesAccess.find({
        institute: instId,
        isEnabled: true,
      });

      matchingTestIds = accessRecords
        .filter((acc) => {
          if (!acc.assignedBatches || acc.assignedBatches.length === 0) return true; // all batches if empty
          return acc.assignedBatches.some((bId) => studentBatchIds.includes(String(bId)));
        })
        .map((acc) => acc.testSeries);
    }

    const instituteAssignedTestIds = new Set(matchingTestIds.map((id) => String(id)));

    // Put purchased test IDs at the front of matchingTestIds
    purchasedOrderedTestIds.forEach((pId) => {
      if (!matchingTestIds.some((existing) => String(existing) === String(pId))) {
        matchingTestIds.unshift(pId);
      }
    });

    const tests = await TestSeries.find({
      _id: { $in: matchingTestIds },
      isPublished: { $ne: false },
    }).select("title description category subject topic folderPath durationMinutes totalMarks passingMarks instructions questions");

    const attemptMap = new Map();
    studentAttempts.forEach((att) => {
      const tId = String(att.testSeries || att.test_series_id || att.testSeriesId || "");
      if (!tId) return;
      const existing = attemptMap.get(tId);
      const attDate = new Date(att.submittedAt || att.submitted_at || att.createdAt || att.created_at || 0);
      const existingDate = existing
        ? new Date(existing.submittedAt || existing.submitted_at || existing.createdAt || existing.created_at || 0)
        : null;
      if (!existing || attDate > existingDate) {
        attemptMap.set(tId, att);
      }
    });

    const result = tests.map((t) => {
      const tIdStr = String(t._id || t.id);
      const att = attemptMap.get(tIdStr);
      const hasAtt = Boolean(att);
      const isPurchased = Boolean(purchasedTestIds.has(tIdStr));
      const unlockedViaPass = passClaimedTestIds.has(tIdStr);
      const hasIndependentAccess = directlyPurchasedTestIds.has(tIdStr) || instituteAssignedTestIds.has(tIdStr);
      const isPassLocked = unlockedViaPass && !hasIndependentAccess && !hasActivePass;
      const meta = productMetadataByTestId.get(tIdStr);
      const resolvedGoal = meta?.goal || (t.category && t.category.toLowerCase() !== "class 10" ? t.category : (student?.goal || "NEET"));
      const resolvedSubject = meta?.subject || t.subject || "All Subjects";
      return {
        id: t._id || t.id,
        _id: t._id || t.id,
        title: t.title,
        description: t.description,
        category: resolvedGoal,
        goal: resolvedGoal,
        subject: resolvedSubject,
        topic: t.topic || "",
        folderPath: t.folderPath,
        durationMinutes: t.durationMinutes,
        totalMarks: t.totalMarks,
        passingMarks: t.passingMarks,
        questionsCount: t.questions?.length || 0,
        instructions: t.instructions,
        isPurchased,
        unlockedViaPass,
        isPassLocked,
        passExpired: isPassLocked,
        hasAttempted: hasAtt,
        attempted: hasAtt,
        latestAttempt: att
          ? {
              attemptId: att._id || att.id,
              score: att.score !== undefined ? att.score : 0,
              totalScore: att.score !== undefined ? att.score : 0,
              totalMarks: att.totalMarks || att.total_marks || t.totalMarks,
              percentage: att.percentage,
              isPassed: att.isPassed !== undefined ? att.isPassed : att.is_passed,
              timeTakenSeconds: att.timeTakenSeconds || att.time_taken_seconds,
              submittedAt: att.submittedAt || att.submitted_at,
              hasAiAnalysis: Boolean(att.aiAnalysis || att.ai_analysis),
            }
          : null,
      };
    });

    // Sort: attempted and purchased test series appear at top
    result.sort((a, b) => {
      if (a.hasAttempted && !b.hasAttempted) return -1;
      if (!a.hasAttempted && b.hasAttempted) return 1;
      if (a.isPurchased && !b.isPurchased) return -1;
      if (!a.isPurchased && b.isPurchased) return 1;
      return 0;
    });

    const responsePayload = {
      enabled: true,
      testSeries: result,
    };

    if (studentId) {
      try {
        await setCache(cacheKey, responsePayload, 30);
      } catch (_) {}
    }

    res.json(responsePayload);
  } catch (error) {
    console.error("Error fetching student test series:", error);
    res.status(500).json({ message: "Failed to fetch student tests" });
  }
};

export const startStudentTest = async (req, res) => {
  try {
    const { id } = req.params; // testSeriesId
    const student = await resolveStudentContext(req);
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    const test = await TestSeries.findById(id);
    if (!test || !test.isPublished) {
      return res.status(404).json({ message: "Test series not found or unavailable" });
    }

    if (await isTestLockedForStudentRequest(req, student, test._id || test.id || id)) {
      return res.status(403).json({
        success: false,
        passLocked: true,
        message: "Your ClassTech Pass has expired or been cancelled. Renew your Pass to take this test.",
      });
    }

    // Sanitize questions: strip answers & explanations
    const safeQuestions = sanitizeQuestionsForStudent(test.questions);

    res.json({
      testSeries: {
        id: test._id,
        title: test.title,
        description: test.description,
        category: test.category,
        folderPath: test.folderPath,
        durationMinutes: test.durationMinutes,
        totalMarks: test.totalMarks,
        passingMarks: test.passingMarks,
        instructions: test.instructions,
        questionsCount: safeQuestions.length,
        questions: safeQuestions,
      },
    });
  } catch (error) {
    console.error("Error starting student test:", error);
    res.status(500).json({ message: "Failed to start test" });
  }
};

export const submitStudentTest = async (req, res) => {
  try {
    const { id } = req.params; // testSeriesId
    const { timeTakenSeconds, answers = [] } = req.body;
    let student = await resolveStudentContext(req);
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }
    const studentId = student._id || student.id;
    if (!student.batch?.name && student.batch) {
      const bPopulated = await Student.findById(studentId).populate("batch", "name");
      if (bPopulated) student = bPopulated;
    }

    const test = await TestSeries.findById(id);
    if (!test) {
      return res.status(404).json({ message: "Test series not found" });
    }

    if (await isTestLockedForStudentRequest(req, student, test._id || test.id || id)) {
      return res.status(403).json({
        success: false,
        passLocked: true,
        message: "Your ClassTech Pass has expired or been cancelled. Renew your Pass to submit this test.",
      });
    }

    const instId = student.user || student.institute || student.institute_id || test.institute || test.created_by || "00000000-0000-0000-0000-000000000000";
    let batchName = student.batch?.name || "";
    if (!batchName && student.batch) {
      const bDoc = await Batch.findById(student.batch);
      batchName = bDoc?.name || "";
    }

    // Build answer map from submission (support selectedAnswers, selectedOptionIds, or scalar answers)
    const submittedAnswerMap = new Map();
    answers.forEach((ans) => {
      const selected = Array.isArray(ans.selectedAnswers)
        ? ans.selectedAnswers
        : Array.isArray(ans.selectedOptionIds)
        ? ans.selectedOptionIds
        : ans.selectedAnswer !== undefined
        ? [ans.selectedAnswer]
        : ans.selectedOptionId !== undefined
        ? [ans.selectedOptionId]
        : [];
      submittedAnswerMap.set(String(ans.questionId), selected);
    });

    let totalScore = 0;
    let correctCount = 0;
    let wrongCount = 0;
    let unansweredCount = 0;

    const evaluatedAnswers = (test.questions || []).map((q) => {
      const submitted = submittedAnswerMap.get(String(q.id)) || [];
      const isUnanswered = submitted.length === 0;

      let isCorrect = false;
      let marksObtained = 0;

      if (isUnanswered) {
        unansweredCount++;
        marksObtained = 0;
      } else {
        const correctSet = new Set((q.correctAnswers || []).map((a) => String(a).trim()));
        const submittedSet = new Set((submitted || []).map((a) => String(a).trim()));

        if (q.type === "multiple_choice") {
          // Exactly matching set of answers
          isCorrect =
            correctSet.size === submittedSet.size &&
            [...correctSet].every((val) => submittedSet.has(val));
        } else {
          // single_choice, boolean, image_based
          isCorrect = submitted.length === 1 && correctSet.has(String(submitted[0]).trim());
        }

        if (isCorrect) {
          correctCount++;
          marksObtained = q.marks;
        } else {
          wrongCount++;
          marksObtained = -Math.abs(q.negativeMarks || 0);
        }
      }

      totalScore += marksObtained;

      return {
        questionId: q.id,
        selectedAnswers: submitted,
        isCorrect,
        marksObtained,
        // Detailed feedback for immediate review
        question: q.question,
        questionImageUrl: q.questionImageUrl || "",
        passageId: q.passageId || "",
        passageTitle: q.passageTitle || "",
        passageText: q.passageText || "",
        passageImageUrl: q.passageImageUrl || "",
        type: q.type,
        options: q.options,
        correctAnswers: q.correctAnswers,
        explanation: q.explanation,
        subject: q.subject || test.subject || "General",
        chapter: q.chapter || test.chapter || "",
        topic: q.topic || test.topic || "",
        marks: q.marks,
        negativeMarks: q.negativeMarks,
      };
    });

    const totalPossibleMarks = test.totalMarks || 100;
    const finalScore = Math.max(0, totalScore);
    const percentage =
      totalPossibleMarks > 0
        ? Number(((finalScore / totalPossibleMarks) * 100).toFixed(1))
        : 0;
    const isPassed = finalScore >= (test.passingMarks || 0);

    const attempt = await TestSeriesAttempt.create({
      testSeries: test._id,
      test_series_id: test._id,
      student: student._id,
      student_id: student._id,
      studentName: student.name || "Student",
      studentEmail: student.email || "",
      studentPhone: student.phone || student.contactNumber || "",
      institute: instId,
      institute_id: instId,
      batch: student.batch?._id || student.batch || null,
      batch_id: student.batch?._id || student.batch || null,
      batchName,
      startedAt: new Date(Date.now() - (Number(timeTakenSeconds) || 0) * 1000),
      submittedAt: new Date(),
      timeTakenSeconds: Number(timeTakenSeconds) || 0,
      totalQuestions: (test.questions || []).length,
      attemptedQuestions: correctCount + wrongCount,
      correctAnswersCount: correctCount,
      wrongAnswersCount: wrongCount,
      unansweredCount,
      score: finalScore,
      totalMarks: totalPossibleMarks,
      percentage,
      isPassed,
      answers: evaluatedAnswers.map((ea) => ({
        questionId: ea.questionId,
        selectedAnswers: ea.selectedAnswers,
        isCorrect: ea.isCorrect,
        marksObtained: ea.marksObtained,
      })),
    });

    try {
      await deleteCache(`student:test_series:${studentId}`);
      await clearCachePattern(`student:test_series:*`);
    } catch (_) {}

    // Automatically record student streak activity & evaluate badges in IST
    let gamification = null;
    try {
      const { recordStudentActivity } = await import("../services/streakService.js");
      gamification = await recordStudentActivity(student._id, {
        testsCompleted: 1,
        questionsSolved: correctCount + wrongCount || evaluatedAnswers.length || (test.questions || []).length || 1,
        highScoreTests: percentage >= 90 ? 1 : 0,
      });
    } catch (streakErr) {
      console.warn("Could not record streak for test attempt:", streakErr.message);
    }

    try {
      sendStudentNotification({
        studentIds: [studentId],
        instituteId: instId,
        title: "Test Submitted",
        message: `Your score for "${test.title}": ${finalScore}/${totalPossibleMarks} (${percentage}%). ${isPassed ? "Passed!" : "Review answers in student app."}`,
        type: "test_result",
        actionUrl: "/student/test-series",
        data: {
          attemptId: String(attempt._id),
          testSeriesId: String(test._id || test.id),
          score: finalScore,
          totalMarks: totalPossibleMarks,
          percentage,
          isPassed,
        },
      });
    } catch (nErr) {
      console.warn("submitStudentTest notification error:", nErr.message);
    }

    // Auto-ingest wrong answers from every test & retest into AI Mistake Notebook immediately
    try {
      const canonicalMistakeUserId = String(
        req.student?._id ||
          req.student?.id ||
          req.user?._id ||
          req.user?.id ||
          studentId
      );
      await autoIngestFromTestAttempt({
        userId: canonicalMistakeUserId,
        instituteId: instId,
        testTitle: test.title,
        attemptId: attempt._id,
        evaluatedAnswers,
      });
    } catch (e) {
      console.warn("[MistakeBook] autoIngest error:", e.message);
    }

    res.json({
      message: "Test submitted successfully",
      gamification,
      result: {
        attemptId: attempt._id,
        testTitle: test.title,
        score: finalScore,
        totalMarks: totalPossibleMarks,
        passingMarks: test.passingMarks,
        percentage,
        isPassed,
        timeTakenSeconds: Number(timeTakenSeconds) || 0,
        totalQuestions: test.questions.length,
        correctAnswersCount: correctCount,
        wrongAnswersCount: wrongCount,
        unansweredCount,
        accuracy:
          correctCount + wrongCount > 0
            ? Number(((correctCount / (correctCount + wrongCount)) * 100).toFixed(1))
            : 0,
        review: evaluatedAnswers,
      },
    });
  } catch (error) {
    console.error("Error submitting student test:", error);
    res.status(500).json({ message: "Failed to submit test", error: error.message || String(error) });
  }
};

export const getStudentAttemptResult = async (req, res) => {
  try {
    const { attemptId } = req.params;
    const attempt = await TestSeriesAttempt.findById(attemptId);
    if (!attempt) {
      return res.status(404).json({ message: "Attempt not found" });
    }

    const test = await TestSeries.findById(attempt.testSeries);
    if (!test) {
      return res.status(404).json({ message: "Test series not found" });
    }

    const reqStudent = await resolveStudentContext(req);
    if (reqStudent && (await isTestLockedForStudentRequest(req, reqStudent, test._id || test.id || attempt.testSeries))) {
      return res.status(403).json({
        success: false,
        passLocked: true,
        message: "Your ClassTech Pass has expired or been cancelled. Renew your Pass to view test results.",
      });
    }

    const questionMap = new Map();
    test.questions.forEach((q) => questionMap.set(String(q.id), q));

    const review = (attempt.answers || []).map((ans) => {
      const q = questionMap.get(String(ans.questionId)) || {};
      return {
        questionId: ans.questionId,
        selectedAnswers: ans.selectedAnswers,
        isCorrect: ans.isCorrect,
        marksObtained: ans.marksObtained,
        question: q.question || "",
        questionImageUrl: q.questionImageUrl || "",
        passageId: q.passageId || "",
        passageTitle: q.passageTitle || "",
        passageText: q.passageText || "",
        passageImageUrl: q.passageImageUrl || "",
        type: q.type || "single_choice",
        options: q.options || [],
        correctAnswers: q.correctAnswers || [],
        explanation: q.explanation || "",
        marks: q.marks || 0,
        negativeMarks: q.negativeMarks || 0,
      };
    });

    // Fetch all attempts by this student for this same test series, sorted newest first
    let allAttemptsPayload = [];
    try {
      const studentCandidates = new Set();
      if (attempt.student) studentCandidates.add(String(attempt.student));
      if (reqStudent?._id) studentCandidates.add(String(reqStudent._id));
      if (reqStudent?.id) studentCandidates.add(String(reqStudent.id));
      const candidateList = Array.from(studentCandidates).filter(Boolean);

      const allStudentAttempts = await TestSeriesAttempt.find({
        testSeries: attempt.testSeries,
        ...(candidateList.length > 0 ? { student: { $in: candidateList } } : {}),
      }).lean();

      allStudentAttempts.sort((a, b) => {
        const ta = new Date(a.submittedAt || a.createdAt || 0).getTime();
        const tb = new Date(b.submittedAt || b.createdAt || 0).getTime();
        return tb - ta; // Latest attempt at top (index 0)
      });

      allAttemptsPayload = allStudentAttempts.map((a, idx) => ({
        attemptId: String(a._id || a.id),
        attemptNumber: allStudentAttempts.length - idx,
        score: a.score ?? 0,
        totalMarks: a.totalMarks ?? test.totalMarks ?? 0,
        percentage: a.percentage ?? 0,
        isPassed: a.isPassed === true,
        submittedAt: a.submittedAt || a.createdAt || null,
      }));
    } catch (histErr) {
      console.warn("Could not load sibling attempts for test:", histErr.message);
    }

    res.json({
      attempt: {
        attemptId: attempt._id,
        testTitle: test.title,
        score: attempt.score,
        totalMarks: attempt.totalMarks,
        passingMarks: test.passingMarks,
        percentage: attempt.percentage,
        isPassed: attempt.isPassed,
        timeTakenSeconds: attempt.timeTakenSeconds,
        totalQuestions: attempt.totalQuestions,
        correctAnswersCount: attempt.correctAnswersCount,
        wrongAnswersCount: attempt.wrongAnswersCount,
        unansweredCount: attempt.unansweredCount,
        submittedAt: attempt.submittedAt || attempt.createdAt,
        aiAnalysis: attempt.aiAnalysis || attempt.ai_analysis || null,
        review,
      },
      allAttempts: allAttemptsPayload,
    });
  } catch (error) {
    console.error("Error fetching student attempt result:", error);
    res.status(500).json({ message: "Failed to fetch attempt result" });
  }
};

export const analyzeStudentTestAttempt = async (req, res) => {
  try {
    const { attemptId } = req.params;
    const student = await resolveStudentContext(req);
    const studentId = student ? (student._id || student.id) : req.user?._id;

    const attempt = await TestSeriesAttempt.findById(attemptId);
    if (!attempt) {
      return res.status(404).json({ message: "Attempt not found" });
    }

    // Verify student ownership if student role
    const siblingIds = Array.isArray(req.students) ? req.students.map((s) => String(s._id || s.id)) : [];
    if (studentId) siblingIds.push(String(studentId));
    const isOwner = siblingIds.includes(String(attempt.student)) || siblingIds.includes(String(attempt.student_id));

    if (
      studentId &&
      attempt.student &&
      !isOwner &&
      req.user?.role !== "superadmin" &&
      req.user?.role !== "admin"
    ) {
      return res.status(403).json({ message: "Unauthorized to view this attempt analysis" });
    }

    if (
      student &&
      req.user?.role !== "superadmin" &&
      req.user?.role !== "admin" &&
      (await isTestLockedForStudentRequest(req, student, attempt.testSeries || attempt.test_series_id))
    ) {
      return res.status(403).json({
        success: false,
        passLocked: true,
        message: "Your ClassTech Pass has expired or been cancelled. Renew your Pass to view test analysis.",
      });
    }

    // 1. If analysis already exists in the database, return it immediately without re-calling AI!
    const existingAnalysis = attempt.aiAnalysis || attempt.ai_analysis;
    if (existingAnalysis && typeof existingAnalysis === "object" && Object.keys(existingAnalysis).length > 0) {
      return res.json({
        success: true,
        cached: true,
        analysis: existingAnalysis,
      });
    }

    // 2. Fetch the test details
    const test = await TestSeries.findById(attempt.testSeries || attempt.test_series_id);
    if (!test) {
      return res.status(404).json({ message: "Test series not found" });
    }

    const questionMap = new Map();
    (test.questions || []).forEach((q) => questionMap.set(String(q.id), q));

    // Prepare questions summary for AI
    const questionsSummary = (attempt.answers || []).map((ans, idx) => {
      const q = questionMap.get(String(ans.questionId)) || {};
      return {
        questionNumber: idx + 1,
        questionText: q.question || "",
        isCorrect: Boolean(ans.isCorrect),
        marksObtained: ans.marksObtained || 0,
        maxMarks: q.marks || 4,
        options: (q.options || []).map((o) => o.text || o.title || ""),
        correctAnswers: q.correctAnswers || [],
        studentSelected: ans.selectedAnswers || [],
      };
    });

    const totalQuestions = attempt.totalQuestions || test.questions?.length || questionsSummary.length;
    const timeTakenMins = ((attempt.timeTakenSeconds || 0) / 60).toFixed(1);
    const allocatedMins = test.durationMinutes || 60;
    const avgSecPerQ = totalQuestions > 0 ? Math.round((attempt.timeTakenSeconds || 0) / totalQuestions) : 0;

    const prompt = `You are Classtech AI, an expert exam coach and academic mentor.
Analyze the following student test series attempt thoroughly and generate structured, encouraging, highly actionable diagnostic analysis.

TEST CONTEXT:
- Title: "${test.title}"
- Subject/Category: "${test.category || "General"}"
- Score: ${attempt.score} / ${attempt.totalMarks} (${attempt.percentage}%) - ${attempt.isPassed ? "PASSED" : "NEEDS WORK"}
- Questions: ${attempt.correctAnswersCount} Correct, ${attempt.wrongAnswersCount} Wrong, ${attempt.unansweredCount} Unanswered (Total: ${totalQuestions})
- Time Taken: ${attempt.timeTakenSeconds || 0} seconds (~${timeTakenMins} mins) out of ${allocatedMins} mins allocated (Average: ${avgSecPerQ} seconds/question).

QUESTIONS PERFORMANCE:
${JSON.stringify(questionsSummary, null, 2)}

INSTRUCTIONS:
Return a valid JSON object matching EXACTLY this structure:
{
  "summary": "2-3 motivational, diagnostic sentences evaluating their overall performance and mindset.",
  "strongTopics": [
    {
      "topic": "Name of topic or question domain",
      "insight": "Brief sentence explaining what the student mastered or answered well."
    }
  ],
  "weakTopics": [
    {
      "topic": "Name of topic or question domain",
      "insight": "Why the student struggled or what misconception occurred.",
      "recommendation": "Concrete study recommendation, formula, or concept to review."
    }
  ],
  "howToImprove": [
    "Clear, prioritized bullet point step 1",
    "Clear, prioritized bullet point step 2",
    "Clear, prioritized bullet point step 3"
  ],
  "timeManagement": {
    "paceRating": "Optimal",
    "averageSecondsPerQuestion": ${avgSecPerQ},
    "feedback": "Specific feedback on their speed and pacing strategy vs standard examination benchmarks."
  }
}
Respond with ONLY the raw JSON object. Do not include markdown codeblocks or other formatting outside the JSON.`;

    let analysis = null;
    try {
      const rawAi = await callGeminiApi({ prompt, jsonMode: true });
      analysis = extractJsonFromText(rawAi);
    } catch (aiErr) {
      console.warn("AI analysis generation failed, using intelligent fallback:", aiErr.message);
    }

    // Fallback if AI fails or returns empty
    if (!analysis || !analysis.summary) {
      const isHigh = (attempt.percentage || 0) >= 70;
      const isMid = (attempt.percentage || 0) >= 40;
      analysis = {
        summary: isHigh
          ? `Outstanding performance on ${test.title}! You scored ${attempt.score}/${attempt.totalMarks} (${attempt.percentage}%), showing solid conceptual grasp.`
          : isMid
          ? `Solid effort on ${test.title} with ${attempt.score}/${attempt.totalMarks} (${attempt.percentage}%). Targeted review on tricky questions will elevate your rank.`
          : `You scored ${attempt.score}/${attempt.totalMarks} on ${test.title}. Focus on revisiting foundational concepts to boost confidence for upcoming tests.`,
        strongTopics: [
          {
            topic: (attempt.correctAnswersCount || 0) > 0 ? "Accurate Concept Application" : "Active Assessment",
            insight: `Successfully solved ${attempt.correctAnswersCount || 0} question(s) with high precision.`,
          },
        ],
        weakTopics: [
          {
            topic: (attempt.wrongAnswersCount || 0) > 0 ? "Incorrect Question Analysis" : "Speed & Revision",
            insight: `${attempt.wrongAnswersCount || 0} question(s) had incorrect responses and ${attempt.unansweredCount || 0} were unattempted.`,
            recommendation: "Review the detailed solutions below and make quick summary notes on formulas.",
          },
        ],
        howToImprove: [
          "Study every incorrect and unattempted question's solution in the review section below.",
          "Note down key formulas and repeat 3-5 similar practice problems.",
          "Re-attempt this test series within a week to track your improvement.",
        ],
        timeManagement: {
          paceRating: avgSecPerQ < 40 ? "Fast" : avgSecPerQ > 120 ? "Slow" : "Balanced",
          averageSecondsPerQuestion: avgSecPerQ,
          feedback: `You completed this test in ~${timeTakenMins} minutes (${avgSecPerQ} seconds per question). Maintain consistent focus and keep 3-5 minutes for final review.`,
        },
      };
    }

    // 3. Save the analysis to the database on the attempt document!
    try {
      attempt.aiAnalysis = analysis;
      attempt.ai_analysis = analysis;
      await TestSeriesAttempt.updateOne(
        { _id: attempt._id },
        { $set: { aiAnalysis: analysis, ai_analysis: analysis } }
      );
    } catch (dbErr) {
      console.warn("Could not persist AI analysis to DB:", dbErr.message);
    }

    res.json({
      success: true,
      cached: false,
      analysis,
    });
  } catch (error) {
    console.error("Error analyzing student test attempt:", error);
    res.status(500).json({ message: "Failed to generate AI analysis", error: error.message });
  }
};

// -------------------------------------------------------------
// AI PDF CONVERSION TO TEST SERIES
// -------------------------------------------------------------
export const convertPdfToTestSeries = async (req, res) => {
  try {
    let pdfBase64 = "";
    let mimeType = "application/pdf";

    if (req.file && req.file.buffer) {
      pdfBase64 = req.file.buffer.toString("base64");
      mimeType = req.file.mimetype || "application/pdf";
    } else if (req.body.pdfBase64) {
      pdfBase64 = req.body.pdfBase64.replace(/^data:[^;]+;base64,/, "");
    }

    if (!pdfBase64) {
      return res.status(400).json({ message: "No PDF file or base64 data provided." });
    }

    const prompt = `Analyze this PDF document which contains an exam, question paper, quiz, test series, or study practice test material.
Extract all questions and structure them into a comprehensive test series.
Return STRICTLY valid JSON with this exact schema:
{
  "title": "Clean, descriptive test title (e.g. Class 10 Science - Chemical Reactions & Equations Test)",
  "description": "Brief description of the test",
  "category": "Target exam/class (e.g. Class 10, Class 11, Class 12, JEE Main & Advanced, NEET, Bank & SSC, CUET, General)",
  "subject": "Subject name (e.g. Physics, Chemistry, Mathematics, Biology, Science)",
  "topic": "Core chapter or topic name (e.g. Chemical Reactions, Optics, Organic Chemistry)",
  "difficulty": "Easy" or "Medium" or "Hard",
  "durationMinutes": 60,
  "passingMarks": 40,
  "totalMarks": 100,
  "instructions": "Read all questions carefully. Choose the best option. Test cannot be paused once started.",
  "questions": [
    {
      "id": "q_1",
      "type": "single_choice",
      "question": "Full question text with all context and equations",
      "options": [
        { "id": "opt_1", "text": "Option A text" },
        { "id": "opt_2", "text": "Option B text" },
        { "id": "opt_3", "text": "Option C text" },
        { "id": "opt_4", "text": "Option D text" }
      ],
      "correctAnswers": ["opt_1"],
      "marks": 4,
      "negativeMarks": 1,
      "explanation": "Detailed step-by-step reasoning for the correct option"
    }
  ]
}
If questions in the PDF have only 2 options (True/False), set "type" to "boolean". If multiple options are correct, set "type" to "multiple_choice".
Make sure every question has 4 options (or 2 for boolean), correct answers identified, marks, and explanation.`;

    const rawResponse = await callGeminiApi({
      prompt,
      imageBase64: pdfBase64,
      imageMimeType: mimeType,
      systemInstruction: "You are an expert exam extraction AI. Extract all test questions faithfully and return strictly valid JSON.",
      temperature: 0.2,
    });

    const parsed = extractJsonFromText(rawResponse);
    if (!parsed || !Array.isArray(parsed.questions) || parsed.questions.length === 0) {
      return res.status(500).json({
        message: "Failed to parse questions from the PDF. Please ensure the PDF has legible test questions.",
        raw: rawResponse ? rawResponse.substring(0, 500) : "",
      });
    }

    parsed.totalMarks = parsed.questions.reduce((sum, q) => sum + (Number(q.marks) || 4), 0);
    parsed.passingMarks = Math.round(parsed.totalMarks * 0.4);

    return res.json({
      success: true,
      data: parsed,
    });
  } catch (err) {
    console.error("convertPdfToTestSeries error:", err);
    return res.status(500).json({
      message: err.message || "Failed to convert PDF into test series",
    });
  }
};

// ---------------- EDUCATOR TEST SERIES LIBRARY (GOAL -> SUBJECT -> TOPIC -> PAGINATED TESTS) ----------------

const checkEducatorLibraryAccess = async (req) => {
  const isSuperAdmin = req.user?.role === "super_admin" || req.user?.role === "tech_admin";
  if (isSuperAdmin) return { enabled: true, instituteId: null };
  const instituteId = req.user?.institute?._id || req.user?.institute || req.instituteId;
  if (!instituteId) return { enabled: false, instituteId: null };
  const institute = await Institute.findById(instituteId);
  const isEnabled =
    institute?.testSeriesFeatureEnabled === true ||
    (Array.isArray(institute?.allowedFeatures) && institute.allowedFeatures.includes("test_series"));
  return { enabled: Boolean(isEnabled), instituteId: String(instituteId) };
};

const fetchFreeLibraryProductColumn = async ({ column, goal, subject }) => {
  const rows = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 5000; offset += pageSize) {
    let q = supabase
      .from("products")
      .select(column)
      .eq("product_type", "test_series")
      .or("is_free.eq.true,price.lte.0")
      .neq("status", "inactive")
      .range(offset, offset + pageSize - 1);

    if (goal) q = q.ilike("category", String(goal).trim());
    if (subject) q = q.ilike("subject", String(subject).trim());

    const { data, error } = await q;
    if (error) throw error;
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return rows;
};

export const getEducatorLibraryGoals = async (req, res) => {
  try {
    const { enabled } = await checkEducatorLibraryAccess(req);
    if (!enabled) {
      return res.json({ enabled: false, goals: [] });
    }

    const goals = await getOrSetSWR(
      "educator:library:goals",
      async () => {
        const pgRes = await queryPg(
          `SELECT TRIM(category) AS name, COUNT(*)::int AS count
           FROM public.products
           WHERE product_type = 'test_series'
             AND status <> 'inactive'
             AND (is_free = true OR price <= 0)
             AND category IS NOT NULL AND TRIM(category) <> ''
           GROUP BY TRIM(category)
           ORDER BY TRIM(category) ASC`
        );
        if (pgRes && Array.isArray(pgRes.rows)) {
          return pgRes.rows;
        }
        const rows = await fetchFreeLibraryProductColumn({ column: "category" });
        const countMap = new Map();
        for (const r of rows) {
          const name = String(r.category || "").trim();
          if (!name) continue;
          countMap.set(name, (countMap.get(name) || 0) + 1);
        }
        return Array.from(countMap.entries())
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => a.name.localeCompare(b.name));
      },
      { ttlSeconds: 180, staleSeconds: 1800 }
    );

    return res.json({ enabled: true, goals });
  } catch (error) {
    console.error("getEducatorLibraryGoals error:", error);
    return res.status(500).json({ message: "Failed to load library goals" });
  }
};

export const getEducatorLibrarySubjects = async (req, res) => {
  try {
    const { enabled } = await checkEducatorLibraryAccess(req);
    if (!enabled) return res.json({ enabled: false, subjects: [] });

    const goal = String(req.query.goal || "").trim();
    if (!goal) return res.status(400).json({ message: "Goal is required" });

    const subjects = await getOrSetSWR(
      `educator:library:subjects:${goal.toLowerCase()}`,
      async () => {
        const pgRes = await queryPg(
          `SELECT COALESCE(NULLIF(TRIM(subject), ''), 'General') AS name, COUNT(*)::int AS count
           FROM public.products
           WHERE product_type = 'test_series'
             AND status <> 'inactive'
             AND (is_free = true OR price <= 0)
             AND category ILIKE $1
           GROUP BY COALESCE(NULLIF(TRIM(subject), ''), 'General')
           ORDER BY name ASC`,
          [goal]
        );
        if (pgRes && Array.isArray(pgRes.rows)) {
          return pgRes.rows;
        }
        const rows = await fetchFreeLibraryProductColumn({ column: "subject", goal });
        const countMap = new Map();
        for (const r of rows) {
          const name = String(r.subject || "").trim() || "General";
          countMap.set(name, (countMap.get(name) || 0) + 1);
        }
        return Array.from(countMap.entries())
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => a.name.localeCompare(b.name));
      },
      { ttlSeconds: 180, staleSeconds: 1800 }
    );

    return res.json({ enabled: true, goal, subjects });
  } catch (error) {
    console.error("getEducatorLibrarySubjects error:", error);
    return res.status(500).json({ message: "Failed to load library subjects" });
  }
};

export const getEducatorLibraryTopics = async (req, res) => {
  try {
    const { enabled } = await checkEducatorLibraryAccess(req);
    if (!enabled) return res.json({ enabled: false, topics: [] });

    const goal = String(req.query.goal || "").trim();
    const subject = String(req.query.subject || "").trim();
    if (!goal || !subject) {
      return res.status(400).json({ message: "Goal and subject are required" });
    }

    const topics = await getOrSetSWR(
      `educator:library:topics:${goal.toLowerCase()}:${subject.toLowerCase()}`,
      async () => {
        const pgRes = await queryPg(
          `SELECT COALESCE(NULLIF(TRIM(topic), ''), 'General') AS name, COUNT(*)::int AS count
           FROM public.products
           WHERE product_type = 'test_series'
             AND status <> 'inactive'
             AND (is_free = true OR price <= 0)
             AND category ILIKE $1
             AND subject ILIKE $2
           GROUP BY COALESCE(NULLIF(TRIM(topic), ''), 'General')
           ORDER BY name ASC`,
          [goal, subject]
        );
        if (pgRes && Array.isArray(pgRes.rows)) {
          return pgRes.rows;
        }
        const rows = await fetchFreeLibraryProductColumn({ column: "topic", goal, subject });
        const countMap = new Map();
        for (const r of rows) {
          const name = String(r.topic || "").trim() || "General";
          countMap.set(name, (countMap.get(name) || 0) + 1);
        }
        return Array.from(countMap.entries())
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => a.name.localeCompare(b.name));
      },
      { ttlSeconds: 180, staleSeconds: 1800 }
    );

    return res.json({ enabled: true, goal, subject, topics });
  } catch (error) {
    console.error("getEducatorLibraryTopics error:", error);
    return res.status(500).json({ message: "Failed to load library topics" });
  }
};

export const getEducatorLibraryTests = async (req, res) => {
  try {
    const { enabled, instituteId } = await checkEducatorLibraryAccess(req);
    if (!enabled) {
      return res.json({ enabled: false, tests: [], total: 0, page: 1, limit: 15, hasMore: false });
    }

    const goal = String(req.query.goal || "").trim();
    const subject = String(req.query.subject || "").trim();
    const topic = String(req.query.topic || "").trim();
    const safeSearch = String(req.query.search || "").replace(/[%(),]/g, " ").trim();
    const cursor = String(req.query.cursor || "").trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 15));
    const offset = (page - 1) * limit;

    let q = supabase
      .from("products")
      .select("id, title, description, category, subject, topic, test_series_ids, created_at", { count: "exact" })
      .eq("product_type", "test_series")
      .or("is_free.eq.true,price.lte.0")
      .neq("status", "inactive")
      .order("created_at", { ascending: false });

    if (goal) q = q.ilike("category", goal);
    if (subject) q = q.ilike("subject", subject);
    if (topic) q = q.ilike("topic", topic);
    if (safeSearch) q = q.ilike("title", `%${safeSearch}%`);
    if (cursor) q = q.lt("created_at", cursor);

    const { data: prodRows, error: prodErr, count } = cursor
      ? await q.limit(limit)
      : await q.range(offset, offset + limit - 1);
    if (prodErr) throw prodErr;

    const seriesIds = [];
    for (const p of prodRows || []) {
      const ids = Array.isArray(p.test_series_ids) ? p.test_series_ids : [];
      if (ids.length > 0 && ids[0]) seriesIds.push(String(ids[0]));
    }
    const uniqueSeriesIds = Array.from(new Set(seriesIds));

    // Fetch lightweight metadata for just this page's test_series IDs
    const tsMap = new Map();
    if (uniqueSeriesIds.length > 0) {
      const { data: tsRows } = await supabase
        .from("test_series")
        .select("id, title, description, category, subject, topic, difficulty, duration_minutes, total_marks, passing_marks")
        .in("id", uniqueSeriesIds);
      for (const t of tsRows || []) {
        tsMap.set(String(t.id), t);
      }
    }

    // Check which of these test_series are already added to this institute's My Tests
    const accessMap = new Map();
    if (instituteId && uniqueSeriesIds.length > 0) {
      const instUuid = toValidUUID(instituteId);
      const accessRecords = await InstituteTestSeriesAccess.find({
        $or: [
          { institute: instituteId },
          { institute_id: instituteId },
          ...(instUuid ? [{ institute: instUuid }, { institute_id: instUuid }] : []),
        ],
      });
      for (const acc of accessRecords) {
        const sId = String(acc.test_series_id || acc.testSeries || acc.test_series || "").trim();
        if (sId) accessMap.set(sId, acc);
      }
    }

    const tests = [];
    const seenIds = new Set();
    for (const p of prodRows || []) {
      const ids = Array.isArray(p.test_series_ids) ? p.test_series_ids : [];
      const tsId = ids.length > 0 ? String(ids[0]) : null;
      if (!tsId || seenIds.has(tsId)) continue;
      seenIds.add(tsId);

      const ts = tsMap.get(tsId);
      const acc = accessMap.get(tsId);
      tests.push({
        _id: tsId,
        id: tsId,
        title: ts?.title || p.title || "Practice Test",
        description: ts?.description || p.description || "",
        category: ts?.category || p.category || goal || "General",
        subject: ts?.subject || p.subject || subject || "General",
        topic: ts?.topic || p.topic || topic || "General",
        difficulty: ts?.difficulty || "Medium",
        durationMinutes: ts?.duration_minutes ?? 30,
        totalMarks: ts?.total_marks ?? 100,
        passingMarks: ts?.passing_marks ?? 40,
        isGlobal: true,
        isAdded: Boolean(acc),
        access: acc
          ? {
              isEnabled: acc.isEnabled ?? acc.is_enabled ?? true,
              assignedBatches: acc.assignedBatches ?? acc.assigned_batches ?? [],
            }
          : { isEnabled: true, assignedBatches: [] },
      });
    }

    const total = Number(count ?? tests.length);
    const lastRow = prodRows && prodRows.length > 0 ? prodRows[prodRows.length - 1] : null;
    const hasMore = cursor ? (prodRows?.length || 0) >= limit : offset + (prodRows?.length || 0) < total;
    return res.json({
      enabled: true,
      tests,
      total,
      page,
      limit,
      hasMore,
      nextCursor: hasMore && lastRow?.created_at ? lastRow.created_at : null,
    });
  } catch (error) {
    console.error("getEducatorLibraryTests error:", error);
    return res.status(500).json({ message: "Failed to load library test series" });
  }
};

export const addLibraryTestToMyTests = async (req, res) => {
  try {
    const { enabled, instituteId } = await checkEducatorLibraryAccess(req);
    if (!enabled || !instituteId) {
      return res.status(403).json({ message: "Test Series feature is not enabled for your institute." });
    }

    const testSeriesId = String(req.body?.testSeriesId || req.params?.id || "").trim();
    if (!testSeriesId) {
      return res.status(400).json({ message: "testSeriesId is required" });
    }

    const instUuid = toValidUUID(instituteId);
    let access = await InstituteTestSeriesAccess.findOne({
      $or: [
        { institute: instituteId, testSeries: testSeriesId },
        { institute_id: instituteId, test_series_id: testSeriesId },
        ...(instUuid ? [{ institute: instUuid, testSeries: testSeriesId }, { institute_id: instUuid, test_series_id: testSeriesId }] : []),
      ],
    });

    if (!access) {
      access = new InstituteTestSeriesAccess({
        institute: instituteId,
        testSeries: testSeriesId,
        isEnabled: true,
        assignedBatches: [],
        assignedBy: req.user?._id,
      });
      await access.save();
    } else if (access.isEnabled === false) {
      access.isEnabled = true;
      await access.save();
    }

    try {
      await clearCachePattern("student:test_series:*");
    } catch (_) {}

    return res.json({
      added: true,
      testSeriesId,
      access: {
        isEnabled: true,
        assignedBatches: access.assignedBatches ?? access.assigned_batches ?? [],
      },
    });
  } catch (error) {
    console.error("addLibraryTestToMyTests error:", error);
    return res.status(500).json({ message: "Failed to add test series to My Tests" });
  }
};
