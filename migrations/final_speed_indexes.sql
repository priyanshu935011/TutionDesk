-- =============================================================================
-- ClassTech Final Deep-Dive Speed & Composite Postgres Indexes Migration
-- Verified against live Supabase schema (safe & idempotent IF NOT EXISTS).
-- Run in Supabase SQL Editor.
-- =============================================================================

-- 1. Student ClassTech Passes (queried on every store/pass/flashcard/test-series check)
CREATE INDEX IF NOT EXISTS idx_student_passes_student_status_valid
  ON public.student_classtech_passes (student_id, status, valid_until DESC);

CREATE INDEX IF NOT EXISTS idx_student_passes_created
  ON public.student_classtech_passes (created_at DESC);

-- 2. Store Orders (queried in passAccessService, getStudentOrders, admin analytics)
CREATE INDEX IF NOT EXISTS idx_orders_student_payment_created
  ON public.orders (student_id, payment_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_created_payment
  ON public.orders (created_at DESC, payment_status);

-- 3. System Settings (store_settings, ads_settings, website_settings, qotd, ai_global_settings)
CREATE UNIQUE INDEX IF NOT EXISTS idx_system_settings_key
  ON public.system_settings (key);

-- 4. Mistake Book composite partial indexes
CREATE INDEX IF NOT EXISTS idx_student_mistakes_user_active_created
  ON public.student_mistakes (user_id, is_archived, created_at DESC)
  WHERE is_archived = false;

CREATE INDEX IF NOT EXISTS idx_student_mistakes_user_due
  ON public.student_mistakes (user_id, status, next_review_at ASC)
  WHERE is_archived = false AND status <> 'mastered';

-- 5. AI Usage Logs & AI Harvest Logs
CREATE INDEX IF NOT EXISTS idx_ai_usage_logs_user_created
  ON public.ai_usage_logs (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_harvest_logs_user_task_created
  ON public.ai_harvest_logs (user_id, task_type, created_at DESC);

-- 6. Career Assessments & Recommendations
CREATE INDEX IF NOT EXISTS idx_career_assessments_user_status_updated
  ON public.career_assessments (user_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_career_recommendations_user_assessment
  ON public.career_recommendations (user_id, assessment_id, match_score DESC);

-- 7. Test Series Attempts (by test_series_id)
CREATE INDEX IF NOT EXISTS idx_test_series_attempts_test_created
  ON public.test_series_attempts (test_series_id, created_at DESC);

-- 8. Active Student Streaks (midnight reset sweep)
CREATE INDEX IF NOT EXISTS idx_student_streaks_active
  ON public.student_streaks (current_streak)
  WHERE current_streak > 0;

-- 9. Flashcard Decks (zero-copy catalog deck lookups)
CREATE INDEX IF NOT EXISTS idx_flashcard_decks_source_deck
  ON public.flashcard_decks (source_deck_id)
  WHERE source_deck_id IS NOT NULL;

-- 10. Student Addresses
CREATE INDEX IF NOT EXISTS idx_student_addresses_student_created
  ON public.student_addresses (student_id, created_at DESC);
