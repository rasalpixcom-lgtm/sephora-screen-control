import { contentScreenSize } from "./content-requests";
import type { ServerDatabase } from "./database";
import type { Entity } from "./store";

export type ScreenHardwareResolutionFields = {
  hardwareResolution: string | null;
  ledPlaybackResolution: string | null;
};

export const screenHardwareResolutionColumns = `CASE s.screen_type WHEN 'Video Wall' THEN hardware.fields->>'playback_resolution'
  ELSE hardware.fields->>'resolution' END AS "hardwareResolution",
  CASE WHEN s.screen_type='LED' THEN hardware.fields->>'playback_resolution' END AS "ledPlaybackResolution"`;

export const screenHardwareResolutionJoin = `LEFT JOIN public.screen_hardware_sections hardware
  ON hardware.client_id=s.client_id AND hardware.screen_id=s.id
  AND hardware.section=CASE s.screen_type WHEN 'LED' THEN 'ledDisplay' WHEN 'LCD' THEN 'lcd' WHEN 'Video Wall' THEN 'video_wall' END`;

export async function readInventoryEntities(db: ServerDatabase, includePlaybackResolution = false): Promise<Entity[]> {
  const query = `SELECT s.id, s.type, s.name, s.short_name AS "shortName", s.onsign_player_id AS "onsignPlayerId",
    s.photo_key AS "photoKey", s.screen_type AS "screenType", s.parent_id AS "parentId", s.live_url AS "liveUrl",
    s.is_demo AS "isDemo", s.created_at AS "createdAt"
    ${includePlaybackResolution ? `, ${screenHardwareResolutionColumns}` : ""}
    FROM public.entities s
    ${includePlaybackResolution ? screenHardwareResolutionJoin : ""}
    ORDER BY s.created_at, s.name`;
  if (!includePlaybackResolution) return (await db.prepare(query).all<Entity>()).results;

  const { results } = await db.prepare(query).all<Entity & ScreenHardwareResolutionFields>();
  return results.map(({ hardwareResolution, ledPlaybackResolution, ...entity }) => entity.type === "screen" ? {
    ...entity,
    hasSavedPlaybackResolution: contentScreenSize(entity.name, hardwareResolution, entity.screenType, ledPlaybackResolution).hasSavedPlaybackResolution === true,
  } : entity);
}
