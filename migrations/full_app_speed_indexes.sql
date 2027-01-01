-- =============================================================================
-- ClassTech Full-App Speed & Zero-Full-Scan Postgres Indexes Migration
-- Safe to run multiple times (idempotent IF NOT EXISTS).
-- Run in Supabase SQL Editor.
-- =============================================================================

-- 1. Enable trigram extension for fast ILIKE '%...%' queries
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 2. Core FK & tenant filter indexes (Auth, Educator, Student, Staff, Admin)
CREATE INDEX IF NOT EXISTS idx_students_institute_archived
  ON public.students (institute_id, is_archived, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_students_enrollment
  ON public.students (enrollment_number);

CREATE INDEX IF NOT EXISTS idx_students_email_lower
  ON public.students (lower(email));

CREATE INDEX IF NOT EXISTS idx_students_last_active
  ON public.students (last_active_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_users_institute_role
  ON public.users (institute_id, role);

CREATE INDEX IF NOT EXISTS idx_users_email_lower
  ON public.users (lower(email));

CREATE INDEX IF NOT EXISTS idx_users_last_active
  ON public.users (last_active_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_institutes_admin_user
  ON public.institutes (admin_user);

CREATE INDEX IF NOT EXISTS idx_institutes_admin_phone
  ON public.institutes (admin_phone);

CREATE INDEX IF NOT EXISTS idx_batches_user_status
  ON public.batches (user_id, status);

-- 3. Payments & Attendance (Fees, Finance Analytics, Attendance)
CREATE INDEX IF NOT EXISTS idx_payments_student_date
  ON public.payments (student_id, payment_date DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_student_date
  ON public.attendance (student_id, date DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_batch_date
  ON public.attendance (batch_id, date DESC);

-- 4. Store, Free Category, Notes, Test Series, Videos, Doubts, Notifications, Leads
CREATE INDEX IF NOT EXISTS idx_products_active_featured_created
  ON public.products (status, featured DESC, created_at DESC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_products_active_type_price
  ON public.products (status, product_type, price)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_products_active_free
  ON public.products (status, featured DESC, created_at DESC)
  WHERE status = 'active' AND (is_free = true OR price = 0);

CREATE INDEX IF NOT EXISTS idx_products_active_subject_topic
  ON public.products (status, lower(subject), lower(topic))
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_notes_institute_created
  ON public.notes (institute_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_test_series_attempts_student
  ON public.test_series_attempts (student_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_video_release_students_student
  ON public.video_release_students (student_id, release_id);

CREATE INDEX IF NOT EXISTS idx_video_watch_logs_student
  ON public.video_watch_logs (student_id, video_id);

CREATE INDEX IF NOT EXISTS idx_student_doubts_user_created
  ON public.student_doubts (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_student_created
  ON public.notifications (student_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_leads_institute_created
  ON public.leads (institute_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_staff_attendance_inst_staff_date
  ON public.staff_attendances (institute_id, staff_id, date DESC);

-- 5. Trigram GIN indexes for leading-wildcard ILIKE '%...%' searches & filters
CREATE INDEX IF NOT EXISTS idx_students_parent_phone_trgm
  ON public.students USING gin (parent_phone gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_students_email_trgm
  ON public.students USING gin (email gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_students_enrollment_trgm
  ON public.students USING gin (enrollment_number gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_users_phone_trgm
  ON public.users USING gin (phone gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_institutes_name_trgm
  ON public.institutes USING gin (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_products_category_trgm
  ON public.products USING gin (category gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_products_subject_trgm
  ON public.products USING gin (subject gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_products_topic_trgm
  ON public.products USING gin (topic gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_products_notes_type_trgm
  ON public.products USING gin (notes_type gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_products_title_trgm
  ON public.products USING gin (title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_test_series_subject_trgm
  ON public.test_series USING gin (subject gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_test_series_topic_trgm
  ON public.test_series USING gin (topic gin_trgm_ops);

-- 6. Refresh Postgres query planner statistics
ANALYZE public.students;
ANALYZE public.users;
ANALYZE public.institutes;
ANALYZE public.products;
ANALYZE public.test_series;
ANALYZE public.payments;
ANALYZE public.attendance;

-- 6. Student Premium & Entitlements fast lookup indexes
CREATE INDEX IF NOT EXISTS idx_student_entitlements_student_id
  ON public.student_entitlements (student_id);

CREATE INDEX IF NOT EXISTS idx_student_packages_tier_active
  ON public.student_packages (tier, is_active);
