-- A copied row can still depend on the active file until archive publication.
CREATE FUNCTION public.pixcom_content_copied_storage_checks()
RETURNS TABLE (client_id text, media_id text, received_bytes bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
  SELECT media.client_id, media.id, media.received_bytes
  FROM public.content_media media WHERE media.archive_state = 'copied'
$function$;
REVOKE ALL ON FUNCTION public.pixcom_content_copied_storage_checks() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pixcom_content_copied_storage_checks() TO pixcom_sephora_runtime;

CREATE POLICY copied_health_owner ON public.content_media FOR SELECT TO PUBLIC
  USING (
    archive_state = 'copied' AND current_user = (
      SELECT pg_catalog.pg_get_userbyid(proowner)
      FROM pg_catalog.pg_proc
      WHERE oid = 'public.pixcom_content_copied_storage_checks()'::pg_catalog.regprocedure
    )
  );
