-- Report only. Preserve the inventory and its existing catalogue links.
CREATE FUNCTION public.pixcom_shared_geography_usage(actor_id text, admin_session_id text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
BEGIN
  PERFORM public.pixcom_assert_geography_admin(actor_id, admin_session_id);
  RETURN (
    WITH screen_counts AS (
      SELECT client_id, parent_id, count(*) AS screens
      FROM public.entities WHERE type = 'screen' GROUP BY client_id, parent_id
    ),
    location_paths AS (
      SELECT l.client_id, l.id AS location_id, l.name AS location_name,
        r.id AS region_id, r.name AS region_name, c.id AS country_id, c.name AS country_name,
        link.place_id, COALESCE(s.screens, 0) AS screens
      FROM public.entities l
      LEFT JOIN public.entities r ON r.client_id = l.client_id AND r.id = l.parent_id AND r.type = 'region'
      LEFT JOIN public.entities c ON c.client_id = r.client_id AND c.id = r.parent_id AND c.type = 'country'
      LEFT JOIN public.client_geography_links link ON link.client_id = l.client_id AND link.entity_id = l.id
      LEFT JOIN screen_counts s ON s.client_id = l.client_id AND s.parent_id = l.id
      WHERE l.type = 'store'
    ),
    local_totals AS (
      SELECT client_id, entity_id, sum(screens) AS screens FROM (
        SELECT client_id, location_id AS entity_id, screens FROM location_paths
        UNION ALL SELECT client_id, region_id, screens FROM location_paths
        UNION ALL SELECT client_id, country_id, screens FROM location_paths
      ) totals WHERE entity_id IS NOT NULL GROUP BY client_id, entity_id
    ),
    usage AS (
      SELECT link.place_id AS "placeId", client.id AS "clientId", client.name AS "clientName",
        client.archived_at IS NOT NULL AS "clientArchived", COALESCE(sum(t.screens), 0) AS screens
      FROM public.client_geography_links link
      JOIN public.clients client ON client.id = link.client_id
      LEFT JOIN local_totals t ON t.client_id = link.client_id AND t.entity_id = link.entity_id
      GROUP BY link.place_id, client.id, client.name, client.archived_at
    ),
    unlinked AS (
      SELECT client_id, location_id, location_name, region_name, country_name, screens
      FROM location_paths WHERE place_id IS NULL
      UNION ALL
      SELECT s.client_id, NULL, NULL, NULL, NULL, sum(s.screens)
      FROM screen_counts s
      WHERE NOT EXISTS (
        SELECT 1 FROM location_paths l WHERE l.client_id = s.client_id AND l.location_id = s.parent_id
      )
      GROUP BY s.client_id
    ),
    unlinked_rows AS (
      SELECT client.id AS "clientId", client.name AS "clientName", client.archived_at IS NOT NULL AS "clientArchived",
        u.location_id AS "locationId", u.location_name AS "locationName",
        u.region_name AS "regionName", u.country_name AS "countryName", u.screens
      FROM unlinked u JOIN public.clients client ON client.id = u.client_id
    )
    SELECT jsonb_build_object(
      'places', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id', id, 'type', type, 'name', name,
          'parentId', parent_id, 'archived', archived_at IS NOT NULL) ORDER BY lower(name), name, id)
        FROM public.shared_geography_places
      ), '[]'::jsonb),
      'usage', COALESCE((SELECT jsonb_agg(to_jsonb(u) ORDER BY u."clientName", u."clientId") FROM usage u), '[]'::jsonb),
      'unlinked', COALESCE((SELECT jsonb_agg(to_jsonb(u) ORDER BY u."clientName", u."countryName",
        u."regionName", u."locationName", u."clientId", u."locationId") FROM unlinked_rows u), '[]'::jsonb),
      'linkedScreens', COALESCE((SELECT sum(screens) FROM location_paths WHERE place_id IS NOT NULL), 0)
    )
  );
END $function$;
REVOKE ALL ON FUNCTION public.pixcom_shared_geography_usage(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pixcom_shared_geography_usage(text,text) TO pixcom_sephora_runtime;
