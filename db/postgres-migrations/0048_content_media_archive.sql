ALTER TABLE public.content_media
  ADD COLUMN archive_state text
  CONSTRAINT content_media_archive_state_check
  CHECK (archive_state IS NULL OR (status = 'ready' AND archive_state IN ('copied', 'archived')));
