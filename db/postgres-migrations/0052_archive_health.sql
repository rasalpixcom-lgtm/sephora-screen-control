-- Readiness needs one answer across active and archived workspaces. Keep the
-- ordinary runtime roles subject to their existing client row policies.
CREATE INDEX content_media_archive_state_idx ON public.content_media (archive_state)
  WHERE archive_state IS NOT NULL;

-- The function runs as its migration owner, including when that owner cannot
-- bypass the table's forced row-level security.
CREATE POLICY archive_health_owner ON public.content_media FOR SELECT TO CURRENT_USER
  USING (archive_state IS NOT NULL);

CREATE FUNCTION public.pixcom_content_archive_required() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
  SELECT EXISTS (SELECT 1 FROM public.content_media WHERE archive_state IS NOT NULL)
$function$;
REVOKE ALL ON FUNCTION public.pixcom_content_archive_required() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pixcom_content_archive_required() TO pixcom_sephora_runtime;
