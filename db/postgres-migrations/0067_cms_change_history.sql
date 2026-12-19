CREATE TABLE public.cms_change_history (
  id text PRIMARY KEY,
  client_id text NOT NULL REFERENCES public.clients(id) ON DELETE RESTRICT,
  update_id text NOT NULL,
  changed_at timestamptz NOT NULL,
  changed_by text NOT NULL,
  changes jsonb NOT NULL,
  CONSTRAINT cms_change_history_update_owner_fk FOREIGN KEY (client_id, update_id)
    REFERENCES public.cms_updates(client_id, id) ON DELETE NO ACTION,
  CONSTRAINT cms_change_history_changes_check CHECK (
    jsonb_typeof(changes) = 'array' AND jsonb_array_length(changes) > 0
  )
);

CREATE INDEX cms_change_history_update_idx
  ON public.cms_change_history (client_id, update_id, changed_at DESC, id DESC);

ALTER TABLE public.cms_change_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cms_change_history FORCE ROW LEVEL SECURITY;
CREATE POLICY client_workspace ON public.cms_change_history FOR SELECT
  USING (client_id = public.pixcom_workspace());
REVOKE ALL ON TABLE public.cms_change_history FROM PUBLIC;

-- The migration owner has BYPASSRLS. The trigger inserts history as that
-- owner in the same transaction as the update. Runtime roles may only read
-- their own client's history and cannot insert, edit or remove history rows.
CREATE FUNCTION public.pixcom_record_cms_change_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
  field_name text;
  previous_value text;
  revised_value text;
  detail_changes jsonb := '[]'::jsonb;
BEGIN
  -- All top-level campaign details, including request-provided details.
  -- Missing legacy optional keys and empty strings have the same meaning.
  FOREACH field_name IN ARRAY ARRAY[
    'contentName', 'campaignName', 'category', 'receivedAt',
    'missingReceivedAt', 'scheduledAt', 'playbackStart', 'playbackEnd',
    'approvedBy', 'resizedBy', 'remarks', 'internalNotes', 'videoUrl',
    'requestNotes', 'contentAssetId'
  ] LOOP
    previous_value := COALESCE(OLD.payload->>field_name, '');
    revised_value := COALESCE(NEW.payload->>field_name, '');
    IF previous_value IS DISTINCT FROM revised_value THEN
      detail_changes := detail_changes || jsonb_build_array(jsonb_build_object(
        'field', field_name, 'previous', previous_value, 'revised', revised_value
      ));
    END IF;
  END LOOP;

  IF OLD.image IS DISTINCT FROM NEW.image THEN
    detail_changes := detail_changes || jsonb_build_array(jsonb_build_object(
      'field', 'image',
      'previous', CASE WHEN OLD.image IS NULL THEN 'No image'
        WHEN NEW.image IS NULL THEN 'Image attached' ELSE 'Previous image' END,
      'revised', CASE WHEN NEW.image IS NULL THEN 'Image removed'
        WHEN OLD.image IS NULL THEN 'Image added' ELSE 'Image replaced' END
    ));
  END IF;

  IF detail_changes <> '[]'::jsonb THEN
    INSERT INTO public.cms_change_history (id, client_id, update_id, changed_at, changed_by, changes)
    VALUES (gen_random_uuid()::text, NEW.client_id, NEW.id,
      CASE WHEN NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN NEW.updated_at
        ELSE clock_timestamp() END,
      NEW.updated_by, detail_changes);
  END IF;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_record_cms_change_history() FROM PUBLIC;

CREATE TRIGGER cms_updates_record_change_history
  AFTER UPDATE OF payload, image ON public.cms_updates FOR EACH ROW
  WHEN (OLD.payload IS DISTINCT FROM NEW.payload OR OLD.image IS DISTINCT FROM NEW.image)
  EXECUTE FUNCTION public.pixcom_record_cms_change_history();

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
  EXECUTE format('GRANT SELECT ON public.cms_change_history TO %I', runtime_role);
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_grant_content_runtime(text) FROM PUBLIC;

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
