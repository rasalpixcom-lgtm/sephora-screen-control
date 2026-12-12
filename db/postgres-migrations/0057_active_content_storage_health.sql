-- Readiness checks a known active file in every established workspace.
CREATE INDEX content_media_active_health_idx ON public.content_media (client_id, created_at DESC, id DESC)
  WHERE archive_state IS NULL AND status IN ('uploading', 'ready') AND received_bytes > 0;

CREATE FUNCTION public.pixcom_content_active_storage_samples()
RETURNS TABLE (client_id text, media_id text, received_bytes bigint, complete boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
  SELECT DISTINCT ON (media.client_id) media.client_id, media.id, media.received_bytes, media.status = 'ready'
  FROM public.content_media media
  WHERE media.archive_state IS NULL AND media.status IN ('uploading', 'ready') AND media.received_bytes > 0
  ORDER BY media.client_id, media.created_at DESC, media.id DESC
$function$;
REVOKE ALL ON FUNCTION public.pixcom_content_active_storage_samples() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pixcom_content_active_storage_samples() TO pixcom_sephora_runtime;

-- Resolve the function owner on the current cluster, including after restore.
CREATE POLICY active_health_owner ON public.content_media FOR SELECT TO PUBLIC
  USING (
    archive_state IS NULL AND status IN ('uploading', 'ready') AND received_bytes > 0
    AND current_user = (
      SELECT pg_catalog.pg_get_userbyid(proowner)
      FROM pg_catalog.pg_proc
      WHERE oid = 'public.pixcom_content_active_storage_samples()'::pg_catalog.regprocedure
    )
  );
