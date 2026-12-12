CREATE TABLE public.content_requests (
  client_id text NOT NULL DEFAULT public.pixcom_workspace() REFERENCES public.clients(id) ON DELETE RESTRICT,
  id text NOT NULL,
  version text NOT NULL,
  created_by text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'submitted', 'in_review', 'changes_requested')),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  review_note text NOT NULL DEFAULT '',
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, id)
);
CREATE INDEX content_requests_by_client ON public.content_requests(client_id, updated_at DESC);

CREATE TABLE public.content_request_cms_targets (
  client_id text NOT NULL DEFAULT public.pixcom_workspace(),
  request_id text NOT NULL,
  screen_id text NOT NULL,
  cms_id text NOT NULL,
  PRIMARY KEY (client_id, request_id, screen_id),
  FOREIGN KEY (client_id, request_id) REFERENCES public.content_requests(client_id, id) ON DELETE CASCADE,
  FOREIGN KEY (client_id, cms_id) REFERENCES public.cms_updates(client_id, id) ON DELETE CASCADE
);
CREATE INDEX content_request_cms_by_update ON public.content_request_cms_targets(client_id, cms_id);

ALTER TABLE public.content_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY client_workspace ON public.content_requests
  USING (client_id = public.pixcom_workspace()) WITH CHECK (client_id = public.pixcom_workspace());
ALTER TABLE public.content_request_cms_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_request_cms_targets FORCE ROW LEVEL SECURITY;
CREATE POLICY client_workspace ON public.content_request_cms_targets
  USING (client_id = public.pixcom_workspace()) WITH CHECK (client_id = public.pixcom_workspace());

CREATE FUNCTION public.pixcom_grant_content_runtime(workspace_id text) RETURNS void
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
  EXECUTE format('GRANT SELECT,INSERT ON public.content_request_cms_targets TO %I', runtime_role);
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_grant_content_runtime(text) FROM PUBLIC;

DO $block$
DECLARE provision_owner text; workspace_id text;
BEGIN
  FOR provision_owner IN
    SELECT DISTINCT pg_get_userbyid(proowner) FROM pg_proc WHERE oid IN (
      'public.pixcom_provision_client(text)'::regprocedure,
      'public.pixcom_manage_client(text,text,text,text,jsonb,text)'::regprocedure
    )
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.pixcom_grant_content_runtime(text) TO %I', provision_owner);
  END LOOP;
  FOR workspace_id IN
    SELECT c.id FROM public.clients c JOIN pg_roles r
      ON r.rolname = CASE WHEN c.id = 'sephora' THEN 'pixcom_sephora_runtime' ELSE 'pixcom_client_' || md5(c.id) END
  LOOP
    PERFORM public.pixcom_grant_content_runtime(workspace_id);
  END LOOP;
END $block$;

-- Keep provisioning existing application grants and add the content workflow tables.
CREATE OR REPLACE FUNCTION public.pixcom_provision_client(workspace_id text) RETURNS void LANGUAGE plpgsql AS $function$
DECLARE runtime_role text; table_name text;
BEGIN
  IF workspace_id !~ '^[a-z0-9]+(-[a-z0-9]+)*$' OR length(workspace_id)>64 OR
    NOT EXISTS(SELECT 1 FROM public.clients WHERE id=workspace_id AND archived_at IS NULL) THEN
    RAISE EXCEPTION 'Invalid active client';
  END IF;
  runtime_role := CASE WHEN workspace_id='sephora' THEN 'pixcom_sephora_runtime' ELSE 'pixcom_client_' || md5(workspace_id) END;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=runtime_role) THEN
    EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS',runtime_role);
  END IF;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=runtime_role AND
    (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolcanlogin OR rolreplication OR rolinherit)) THEN
    RAISE EXCEPTION 'Unsafe client runtime role';
  END IF;
  EXECUTE format('GRANT %I TO %I',runtime_role,current_user);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I',runtime_role);
  EXECUTE format('GRANT SELECT ON public.clients,public.server_migrations TO %I',runtime_role);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.auth_user,public.auth_account,public.auth_session,public.auth_verification,public.auth_bootstrap,public.auth_rate_limit,public.client_memberships TO %I',runtime_role);
  PERFORM public.pixcom_grant_geography_runtime(workspace_id);
  PERFORM public.pixcom_grant_content_runtime(workspace_id);
  FOREACH table_name IN ARRAY ARRAY['entities','group_members','display_state','activity_log','monitor_access','preview_screen_state','preview_incident','email_alert_settings','email_alert_delivery','email_alert_queue','whatsapp_alert_settings','whatsapp_alert_delivery','whatsapp_alert_queue','screen_hardware_sections','screen_notes','location_photos','screen_remote_access','cms_updates','cms_reports','location_details','screen_ppm_inspections','screen_reference_photos'] LOOP
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.%I TO %I',table_name,runtime_role);
  END LOOP;
  -- Legacy SQLite import expects a fresh Sephora display table to be empty.
  IF workspace_id<>'sephora' THEN
    INSERT INTO public.display_state(client_id,id,selection,updated_at) VALUES(workspace_id,'main','{}',now()::text) ON CONFLICT(client_id,id) DO NOTHING;
  END IF;
  INSERT INTO public.email_alert_settings(client_id,id) VALUES(workspace_id,'main') ON CONFLICT(client_id,id) DO NOTHING;
  INSERT INTO public.whatsapp_alert_settings(client_id,id) VALUES(workspace_id,'main') ON CONFLICT(client_id,id) DO NOTHING;
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_provision_client(text) FROM PUBLIC;
