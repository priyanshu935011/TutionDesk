-- Allow 'holiday' status on public.attendance (drops any old present/absent-only check constraint safely)
DO $$
DECLARE
  con_name text;
BEGIN
  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    JOIN pg_namespace n ON t.relnamespace = n.oid
    WHERE n.nspname = 'public'
      AND t.relname = 'attendance'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.attendance DROP CONSTRAINT %I', con_name);
  END LOOP;
END $$;

ALTER TABLE public.attendance
  ADD CONSTRAINT attendance_status_check
  CHECK (status IN ('present', 'absent', 'holiday'));

-- Optional: track holiday flag cleanly on batch_attendance_records
ALTER TABLE public.batch_attendance_records
  ADD COLUMN IF NOT EXISTS is_holiday boolean NOT NULL DEFAULT false;
