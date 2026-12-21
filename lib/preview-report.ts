import { database, type ServerDatabase } from "./database";
import { previewFingerprintForLink } from "./preview-source";
import { REPORT_DURATION_OPTIONS, REPORT_THRESHOLDS, type PreviewReportRow, type ReportThreshold } from "./preview-report-shared";
import { validDatabaseText, validInventoryReference } from "./request";

export const REPORT_PAGE_SIZE = 25;
export type PreviewReportFilters = { threshold:ReportThreshold; upperThreshold?:number; history?:boolean; countryId:string; regionId:string; locationId:string; q:string; page:number };

export class PreviewReportQueryError extends Error {}

export function parsePreviewReportQuery(params:URLSearchParams):PreviewReportFilters {
  const duration = params.get("duration");
  const period = params.get("period");
  if (period !== null && period !== "7d") throw new PreviewReportQueryError("Choose a valid report period.");
  const selected = duration === null ? undefined : REPORT_DURATION_OPTIONS.find(option=>option.id===duration);
  if(duration !== null && !selected) throw new PreviewReportQueryError("Choose a valid unavailable duration.");
  // Retain threshold-only queries for existing links; new UI queries use explicit ranges.
  const threshold = selected?.min ?? Number(params.get("threshold") || "20");
  const upperThreshold = selected && "max" in selected ? selected.max : undefined;
  if (!REPORT_THRESHOLDS.includes(threshold as ReportThreshold)) throw new PreviewReportQueryError("Choose a valid unavailable duration.");
  const pageText = params.get("page") || "1";
  if (!/^\d+$/.test(pageText) || !Number.isSafeInteger(Number(pageText)) || Number(pageText) < 1) throw new PreviewReportQueryError("Choose a valid page.");
  const cleanId = (name:string) => {
    const value = params.get(name) || "";
    // Imported inventory IDs remain opaque, including any surrounding whitespace.
    if (value && !validInventoryReference(value)) throw new PreviewReportQueryError("Choose a valid location filter.");
    return value;
  };
  const q = (params.get("q") || "").trim();
  if (q.length > 120 || !validDatabaseText(q)) throw new PreviewReportQueryError("Use valid search text up to 120 characters.");
  return { threshold:threshold as ReportThreshold, upperThreshold, ...(period === "7d" && { history: true }), countryId:cleanId("countryId"), regionId:cleanId("regionId"), locationId:cleanId("locationId"), q, page:Number(pageText) };
}

function reportWhere(filters:PreviewReportFilters, generatedAt:Date) {
  const clauses = ["i.started_at <= ?"];
  const values:unknown[] = [new Date(generatedAt.getTime() - filters.threshold * 60000)];
  if (filters.history) {
    clauses.push("COALESCE(i.resolved_at, ?::timestamptz) > ?", "COALESCE(i.resolved_at, ?::timestamptz)-i.started_at >= ?::integer * interval '1 minute'");
    values.push(generatedAt, new Date(generatedAt.getTime() - 7 * 86400000), generatedAt, filters.threshold);
  } else clauses.push("i.resolved_at IS NULL");
  if(filters.upperThreshold !== undefined) {
    if (filters.history) {
      clauses.push("COALESCE(i.resolved_at, ?::timestamptz)-i.started_at < ?::integer * interval '1 minute'");
      values.push(generatedAt, filters.upperThreshold);
    } else {
      clauses.push("i.started_at > ?");
      values.push(new Date(generatedAt.getTime() - filters.upperThreshold * 60000));
    }
  }
  if (filters.countryId) { clauses.push("country.id = ?"); values.push(filters.countryId); }
  if (filters.regionId) { clauses.push("region.id = ?"); values.push(filters.regionId); }
  if (filters.locationId) { clauses.push("location.id = ?"); values.push(filters.locationId); }
  if (filters.q) {
    const pattern = "%" + filters.q.replace(/[!%_]/g, "!$&") + "%";
    clauses.push("(screen.name ILIKE ? ESCAPE '!' OR location.name ILIKE ? ESCAPE '!' OR region.name ILIKE ? ESCAPE '!' OR country.name ILIKE ? ESCAPE '!')");
    values.push(pattern, pattern, pattern, pattern);
  }
  return { sql:"WHERE " + clauses.join(" AND "), values };
}

const reportFrom = `FROM preview_incident i
  JOIN entities screen ON screen.id = i.screen_id AND screen.type = 'screen'
  JOIN entities location ON location.id = screen.parent_id AND location.type = 'store'
  JOIN entities region ON region.id = location.parent_id AND region.type = 'region'
  JOIN entities country ON country.id = region.parent_id AND country.type = 'country'`;
const reportSelect = `SELECT i.id AS "incidentId", screen.id AS "screenId", screen.name AS "screenName",
  location.id AS "locationId", location.name AS "locationName", region.id AS "regionId", region.name AS "regionName",
  country.id AS "countryId", country.name AS "countryName", i.started_at AS "unavailableSince",
  i.last_success_at AS "lastSuccessAt", i.last_checked_at AS "lastCheckedAt"`;

export async function fetchPreviewReport(filters:PreviewReportFilters, options:{ all?:boolean; limit?:number } = {}) {
  const generatedAt = new Date();
  const where = reportWhere(filters, generatedAt);
  return database().transaction(async db => {
    await db.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    // Keep completed history for old links. Open incidents must match the current inventory
    // until the checker records that the source changed.
    const sources = await db.prepare(`SELECT i.id, screen.live_url AS "liveUrl", i.source_fingerprint AS "fingerprint",
      i.resolved_at IS NOT NULL AS ended
      ${reportFrom} ${where.sql} AND (i.resolved_at IS NOT NULL OR screen.live_url IS NOT NULL)`).bind(...where.values)
      .all<{id:string; liveUrl:string | null; fingerprint:string; ended:boolean}>();
    const incidentIds = sources.results.flatMap(({ id, liveUrl, fingerprint, ended }) =>
      ended || previewFingerprintForLink(liveUrl) === fingerprint ? [id] : []);
    const total = incidentIds.length;
    const filterNames: string[] = [];
    for (const id of [filters.countryId, filters.regionId, filters.locationId].filter(Boolean)) {
      const entity = await db.prepare("SELECT name FROM entities WHERE id = ?").bind(id).first<{name:string}>();
      filterNames.push(entity?.name || "Unknown location filter");
    }
    const pages = Math.max(1, Math.ceil(total / REPORT_PAGE_SIZE));
    const page = Math.min(filters.page, pages);
    const limit = options.all ? Math.min(options.limit || 5000, 5000) : REPORT_PAGE_SIZE;
    const offset = options.all ? 0 : (page - 1) * REPORT_PAGE_SIZE;
    const rows = total ? (await db.prepare(`${reportSelect}${filters.history ? ', i.resolved_at AS "resolvedAt", count(*) OVER (PARTITION BY screen.id)::int AS "incidentCount"' : ""}
      ${reportFrom} WHERE i.id=ANY(?::text[])
      ORDER BY i.started_at ${filters.history ? "DESC" : "ASC"}, screen.name, screen.id, i.id LIMIT ? OFFSET ?`)
      .bind(incidentIds, limit, offset).all<PreviewReportRow>()).results : [];
    return { entries:rows, total, page, pages, pageSize:options.all ? limit : REPORT_PAGE_SIZE, generatedAt:generatedAt.toISOString(), truncated:!!options.all && total > limit, filterNames };
  });
}

export async function countScreensWithRepeatPreviewIssues(db: ServerDatabase) {
  // Each screen can have at most one open incident. A second incident qualifies only
  // if it ended or its fingerprint still matches the screen's current preview link.
  const { results } = await db.prepare(`SELECT count(*) FILTER (WHERE i.resolved_at IS NOT NULL)::int AS "endedCount",
    max(i.source_fingerprint) FILTER (WHERE i.resolved_at IS NULL) AS "openFingerprint", screen.live_url AS "liveUrl"
    FROM preview_incident i
    JOIN entities screen ON (screen.client_id, screen.id) = (i.client_id, i.screen_id) AND screen.type = 'screen'
    WHERE i.started_at <= now() - interval '20 minutes'
      AND COALESCE(i.resolved_at, now()) > now() - interval '7 days'
      AND COALESCE(i.resolved_at, now()) - i.started_at >= interval '20 minutes'
    GROUP BY screen.id, screen.live_url HAVING count(*) > 1`)
    .all<{ endedCount: number; openFingerprint: string | null; liveUrl: string | null }>();
  return results.filter(({ endedCount, openFingerprint, liveUrl }) =>
    endedCount > 1 || (openFingerprint !== null && previewFingerprintForLink(liveUrl) === openFingerprint)).length;
}
