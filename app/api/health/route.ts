import { withWorkspace, workspaceGrantsSql, workspaceHasLocalGrantsSql, workspaceRoleUsableSql } from "@/lib/client-workspace";
import { clientIntegrations } from "@/lib/client-integrations";
import { complaintAlertSettings } from "@/lib/complaint-alerts-settings";
import { database } from "@/lib/database";
import { assertAuthConfig } from "@/lib/auth";
import { archiveVideoStorageConfigured, checkActiveVideoStorage, checkArchiveVideoStorage } from "@/lib/content-media-storage";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

class HealthCheckFailure extends Error {}
let lastFailure: string | undefined;

async function GETHandler() {
  let check = "authentication configuration";
  try {
    assertAuthConfig();
    check = "client integration configuration";
    clientIntegrations();
    check = "database and shared geography";
    const db = database();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0041_shared_geography.sql'").first()) throw new HealthCheckFailure("Shared geography migration is missing");
    if (!await db.prepare(`SELECT name FROM server_migrations WHERE name='0042_shared_geography_restore.sql'
      AND has_function_privilege(to_regprocedure('public.pixcom_list_shared_geography(text,text)'), 'EXECUTE')
      AND has_function_privilege(to_regprocedure('public.pixcom_manage_shared_geography(text,text,text,text,text,text,text)'), 'EXECUTE')
      AND has_function_privilege(to_regprocedure('public.pixcom_restore_shared_geography(text,text,text)'), 'EXECUTE')
      AND NOT EXISTS (
        SELECT 1 FROM public.clients client JOIN pg_roles runtime_role
          ON runtime_role.rolname = CASE WHEN client.id = 'sephora' THEN 'pixcom_sephora_runtime' ELSE 'pixcom_client_' || md5(client.id) END
        WHERE client.archived_at IS NULL
          AND ${workspaceHasLocalGrantsSql("runtime_role.oid")}
          AND NOT (
            has_schema_privilege(runtime_role.oid, 'public', 'USAGE')
            AND has_table_privilege(runtime_role.oid, 'public.shared_geography_places', 'SELECT')
            AND has_table_privilege(runtime_role.oid, 'public.client_geography_links', 'SELECT')
            AND has_table_privilege(runtime_role.oid, 'public.client_geography_links', 'INSERT')
            AND has_table_privilege(runtime_role.oid, 'public.client_geography_links', 'DELETE')
          )
      )`).first()) {
      throw new HealthCheckFailure("Shared geography restore migration or runtime grants are missing");
    }
    await db.prepare("SELECT id, type, name, parent_id, archived_at FROM shared_geography_places LIMIT 0").all();
    await db.prepare("SELECT client_id, entity_id, place_id FROM client_geography_links LIMIT 0").all();
    if (!await db.prepare(`SELECT name FROM server_migrations WHERE name='0068_shared_geography_usage.sql'
      AND has_function_privilege(to_regprocedure('public.pixcom_shared_geography_usage(text,text)'), 'EXECUTE')`).first()) {
      throw new HealthCheckFailure("Shared geography usage migration or runtime grant is missing");
    }
    check = "content request migrations and tables";
    const contentMigrationNames = [
      "0044_client_uploader_role.sql", "0045_content_media.sql", "0046_content_requests.sql",
      "0047_content_request_assignee.sql", "0048_content_media_archive.sql", "0049_content_media_archive_digest.sql",
      "0051_content_request_release.sql", "0052_archive_health.sql", "0053_content_media_upload_checkpoint.sql",
      "0054_archive_health_restore.sql", "0055_cms_request_rollback_guard.sql",
      "0056_content_request_correction_draft.sql", "0057_active_content_storage_health.sql",
      "0058_copied_content_storage_health.sql", "0060_content_media_folders.sql", "0061_archive_workspace_health.sql",
      "0062_content_request_workflow.sql",
    ];
    const contentMigrations = await db.prepare(`SELECT count(*)::int AS applied FROM server_migrations WHERE name = ANY(?::text[])`)
      .bind(contentMigrationNames).first<{ applied: number }>();
    if (contentMigrations?.applied !== contentMigrationNames.length) throw new HealthCheckFailure("Content request migrations are missing");
    await db.prepare("SELECT id, status, received_bytes, archive_state, archive_sha256 FROM content_media LIMIT 0").all();
    await db.prepare("SELECT client_id, id, name FROM content_media_folders LIMIT 0").all();
    await db.prepare("SELECT client_id, folder_id, media_id FROM content_media_folder_entries LIMIT 0").all();
    await db.prepare("SELECT id, version, status, assigned_to, correction_draft, shared_report_ids FROM content_requests LIMIT 0").all();
    await db.prepare("SELECT request_id, screen_id, cms_id FROM content_request_cms_targets LIMIT 0").all();
    check = "CMS change history schema";
    if (!await db.prepare(`SELECT name FROM server_migrations WHERE name = '0067_cms_change_history.sql'
      AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('public.cms_updates')
        AND tgname = 'cms_updates_record_change_history' AND tgenabled IN ('O', 'A'))`).first()) {
      throw new HealthCheckFailure("CMS change history migration or trigger is missing");
    }
    check = "workspace database permissions";
    const workspaceAccess = await db.prepare(`SELECT (${workspaceGrantsSql("current_user")})
        AND NOT EXISTS (
          SELECT 1 FROM public.clients client JOIN pg_roles runtime_role
            ON runtime_role.rolname = CASE WHEN client.id = 'sephora' THEN 'pixcom_sephora_runtime' ELSE 'pixcom_client_' || md5(client.id) END
          WHERE client.archived_at IS NULL
            AND ${workspaceHasLocalGrantsSql("runtime_role.oid")}
            AND NOT (
              (${workspaceRoleUsableSql("runtime_role")})
              AND (${workspaceGrantsSql("runtime_role.oid")})
            )
        ) AS ready`).first<{ ready: boolean }>();
    if (!workspaceAccess?.ready) throw new HealthCheckFailure("Workspace database permissions are missing");
    check = "active video storage";
    const readSamples = async () => (await db.prepare(`SELECT client_id AS "clientId", media_id AS id,
      received_bytes::float8 AS bytes, complete, false AS copied FROM public.pixcom_content_active_storage_samples()
      UNION ALL
      SELECT client_id, media_id, received_bytes::float8, true, true
      FROM public.pixcom_content_copied_storage_checks()
      ORDER BY "clientId", id`).all<{ clientId: string; id: string; bytes: number; complete: boolean; copied: boolean }>()).results;
    const samples = await readSamples();
    try {
      await checkActiveVideoStorage(samples);
    } catch (error) {
      // Archive, discard or another upload can change the representative file.
      const refreshed = await readSamples();
      if (JSON.stringify(refreshed) === JSON.stringify(samples)) throw error;
      await checkActiveVideoStorage(refreshed);
    }
    check = "archive video storage";
    const archive = await db.prepare('SELECT client_id AS "clientId" FROM public.pixcom_content_archive_workspaces()')
      .all<{ clientId: string }>();
    if (archiveVideoStorageConfigured() || archive.results.length) {
      await checkArchiveVideoStorage(archive.results.map(row => row.clientId));
    }
    check = "complaint alerts";
    if (complaintAlertSettings()) {
      const migrations = await db.prepare(`SELECT count(*)::int AS applied FROM server_migrations
        WHERE name IN ('0039_complaint_alerts.sql','0040_common_monitor_complaint_voice.sql','0059_complaint_alert_receipt_time.sql')`).first<{ applied: number }>();
      if (migrations?.applied !== 3) throw new HealthCheckFailure("Complaint alert migrations are missing");
      await db.prepare(`SELECT id, event_id, complaint_id, occurred_at, priority, source_client_id, client_name,
        source_store_id, store_name, source_screen_id, screen_name, issue_label, received_at FROM complaint_alerts LIMIT 0`).all();
      await db.prepare("SELECT complaint_voice_enabled FROM common_monitor_display WHERE id='main'").first();
      const access = await db.prepare(`SELECT has_table_privilege('public.complaint_alerts','INSERT')
        AND has_sequence_privilege('public.complaint_alerts_id_seq','USAGE')
        AND has_column_privilege('public.common_monitor_display','complaint_voice_enabled','UPDATE') AS writable`).first<{ writable: boolean }>();
      if (!access?.writable) throw new HealthCheckFailure("Complaint alert storage is not writable");
    }
    check = "inventory, accounts, and reporting schema";
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0038_staff_client_access.sql' AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.auth_user'::regclass AND conname='auth_user_staff_client_ids_check' AND convalidated)").first()) throw new HealthCheckFailure("Staff client access migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0037_controller_client_access.sql'").first()) throw new HealthCheckFailure("Controller client access migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0036_user_client_order.sql' AND to_regprocedure('public.pixcom_set_user_client_order(text,jsonb,text)') IS NOT NULL").first()) throw new HealthCheckFailure("Personal client order migration is missing");
    await db.prepare("SELECT user_id,client_ids,version,updated_at FROM user_client_order LIMIT 0").all();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0035_client_rename.sql' AND to_regprocedure('public.pixcom_rename_client(text,text,text,text)') IS NOT NULL").first()) throw new HealthCheckFailure("Client rename migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0034_client_onsign_settings.sql'").first()) throw new HealthCheckFailure("Client OnSign migration is missing");
    await db.prepare("SELECT client_id, version, mode, encrypted_token, organization_id FROM client_onsign_settings LIMIT 0").all();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0033_client_backgrounds.sql'").first()) throw new HealthCheckFailure("Client background migration is missing");
    await db.prepare("SELECT client_id, version, image FROM client_backgrounds LIMIT 0").all();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0031_client_logos.sql'").first()) throw new HealthCheckFailure("Client settings migration is missing");
    await db.prepare("SELECT client_id, version FROM client_logos LIMIT 1").first();
    await db.prepare("SELECT id, generation FROM common_monitor_access LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0032_common_monitor_display.sql'").first()) throw new HealthCheckFailure("Common wall migration is missing");
    if (!await db.prepare("SELECT client_id FROM common_monitor_display WHERE id='main'").first()) throw new HealthCheckFailure("Common wall selection is missing");
    const identity = await db.prepare(`SELECT 1 FROM pg_roles r
      WHERE r.rolname=current_user AND current_user='pixcom_sephora_runtime' AND (${workspaceRoleUsableSql("r")})`).first();
    if (!identity) throw new HealthCheckFailure("Unsafe runtime database identity");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0026_sephora_query_isolation.sql'").first()) throw new HealthCheckFailure("Query isolation migration is missing");
    await db.prepare("SELECT client_id, user_id, role FROM client_memberships LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0025_client_permissions.sql'").first()) throw new HealthCheckFailure("Client permissions migration is missing");
    if (!await db.prepare("SELECT id FROM clients WHERE id = 'sephora'").first()) throw new HealthCheckFailure("Sephora client is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0024_client_ownership.sql'").first()) throw new HealthCheckFailure("Client ownership migration is missing");
    await db.prepare("SELECT client_id FROM group_members LIMIT 1").first();
    await db.prepare("SELECT client_id FROM activity_log LIMIT 1").first();
    await db.prepare("SELECT client_id, id, short_name, onsign_player_id, photo_key, screen_type FROM entities LIMIT 1").first();
    await db.prepare("SELECT id, role, disabled, controller_client_ids FROM auth_user LIMIT 1").first();
    await db.prepare("SELECT client_id, id, selection FROM display_state LIMIT 1").first();
    await db.prepare("SELECT client_id, id FROM monitor_access LIMIT 1").first();
    await db.prepare("SELECT client_id, screen_id FROM preview_screen_state LIMIT 1").first();
    await db.prepare("SELECT client_id, id FROM preview_incident LIMIT 1").first();
    await db.prepare("SELECT client_id, id, location_id FROM location_photos LIMIT 1").first();
    await db.prepare("SELECT client_id, screen_id, category, photo_key FROM screen_reference_photos LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0022_led_reference_photos.sql'").first()) throw new HealthCheckFailure("LED photo migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0023_lcd_video_wall_photos.sql'").first()) throw new HealthCheckFailure("LCD and Video Wall photo migration is missing");
    await db.prepare("SELECT client_id, location_id, fields, version, updated_at FROM location_details LIMIT 1").first();
    await db.prepare("SELECT client_id, screen_id, section, fields, version, updated_at FROM screen_hardware_sections LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0017_lcd_hardware.sql'").first()) throw new HealthCheckFailure("LCD hardware migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0018_video_wall_hardware.sql'").first()) throw new HealthCheckFailure("Video Wall hardware migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0020_screen_ppm_inspection.sql'").first()) throw new HealthCheckFailure("PPM inspection migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0063_ppm_repair_owner.sql'").first()) throw new HealthCheckFailure("PPM repair owner migration is missing");
    await db.prepare("SELECT client_id, screen_id, fields, repair_owner, version, updated_at FROM screen_ppm_inspections LIMIT 1").first();
    await db.prepare("SELECT client_id, screen_id, note, version, updated_at FROM screen_notes LIMIT 1").first();
    await db.prepare("SELECT client_id, screen_id, teamviewer_id, anydesk_id, version, updated_at FROM screen_remote_access LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0064_cms_campaign_cancellation.sql'").first()) throw new HealthCheckFailure("CMS campaign cancellation migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0065_cms_screen_playback_end.sql'").first()) throw new HealthCheckFailure("CMS screen playback end migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0066_remove_cms_campaign_cancellation.sql'").first()) throw new HealthCheckFailure("CMS campaign workflow migration is missing");
    await db.prepare("SELECT public.pixcom_cms_latest_playback_end('{}'::jsonb), public.pixcom_cms_current_playback('{}'::jsonb)").first();
    await db.prepare("SELECT client_id, id, version, payload FROM cms_updates LIMIT 1").first();
    await db.prepare("SELECT client_id, id, update_id, source_version FROM cms_reports LIMIT 1").first();
    await db.prepare("SELECT id, client_id, update_id, changed_at, changed_by, changes FROM cms_change_history LIMIT 0").all();
    check = "email and WhatsApp alert schema";
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0050_alert_recovery_cutoff.sql'").first()) throw new HealthCheckFailure("Recovery alert cutoff migration is missing");
    await db.prepare("SELECT client_id, id, recovery_enabled_at FROM email_alert_settings LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0043_email_alert_recipient_progress.sql'").first()) throw new HealthCheckFailure("Email alert recipient progress migration is missing");
    await db.prepare("SELECT client_id, id, pending_recipients, accepted_recipients FROM email_alert_queue LIMIT 1").first();
    await db.prepare("SELECT client_id, id FROM email_alert_delivery LIMIT 1").first();
    if(!await db.prepare("SELECT name FROM server_migrations WHERE name = '0007_manual_email_alerts.sql'").first())throw new HealthCheckFailure("Manual alert migration is missing");
    await db.prepare("SELECT client_id, id, recovery_enabled_at FROM whatsapp_alert_settings LIMIT 1").first();
    await db.prepare("SELECT client_id, id FROM whatsapp_alert_queue LIMIT 1").first();
    await db.prepare("SELECT client_id, id FROM whatsapp_alert_delivery LIMIT 1").first();
    if(!await db.prepare("SELECT name FROM server_migrations WHERE name = '0008_whatsapp_alerts.sql'").first())throw new HealthCheckFailure("WhatsApp alert migration is missing");
    lastFailure = undefined;
    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const reason = error instanceof HealthCheckFailure ? error.message : undefined;
    const failed = error as { code?: unknown; cause?: { code?: unknown } } | null;
    const value = failed?.code ?? failed?.cause?.code;
    const code = typeof value === "string" && /^(?:[0-9A-Z]{5}|E[A-Z_]{2,24})$/.test(value) ? value : undefined;
    const failure = [check, reason, code].filter(Boolean).join(" | ");
    if (failure !== lastFailure) {
      console.error("Readiness check failed", failure);
      lastFailure = failure;
    }
    return Response.json({ status: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

export const GET = withWorkspace(GETHandler);
