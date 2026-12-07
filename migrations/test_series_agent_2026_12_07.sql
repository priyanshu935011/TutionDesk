-- ============================================================================
-- 24/7 Autonomous Test Series AI Agent Schema (Supabase / PostgreSQL)
-- Run once in Supabase SQL Editor
-- ============================================================================

-- 1. Agent Configuration & Daily Limit State (Singleton row: id = 'default')
CREATE TABLE IF NOT EXISTS public.agent_test_series_config (
  id TEXT PRIMARY KEY DEFAULT 'default',
  is_running BOOLEAN NOT NULL DEFAULT false,
  daily_limit INTEGER NOT NULL DEFAULT 10,
  generated_today INTEGER NOT NULL DEFAULT 0,
  last_reset_date_ist TEXT NOT NULL DEFAULT '',
  interval_seconds INTEGER NOT NULL DEFAULT 120,
  default_question_count INTEGER NOT NULL DEFAULT 20,
  default_duration_minutes INTEGER NOT NULL DEFAULT 30,
  default_marks_per_question INTEGER NOT NULL DEFAULT 4,
  default_negative_marks NUMERIC NOT NULL DEFAULT 1,
  last_run_at TIMESTAMPTZ,
  last_error TEXT NOT NULL DEFAULT '',
  total_generated INTEGER NOT NULL DEFAULT 0,
  total_approved INTEGER NOT NULL DEFAULT 0,
  total_rejected INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.agent_test_series_config (id)
VALUES ('default')
ON CONFLICT (id) DO NOTHING;

-- 2. Topic / Syllabus Generation Queue
CREATE TABLE IF NOT EXISTS public.agent_test_series_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  category TEXT NOT NULL DEFAULT 'NEET',
  subject TEXT NOT NULL,
  topic TEXT NOT NULL,
  difficulty TEXT NOT NULL DEFAULT 'Medium',
  question_count INTEGER NOT NULL DEFAULT 20,
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  marks_per_question INTEGER NOT NULL DEFAULT 4,
  negative_marks NUMERIC NOT NULL DEFAULT 1,
  include_comprehension BOOLEAN NOT NULL DEFAULT false,
  priority INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  error_message TEXT NOT NULL DEFAULT '',
  generated_draft_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_ts_queue_status_priority
  ON public.agent_test_series_queue (status, priority DESC, created_at ASC);

-- 3. AI Agent Generated Test Series Drafts (Review Queue before publishing to main test_series)
CREATE TABLE IF NOT EXISTS public.agent_test_series_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  queue_id UUID REFERENCES public.agent_test_series_queue(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'NEET',
  subject TEXT NOT NULL DEFAULT 'General',
  topic TEXT NOT NULL DEFAULT 'General',
  difficulty TEXT NOT NULL DEFAULT 'Medium',
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  total_marks INTEGER NOT NULL DEFAULT 80,
  passing_marks INTEGER NOT NULL DEFAULT 32,
  instructions TEXT NOT NULL DEFAULT '',
  questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  validation_report JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending_review',
  rejection_reason TEXT NOT NULL DEFAULT '',
  published_test_id TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_ts_drafts_status_created
  ON public.agent_test_series_drafts (status, created_at DESC);

-- 4. Agent Run Logs
CREATE TABLE IF NOT EXISTS public.agent_test_series_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_ts_logs_created
  ON public.agent_test_series_logs (created_at DESC);

NOTIFY pgrst, 'reload schema';
