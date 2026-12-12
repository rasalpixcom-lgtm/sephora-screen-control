-- A fully received upload remains private until checksum and format verification finish.
ALTER TABLE public.content_media DROP CONSTRAINT content_media_status_check,
  ADD CONSTRAINT content_media_status_check CHECK (
    (status = 'uploading' AND width IS NULL AND height IS NULL AND error IS NULL)
    OR (status = 'ready' AND received_bytes = size AND width IS NOT NULL AND height IS NOT NULL AND width > 0 AND height > 0 AND error IS NULL)
    OR (status = 'rejected' AND width IS NULL AND height IS NULL AND error IS NOT NULL)
  );
