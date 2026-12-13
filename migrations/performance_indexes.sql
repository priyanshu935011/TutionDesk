-- ============================================================================
-- ClassTech Hyper-Performance SQL Indexes (Run once in Supabase SQL Editor)
-- Uses pg_trgm for sub-10ms ILIKE search + composite/keyset indexes for
-- instant Store, Test Series Library, and Student pagination.
-- ============================================================================

-- 1. Enable trigram extension for ultra-fast ILIKE '%query%' searches
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 2. Store Products: catalog browsing, free library filter, keyset pagination & search
CREATE INDEX IF NOT EXISTS idx_products_type_status_created
  ON public.products (product_type, status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_products_free_library
  ON public.products (product_type, category, subject, topic, created_at DESC)
  WHERE status <> 'inactive' AND (is_free = true OR price <= 0);

CREATE INDEX IF NOT EXISTS idx_products_cat_subj_topic
  ON public.products (category, subject, topic);

CREATE INDEX IF NOT EXISTS idx_products_title_trgm
  ON public.products USING gin (title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_products_topic_trgm
  ON public.products USING gin (topic gin_trgm_ops);

-- 3. Test Series: fast folder/goal/subject/topic filtering, institute tests & search
CREATE INDEX IF NOT EXISTS idx_test_series_cat_subj_topic_created
  ON public.test_series (category, subject, topic, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_test_series_institute_created
  ON public.test_series (institute_id, created_at DESC)
  WHERE institute_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_test_series_title_trgm
  ON public.test_series USING gin (title gin_trgm_ops);

-- 4. Institute Test Series Access: instant lookup of added Library tests & batch assignments
CREATE INDEX IF NOT EXISTS idx_inst_ts_access_inst_ts
  ON public.institute_test_series_access (institute_id, test_series_id);

-- 5. Students: fast institute & global search by name / phone
CREATE INDEX IF NOT EXISTS idx_students_name_trgm
  ON public.students USING gin (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_students_phone_trgm
  ON public.students USING gin (phone gin_trgm_ops);

-- 6. Refresh planner statistics
ANALYZE public.products;
ANALYZE public.test_series;
ANALYZE public.students;
