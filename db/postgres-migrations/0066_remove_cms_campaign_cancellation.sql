-- Retire campaign cancellation while preserving records and finalized reports
-- already created by a preview or earlier build. Older runtimes must not
-- introduce new cancellation metadata or rewrite stopped campaign history.
CREATE OR REPLACE FUNCTION public.pixcom_guard_cms_request_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
  update_id text;
  update_payload jsonb;
  has_request_links boolean;
  has_different_dates boolean;
BEGIN
  IF public.pixcom_workspace() IS DISTINCT FROM NEW.client_id THEN RETURN NEW; END IF;

  IF TG_TABLE_NAME = 'cms_updates' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.payload ? 'cancellation' THEN
        RAISE EXCEPTION 'Campaign cancellation is no longer available.' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.payload->>'withdrawn' = 'true' OR jsonb_typeof(OLD.payload->'cancellation') = 'object' THEN
      RAISE EXCEPTION 'A withdrawn CMS update is read-only.' USING ERRCODE = '23514';
    END IF;
    IF NEW.payload ? 'cancellation' THEN
      RAISE EXCEPTION 'Campaign cancellation is no longer available.' USING ERRCODE = '23514';
    END IF;
    IF (OLD.payload->>'contentAssetId' IS NOT NULL
        AND NEW.payload->'contentAssetId' IS DISTINCT FROM OLD.payload->'contentAssetId')
        OR (OLD.payload ? 'requestNotes' AND NOT (NEW.payload ? 'requestNotes')) THEN
      RAISE EXCEPTION 'CMS updates must retain their request attachment and notes.' USING ERRCODE = '23514';
    END IF;
    IF NEW.payload->>'playbackStart' IS NOT DISTINCT FROM OLD.payload->>'playbackStart'
        AND NEW.payload->>'playbackEnd' IS NOT DISTINCT FROM OLD.payload->>'playbackEnd' THEN
      RETURN NEW;
    END IF;
    update_id := NEW.id;
    update_payload := NEW.payload;
  ELSE
    update_id := NEW.update_id;
    SELECT cms.payload INTO update_payload
    FROM public.cms_updates cms WHERE (cms.client_id, cms.id) = (NEW.client_id, update_id);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The CMS update for this report is unavailable.' USING ERRCODE = '23503';
    END IF;
    IF update_payload->>'withdrawn' = 'true' OR jsonb_typeof(update_payload->'cancellation') = 'object' THEN
      RAISE EXCEPTION 'A withdrawn CMS update cannot be finalized.' USING ERRCODE = '23514';
    END IF;
  END IF;

  SELECT count(*) > 0, COALESCE(bool_or(
    request.payload->>'playbackStart' IS DISTINCT FROM update_payload->>'playbackStart'
    OR request.payload->>'playbackEnd' IS DISTINCT FROM update_payload->>'playbackEnd'
  ), false)
  INTO has_request_links, has_different_dates
  FROM public.content_request_cms_targets target
  JOIN public.content_requests request ON (request.client_id, request.id) = (target.client_id, target.request_id)
  WHERE (target.client_id, target.cms_id) = (NEW.client_id, update_id);

  IF has_different_dates THEN
    RAISE EXCEPTION 'Keep the playback dates from linked client requests.' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'cms_reports'
      AND (has_request_links OR update_payload->>'contentAssetId' IS NOT NULL)
      AND current_setting('pixcom.cms_request_report', true) IS DISTINCT FROM 'validated' THEN
    RAISE EXCEPTION 'Finalize reports for client requests in the current application.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER cms_updates_request_history_insert_guard
  BEFORE INSERT ON public.cms_updates FOR EACH ROW
  EXECUTE FUNCTION public.pixcom_guard_cms_request_history();
