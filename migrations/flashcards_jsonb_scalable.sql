-- ============================================================================
-- CLASSTECH SCALABLE JSONB FLASHCARDS MIGRATION
-- Embeds cards[] and lazy card_progress{} JSONB inside flashcard_decks
-- and enables zero-copy store deck unlocking via source_deck_id.
-- ============================================================================

-- 1. Add JSONB storage & zero-copy reference columns to flashcard_decks
ALTER TABLE public.flashcard_decks
  ADD COLUMN IF NOT EXISTS cards JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS card_progress JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS source_deck_id TEXT NULL REFERENCES public.flashcard_decks(id) ON DELETE SET NULL;

-- 2. Partial index for zero-copy store-unlocked decks
CREATE INDEX IF NOT EXISTS idx_fc_decks_source_deck
  ON public.flashcard_decks (source_deck_id)
  WHERE source_deck_id IS NOT NULL;

-- 3. Drop FK from flashcard_reviews -> flashcards so review logs survive TRUNCATE
ALTER TABLE public.flashcard_reviews
  DROP CONSTRAINT IF EXISTS flashcard_reviews_flashcard_id_fkey;
