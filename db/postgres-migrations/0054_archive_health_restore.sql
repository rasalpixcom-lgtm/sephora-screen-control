-- Resolve the health function owner on the destination instead of retaining
-- the migration role from the source cluster in database dumps.
ALTER POLICY archive_health_owner ON public.content_media TO PUBLIC
  USING (
    archive_state IS NOT NULL
    AND current_user = (
      SELECT pg_catalog.pg_get_userbyid(proowner)
      FROM pg_catalog.pg_proc
      WHERE oid = 'public.pixcom_content_archive_required()'::pg_catalog.regprocedure
    )
  );
