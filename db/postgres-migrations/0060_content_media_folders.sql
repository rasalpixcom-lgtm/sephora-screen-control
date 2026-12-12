CREATE TABLE public.content_media_folders (
  client_id text NOT NULL DEFAULT public.pixcom_workspace() REFERENCES public.clients(id) ON DELETE RESTRICT,
  id text NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  PRIMARY KEY (client_id, id)
);
CREATE UNIQUE INDEX content_media_folder_name_idx ON public.content_media_folders(client_id, lower(name));

CREATE TABLE public.content_media_folder_entries (
  client_id text NOT NULL DEFAULT public.pixcom_workspace(),
  folder_id text NOT NULL,
  media_id text NOT NULL,
  PRIMARY KEY (client_id, folder_id, media_id),
  FOREIGN KEY (client_id, folder_id) REFERENCES public.content_media_folders(client_id, id) ON DELETE CASCADE,
  FOREIGN KEY (client_id, media_id) REFERENCES public.content_media(client_id, id) ON DELETE CASCADE
);
CREATE INDEX content_media_folder_entry_media_idx ON public.content_media_folder_entries(client_id, media_id);

ALTER TABLE public.content_media_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_media_folders FORCE ROW LEVEL SECURITY;
CREATE POLICY client_workspace ON public.content_media_folders
  USING (client_id = public.pixcom_workspace()) WITH CHECK (client_id = public.pixcom_workspace());
ALTER TABLE public.content_media_folder_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_media_folder_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY client_workspace ON public.content_media_folder_entries
  USING (client_id = public.pixcom_workspace()) WITH CHECK (client_id = public.pixcom_workspace());

CREATE OR REPLACE FUNCTION public.pixcom_grant_content_runtime(workspace_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE runtime_role text;
BEGIN
  SELECT CASE WHEN c.id = 'sephora' THEN 'pixcom_sephora_runtime' ELSE 'pixcom_client_' || md5(c.id) END
    INTO runtime_role FROM public.clients c WHERE c.id = workspace_id;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = runtime_role AND NOT (
      rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolcanlogin OR rolreplication OR rolinherit
    )
  ) THEN
    RAISE EXCEPTION 'Invalid client runtime role';
  END IF;
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.content_media TO %I', runtime_role);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON public.content_requests TO %I', runtime_role);
  EXECUTE format('GRANT SELECT,INSERT,DELETE ON public.content_request_cms_targets TO %I', runtime_role);
  EXECUTE format('GRANT SELECT,INSERT ON public.content_media_folders, public.content_media_folder_entries TO %I', runtime_role);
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
