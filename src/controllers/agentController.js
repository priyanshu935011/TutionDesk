import { supabase } from "../utils/supabase.js";
import {
  getAgentConfig,
  updateAgentConfig,
  runOneAgentCycle,
  approveAgentDraft,
  approveAllPendingDrafts,
  updateAgentDraft,
  rejectAgentDraft,
  logAgentEvent,
  wakeTestSeriesAgentLoop,
} from "../services/agentService.js";

const QUEUE_TABLE = "agent_test_series_queue";
const DRAFTS_TABLE = "agent_test_series_drafts";
const LOGS_TABLE = "agent_test_series_logs";

/**
 * GET /api/agents/overview
 * Returns full dashboard state: config, counts, queue, review drafts, recent logs.
 */
export const getAgentOverview = async (req, res) => {
  try {
    const config = await getAgentConfig();
    if (config._schemaMissing) {
      return res.json({
        success: true,
        schemaMissing: true,
        schemaError: config._error || "Tables not created yet",
        config,
        stats: { pendingQueue: 0, pendingReview: 0, approved: 0, rejected: 0 },
        queue: [],
        drafts: [],
        logs: [],
      });
    }

    const draftMetadataCols =
      "id, queue_id, title, description, category, subject, topic, difficulty, duration_minutes, total_marks, passing_marks, instructions, validation_report, status, rejection_reason, published_test_id, reviewed_at, created_at, updated_at";

    const [queueRes, pendingDraftsRes, reviewedDraftsRes, logsRes] = await Promise.all([
      supabase
        .from(QUEUE_TABLE)
        .select(
          "id, category, subject, topic, difficulty, question_count, duration_minutes, include_comprehension, priority, status, attempts, error_message, created_at",
          { count: "exact" }
        )
        .in("status", ["pending", "processing", "failed"])
        .order("priority", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(1000),
      supabase
        .from(DRAFTS_TABLE)
        .select(draftMetadataCols, { count: "exact" })
        .eq("status", "pending_review")
        .order("created_at", { ascending: false })
        .limit(1000),
      supabase
        .from(DRAFTS_TABLE)
        .select(draftMetadataCols)
        .in("status", ["approved", "rejected"])
        .order("created_at", { ascending: false })
        .limit(300),
      supabase
        .from(LOGS_TABLE)
        .select("id, level, message, created_at")
        .order("created_at", { ascending: false })
        .limit(60),
    ]);

    const queue = queueRes.data || [];
    const pendingDrafts = pendingDraftsRes.data || [];
    const reviewedDrafts = reviewedDraftsRes.data || [];
    const drafts = [...pendingDrafts, ...reviewedDrafts];
    const logs = logsRes.data || [];

    const failedInQueue = queue.filter((q) => q.status === "failed").length;
    const totalActiveQueue = queueRes.count ?? queue.length;

    const stats = {
      pendingQueue: Math.max(0, totalActiveQueue - failedInQueue),
      completedQueue: Number(config.total_generated || 0),
      failedQueue: failedInQueue,
      pendingReview: pendingDraftsRes.count ?? pendingDrafts.length,
      approved: Number(config.total_approved ?? reviewedDrafts.filter((d) => d.status === "approved").length),
      rejected: Number(config.total_rejected ?? reviewedDrafts.filter((d) => d.status === "rejected").length),
    };

    return res.json({
      success: true,
      schemaMissing: false,
      config,
      stats,
      queue,
      drafts,
      logs,
    });
  } catch (error) {
    console.error("[AgentController] getAgentOverview error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/agents/config
 * Update daily limit, interval, default question count / duration / marks.
 */
export const saveAgentConfig = async (req, res) => {
  try {
    const updated = await updateAgentConfig(req.body || {});
    await logAgentEvent("info", `Configuration updated (daily limit: ${updated.daily_limit}, interval: ${updated.interval_seconds}s).`);
    return res.json({ success: true, config: updated });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/agents/start
 */
export const startAgent = async (req, res) => {
  try {
    const updated = await updateAgentConfig({ is_running: true, last_error: "" });
    wakeTestSeriesAgentLoop();
    await logAgentEvent("success", "24/7 Test Series Agent STARTED by Super Admin.");
    return res.json({ success: true, message: "Test Series Agent started.", config: updated });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/agents/pause (also aliased at /api/agents/stop)
 */
export const pauseAgent = async (req, res) => {
  try {
    const updated = await updateAgentConfig({ is_running: false });
    await logAgentEvent("warn", "24/7 Test Series Agent PAUSED by Super Admin.");
    return res.json({ success: true, message: "Test Series Agent paused.", config: updated });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/agents/run-once
 * Runs 1 generation job immediately (useful for testing or on-demand generation).
 */
export const triggerSingleRun = async (req, res) => {
  try {
    const result = await runOneAgentCycle({ forceRun: true });
    return res.json({ success: !result.error, ...result });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/agents/queue
 * Adds 1 topic or a bulk array `topics: [...]` into `agent_test_series_queue`.
 */
export const enqueueTopics = async (req, res) => {
  try {
    const cfg = await getAgentConfig();
    const rawList = Array.isArray(req.body?.topics) ? req.body.topics : [req.body];

    const rows = rawList
      .filter((item) => item && String(item.topic || "").trim().length > 0)
      .map((item) => ({
        category: String(item.category || "NEET").trim(),
        subject: String(item.subject || "General").trim(),
        topic: String(item.topic).trim(),
        difficulty: ["Easy", "Medium", "Hard"].includes(item.difficulty) ? item.difficulty : "Medium",
        question_count: Math.max(
          5,
          Math.min(60, Number(item.question_count ?? item.questionCount ?? cfg.default_question_count ?? 20))
        ),
        duration_minutes: Math.max(
          5,
          Math.min(180, Number(item.duration_minutes ?? item.durationMinutes ?? cfg.default_duration_minutes ?? 30))
        ),
        marks_per_question: Math.max(
          1,
          Number(item.marks_per_question ?? item.marksPerQuestion ?? cfg.default_marks_per_question ?? 4)
        ),
        negative_marks: Math.max(
          0,
          Number(item.negative_marks ?? item.negativeMarks ?? cfg.default_negative_marks ?? 1)
        ),
        include_comprehension: Boolean(item.include_comprehension ?? item.includeComprehension),
        priority: Number(item.priority || 0),
        status: "pending",
      }));

    if (rows.length === 0) {
      return res.status(400).json({ success: false, message: "Please provide at least one valid topic." });
    }

    const { data, error } = await supabase.from(QUEUE_TABLE).insert(rows).select("*");
    if (error) throw new Error(error.message);

    await logAgentEvent("info", `Added ${rows.length} topic(s) to generation queue.`);
    return res.status(201).json({ success: true, added: data?.length || rows.length, items: data || [] });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/agents/queue/:id/retry
 */
export const retryQueueItem = async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabase
      .from(QUEUE_TABLE)
      .update({
        status: "pending",
        attempts: 0,
        error_message: "",
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    return res.json({ success: true, item: data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/agents/queue/retry-all
 * Resets ALL failed and stuck processing queue items back to pending in one shot.
 */
export const retryAllQueueItems = async (req, res) => {
  try {
    const { data, error } = await supabase
      .from(QUEUE_TABLE)
      .update({
        status: "pending",
        attempts: 0,
        error_message: "",
        updated_at: new Date().toISOString(),
      })
      .in("status", ["failed", "processing"])
      .select("id");

    if (error) throw new Error(error.message);
    const count = (data || []).length;
    if (count > 0) {
      await logAgentEvent("info", `Reset ${count} failed/processing queue job(s) back to pending.`);
    }
    return res.json({
      success: true,
      count,
      message: count > 0 ? `Reset ${count} job(s) back to pending.` : "No failed or processing jobs to retry.",
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * DELETE /api/agents/queue/:id
 */
export const deleteQueueItem = async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabase.from(QUEUE_TABLE).delete().eq("id", id);
    if (error) throw new Error(error.message);
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/agents/drafts/:id
 * Fetches a single draft including its full `questions` JSONB array for Review / Edit Modal.
 */
export const getDraftById = async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabase
      .from(DRAFTS_TABLE)
      .select("*")
      .eq("id", id)
      .single();

    if (error || !data) {
      return res.status(404).json({ success: false, message: "Draft not found." });
    }
    return res.json({ success: true, draft: data });
  } catch (error) {
    console.error("[AgentController] getDraftById error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/agents/drafts/:id
 * Saves edits (title, category, subject, topic, difficulty, duration, questions, explanations) to a draft.
 */
export const updateDraft = async (req, res) => {
  try {
    const { id } = req.params;
    const draft = await updateAgentDraft(id, req.body || {});
    return res.json({
      success: true,
      message: "Draft updated successfully.",
      draft,
    });
  } catch (error) {
    console.error("[AgentController] updateDraft error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/agents/drafts/:id/approve
 * Approves a generated draft and publishes it to the main Test Series collection.
 */
export const approveDraft = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await approveAgentDraft(id, req.body || {});
    return res.json({
      success: true,
      message: "Test series approved and published to Main Test Series!",
      ...result,
    });
  } catch (error) {
    console.error("[AgentController] approveDraft error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/agents/drafts/approve-all
 * Approves all pending_review drafts and publishes them to Main Test Series.
 */
export const approveAllDrafts = async (req, res) => {
  try {
    const result = await approveAllPendingDrafts(req.body || {});
    return res.json({
      success: true,
      message:
        result.approvedCount > 0
          ? `Approved & published ${result.approvedCount} test series to Main Test Series${result.failedCount ? ` (${result.failedCount} failed)` : ""}!`
          : "No pending drafts to approve.",
      ...result,
    });
  } catch (error) {
    console.error("[AgentController] approveAllDrafts error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/agents/drafts/:id/reject
 */
export const rejectDraft = async (req, res) => {
  try {
    const { id } = req.params;
    const reason = (req.body?.reason || "").toString();
    const draft = await rejectAgentDraft(id, reason);
    return res.json({
      success: true,
      message: "Draft rejected.",
      draft,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * DELETE /api/agents/drafts/:id
 */
export const deleteDraft = async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabase.from(DRAFTS_TABLE).delete().eq("id", id);
    if (error) throw new Error(error.message);
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
