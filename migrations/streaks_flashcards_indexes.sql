-- ============================================================================
-- ClassTech Streaks, Badges & Flashcards Performance Indexes
-- All table & column names verified against live Supabase schema.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. Student Streaks & Badges
CREATE INDEX IF NOT EXISTS idx_student_streaks_student_id
  ON public.student_streaks (student_id);

CREATE INDEX IF NOT EXISTS idx_student_streaks_last_active_ist
  ON public.student_streaks (last_active_date_ist DESC, current_streak DESC);

CREATE INDEX IF NOT EXISTS idx_badges_active_sort
  ON public.badges (is_active, sort_order ASC, criteria_type);

-- 2. Flashcard Decks (user deck list, recent study, subject/topic filter & search)
CREATE INDEX IF NOT EXISTS idx_flashcard_decks_user_updated
  ON public.flashcard_decks (user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_flashcard_decks_user_subject_topic
  ON public.flashcard_decks (user_id, subject, topic);

CREATE INDEX IF NOT EXISTS idx_flashcard_decks_title_trgm
  ON public.flashcard_decks USING gin (title gin_trgm_ops);

-- 3. Flashcards (ordered card fetch inside a deck)
CREATE INDEX IF NOT EXISTS idx_flashcards_deck_position
  ON public.flashcards (deck_id, position ASC, created_at ASC);

-- 4. Flashcard Progress (spaced repetition due cards, mastery counts & bookmarks)
CREATE INDEX IF NOT EXISTS idx_flashcard_progress_user_deck_due
  ON public.flashcard_progress (user_id, deck_id, next_review_at ASC);

CREATE INDEX IF NOT EXISTS idx_flashcard_progress_user_state
  ON public.flashcard_progress (user_id, state, next_review_at ASC);

CREATE INDEX IF NOT EXISTS idx_flashcard_progress_user_card
  ON public.flashcard_progress (user_id, flashcard_id);

CREATE INDEX IF NOT EXISTS idx_flashcard_progress_bookmarked
  ON public.flashcard_progress (user_id, deck_id)
  WHERE is_bookmarked = true;

-- 5. Flashcard Reviews (daily streak task checks & study analytics)
CREATE INDEX IF NOT EXISTS idx_flashcard_reviews_user_created
  ON public.flashcard_reviews (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_flashcard_reviews_deck_created
  ON public.flashcard_reviews (deck_id, created_at DESC);

-- 6. Refresh planner statistics
ANALYZE public.student_streaks;
ANALYZE public.badges;
ANALYZE public.flashcard_decks;
ANALYZE public.flashcards;
ANALYZE public.flashcard_progress;
ANALYZE public.flashcard_reviews;
