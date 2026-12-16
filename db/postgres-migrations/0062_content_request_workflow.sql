ALTER TABLE public.content_requests
  ADD COLUMN shared_report_ids text[] NOT NULL DEFAULT '{}';

CREATE OR REPLACE FUNCTION public.pixcom_grant_content_runtime(workspace_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE runtime_role text;
BEGIN
  SELECT CASE WHEN c.id = 'sephora' THEN 'pixcom_sephora_runtime' ELSE 'pixcom_client_' || md5(c.id) END
    INTO runtime_role FROM public.clients c WHERE c.id = workspace_id;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = runtime_role AND NOT (
      rolsuper OR rolbypassrls OR rolcreaterole OR rolcanlogin OR rolreplication OR rolinherit
    )
  ) THEN
    RAISE EXCEPTION 'Invalid client runtime role';
  END IF;
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.content_media TO %I', runtime_role);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON public.content_requests TO %I', runtime_role);
  EXECUTE format('GRANT SELECT,INSERT,DELETE ON public.content_request_cms_targets TO %I', runtime_role);
  EXECUTE format('GRANT SELECT,INSERT ON public.content_media_folders, public.content_media_folder_entries TO %I', runtime_role);
  EXECUTE format('GRANT UPDATE (name) ON public.content_media_folders TO %I', runtime_role);
END $function$;

DO $block$
DECLARE workspace_id text;
BEGIN
  FOR workspace_id IN
    SELECT c.id FROM public.clients c JOIN pg_roles r
      ON r.rolname = CASE WHEN c.id = 'sephora' THEN 'pixcom_sephora_runtime' ELSE 'pixcom_client_' || md5(c.id) END
  LOOP
    PERFORM public.pixcom_grant_content_runtime(workspace_id);
  END LOOP;
END $block$;
