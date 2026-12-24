-- ============================================================================
-- AI Handwritten Notes Drafts & Pending Review Schema (Supabase / PostgreSQL)
-- Run once in Supabase SQL Editor
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.agent_notes_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Class 10',
  subject TEXT NOT NULL DEFAULT 'Science',
  topic TEXT NOT NULL DEFAULT '',
  notes_type TEXT NOT NULL DEFAULT 'Handwritten Notes',
  pdf_url TEXT NOT NULL DEFAULT '',
  storage_path TEXT NOT NULL DEFAULT '',
  page_count INTEGER NOT NULL DEFAULT 0,
  file_size_kb INTEGER NOT NULL DEFAULT 0,
  diagram_count INTEGER NOT NULL DEFAULT 0,
  price NUMERIC NOT NULL DEFAULT 0,
  mrp NUMERIC NOT NULL DEFAULT 49,
  is_free BOOLEAN NOT NULL DEFAULT true,
  allow_preview BOOLEAN NOT NULL DEFAULT true,
  preview_pages TEXT NOT NULL DEFAULT '2',
  status TEXT NOT NULL DEFAULT 'pending_review',
  rejection_reason TEXT NOT NULL DEFAULT '',
  published_product_id TEXT,
  generation_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_notes_drafts_status_cat
  ON public.agent_notes_drafts (status, category, subject, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_notes_drafts_unique_topic
  ON public.agent_notes_drafts (category, subject, topic);

NOTIFY pgrst, 'reload schema';
