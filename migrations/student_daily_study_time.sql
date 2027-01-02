-- ============================================================================
-- ClassTech: Daily Student Study Time Analytics (1 row per student per day)
-- Run this once in Supabase SQL Editor.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.student_daily_study_time (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  study_date DATE NOT NULL,
  active_seconds INTEGER NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
  sessions_count INTEGER NOT NULL DEFAULT 1 CHECK (sessions_count >= 0),
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_student_daily_study_time_student_date UNIQUE (student_id, study_date)
);

-- Fast per-student daily / weekly / monthly / custom-range analytics
CREATE INDEX IF NOT EXISTS idx_student_daily_study_time_student_date
  ON public.student_daily_study_time (student_id, study_date DESC);

-- Fast platform-wide daily / monthly Super Admin analytics
CREATE INDEX IF NOT EXISTS idx_student_daily_study_time_date
  ON public.student_daily_study_time (study_date DESC);

-- Enable Row Level Security (service_role bypasses RLS automatically)
ALTER TABLE public.student_daily_study_time ENABLE ROW LEVEL SECURITY;

-- Atomic upsert RPC: guarantees strictly 1 record per student per day even with
-- multiple app opens or concurrent heartbeats.
CREATE OR REPLACE FUNCTION public.increment_student_daily_study_time(
  p_student_id UUID,
  p_study_date DATE,
  p_add_seconds INTEGER,
  p_is_new_session BOOLEAN DEFAULT FALSE
)
RETURNS TABLE (
  student_id UUID,
  study_date DATE,
  active_seconds INTEGER,
  sessions_count INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  RETURN QUERY
  INSERT INTO public.student_daily_study_time (
    student_id,
    study_date,
    active_seconds,
    sessions_count,
    last_heartbeat_at,
    updated_at
  )
  VALUES (
    p_student_id,
    p_study_date,
    GREATEST(0, COALESCE(p_add_seconds, 0)),
    1,
    NOW(),
    NOW()
  )
  ON CONFLICT (student_id, study_date)
  DO UPDATE SET
    active_seconds = LEAST(86400, public.student_daily_study_time.active_seconds + GREATEST(0, COALESCE(p_add_seconds, 0))),
    sessions_count = public.student_daily_study_time.sessions_count + CASE WHEN p_is_new_session THEN 1 ELSE 0 END,
    last_heartbeat_at = NOW(),
    updated_at = NOW()
  RETURNING
    public.student_daily_study_time.student_id,
    public.student_daily_study_time.study_date,
    public.student_daily_study_time.active_seconds,
    public.student_daily_study_time.sessions_count;
END;
$$;
