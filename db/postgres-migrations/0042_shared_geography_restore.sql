CREATE FUNCTION public.pixcom_restore_shared_geography(actor_id text, admin_session_id text, place_id text)
RETURNS public.shared_geography_places
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
  saved public.shared_geography_places;
BEGIN
  PERFORM pg_advisory_xact_lock(724016);
  PERFORM public.pixcom_assert_geography_admin(actor_id, admin_session_id);
  PERFORM pg_advisory_xact_lock(724041);

  SELECT p.* INTO saved FROM public.shared_geography_places p WHERE p.id = place_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'The shared place is unavailable.';
  END IF;
  IF saved.parent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.shared_geography_places p WHERE p.id = saved.parent_id AND p.archived_at IS NULL
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Restore the parent place first.';
  END IF;

  IF saved.archived_at IS NOT NULL THEN
    UPDATE public.shared_geography_places SET archived_at = NULL WHERE id = place_id
      RETURNING * INTO saved;
  END IF;
  RETURN saved;
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_restore_shared_geography(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pixcom_restore_shared_geography(text, text, text) TO pixcom_sephora_runtime;
