import { supabase } from "../utils/supabaseModel.js";
import Product from "../models/Product.js";
import { clearCachePattern } from "../utils/cache.js";

const isSchemaMissingError = (err) => {
  const msg = String(err?.message || err || "").toLowerCase();
  return msg.includes("agent_notes_drafts") && (msg.includes("does not exist") || msg.includes("schema cache"));
};

export const listNotesDrafts = async (req, res) => {
  try {
    const status = String(req.query.status || "pending_review").trim();
    const category = String(req.query.category || "").trim();
    const subject = String(req.query.subject || "").trim();

    let query = supabase
      .from("agent_notes_drafts")
      .select("*")
      .order("subject", { ascending: true })
      .order("created_at", { ascending: false });

    if (status && status !== "all") {
      query = query.eq("status", status);
    }
    if (category && category !== "all") {
      query = query.eq("category", category);
    }
    if (subject && subject !== "all") {
      query = query.eq("subject", subject);
    }

    const [{ data: drafts, error }, { count: pendingCount }, { count: approvedCount }, { count: rejectedCount }] =
      await Promise.all([
        query,
        supabase.from("agent_notes_drafts").select("id", { count: "exact", head: true }).eq("status", "pending_review"),
        supabase.from("agent_notes_drafts").select("id", { count: "exact", head: true }).eq("status", "approved"),
        supabase.from("agent_notes_drafts").select("id", { count: "exact", head: true }).eq("status", "rejected"),
      ]);

    if (error) {
      if (isSchemaMissingError(error)) {
        return res.json({
          success: true,
          schemaMissing: true,
          schemaError: error.message,
          drafts: [],
          counts: { pending_review: 0, approved: 0, rejected: 0 },
        });
      }
      throw error;
    }

    return res.json({
      success: true,
      schemaMissing: false,
      drafts: drafts || [],
      counts: {
        pending_review: pendingCount || 0,
        approved: approvedCount || 0,
        rejected: rejectedCount || 0,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const updateNotesDraft = async (req, res) => {
  try {
    const { id } = req.params;
    const allowed = [
      "title",
      "description",
      "category",
      "subject",
      "topic",
      "notes_type",
      "price",
      "mrp",
      "is_free",
      "allow_preview",
      "preview_pages",
    ];
    const patch = { updated_at: new Date().toISOString() };
    for (const k of allowed) {
      if (req.body[k] !== undefined) patch[k] = req.body[k];
    }

    const { data, error } = await supabase
      .from("agent_notes_drafts")
      .update(patch)
      .eq("id", id)
      .select("*")
      .single();

    if (error) throw error;
    return res.json({ success: true, draft: data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

async function publishDraftToStore(draft, overrides = {}) {
  const category = String(overrides.category || draft.category || "Class 10").trim();
  const price = overrides.price !== undefined ? Number(overrides.price) : Number(draft.price || 0);
  const mrp = overrides.mrp !== undefined ? Number(overrides.mrp) : Number(draft.mrp || 49);
  const isFree = price <= 0;

  const product = await Product.create({
    title: draft.title,
    description:
      draft.description ||
      `CBSE ${category} ${draft.subject} — ${draft.topic} Handwritten Revision Notes (${draft.page_count || 10} pages with NCERT diagrams, comparison tables, mnemonics & board PYQs).`,
    price,
    mrp: Math.max(mrp, price),
    productType: "notes",
    category,
    subject: draft.subject || "",
    topic: draft.topic || "",
    isDigital: true,
    isFree,
    status: "active",
    notesPdfUrl: draft.pdf_url,
    notesTitle: draft.title,
    notesType: draft.notes_type || "Handwritten Notes",
    allowPreview: draft.allow_preview !== false,
    previewPages: String(draft.preview_pages || "2"),
    digitalFileUrl: draft.pdf_url,
  });

  const productId = String(product?._id || product?.id || "");
  const { error: upErr } = await supabase
    .from("agent_notes_drafts")
    .update({
      status: "approved",
      published_product_id: productId,
      reviewed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", draft.id);

  if (upErr) throw upErr;
  return productId;
}

export const approveNotesDraft = async (req, res) => {
  try {
    const { id } = req.params;
    const { data: draft, error } = await supabase
      .from("agent_notes_drafts")
      .select("*")
      .eq("id", id)
      .single();
    if (error || !draft) {
      return res.status(404).json({ success: false, message: "Notes draft not found." });
    }
    if (!draft.pdf_url) {
      return res.status(400).json({ success: false, message: "Draft has no PDF URL attached." });
    }

    const productId = await publishDraftToStore(draft, req.body || {});
    clearCachePattern("store");
    return res.json({ success: true, publishedProductId: productId });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const approveAllNotesDrafts = async (req, res) => {
  try {
    const { draftIds, category, subject, price, mrp } = req.body || {};
    let query = supabase
      .from("agent_notes_drafts")
      .select("*")
      .eq("status", "pending_review");

    if (Array.isArray(draftIds) && draftIds.length > 0) {
      query = query.in("id", draftIds);
    } else {
      if (category && category !== "all") query = query.eq("category", category);
      if (subject && subject !== "all") query = query.eq("subject", subject);
    }

    const { data: drafts, error } = await query;
    if (error) throw error;

    let approved = 0;
    const failed = [];
    for (const draft of drafts || []) {
      try {
        if (!draft.pdf_url) continue;
        await publishDraftToStore(draft, { category, price, mrp });
        approved++;
      } catch (e) {
        failed.push({ id: draft.id, title: draft.title, error: e.message });
      }
    }

    if (approved > 0) clearCachePattern("store");
    return res.json({ success: true, approved, failedCount: failed.length, failed });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const rejectNotesDraft = async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || "Rejected by Super Admin").trim();
    const { error } = await supabase
      .from("agent_notes_drafts")
      .update({
        status: "rejected",
        rejection_reason: reason,
        reviewed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", id);
    if (error) throw error;
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const deleteNotesDraft = async (req, res) => {
  try {
    const { id } = req.params;
    const { data: draft } = await supabase
      .from("agent_notes_drafts")
      .select("storage_path")
      .eq("id", id)
      .single();

    if (draft?.storage_path) {
      await supabase.storage.from("notes").remove([draft.storage_path]).catch(() => {});
    }
    const { error } = await supabase.from("agent_notes_drafts").delete().eq("id", id);
    if (error) throw error;
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
