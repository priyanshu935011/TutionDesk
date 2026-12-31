import StudentPass from "../models/StudentPass.js";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import { clearCachePattern, deleteCache } from "../utils/cache.js";

/**
 * Normalizes a single student ID or array of student IDs into a deduplicated string array.
 */
export const normalizeStudentIds = (studentIds) => {
  const arr = Array.isArray(studentIds) ? studentIds : [studentIds];
  return [...new Set(arr.filter(Boolean).map((id) => String(id).trim()).filter(Boolean))];
};

/**
 * Single Source of Truth for ClassTech Pass access, pass-claimed resources,
 * and independently owned (Cashfree / Free) store resources for a student.
 */
export const getStudentPassAccessState = async (studentIds, studentFallbackGoal = "NEET") => {
  const uniqueIds = normalizeStudentIds(studentIds);
  const state = {
    hasActivePass: false,
    activePass: null,
    passClaimedProductIds: new Set(),
    directlyPurchasedProductIds: new Set(),
    purchasedTestIds: new Set(),
    purchasedOrderedTestIds: [],
    passClaimedTestIds: new Set(),
    directlyPurchasedTestIds: new Set(),
    passClaimedNoteOrderNumbers: [],
    directlyPurchasedNoteOrderNumbers: [],
    passClaimedNoteUrls: new Set(),
    directlyPurchasedNoteUrls: new Set(),
    productMetadataByTestId: new Map(),
    noteMetadataByOrderNumber: new Map(),
    noteMetadataByUrl: new Map(),
  };

  if (uniqueIds.length === 0) return state;

  // 1. Inspect all StudentPass documents (active, expired, cancelled, revoked)
  try {
    const allPasses = await StudentPass.find({
      studentId: { $in: uniqueIds },
    });
    const now = new Date();
    for (const p of allPasses || []) {
      const exp = p.validUntil ? new Date(p.validUntil) : null;
      const isValidNow = p.status === "active" && exp && !isNaN(exp.getTime()) && exp > now;
      if (isValidNow) {
        state.hasActivePass = true;
        if (!state.activePass) state.activePass = p;
      }
      if (Array.isArray(p.claimedProducts)) {
        p.claimedProducts.forEach((pid) => {
          if (pid) state.passClaimedProductIds.add(String(pid));
        });
      }
    }
  } catch (err) {
    console.warn("[passAccessService] StudentPass lookup error:", err.message);
  }

  // 2. Inspect all paid/completed orders for this student
  let studentOrders = [];
  try {
    studentOrders = await Order.find({
      studentId: { $in: uniqueIds },
      paymentStatus: { $in: ["paid", "completed", "success"] },
    }).sort({ createdAt: -1 });
  } catch (err) {
    console.warn("[passAccessService] Order lookup error:", err.message);
  }

  // Batch-load all referenced Products in a single query
  const productIdSet = new Set([...state.passClaimedProductIds]);
  for (const ord of studentOrders || []) {
    for (const item of ord.items || []) {
      if (item?.productId) productIdSet.add(String(item.productId));
    }
  }

  const productMap = new Map();
  if (productIdSet.size > 0) {
    try {
      const products = await Product.find({ _id: { $in: [...productIdSet] } });
      for (const prod of products || []) {
        const pid = String(prod._id || prod.id || "");
        if (pid) productMap.set(pid, prod);
      }
    } catch (err) {
      console.warn("[passAccessService] Product batch lookup error:", err.message);
    }
  }

  const registerNoteUrls = (targetSet, item, prod) => {
    const urls = [
      item?.notesPdfUrl,
      item?.digitalFileUrl,
      prod?.notesPdfUrl,
      prod?.digitalFileUrl,
    ];
    const bundles = [
      ...(Array.isArray(item?.bundleItems) ? item.bundleItems : []),
      ...(Array.isArray(prod?.bundleItems) ? prod.bundleItems : []),
    ];
    for (const b of bundles) {
      if (b?.type === "notes" && b?.url) urls.push(b.url);
    }
    for (const u of urls) {
      if (u && typeof u === "string" && u.trim()) {
        targetSet.add(u.trim());
      }
    }
  };

  for (const ord of studentOrders || []) {
    const isPassOrder = ord.paymentMethod === "classtech_pass";
    const orderNum = ord.orderNumber ? String(ord.orderNumber) : "";

    for (const item of ord.items || []) {
      if (!item || item.productType === "classtech_pass") continue;

      const itemProdIdStr = item.productId ? String(item.productId) : "";
      const isPassItem =
        isPassOrder ||
        (itemProdIdStr &&
          state.passClaimedProductIds.has(itemProdIdStr) &&
          Number(ord.totalAmount || 0) === 0);

      if (itemProdIdStr) {
        if (isPassItem) {
          state.passClaimedProductIds.add(itemProdIdStr);
        } else {
          state.directlyPurchasedProductIds.add(itemProdIdStr);
        }
      }

      const prod = itemProdIdStr ? productMap.get(itemProdIdStr) : null;

      // Track Note orders & URLs
      if (orderNum) {
        if (isPassItem) {
          if (!state.passClaimedNoteOrderNumbers.includes(orderNum)) {
            state.passClaimedNoteOrderNumbers.push(orderNum);
          }
        } else {
          if (!state.directlyPurchasedNoteOrderNumbers.includes(orderNum)) {
            state.directlyPurchasedNoteOrderNumbers.push(orderNum);
          }
        }
      }
      registerNoteUrls(
        isPassItem ? state.passClaimedNoteUrls : state.directlyPurchasedNoteUrls,
        item,
        prod
      );

      // Record Store Note metadata (subject, topic, notesType, goal) for Notes screen hierarchy
      const noteMeta = {
        subject: prod?.subject || item?.subject || "",
        topic: prod?.topic || item?.topic || "",
        notesType: prod?.notesType || prod?.notes_type || item?.notesType || item?.notes_type || "Chapter Notes",
        goal: prod?.category || item?.category || prod?.goal || item?.goal || studentFallbackGoal || "NEET",
      };
      if (orderNum && !state.noteMetadataByOrderNumber.has(orderNum)) {
        state.noteMetadataByOrderNumber.set(orderNum, noteMeta);
      }
      const noteUrlCandidates = [
        item?.notesPdfUrl,
        item?.digitalFileUrl,
        prod?.notesPdfUrl,
        prod?.digitalFileUrl,
      ].filter((u) => u && typeof u === "string" && u.trim());
      for (const nu of noteUrlCandidates) {
        if (!state.noteMetadataByUrl.has(nu.trim())) {
          state.noteMetadataByUrl.set(nu.trim(), noteMeta);
        }
      }

      // Track Test Series IDs
      let itemTestIds = [];
      if (Array.isArray(item.testSeriesIds) && item.testSeriesIds.length > 0) {
        itemTestIds = [...item.testSeriesIds];
      }
      if (prod && Array.isArray(prod.testSeriesIds) && prod.testSeriesIds.length > 0) {
        itemTestIds = [...new Set([...itemTestIds, ...prod.testSeriesIds])];
      }

      const itemGoal =
        prod?.category || item?.category || prod?.goal || item?.goal || studentFallbackGoal || "NEET";
      const itemSubject = prod?.subject || item?.subject || "";

      for (const tId of itemTestIds) {
        if (!tId) continue;
        const sId = String(tId);
        state.purchasedTestIds.add(sId);
        if (isPassItem) {
          state.passClaimedTestIds.add(sId);
        } else {
          state.directlyPurchasedTestIds.add(sId);
        }
        if (!state.purchasedOrderedTestIds.includes(sId)) {
          state.purchasedOrderedTestIds.push(sId);
        }
        if (!state.productMetadataByTestId.has(sId)) {
          state.productMetadataByTestId.set(sId, {
            goal: itemGoal,
            subject: itemSubject,
          });
        }
      }
    }
  }

  // 3. Defensive fallback: ensure any product listed in StudentPass.claimedProducts
  // is reflected even if its Order record was missing or malformed.
  for (const pid of state.passClaimedProductIds) {
    const prod = productMap.get(pid);
    if (!prod) continue;
    registerNoteUrls(state.passClaimedNoteUrls, null, prod);
    if (Array.isArray(prod.testSeriesIds)) {
      for (const tId of prod.testSeriesIds) {
        if (!tId) continue;
        const sId = String(tId);
        state.purchasedTestIds.add(sId);
        state.passClaimedTestIds.add(sId);
        if (!state.purchasedOrderedTestIds.includes(sId)) {
          state.purchasedOrderedTestIds.push(sId);
        }
      }
    }
  }

  return state;
};

/**
 * Returns true ONLY if the test series was unlocked via ClassTech Pass,
 * the student has no independent ownership (Cashfree / Free / Institute),
 * and the student currently does NOT have an active ClassTech Pass.
 */
export const isTestSeriesPassLocked = (accessState, testSeriesId, instituteAssignedSet = null) => {
  if (!accessState || !testSeriesId) return false;
  const tId = String(testSeriesId);
  const unlockedViaPass = accessState.passClaimedTestIds.has(tId);
  if (!unlockedViaPass) return false;
  const hasIndependentAccess =
    accessState.directlyPurchasedTestIds.has(tId) ||
    Boolean(instituteAssignedSet && instituteAssignedSet.has(tId));
  return !hasIndependentAccess && !accessState.hasActivePass;
};

/**
 * Returns true ONLY if the note was unlocked via ClassTech Pass,
 * the student has no independent ownership (Cashfree / Free / Institute),
 * and the student currently does NOT have an active ClassTech Pass.
 */
export const isNotePassLocked = (accessState, noteDoc) => {
  if (!accessState || !noteDoc) return false;
  const pubId = String(noteDoc.pdfPublicId || noteDoc.pdf_public_id || "").trim();
  const url = String(noteDoc.pdfUrl || noteDoc.pdf_url || noteDoc.file_url || "").trim();

  const unlockedViaPass =
    pubId.startsWith("store_pass_") ||
    pubId.includes("PASS-") ||
    accessState.passClaimedNoteOrderNumbers.some((oNum) => oNum && pubId.includes(oNum)) ||
    (Boolean(url) && accessState.passClaimedNoteUrls.has(url));

  if (!unlockedViaPass) return false;

  const isExplicitlyNonPassStoreNote =
    pubId.startsWith("store_free_") ||
    pubId.startsWith("store_paid_") ||
    (pubId.startsWith("store_") && !pubId.startsWith("store_pass_") && !pubId.includes("PASS-"));

  const hasIndependentAccess =
    isExplicitlyNonPassStoreNote ||
    accessState.directlyPurchasedNoteOrderNumbers.some((oNum) => oNum && pubId.includes(oNum)) ||
    (Boolean(url) && accessState.directlyPurchasedNoteUrls.has(url));

  return !hasIndependentAccess && !accessState.hasActivePass;
};

/**
 * Returns effective purchased store product IDs.
 * Pass-claimed products are included ONLY while the student has an active ClassTech Pass.
 */
export const getEffectivePurchasedProductIds = (accessState) => {
  const result = new Set();
  if (!accessState) return result;
  for (const pid of accessState.directlyPurchasedProductIds) {
    result.add(pid);
  }
  if (accessState.hasActivePass) {
    for (const pid of accessState.passClaimedProductIds) {
      result.add(pid);
    }
  }
  return result;
};

/**
 * Invalidates all test series, notes, and store ownership caches for a student
 * (used when Super Admin cancels/grants a pass or student claims/renews a pass).
 */
export const invalidateStudentPassCaches = async (studentId) => {
  try {
    const sId = studentId ? String(studentId).trim() : "";
    if (sId) {
      await deleteCache(`student:test_series:${sId}`);
      await deleteCache(`student:notes:${sId}`);
      await deleteCache(`student:flashcards:dashboard:${sId}`);
      await deleteCache(`student:purchased_product_ids:${sId}`);
    }
    await clearCachePattern("student:test_series:*");
    await clearCachePattern("student:notes:*");
    await clearCachePattern("student:flashcards:dashboard:*");
    await clearCachePattern("student:purchased_product_ids:*");
  } catch (err) {
    console.warn("[passAccessService] Cache invalidation error:", err.message);
  }
};
