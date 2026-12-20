import crypto from "crypto";
import { supabase } from "../utils/supabase.js";
import { callGeminiRaw, extractJsonFromText, getAiGlobalSettings, repairCorruptedLatex } from "./aiService.js";
import TestSeries from "../models/TestSeries.js";
import { ensureStoreProductForTestSeries } from "./storeSyncService.js";

const CONFIG_TABLE = "agent_test_series_config";
const QUEUE_TABLE = "agent_test_series_queue";
const DRAFTS_TABLE = "agent_test_series_drafts";
const LOGS_TABLE = "agent_test_series_logs";

let _loopTimer = null;
let _isTickRunning = false;

export function getTodayIST() {
  const now = new Date();
  const istMs = now.getTime() + 5.5 * 60 * 60 * 1000;
  return new Date(istMs).toISOString().split("T")[0];
}

export async function logAgentEvent(level, message, meta = {}) {
  try {
    await supabase.from(LOGS_TABLE).insert({
      level: String(level || "info"),
      message: String(message || ""),
      meta: meta && typeof meta === "object" ? meta : {},
    });
  } catch (err) {
    console.warn(`[TestSeriesAgent] log write skipped (${level}): ${message}`);
  }
}

export async function getAgentConfig() {
  const todayIST = getTodayIST();
  const defaultConfig = {
    id: "default",
    is_running: false,
    daily_limit: 10,
    generated_today: 0,
    last_reset_date_ist: todayIST,
    interval_seconds: 120,
    default_question_count: 20,
    default_duration_minutes: 30,
    default_marks_per_question: 4,
    default_negative_marks: 1,
    last_run_at: null,
    last_error: "",
    total_generated: 0,
    total_approved: 0,
    total_rejected: 0,
  };

  try {
    let { data, error } = await supabase
      .from(CONFIG_TABLE)
      .select("*")
      .eq("id", "default")
      .maybeSingle();

    if (error) {
      throw error;
    }

    if (!data) {
      const inserted = await supabase
        .from(CONFIG_TABLE)
        .upsert(defaultConfig, { onConflict: "id" })
        .select("*")
        .single();
      data = inserted.data || defaultConfig;
    }

    // Midnight IST daily counter reset
    if (data.last_reset_date_ist !== todayIST) {
      const updated = await supabase
        .from(CONFIG_TABLE)
        .update({
          generated_today: 0,
          last_reset_date_ist: todayIST,
          updated_at: new Date().toISOString(),
        })
        .eq("id", "default")
        .select("*")
        .single();
      if (updated.data) data = updated.data;
    }

    return data;
  } catch (err) {
    console.warn("[TestSeriesAgent] getAgentConfig error:", err.message);
    return { ...defaultConfig, _schemaMissing: true, _error: err.message };
  }
}

export async function updateAgentConfig(updates = {}) {
  await getAgentConfig();
  const allowed = {};

  if (updates.is_running !== undefined) allowed.is_running = Boolean(updates.is_running);
  if (updates.isRunning !== undefined) allowed.is_running = Boolean(updates.isRunning);
  if (updates.daily_limit !== undefined || updates.dailyLimit !== undefined) {
    allowed.daily_limit = Math.max(1, Math.min(1000, Number(updates.daily_limit ?? updates.dailyLimit) || 10));
  }
  if (updates.interval_seconds !== undefined || updates.intervalSeconds !== undefined) {
    allowed.interval_seconds = Math.max(15, Math.min(3600, Number(updates.interval_seconds ?? updates.intervalSeconds) || 120));
  }
  if (updates.default_question_count !== undefined || updates.defaultQuestionCount !== undefined) {
    allowed.default_question_count = Math.max(5, Math.min(100, Number(updates.default_question_count ?? updates.defaultQuestionCount) || 20));
  }
  if (updates.default_duration_minutes !== undefined || updates.defaultDurationMinutes !== undefined) {
    allowed.default_duration_minutes = Math.max(5, Math.min(240, Number(updates.default_duration_minutes ?? updates.defaultDurationMinutes) || 30));
  }
  if (updates.default_marks_per_question !== undefined || updates.defaultMarksPerQuestion !== undefined) {
    allowed.default_marks_per_question = Math.max(1, Math.min(20, Number(updates.default_marks_per_question ?? updates.defaultMarksPerQuestion) || 4));
  }
  if (updates.default_negative_marks !== undefined || updates.defaultNegativeMarks !== undefined) {
    allowed.default_negative_marks = Math.max(0, Math.min(10, Number(updates.default_negative_marks ?? updates.defaultNegativeMarks) || 0));
  }
  if (updates.last_error !== undefined) allowed.last_error = String(updates.last_error || "");
  allowed.updated_at = new Date().toISOString();

  const { data, error } = await supabase
    .from(CONFIG_TABLE)
    .update(allowed)
    .eq("id", "default")
    .select("*")
    .single();

  if (error) throw new Error(error.message);
  return data;
}

/**
 * Validates and normalizes AI-generated questions into exact TestSeries.js schema.
 */
function validateAndNormalizeQuestions(rawQuestions, { marksPerQuestion = 4, negativeMarks = 1 }) {
  const valid = [];
  const seenStems = new Set();
  const warnings = [];

  if (!Array.isArray(rawQuestions)) {
    return { questions: [], warnings: ["AI response did not return a questions array."] };
  }

  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i];
    if (!q || typeof q !== "object") continue;

    const stem = repairCorruptedLatex(String(q.question || q.text || "").trim());
    if (stem.length < 8) {
      warnings.push(`Skipped Q${i + 1}: question text too short.`);
      continue;
    }

    const stemKey = stem.toLowerCase().replace(/\s+/g, " ");
    if (seenStems.has(stemKey)) {
      warnings.push(`Removed duplicate question Q${i + 1}.`);
      continue;
    }
    seenStems.add(stemKey);

    const rawOpts = Array.isArray(q.options) ? q.options : [];
    if (rawOpts.length < 2) {
      warnings.push(`Skipped Q${i + 1}: fewer than 2 options.`);
      continue;
    }

    const letters = ["A", "B", "C", "D", "E"];
    const normalizedOptions = rawOpts.slice(0, 5).map((opt, idx) => {
      if (typeof opt === "string") {
        return { id: letters[idx], text: repairCorruptedLatex(opt.trim()), imageUrl: "" };
      }
      return {
        id: String(opt?.id || letters[idx]).trim().toUpperCase(),
        text: repairCorruptedLatex(String(opt?.text || opt?.label || "").trim()),
        imageUrl: String(opt?.imageUrl || "").trim(),
      };
    }).filter((o) => o.text.length > 0);

    if (normalizedOptions.length < 2) {
      warnings.push(`Skipped Q${i + 1}: empty option text.`);
      continue;
    }

    const validIds = new Set(normalizedOptions.map((o) => o.id));
    let correctAnswers = [];
    if (Array.isArray(q.correctAnswers) && q.correctAnswers.length > 0) {
      correctAnswers = q.correctAnswers
        .map((a) => String(a).trim().toUpperCase())
        .filter((a) => validIds.has(a));
    } else if (q.correctAnswer || q.answer) {
      const ans = String(q.correctAnswer || q.answer).trim().toUpperCase();
      if (validIds.has(ans)) {
        correctAnswers = [ans];
      } else {
        // Try matching by option text
        const matched = normalizedOptions.find(
          (o) => o.text.toLowerCase() === String(q.correctAnswer || q.answer).trim().toLowerCase()
        );
        if (matched) correctAnswers = [matched.id];
      }
    }

    if (correctAnswers.length === 0) {
      warnings.push(`Skipped Q${i + 1}: invalid or missing correctAnswer.`);
      continue;
    }

    const rawType = String(q.type || "single_choice").toLowerCase().trim();
    const passageText = repairCorruptedLatex(String(q.passageText || "").trim());
    const passageTitle = repairCorruptedLatex(String(q.passageTitle || "").trim());
    const hasPassage = passageText.length > 20;

    let type = "single_choice";
    if (hasPassage || rawType === "comprehension") {
      type = "comprehension";
    } else if (rawType === "multiple_choice" && correctAnswers.length > 1) {
      type = "multiple_choice";
    } else if (rawType === "boolean") {
      type = "boolean";
    }

    valid.push({
      id: `q_${Date.now().toString(36)}_${valid.length + 1}_${crypto.randomBytes(2).toString("hex")}`,
      type,
      passageId: hasPassage ? String(q.passageId || "passage_1").trim() : "",
      passageTitle: hasPassage ? (passageTitle || "Reading Comprehension Passage") : "",
      passageText: hasPassage ? passageText : "",
      passageImageUrl: "",
      question: stem,
      questionImageUrl: "",
      options: normalizedOptions,
      correctAnswers,
      marks: Number(q.marks ?? marksPerQuestion) || marksPerQuestion,
      negativeMarks: Number(q.negativeMarks ?? negativeMarks) || 0,
      explanation: repairCorruptedLatex(String(q.explanation || "").trim()),
    });
  }

  return { questions: valid, warnings };
}

/**
 * Uses Gemini to generate a complete exam-grade test series for a queue item
 * and stages it in `agent_test_series_drafts` with status `pending_review`.
 */
export async function generateDraftForQueueItem(queueItem) {
  const category = String(queueItem.category || "NEET").trim();
  const subject = String(queueItem.subject || "General").trim();
  const topic = String(queueItem.topic || "General").trim();
  const difficulty = ["Easy", "Medium", "Hard"].includes(queueItem.difficulty)
    ? queueItem.difficulty
    : "Medium";
  const questionCount = Math.max(5, Math.min(60, Number(queueItem.question_count || 20)));
  const durationMinutes = Math.max(5, Math.min(180, Number(queueItem.duration_minutes || 30)));
  const marksPerQuestion = Math.max(1, Number(queueItem.marks_per_question || 4));
  const negativeMarks = Math.max(0, Number(queueItem.negative_marks ?? 1));
  const includeComprehension = Boolean(queueItem.include_comprehension);

  const comprehensionNote = includeComprehension
    ? `Include 1 Reading Comprehension passage (110-150 words) with 3-4 linked questions sharing "passageId": "passage_1", "passageTitle", "passageText", and "type": "comprehension". Remaining questions must be "single_choice".`
    : `All questions must be single-choice with 4 distinct options (A, B, C, D).`;

  const hindiNote =
    subject.toLowerCase() === "hindi"
      ? `Write all questions, options, and explanations in clean Devanagari Hindi.`
      : "";

  const questionSchemaExample = includeComprehension
    ? `    {
      "type": "single_choice",
      "passageId": "",
      "passageTitle": "",
      "passageText": "",
      "question": "Question statement",
      "options": [
        { "id": "A", "text": "Option A" },
        { "id": "B", "text": "Option B" },
        { "id": "C", "text": "Option C" },
        { "id": "D", "text": "Option D" }
      ],
      "correctAnswers": ["A"],
      "explanation": "Step 1: ...\\nTherefore, option (A) is correct."
    }`
    : `    {
      "question": "Question statement",
      "options": [
        { "id": "A", "text": "Option A" },
        { "id": "B", "text": "Option B" },
        { "id": "C", "text": "Option C" },
        { "id": "D", "text": "Option D" }
      ],
      "correctAnswers": ["A"],
      "explanation": "Step 1: ...\\nTherefore, option (A) is correct."
    }`;

  const prompt = `Expert ${category} paper setter. Generate ${questionCount} original, NCERT/CBSE-aligned MCQs:
Category: ${category} | Subject: ${subject} | Topic: ${topic} | Difficulty: ${difficulty} | Marks: +${marksPerQuestion}/-${negativeMarks}
${comprehensionNote}
${hindiNote}
Rules:
1. One verified correct answer per question; no duplicate questions.
2. Concise notebook-style step-by-step "explanation" (2-4 short lines separated by \\n, ending with "Therefore, the correct option is (X).").
3. Format math/chemistry/physics formulas, powers, subscripts, roots, and fractions using LaTeX inside $...$ (e.g. $\\dfrac{a}{b}$, $(k^2+1)$). Write currency like ₹500 outside $...$.
4. Return STRICT JSON ONLY:
{
  "title": "${topic} (${difficulty} Practice Test)",
  "description": "1-2 sentence overview.",
  "instructions": "Standard exam instructions (+${marksPerQuestion}/-${negativeMarks}).",
  "questions": [
${questionSchemaExample}
  ]
}`;

  const globalAi = await getAiGlobalSettings().catch(() => ({}));
  const useOpenAi =
    (globalAi?.bulkTestProvider || (globalAi?.openaiApiKey ? "openai" : "gemini")) === "openai" &&
    Boolean(globalAi?.openaiApiKey);

  let rawText = "";
  if (useOpenAi) {
    const rawBulk = String(globalAi?.bulkTestModel || "gpt-5.4-nano").trim();
    const oaiModel = rawBulk === "gpt-5-nano" ? "gpt-5.4-nano" : rawBulk;
    const oaiResp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${globalAi.openaiApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: oaiModel,
        ...(oaiModel.startsWith("gpt-5") ? { reasoning_effort: "minimal" } : { temperature: 0.35 }),
        messages: [
          {
            role: "system",
            content: "You are a strict JSON exam generator API. Return ONLY valid JSON matching the requested schema.",
          },
          { role: "user", content: prompt },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "test_series_draft",
            strict: true,
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["title", "description", "instructions", "questions"],
              properties: {
                title: { type: "string" },
                description: { type: "string" },
                instructions: { type: "string" },
                questions: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: includeComprehension
                      ? ["type", "passageId", "passageTitle", "passageText", "question", "options", "correctAnswers", "explanation"]
                      : ["question", "options", "correctAnswers", "explanation"],
                    properties: {
                      ...(includeComprehension
                        ? {
                            type: { type: "string", enum: ["single_choice", "comprehension"] },
                            passageId: { type: "string" },
                            passageTitle: { type: "string" },
                            passageText: { type: "string" },
                          }
                        : {}),
                      question: { type: "string" },
                      options: {
                        type: "array",
                        items: {
                          type: "object",
                          additionalProperties: false,
                          required: ["id", "text"],
                          properties: {
                            id: { type: "string", enum: ["A", "B", "C", "D"] },
                            text: { type: "string" },
                          },
                        },
                      },
                      correctAnswers: {
                        type: "array",
                        items: { type: "string", enum: ["A", "B", "C", "D"] },
                      },
                      explanation: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      signal: AbortSignal.timeout(90000),
    });
    const oaiData = await oaiResp.json().catch(() => ({}));
    if (!oaiResp.ok) {
      throw new Error(oaiData?.error?.message || `OpenAI HTTP ${oaiResp.status}`);
    }
    rawText = oaiData?.choices?.[0]?.message?.content || "";
  } else {
    rawText = await callGeminiRaw({
      prompt,
      systemInstruction:
        "You are a strict JSON exam generator API. Return ONLY a single valid JSON object matching the exact schema requested. Do not wrap in commentary or prose. Escape all double quotes and backslashes inside strings properly.",
      temperature: 0.35,
      timeout: 90000,
    });
  }

  if (!rawText || typeof rawText !== "string") {
    throw new Error("AI model returned an empty response.");
  }

  let parsed = extractJsonFromText(rawText);
  if (!parsed || typeof parsed !== "object") {
    // Fallback sanitization for trailing commas or stray control characters
    try {
      const firstBrace = rawText.indexOf("{");
      const lastBrace = rawText.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        const candidate = rawText
          .substring(firstBrace, lastBrace + 1)
          .replace(/,\s*([}\]])/g, "$1")
          .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
        parsed = JSON.parse(candidate);
      }
    } catch (_) {}
  }

  if (!parsed || typeof parsed !== "object") {
    const preview = rawText.replace(/\s+/g, " ").slice(0, 180);
    throw new Error(`Could not parse structured JSON from AI response (preview: "${preview}").`);
  }

  const { questions, warnings } = validateAndNormalizeQuestions(parsed.questions, {
    marksPerQuestion,
    negativeMarks,
  });

  if (questions.length < Math.min(3, questionCount)) {
    throw new Error(
      `Validation failed: only ${questions.length} valid questions produced (warnings: ${warnings.join("; ")})`
    );
  }

  const totalMarks = questions.reduce((sum, q) => sum + Number(q.marks || marksPerQuestion), 0);
  const passingMarks = Math.round(totalMarks * 0.4);
  const title = String(parsed.title || `${category} ${subject} - ${topic} Test`).trim();
  const description = String(
    parsed.description || `AI-generated ${difficulty.toLowerCase()} practice test covering ${topic} in ${subject} for ${category}.`
  ).trim();
  const instructions = String(
    parsed.instructions ||
      `This test contains ${questions.length} questions for ${totalMarks} marks (${durationMinutes} mins). +${marksPerQuestion} for each correct answer${negativeMarks > 0 ? `, -${negativeMarks} for each wrong answer` : ""}.`
  ).trim();

  const { data: draft, error: insertErr } = await supabase
    .from(DRAFTS_TABLE)
    .insert({
      queue_id: queueItem.id || null,
      title,
      description,
      category,
      subject,
      topic,
      difficulty,
      duration_minutes: durationMinutes,
      total_marks: totalMarks,
      passing_marks: passingMarks,
      instructions,
      questions,
      validation_report: {
        requestedCount: questionCount,
        validCount: questions.length,
        hasComprehension: questions.some((q) => q.type === "comprehension"),
        warnings,
        validatedAt: new Date().toISOString(),
      },
      status: "pending_review",
    })
    .select("*")
    .single();

  if (insertErr) {
    throw new Error(`Failed to save draft for review: ${insertErr.message}`);
  }

  return draft;
}

/**
 * Executes a single agent cycle:
 * - Checks Start/Pause (`is_running`) unless `forceRun === true`
 * - Enforces daily limit (`generated_today < daily_limit`)
 * - Picks the highest-priority pending topic from `agent_test_series_queue`
 * - Generates, validates, and stages the test in `agent_test_series_drafts` (`pending_review`)
 */
export async function runOneAgentCycle({ forceRun = false } = {}) {
  if (_isTickRunning) {
    return { skipped: true, reason: "A generation job is already in progress." };
  }

  _isTickRunning = true;
  try {
    const config = await getAgentConfig();
    if (config._schemaMissing) {
      return { skipped: true, reason: "Agent database tables not initialized yet. Run the SQL migration." };
    }

    if (!forceRun && !config.is_running) {
      return { skipped: true, reason: "Agent is paused." };
    }

    if (config.generated_today >= config.daily_limit) {
      await logAgentEvent("warn", `Daily limit reached (${config.generated_today}/${config.daily_limit}). Waiting until midnight IST.`);
      return {
        skipped: true,
        reason: `Daily limit reached (${config.generated_today}/${config.daily_limit}).`,
      };
    }

    // Pick next pending topic from queue
    const { data: nextItem, error: qErr } = await supabase
      .from(QUEUE_TABLE)
      .select("*")
      .eq("status", "pending")
      .order("priority", { ascending: false })
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (qErr) throw new Error(qErr.message);

    if (!nextItem) {
      return { skipped: true, reason: "No pending topics in queue." };
    }

    // Claim queue item
    await supabase
      .from(QUEUE_TABLE)
      .update({
        status: "processing",
        attempts: Number(nextItem.attempts || 0) + 1,
        error_message: "",
        updated_at: new Date().toISOString(),
      })
      .eq("id", nextItem.id);

    await logAgentEvent("info", `Generating test series: ${nextItem.category} · ${nextItem.subject} · ${nextItem.topic}`, {
      queueId: nextItem.id,
      questionCount: nextItem.question_count,
    });

    try {
      const draft = await generateDraftForQueueItem(nextItem);

      await supabase
        .from(QUEUE_TABLE)
        .update({
          status: "completed",
          generated_draft_id: draft.id,
          error_message: "",
          updated_at: new Date().toISOString(),
        })
        .eq("id", nextItem.id);

      await supabase
        .from(CONFIG_TABLE)
        .update({
          generated_today: Number(config.generated_today || 0) + 1,
          total_generated: Number(config.total_generated || 0) + 1,
          last_run_at: new Date().toISOString(),
          last_error: "",
          updated_at: new Date().toISOString(),
        })
        .eq("id", "default");

      await logAgentEvent(
        "success",
        `Created "${draft.title}" (${draft.questions.length} Qs) and added to Review Queue.`,
        { draftId: draft.id, queueId: nextItem.id }
      );

      return { success: true, draft };
    } catch (genErr) {
      const errMsg = genErr.message || "Generation failed";
      const attempts = Number(nextItem.attempts || 0) + 1;
      await supabase
        .from(QUEUE_TABLE)
        .update({
          status: attempts >= 3 ? "failed" : "pending",
          error_message: errMsg,
          updated_at: new Date().toISOString(),
        })
        .eq("id", nextItem.id);

      await supabase
        .from(CONFIG_TABLE)
        .update({
          last_run_at: new Date().toISOString(),
          last_error: errMsg,
          updated_at: new Date().toISOString(),
        })
        .eq("id", "default");

      await logAgentEvent("error", `Failed generating "${nextItem.topic}": ${errMsg}`, {
        queueId: nextItem.id,
        attempts,
      });

      return { success: false, error: errMsg };
    }
  } finally {
    _isTickRunning = false;
  }
}

/**
 * Approves a reviewed AI Agent draft and publishes it into the main `test_series` section.
 */
export async function approveAgentDraft(draftId, overrides = {}) {
  const { data: draft, error } = await supabase
    .from(DRAFTS_TABLE)
    .select("*")
    .eq("id", draftId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!draft) throw new Error("Draft test series not found.");
  if (draft.status === "approved" && draft.published_test_id) {
    return { alreadyApproved: true, draft, publishedTestId: draft.published_test_id };
  }

  const questions = Array.isArray(overrides.questions) && overrides.questions.length > 0
    ? overrides.questions
    : (Array.isArray(draft.questions) ? draft.questions : []);

  if (questions.length === 0) {
    throw new Error("Cannot approve a test series with 0 questions.");
  }

  const title = String(overrides.title || draft.title).trim();
  const category = String(overrides.category || draft.category || "General").trim();
  const subject = String(overrides.subject || draft.subject || "General").trim();
  const topic = String(overrides.topic || draft.topic || "General").trim();
  const difficulty = String(overrides.difficulty || draft.difficulty || "Medium").trim();
  const durationMinutes = Number(overrides.durationMinutes ?? draft.duration_minutes ?? 30);
  const totalMarks = questions.reduce((sum, q) => sum + Number(q.marks || 4), 0);
  const passingMarks = Number(overrides.passingMarks ?? Math.round(totalMarks * 0.4));

  const createdTest = await TestSeries.create({
    title,
    description: String(overrides.description ?? draft.description ?? "").trim(),
    folder: overrides.folder || null,
    folderPath: String(overrides.folderPath || "").trim(),
    category,
    subject,
    topic,
    difficulty,
    isLocked: Boolean(overrides.isLocked),
    durationMinutes,
    totalMarks,
    passingMarks,
    instructions: String(overrides.instructions ?? draft.instructions ?? "").trim(),
    questions,
    isActive: true,
  });

  const publishedId = String(createdTest._id || createdTest.id);

  // Automatically add newly approved Test Series to the Store using global Easy/Medium/Hard pricing
  try {
    await ensureStoreProductForTestSeries(createdTest);
  } catch (storeErr) {
    console.warn("[TestSeriesAgent] Auto-add to Store warning:", storeErr.message);
  }

  const { data: updatedDraft, error: updErr } = await supabase
    .from(DRAFTS_TABLE)
    .update({
      title,
      category,
      subject,
      topic,
      difficulty,
      duration_minutes: durationMinutes,
      total_marks: totalMarks,
      passing_marks: passingMarks,
      questions,
      status: "approved",
      published_test_id: publishedId,
      reviewed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", draftId)
    .select("*")
    .single();

  if (updErr) throw new Error(updErr.message);

  if (!overrides._bulkMode) {
    const cfg = await getAgentConfig();
    await supabase
      .from(CONFIG_TABLE)
      .update({
        total_approved: Number(cfg.total_approved || 0) + 1,
        updated_at: new Date().toISOString(),
      })
      .eq("id", "default");

    await logAgentEvent("success", `Approved & published "${title}" to Main Test Series.`, {
      draftId,
      publishedTestId: publishedId,
    });
  }

  return { draft: updatedDraft, publishedTest: createdTest, publishedTestId: publishedId };
}

/**
 * Approves ALL drafts (or a specific list of `draftIds`) currently in `pending_review`
 * and publishes each to Main Test Series in parallel batches so 100+ drafts never time out.
 */
export async function approveAllPendingDrafts(overrides = {}) {
  const targetIds = Array.isArray(overrides?.draftIds)
    ? overrides.draftIds.map((id) => String(id).trim()).filter(Boolean)
    : [];

  const targetIdSet = new Set(targetIds);

  // Avoid `.in("id", targetIds)` in the PostgREST URL query string, which exceeds
  // URL length limits (~8 KB) when 150+ UUIDs are selected at once.
  const { data: pendingDrafts, error } = await supabase
    .from(DRAFTS_TABLE)
    .select("id, title")
    .eq("status", "pending_review")
    .order("created_at", { ascending: true })
    .limit(2000);

  if (error) throw new Error(error.message);

  const list =
    targetIdSet.size > 0
      ? (pendingDrafts || []).filter((d) => targetIdSet.has(String(d.id)))
      : pendingDrafts || [];
  if (list.length === 0) {
    return { approvedCount: 0, failedCount: 0, failures: [] };
  }

  const cleanOverrides = { ...overrides, _bulkMode: true };
  delete cleanOverrides.draftIds;
  if (!cleanOverrides.category || !String(cleanOverrides.category).trim()) {
    delete cleanOverrides.category;
  }

  let approvedCount = 0;
  const failures = [];
  const BATCH_SIZE = 8;

  for (let i = 0; i < list.length; i += BATCH_SIZE) {
    const batch = list.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map((item) => approveAgentDraft(item.id, cleanOverrides))
    );
    results.forEach((res, idx) => {
      if (res.status === "fulfilled") {
        approvedCount += 1;
      } else {
        failures.push({
          id: batch[idx].id,
          title: batch[idx].title,
          error: res.reason?.message || "Approval failed",
        });
      }
    });
  }

  if (approvedCount > 0) {
    try {
      const cfg = await getAgentConfig();
      await supabase
        .from(CONFIG_TABLE)
        .update({
          total_approved: Number(cfg.total_approved || 0) + approvedCount,
          updated_at: new Date().toISOString(),
        })
        .eq("id", "default");
    } catch (_) {}
  }

  const scopeLabel = targetIds.length > 0 ? "Selected approve" : "Bulk approve";
  const catNote = cleanOverrides.category ? ` into "${cleanOverrides.category}"` : "";
  await logAgentEvent(
    failures.length === 0 ? "success" : "warn",
    `${scopeLabel} finished: ${approvedCount} published to Main Test Series${catNote}${failures.length ? `, ${failures.length} failed` : ""}.`,
    { approvedCount, failedCount: failures.length, category: cleanOverrides.category || null }
  );

  return {
    approvedCount,
    failedCount: failures.length,
    failures,
  };
}

/**
 * Updates an existing draft (title, metadata, questions, explanations, etc.) before approval.
 */
export async function updateAgentDraft(draftId, updates = {}) {
  const { data: existing, error: fetchErr } = await supabase
    .from(DRAFTS_TABLE)
    .select("*")
    .eq("id", draftId)
    .single();

  if (fetchErr || !existing) {
    throw new Error("Draft test series not found.");
  }

  const nextQuestions = Array.isArray(updates.questions) ? updates.questions : existing.questions || [];
  const totalMarks = nextQuestions.reduce((sum, q) => sum + (Number(q?.marks) || 4), 0);
  const passingMarks =
    updates.passing_marks !== undefined || updates.passingMarks !== undefined
      ? Number(updates.passing_marks ?? updates.passingMarks)
      : Math.round(totalMarks * 0.4);

  const patch = {
    title: String(updates.title ?? existing.title ?? "").trim() || existing.title,
    description: String(updates.description ?? existing.description ?? "").trim(),
    category: String(updates.category ?? existing.category ?? "NEET").trim() || "NEET",
    subject: String(updates.subject ?? existing.subject ?? "General").trim() || "General",
    topic: String(updates.topic ?? existing.topic ?? "General").trim() || "General",
    difficulty: ["Easy", "Medium", "Hard"].includes(updates.difficulty)
      ? updates.difficulty
      : existing.difficulty || "Medium",
    duration_minutes: Math.max(
      5,
      Math.min(240, Number(updates.duration_minutes ?? updates.durationMinutes ?? existing.duration_minutes ?? 30))
    ),
    total_marks: totalMarks || existing.total_marks || 0,
    passing_marks: passingMarks,
    instructions: String(updates.instructions ?? existing.instructions ?? "").trim(),
    questions: nextQuestions,
    updated_at: new Date().toISOString(),
  };

  const { data: updated, error: updErr } = await supabase
    .from(DRAFTS_TABLE)
    .update(patch)
    .eq("id", draftId)
    .select("*")
    .single();

  if (updErr) throw new Error(updErr.message);

  await logAgentEvent("info", `Edited draft "${patch.title}" (${nextQuestions.length} Qs).`, { draftId });
  return updated;
}

/**
 * Rejects an AI Agent draft (keeps it out of Main Test Series).
 */
export async function rejectAgentDraft(draftId, reason = "") {
  const { data: updatedDraft, error } = await supabase
    .from(DRAFTS_TABLE)
    .update({
      status: "rejected",
      rejection_reason: String(reason || "").trim(),
      reviewed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", draftId)
    .select("*")
    .single();

  if (error) throw new Error(error.message);
  if (!updatedDraft) throw new Error("Draft test series not found.");

  const cfg = await getAgentConfig();
  await supabase
    .from(CONFIG_TABLE)
    .update({
      total_rejected: Number(cfg.total_rejected || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq("id", "default");

  await logAgentEvent("warn", `Rejected draft "${updatedDraft.title}"${reason ? `: ${reason}` : "."}`, {
    draftId,
  });

  return updatedDraft;
}

let _scheduleNextFn = null;

/**
 * Starts the continuous 24/7 polling loop (used by standalone Railway worker
 * `testSeriesAgentWorker.js` and optionally in-process if enabled).
 * Uses 5-minute idle backoff when paused, queue is empty, or daily limit is reached
 * to minimize Supabase PostgREST log ingestion.
 */
export function startTestSeriesAgentLoop() {
  if (_loopTimer) return;

  const scheduleNext = async () => {
    let waitMs = 300_000; // Default 5 min when paused / idle
    try {
      const cfg = await getAgentConfig();
      if (cfg.is_running && !cfg._schemaMissing) {
        const intervalSec = Math.max(15, Number(cfg.interval_seconds || 120));
        const res = await runOneAgentCycle({ forceRun: false });
        // If a job ran, use configured interval; if idle/skipped (empty queue or daily cap), back off to 5 mins
        waitMs = res?.skipped ? Math.max(300_000, intervalSec * 1000) : intervalSec * 1000;
      }
    } catch (err) {
      console.warn("[TestSeriesAgent] loop tick warning:", err.message);
    }
    _loopTimer = setTimeout(scheduleNext, waitMs);
  };

  _scheduleNextFn = scheduleNext;
  console.log("🤖 [TestSeriesAgent] 24/7 background loop started.");
  _loopTimer = setTimeout(scheduleNext, 10_000);
}

/**
 * Immediately wakes the background loop (e.g., right after Super Admin clicks Start).
 */
export function wakeTestSeriesAgentLoop() {
  if (!_scheduleNextFn) {
    startTestSeriesAgentLoop();
    return;
  }
  if (_loopTimer) {
    clearTimeout(_loopTimer);
    _loopTimer = null;
  }
  _loopTimer = setTimeout(_scheduleNextFn, 1_500);
}

export function stopTestSeriesAgentLoop() {
  if (_loopTimer) {
    clearTimeout(_loopTimer);
    _loopTimer = null;
  }
}
