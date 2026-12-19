-- A screen without an override inherits the original campaign end. An explicit
-- empty override keeps playback open-ended and cannot be treated as a past date.
CREATE FUNCTION public.pixcom_cms_latest_playback_end(update_payload jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $function$
  WITH screen_ends AS (
    SELECT CASE WHEN jsonb_typeof(screen->'playbackEndOverride') = 'string'
      THEN screen->>'playbackEndOverride' ELSE COALESCE(update_payload->>'playbackEnd', '') END AS end_date
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(update_payload->'screens') = 'array'
      THEN update_payload->'screens' ELSE '[]'::jsonb END) AS screen
  ), effective_ends AS (
    SELECT end_date FROM screen_ends
    UNION ALL
    SELECT COALESCE(update_payload->>'playbackEnd', '') WHERE NOT EXISTS (SELECT 1 FROM screen_ends)
  )
  SELECT CASE WHEN bool_or(end_date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR NOT pg_input_is_valid(end_date, 'date')) THEN ''
    ELSE COALESCE(max(end_date COLLATE "C"), '') END FROM effective_ends;
$function$;

CREATE FUNCTION public.pixcom_cms_current_playback(update_payload jsonb) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $function$
  SELECT end_date = '' OR end_date >= to_char(now() AT TIME ZONE 'Asia/Dubai', 'YYYY-MM-DD')
  FROM (SELECT public.pixcom_cms_latest_playback_end(update_payload) AS end_date) latest;
$function$;

-- Older builds can still archive media. They must not advance the archive
-- state of videos used by a CMS update with current or unknown screen dates.
CREATE FUNCTION public.pixcom_guard_active_cms_video_archive() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $function$
BEGIN
  IF public.pixcom_workspace() IS DISTINCT FROM NEW.client_id THEN RETURN NEW; END IF;
  IF NEW.archive_state IN ('copied', 'archived') AND NEW.archive_state IS DISTINCT FROM OLD.archive_state
      AND EXISTS (SELECT 1 FROM public.cms_updates cms
        WHERE cms.client_id = NEW.client_id AND cms.payload->>'contentAssetId' = NEW.id
          AND cms.payload->>'withdrawn' IS DISTINCT FROM 'true'
          AND jsonb_typeof(cms.payload->'cancellation') IS DISTINCT FROM 'object'
          AND public.pixcom_cms_current_playback(cms.payload)) THEN
    RAISE EXCEPTION 'Videos used by current CMS screen playback cannot be archived.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.pixcom_guard_active_cms_video_archive() FROM PUBLIC;
CREATE TRIGGER content_media_cms_playback_archive_guard BEFORE UPDATE OF archive_state ON public.content_media
  FOR EACH ROW EXECUTE FUNCTION public.pixcom_guard_active_cms_video_archive();

-- Compare override pairs independently of screen ordering or other CMS edits.
-- A linked request can keep or release untouched screens without changing these pairs.
CREATE FUNCTION public.pixcom_cms_screen_playback_overrides(update_payload jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_array(screen->>'screenId', screen->'playbackEndOverride')
    ORDER BY screen->>'screenId', screen->'playbackEndOverride'), '[]'::jsonb)
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(update_payload->'screens') = 'array'
    THEN update_payload->'screens' ELSE '[]'::jsonb END) AS screen
  WHERE screen ? 'playbackEndOverride';
$function$;

CREATE FUNCTION public.pixcom_guard_cms_screen_playback_end() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
  prior_overrides jsonb := '[]'::jsonb;
  report_overrides jsonb;
BEGIN
  IF public.pixcom_workspace() IS DISTINCT FROM NEW.client_id THEN RETURN NEW; END IF;
  IF current_setting('pixcom.cms_screen_playback_end', true) = 'validated' THEN RETURN NEW; END IF;

  IF TG_TABLE_NAME = 'cms_updates' THEN
    IF TG_OP = 'UPDATE' THEN prior_overrides := public.pixcom_cms_screen_playback_overrides(OLD.payload); END IF;
    IF public.pixcom_cms_screen_playback_overrides(NEW.payload) IS DISTINCT FROM prior_overrides THEN
      RAISE EXCEPTION 'Edit individual screen playback dates in the current application.' USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT public.pixcom_cms_screen_playback_overrides(cms.payload) INTO report_overrides
    FROM public.cms_updates cms WHERE (cms.client_id, cms.id) = (NEW.client_id, NEW.update_id);
    IF COALESCE(report_overrides, '[]'::jsonb) <> '[]'::jsonb THEN
      RAISE EXCEPTION 'Finalize reports with individual screen playback dates in the current application.' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.pixcom_guard_cms_screen_playback_end() FROM PUBLIC;
CREATE TRIGGER cms_updates_screen_playback_end_guard BEFORE INSERT OR UPDATE OF payload ON public.cms_updates
  FOR EACH ROW EXECUTE FUNCTION public.pixcom_guard_cms_screen_playback_end();
CREATE TRIGGER cms_reports_screen_playback_end_guard BEFORE INSERT ON public.cms_reports
  FOR EACH ROW EXECUTE FUNCTION public.pixcom_guard_cms_screen_playback_end();
