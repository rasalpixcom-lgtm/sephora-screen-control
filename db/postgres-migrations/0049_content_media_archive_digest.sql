ALTER TABLE public.content_media
  ADD COLUMN archive_sha256 text
  CONSTRAINT content_media_archive_sha256_check
  CHECK (archive_sha256 IS NULL OR (archive_state IS NOT NULL AND archive_sha256 ~ '^[0-9a-f]{64}$'));
