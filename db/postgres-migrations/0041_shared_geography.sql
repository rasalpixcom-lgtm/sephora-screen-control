-- Store neutral catalog labels separately from the existing client inventory.
CREATE TABLE public.shared_geography_places (
  id text PRIMARY KEY,
  type text NOT NULL CHECK (type IN ('country', 'region', 'store')),
  name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 80 AND name !~ '[[:cntrl:]]'),
  normalized_name text GENERATED ALWAYS AS (lower(btrim(regexp_replace(name, '[[:space:]]+', ' ', 'g')))) STORED NOT NULL,
  parent_id text,
  parent_type text GENERATED ALWAYS AS (CASE type WHEN 'region' THEN 'country' WHEN 'store' THEN 'region' END) STORED,
  archived_at timestamptz,
  CONSTRAINT shared_geography_places_normalized_name_check CHECK (normalized_name <> ''),
  CONSTRAINT shared_geography_places_parent_required CHECK ((type = 'country') = (parent_id IS NULL)),
  CONSTRAINT shared_geography_places_id_type_key UNIQUE (id, type),
  CONSTRAINT shared_geography_places_parent_fk FOREIGN KEY (parent_id, parent_type)
    REFERENCES public.shared_geography_places (id, type),
  CONSTRAINT shared_geography_places_name_key UNIQUE NULLS NOT DISTINCT (type, parent_id, normalized_name)
);
CREATE INDEX shared_geography_places_parent_idx ON public.shared_geography_places (parent_id);
ALTER TABLE public.shared_geography_places ENABLE ROW LEVEL SECURITY;
CREATE POLICY active_geography ON public.shared_geography_places FOR SELECT
  USING (archived_at IS NULL AND pixcom_workspace() IS NOT NULL);

CREATE TABLE public.client_geography_links (
  client_id text NOT NULL DEFAULT pixcom_workspace(),
  entity_id text NOT NULL,
  place_id text NOT NULL REFERENCES public.shared_geography_places (id),
  parent_entity_id text,
  PRIMARY KEY (client_id, entity_id),
  CONSTRAINT client_geography_links_entity_fk FOREIGN KEY (client_id, entity_id)
    REFERENCES public.entities (client_id, id) ON DELETE CASCADE,
  CONSTRAINT client_geography_links_parent_fk FOREIGN KEY (client_id, parent_entity_id)
    REFERENCES public.client_geography_links (client_id, entity_id) ON DELETE CASCADE
);
CREATE INDEX client_geography_links_place_idx ON public.client_geography_links (client_id, place_id);
CREATE INDEX client_geography_links_parent_idx ON public.client_geography_links (client_id, parent_entity_id);
ALTER TABLE public.client_geography_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_geography_links FORCE ROW LEVEL SECURITY;
CREATE POLICY client_workspace ON public.client_geography_links
  USING (client_id = pixcom_workspace()) WITH CHECK (client_id = pixcom_workspace());

CREATE FUNCTION public.pixcom_validate_geography_link() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
  entity_type text;
  entity_parent_id text;
  place_type text;
  place_parent_id text;
  linked_parent_place_id text;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(724041);
  SELECT e.type, e.parent_id INTO entity_type, entity_parent_id
    FROM public.entities e WHERE e.client_id = NEW.client_id AND e.id = NEW.entity_id;
  SELECT p.type, p.parent_id INTO place_type, place_parent_id
    FROM public.shared_geography_places p WHERE p.id = NEW.place_id AND p.archived_at IS NULL;
  IF entity_type IS NULL OR place_type IS NULL OR entity_type <> place_type THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The shared place does not match this client item.';
  END IF;
  IF entity_parent_id IS NOT NULL THEN
    SELECT l.place_id INTO linked_parent_place_id FROM public.client_geography_links l
      WHERE l.client_id = NEW.client_id AND l.entity_id = entity_parent_id;
  END IF;
  IF (entity_parent_id IS NULL) <> (place_parent_id IS NULL)
    OR linked_parent_place_id IS DISTINCT FROM place_parent_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The shared place does not match this client hierarchy.';
  END IF;
  NEW.parent_entity_id := entity_parent_id;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_validate_geography_link() FROM PUBLIC;
CREATE TRIGGER validate_geography_link BEFORE INSERT ON public.client_geography_links
  FOR EACH ROW EXECUTE FUNCTION public.pixcom_validate_geography_link();

-- A legacy move keeps the inventory hierarchy and removes the now-obsolete
-- catalog link. Its dependent links cascade without changing inventory rows.
CREATE FUNCTION public.pixcom_unlink_moved_geography() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $function$
BEGIN
  DELETE FROM public.client_geography_links WHERE client_id = OLD.client_id AND entity_id = OLD.id;
  RETURN NULL;
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_unlink_moved_geography() FROM PUBLIC;
CREATE TRIGGER unlink_moved_geography AFTER UPDATE OF type, parent_id ON public.entities
  FOR EACH ROW WHEN (
    OLD.type IN ('country', 'region', 'store')
    AND (OLD.type IS DISTINCT FROM NEW.type OR OLD.parent_id IS DISTINCT FROM NEW.parent_id)
  ) EXECUTE FUNCTION public.pixcom_unlink_moved_geography();

-- Client management may run under the owner of an earlier migration. Keep the
-- ability to grant the new table privileges with the owner of this migration.
CREATE FUNCTION public.pixcom_grant_geography_runtime(workspace_id text) RETURNS void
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
  EXECUTE format('GRANT SELECT ON public.shared_geography_places TO %I', runtime_role);
  EXECUTE format('GRANT SELECT,INSERT,DELETE ON public.client_geography_links TO %I', runtime_role);
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_grant_geography_runtime(text) FROM PUBLIC;

-- Preserve the existing provisioning steps and grant only the catalog access
-- needed by each new scoped runtime role.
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

DO $block$
DECLARE provision_owner text; workspace_id text;
BEGIN
  FOR provision_owner IN
    SELECT DISTINCT pg_get_userbyid(proowner) FROM pg_proc WHERE oid IN (
      'public.pixcom_provision_client(text)'::regprocedure,
      'public.pixcom_manage_client(text,text,text,text,jsonb,text)'::regprocedure
    )
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.pixcom_grant_geography_runtime(text) TO %I', provision_owner);
  END LOOP;
  FOR workspace_id IN
    SELECT c.id FROM public.clients c JOIN pg_roles r
      ON r.rolname = CASE WHEN c.id = 'sephora' THEN 'pixcom_sephora_runtime' ELSE 'pixcom_client_' || md5(c.id) END
  LOOP
    PERFORM public.pixcom_grant_geography_runtime(workspace_id);
  END LOOP;
END $block$;

CREATE FUNCTION public.pixcom_assert_geography_admin(actor_id text, admin_session_id text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.auth_session s JOIN public.auth_user u ON u.id = s.user_id
    WHERE s.id = admin_session_id AND u.id = actor_id AND s.expires_at > clock_timestamp()
      AND u.role = 'admin' AND NOT u.disabled AND u.controller_client_ids IS NULL
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'All clients Admin access required.';
  END IF;
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_assert_geography_admin(text, text) FROM PUBLIC;

CREATE FUNCTION public.pixcom_list_shared_geography(actor_id text, admin_session_id text)
RETURNS SETOF public.shared_geography_places
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
BEGIN
  PERFORM public.pixcom_assert_geography_admin(actor_id, admin_session_id);
  RETURN QUERY SELECT * FROM public.shared_geography_places;
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_list_shared_geography(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pixcom_list_shared_geography(text, text) TO pixcom_sephora_runtime;

CREATE FUNCTION public.pixcom_manage_shared_geography(
  actor_id text, admin_session_id text, operation text, place_id text, place_type text, place_name text, place_parent_id text
) RETURNS public.shared_geography_places
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
  saved public.shared_geography_places;
BEGIN
  PERFORM pg_advisory_xact_lock(724016);
  PERFORM public.pixcom_assert_geography_admin(actor_id, admin_session_id);
  PERFORM pg_advisory_xact_lock(724041);

  CASE operation
    WHEN 'create' THEN
      IF place_parent_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.shared_geography_places p WHERE p.id = place_parent_id AND p.archived_at IS NULL
      ) THEN
        RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Choose an active parent place.';
      END IF;
      INSERT INTO public.shared_geography_places (id, type, name, parent_id)
        VALUES (gen_random_uuid()::text, place_type, place_name, place_parent_id) RETURNING * INTO saved;
    WHEN 'rename' THEN
      UPDATE public.shared_geography_places SET name = place_name WHERE id = place_id AND archived_at IS NULL
        RETURNING * INTO saved;
    WHEN 'archive' THEN
      IF EXISTS (
        SELECT 1 FROM public.shared_geography_places p WHERE p.parent_id = place_id AND p.archived_at IS NULL
      ) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Archive the active child places first.';
      END IF;
      UPDATE public.shared_geography_places SET archived_at = COALESCE(archived_at, now()) WHERE id = place_id
        RETURNING * INTO saved;
    ELSE
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Unknown shared place action.';
  END CASE;
  IF saved.id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'The shared place is unavailable.';
  END IF;
  RETURN saved;
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_manage_shared_geography(text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pixcom_manage_shared_geography(text, text, text, text, text, text, text) TO pixcom_sephora_runtime;
