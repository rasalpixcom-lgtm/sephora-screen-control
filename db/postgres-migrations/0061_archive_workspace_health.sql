-- Check the namespace for every workspace with a published archive copy.
CREATE INDEX content_media_archive_workspace_idx ON public.content_media (client_id)
  WHERE archive_state IS NOT NULL;

CREATE FUNCTION public.pixcom_content_archive_workspaces()
RETURNS TABLE (client_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
  SELECT client.id FROM public.clients client
  WHERE EXISTS (
    SELECT 1 FROM public.content_media media
    WHERE media.client_id = client.id AND media.archive_state IS NOT NULL
  )
$function$;
REVOKE ALL ON FUNCTION public.pixcom_content_archive_workspaces() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pixcom_content_archive_workspaces() TO pixcom_sephora_runtime;

-- Resolve the owner on the current cluster, including after restore.
CREATE POLICY archive_workspace_health_owner ON public.content_media FOR SELECT TO PUBLIC
  USING (
    archive_state IS NOT NULL AND current_user = (
      SELECT pg_catalog.pg_get_userbyid(proowner)
      FROM pg_catalog.pg_proc
      WHERE oid = 'public.pixcom_content_archive_workspaces()'::pg_catalog.regprocedure
    )
  );
