import { withWorkspace, workspaceGrantsSql, workspaceHasLocalGrantsSql, workspaceRoleUsableSql } from "@/lib/client-workspace";
import { clientIntegrations } from "@/lib/client-integrations";
import { complaintAlertSettings } from "@/lib/complaint-alerts-settings";
import { database } from "@/lib/database";
import { assertAuthConfig } from "@/lib/auth";
import { archiveVideoStorageConfigured, checkActiveVideoStorage, checkArchiveVideoStorage } from "@/lib/content-media-storage";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function GETHandler() {
  try {
    assertAuthConfig();
    clientIntegrations();
    const db = database();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0041_shared_geography.sql'").first()) throw new Error("Shared geography migration is missing");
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
      throw new Error("Shared geography restore migration or runtime grants are missing");
    }
    await db.prepare("SELECT id, type, name, parent_id, archived_at FROM shared_geography_places LIMIT 0").all();
    await db.prepare("SELECT client_id, entity_id, place_id FROM client_geography_links LIMIT 0").all();
    const contentMigrationNames = [
      "0044_client_uploader_role.sql", "0045_content_media.sql", "0046_content_requests.sql",
      "0047_content_request_assignee.sql", "0048_content_media_archive.sql", "0049_content_media_archive_digest.sql",
      "0051_content_request_release.sql", "0052_archive_health.sql", "0053_content_media_upload_checkpoint.sql",
      "0054_archive_health_restore.sql", "0055_cms_request_rollback_guard.sql",
      "0056_content_request_correction_draft.sql", "0057_active_content_storage_health.sql",
      "0058_copied_content_storage_health.sql", "0060_content_media_folders.sql", "0061_archive_workspace_health.sql",
    ];
    const contentMigrations = await db.prepare(`SELECT count(*)::int AS applied FROM server_migrations WHERE name = ANY(?::text[])`)
      .bind(contentMigrationNames).first<{ applied: number }>();
    if (contentMigrations?.applied !== contentMigrationNames.length) throw new Error("Content request migrations are missing");
    await db.prepare("SELECT id, status, received_bytes, archive_state, archive_sha256 FROM content_media LIMIT 0").all();
    await db.prepare("SELECT client_id, id, name FROM content_media_folders LIMIT 0").all();
    await db.prepare("SELECT client_id, folder_id, media_id FROM content_media_folder_entries LIMIT 0").all();
    await db.prepare("SELECT id, version, status, assigned_to, correction_draft FROM content_requests LIMIT 0").all();
    await db.prepare("SELECT request_id, screen_id, cms_id FROM content_request_cms_targets LIMIT 0").all();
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
    if (!workspaceAccess?.ready) throw new Error("Workspace database permissions are missing");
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
    const archive = await db.prepare('SELECT client_id AS "clientId" FROM public.pixcom_content_archive_workspaces()')
      .all<{ clientId: string }>();
    if (archiveVideoStorageConfigured() || archive.results.length) {
      await checkArchiveVideoStorage(archive.results.map(row => row.clientId));
    }
    if (complaintAlertSettings()) {
      const migrations = await db.prepare(`SELECT count(*)::int AS applied FROM server_migrations
        WHERE name IN ('0039_complaint_alerts.sql','0040_common_monitor_complaint_voice.sql','0059_complaint_alert_receipt_time.sql')`).first<{ applied: number }>();
      if (migrations?.applied !== 3) throw new Error("Complaint alert migrations are missing");
      await db.prepare(`SELECT id, event_id, complaint_id, occurred_at, priority, source_client_id, client_name,
        source_store_id, store_name, source_screen_id, screen_name, issue_label, received_at FROM complaint_alerts LIMIT 0`).all();
      await db.prepare("SELECT complaint_voice_enabled FROM common_monitor_display WHERE id='main'").first();
      const access = await db.prepare(`SELECT has_table_privilege('public.complaint_alerts','INSERT')
        AND has_sequence_privilege('public.complaint_alerts_id_seq','USAGE')
        AND has_column_privilege('public.common_monitor_display','complaint_voice_enabled','UPDATE') AS writable`).first<{ writable: boolean }>();
      if (!access?.writable) throw new Error("Complaint alert storage is not writable");
    }
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0038_staff_client_access.sql' AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.auth_user'::regclass AND conname='auth_user_staff_client_ids_check' AND convalidated)").first()) throw new Error("Staff client access migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0037_controller_client_access.sql'").first()) throw new Error("Controller client access migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0036_user_client_order.sql' AND to_regprocedure('public.pixcom_set_user_client_order(text,jsonb,text)') IS NOT NULL").first()) throw new Error("Personal client order migration is missing");
    await db.prepare("SELECT user_id,client_ids,version,updated_at FROM user_client_order LIMIT 0").all();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0035_client_rename.sql' AND to_regprocedure('public.pixcom_rename_client(text,text,text,text)') IS NOT NULL").first()) throw new Error("Client rename migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0034_client_onsign_settings.sql'").first()) throw new Error("Client OnSign migration is missing");
    await db.prepare("SELECT client_id, version, mode, encrypted_token, organization_id FROM client_onsign_settings LIMIT 0").all();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0033_client_backgrounds.sql'").first()) throw new Error("Client background migration is missing");
    await db.prepare("SELECT client_id, version, image FROM client_backgrounds LIMIT 0").all();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0031_client_logos.sql'").first()) throw new Error("Client settings migration is missing");
    await db.prepare("SELECT client_id, version FROM client_logos LIMIT 1").first();
    await db.prepare("SELECT id, generation FROM common_monitor_access LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0032_common_monitor_display.sql'").first()) throw new Error("Common wall migration is missing");
    if (!await db.prepare("SELECT client_id FROM common_monitor_display WHERE id='main'").first()) throw new Error("Common wall selection is missing");
    const identity = await db.prepare(`SELECT 1 FROM pg_roles r
      WHERE r.rolname=current_user AND current_user='pixcom_sephora_runtime' AND (${workspaceRoleUsableSql("r")})`).first();
    if (!identity) throw new Error("Unsafe runtime database identity");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0026_sephora_query_isolation.sql'").first()) throw new Error("Query isolation migration is missing");
    await db.prepare("SELECT client_id, user_id, role FROM client_memberships LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0025_client_permissions.sql'").first()) throw new Error("Client permissions migration is missing");
    if (!await db.prepare("SELECT id FROM clients WHERE id = 'sephora'").first()) throw new Error("Sephora client is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0024_client_ownership.sql'").first()) throw new Error("Client ownership migration is missing");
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
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0022_led_reference_photos.sql'").first()) throw new Error("LED photo migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0023_lcd_video_wall_photos.sql'").first()) throw new Error("LCD and Video Wall photo migration is missing");
    await db.prepare("SELECT client_id, location_id, fields, version, updated_at FROM location_details LIMIT 1").first();
    await db.prepare("SELECT client_id, screen_id, section, fields, version, updated_at FROM screen_hardware_sections LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0017_lcd_hardware.sql'").first()) throw new Error("LCD hardware migration is missing");
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0018_video_wall_hardware.sql'").first()) throw new Error("Video Wall hardware migration is missing");
    await db.prepare("SELECT client_id, screen_id, fields, version, updated_at FROM screen_ppm_inspections LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name = '0020_screen_ppm_inspection.sql'").first()) throw new Error("PPM inspection migration is missing");
    await db.prepare("SELECT client_id, screen_id, note, version, updated_at FROM screen_notes LIMIT 1").first();
    await db.prepare("SELECT client_id, screen_id, teamviewer_id, anydesk_id, version, updated_at FROM screen_remote_access LIMIT 1").first();
    await db.prepare("SELECT client_id, id, version, payload FROM cms_updates LIMIT 1").first();
    await db.prepare("SELECT client_id, id, update_id, source_version FROM cms_reports LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0050_alert_recovery_cutoff.sql'").first()) throw new Error("Recovery alert cutoff migration is missing");
    await db.prepare("SELECT client_id, id, recovery_enabled_at FROM email_alert_settings LIMIT 1").first();
    if (!await db.prepare("SELECT name FROM server_migrations WHERE name='0043_email_alert_recipient_progress.sql'").first()) throw new Error("Email alert recipient progress migration is missing");
    await db.prepare("SELECT client_id, id, pending_recipients, accepted_recipients FROM email_alert_queue LIMIT 1").first();
    await db.prepare("SELECT client_id, id FROM email_alert_delivery LIMIT 1").first();
    if(!await db.prepare("SELECT name FROM server_migrations WHERE name = '0007_manual_email_alerts.sql'").first())throw new Error("Manual alert migration is missing");
    await db.prepare("SELECT client_id, id, recovery_enabled_at FROM whatsapp_alert_settings LIMIT 1").first();
    await db.prepare("SELECT client_id, id FROM whatsapp_alert_queue LIMIT 1").first();
    await db.prepare("SELECT client_id, id FROM whatsapp_alert_delivery LIMIT 1").first();
    if(!await db.prepare("SELECT name FROM server_migrations WHERE name = '0008_whatsapp_alerts.sql'").first())throw new Error("WhatsApp alert migration is missing");
    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  }
  catch { return Response.json({ status: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } }); }
}

export const GET = withWorkspace(GETHandler);
