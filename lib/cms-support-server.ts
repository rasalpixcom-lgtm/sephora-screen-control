import type { CmsPlaybackPeriod } from "@/lib/cms-support";
import type { ServerDatabase } from "@/lib/database";

export type LinkedRequestDetails = { linkedScreenIds: string[]; linkedPlaybackPeriod: CmsPlaybackPeriod | null };

export async function loadLinkedRequestDetails(db: ServerDatabase, cmsId: string): Promise<LinkedRequestDetails> {
  const { results } = await db.prepare(`SELECT DISTINCT t.screen_id AS "screenId",
      r.payload->>'playbackStart' AS "playbackStart", r.payload->>'playbackEnd' AS "playbackEnd"
    FROM public.content_request_cms_targets t
    JOIN public.content_requests r ON (r.client_id,r.id)=(t.client_id,t.request_id)
    WHERE t.cms_id = ? ORDER BY "screenId"`)
    .bind(cmsId).all<{ screenId: string; playbackStart: string | null; playbackEnd: string | null }>();
  const first = results[0];
  const linkedPlaybackPeriod = first?.playbackStart && first.playbackEnd && results.every(row =>
    row.playbackStart === first.playbackStart && row.playbackEnd === first.playbackEnd)
    ? { playbackStart: first.playbackStart, playbackEnd: first.playbackEnd }
    : null;
  return { linkedScreenIds: [...new Set(results.map(row => row.screenId))], linkedPlaybackPeriod };
}
