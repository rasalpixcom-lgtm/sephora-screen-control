# Windows Server deployment

The app now uses standard Next.js on Node.js and PostgreSQL. Cloudflare Workers, D1, and ChatGPT authentication are not required. The old chatgpt.site publication remains a separate previous deployment.

## Requirements

- Node.js 24 LTS, npm, and PostgreSQL 17 or newer.
- IIS with URL Rewrite and Application Request Routing (ARR), or another HTTPS reverse proxy.
- A dedicated service account and private application directory, outside the IIS web root.
- A domain and valid TLS certificate. Database port 5432 must not be publicly exposed.

## Prepare the database

Have a PostgreSQL administrator create the database and separate migration and application logins. Use distinct private passwords.

```sql
CREATE ROLE sephora_migrator LOGIN CREATEROLE BYPASSRLS PASSWORD 'CHOOSE_A_STRONG_MIGRATION_PASSWORD';
CREATE ROLE sephora LOGIN PASSWORD 'CHOOSE_A_STRONG_APPLICATION_PASSWORD';
CREATE DATABASE sephora OWNER sephora_migrator;
```

The migration login owns the schema. It can create and grant restricted runtime roles starting with migration 0026. It needs `BYPASSRLS` because migrations and the database function that provisions new clients write to tables with forced row-level security. The application login only needs membership in the runtime roles it uses. Use a separate development login with `CREATEDB` for isolated integration tests.

## Configure and build

1. Copy the project to a private directory such as `C:\Apps\Sephora`.
2. Copy `deploy/server.env.example` to `.env.local`. Set the database URL for the application login (`sephora` in the example), a fresh random AUTH_SECRET, and your HTTPS origin. URL-encode special characters in database passwords. Use `DATABASE_SSL=true` with a properly trusted certificate for a remote database.
3. Restrict the source directory, `.env.local`, backups, and logs to the service account and authorized IT administrators. Do not put these files in the IIS web root.
4. Run `npm ci` from the project directory. In a separate PowerShell session set `DATABASE_URL` for the migration login, run `npm run db:migrate`, and close that session. Keep the migration connection out of the service configuration.
5. After migrations succeed, have the PostgreSQL administrator grant the application login its initial runtime role.

```sql
GRANT pixcom_sephora_runtime TO sephora;
```

6. Build and start the app from the project directory using the application configuration.

```powershell
npm run build
npm start
```

`npm start` uses the standalone production build and reads `.env.local`. Configure PORT=3000 and HOSTNAME=127.0.0.1 behind IIS. `deploy/windows/start-server.ps1` provides the same startup command for your company's Windows service manager. Configure automatic startup and restart on failure. Keep the service account's filesystem access limited to this application. Do not use the development server for production.

## IIS / HTTPS

Enable ARR proxying and bind the public HTTPS domain. Copy `deploy/windows/web.config` into the IIS proxy site's directory. It forwards requests to `127.0.0.1:3000`; the application files stay outside that directory. Configure HTTP-to-HTTPS redirection in IIS and preserve the public Host header. Set AUTH_URL to that exact HTTPS origin.

For per-client rate limits, configure the proxy to replace incoming X-Forwarded-For with the actual client IP, then set TRUST_PROXY=true. Keep Node bound to loopback so clients cannot bypass the proxy. With TRUST_PROXY=false, login/setup requests share a conservative rate-limit bucket. Never enable trust for arbitrary headers on a directly exposed Node port.

Use HSTS on the HTTPS proxy after the domain and certificates have been verified. Forward request bodies and query strings unchanged. Check the login flow through the public domain before client rollout.

Content Requests sends video uploads in PATCH requests of up to 4 MiB. The browser allows five minutes per request, including verification after the final chunk. Confirm the proxy accepts these requests and allows enough time for slow transfers and verification. During the approved rollout, upload and resume a representative large video through the HTTPS proxy.

## Existing data

The local SQLite inventory and accounts have already been imported into a separate PostgreSQL database on port 55432. The original SQLite file remains untouched. The import copies inventory, groups, activity, display settings, user accounts, and password hashes. It deliberately does not copy login sessions or rate-limit counters.

For another SQLite/D1 export, obtain a consistent SQLite file and migrate an empty PostgreSQL destination. Open a separate PowerShell session and set `DATABASE_URL` to the same migration login with `BYPASSRLS` used for `npm run db:migrate`. Run the import from the project directory, then close that session.

```powershell
npm run db:import -- 'C:\PrivateBackups\sephora.sqlite'
```

Import refuses a non-empty destination and commits all copied tables together. Legacy monitor accounts are retained as disabled records and their retirement is logged; Admin and Controller credentials remain usable. Never run first Admin setup for an imported database that already has users. For moving this local PostgreSQL data to the company server, use PostgreSQL pg_dump/pg_restore instead.

## First Admin for a new, empty database

```powershell
node scripts/create-bootstrap.mjs admin@company.com https://screens.company.com
```

This writes private configuration and a setup URL under `.server-runtime`. Copy its AUTH settings into `.env.local`, restart the app, open the private URL, and choose your password. The link expires after 24 hours and works once. No real mailbox or email verification is needed. After setup, remove AUTH_BOOTSTRAP_HASH and AUTH_BOOTSTRAP_EXPIRES and delete the private setup files. Do not regenerate AUTH_SECRET casually; it signs out sessions.

An All clients Admin creates Admin, Controller and Client Uploader accounts in Users. Assign each Client Uploader at least one client. Sign-out, account changes, password resets and revocation invalidate sessions. Browser cookie retention can still require signing in again. See AUTHENTICATION.md for the session policy. OnSign uses the private monitor link from Settings without a login. The role retirement migration disables legacy wall accounts and revokes their sessions, preserving account records and history.

## Backups and verification

Use your PostgreSQL installation's `pg_dump` and `pg_restore` with the `postgres`
administrator (or a dedicated backup account with sufficient read and BYPASSRLS
permissions). The application tables enforce row-level security, so the restricted
`sephora` account may fail to produce a complete backup. These commands write a
binary backup file directly without PowerShell pipe/redirection conversion:

```powershell
pg_dump --host=127.0.0.1 --username=postgres --password --dbname=sephora --format=custom --file='C:\PrivateBackups\sephora.backup'
createdb --host=127.0.0.1 --username=postgres --password sephora_restore_test
pg_restore --host=127.0.0.1 --username=postgres --password --dbname=sephora_restore_test --no-owner --exit-on-error 'C:\PrivateBackups\sephora.backup'
```

Use a protected PostgreSQL password file or enter the administrator password
interactively. Do not disable or weaken row-level security to make a backup work,
and do not use `--enable-row-security` for a complete backup: it can omit rows the
backup account cannot see. A failed dump is incomplete; stop and rerun it with the
appropriate account before proceeding. Archive readability alone does not verify
restoration. Restore only into a separate empty database when testing; check
accounts and inventory there. Schedule daily backups, keep an off-server copy,
and test restoration regularly. Apply database migrations before starting each
new app release. Keep the previous build and a database backup for rollback.

Before starting this release, run `npm run db:migrate` with the migration login
to apply all pending migrations in order. This build requires migrations through
`0067_cms_change_history.sql`, which records saved changes to campaign details
and preserves them in client-specific history. Migration `0066_remove_cms_campaign_cancellation.sql` retires campaign cancellation
and protects historical records and finalized reports. Migration `0065_cms_screen_playback_end.sql`
protects screen-specific playback dates, report history and media retention. Migration `0063_ppm_repair_owner.sql` adds the PPM repair
owner. Migration `0062_content_request_workflow.sql` adds
finalized PDF sharing and Media Library folder renaming. Migration `0060_content_media_folders.sql` adds Media Library
folders. Migration `0058_copied_content_storage_health.sql`
checks videos with interrupted archive copies. Migration
`0059_complaint_alert_receipt_time.sql` lets a connected complaint wall resume
when restoring an older database invalidates its cursor.

Keep private screen photos, location photos, and uploaded videos in durable folders writable only by the service account and authorized administrators. Set absolute `SCREEN_PHOTO_DIR`, `LOCATION_PHOTO_DIR`, and `CONTENT_VIDEO_DIR` paths outside the replaceable application directory. After verifying that the intended active video volume is mounted, create an empty regular file named `.content-video-active` in the configured video folder. Do this once for existing folders as well as new ones. Readiness and video writes require this file on the mounted volume. Stop the application and its workers before taking a matched backup of PostgreSQL and all three folders. Include the whole video folder, including its marker, original MP4s, and incomplete uploads.

Set `CONTENT_VIDEO_ARCHIVE_DIR` to an absolute private folder on a separate persistent volume when enabling video archiving. The folder must be disjoint from the active video folder and support hard links within a directory, such as on NTFS or ext4. After mounting the volume, create the archive directory and an empty regular file named `.content-video-archive` inside it. Existing archives need this marker before starting the updated server. Include the marker and archive folder in every matched backup.

Restore the database and folders from the same backup into an isolated environment. Point the storage settings at the restored copies and confirm the service account can read and write them. Preview and download samples of active and archived videos through the original requests. Compare the downloads' sizes and SHA-256 hashes with the originals. Resume an incomplete upload with its original file if the backup contains one. During the approved rollout, verify `/api/health` and download an archived original through its historical request. Health checks the active storage path and opens a recorded active file per workspace with active media. If archiving is configured or any workspace has an archive record, health checks the archive volume and tests hard-link publication in existing workspace directories. Workspaces with archive records must have their archive directory. The sample downloads verify restored video bytes. Archive copy and explicit archive verification can take several minutes on slower volumes. If a reverse proxy times out, check Media Library before retrying the same video. For older archives without a recorded checksum, use a verified backup to confirm the original.

`/api/health` verifies authentication configuration, database access and required feature tables, including Hardware, Notes, Location photos and Remote access. It returns 503 when a check fails. Look for `Readiness check failed` in the Windows service logs for the failed check and any safe database or filesystem error code. Repeated identical failures produce one log entry until recovery or a different failure.

Stop old app and email worker processes before applying `0043_email_alert_recipient_progress.sql` and starting the new build. If you roll back after the new build processes automatic email, start the older build with `EMAIL_ALERT_WORKER_DISABLED=true` until pending deliveries with recipient progress have been reconciled. Older workers can resend those alerts to recipients who already received them.

Keep the CMS request history, screen playback and change history migrations through `0067_cms_change_history.sql` applied during an application-only rollback. Earlier builds can view CMS updates and download existing finalized reports. The database rejects edits that would remove request attachments or notes, change linked playback dates, discard screen-specific dates, create campaign cancellations, or edit withdrawn records. Previously stopped campaigns are historical and read-only. Earlier builds may display playback statuses from the original campaign dates. The database continues recording permitted campaign-detail and image changes made by earlier builds, and the change history is visible in the current build. Use the current build to review and edit screen-specific dates and finalize new reports. For a database rollback, restore the database and private video folders from the same backup.

If an application-only rollback restores a build that predates an LED, LCD or Video Wall playback resolution field, that build rejects edits to hardware records containing the corresponding field. It follows its earlier video-matching rules. Use the current build to edit those records or to match videos against the saved resolution.

Keep `0063_ppm_repair_owner.sql` applied during an application-only rollback. Earlier builds can still edit PPM inspection fields. The saved repair owner stays in its own column and appears again when the newer build is restored.

### Initial Shared Locations import

Use the reviewed private JSON plan with the production import command. First test the command against a restored copy. During the approved release window, stop the app and workers, take a matched database and private storage backup, and apply migrations `0041` through `0043` before importing. Use a separate shell with `SHARED_GEOGRAPHY_IMPORT_URL` set to the privileged migration connection. Set `SHARED_GEOGRAPHY_IMPORT_SSL=true` if the connection requires TLS. Keep the plan and credentials in protected storage.

```powershell
node scripts/import-shared-geography.mjs --plan 'C:\PrivateBackups\shared-geography-rehearsal.json' --database sephora
node scripts/import-shared-geography.mjs --plan 'C:\PrivateBackups\shared-geography-rehearsal.json' --database sephora --apply --plan-sha256 '<digest from the successful preview>'
```

The first command previews the import in a read-only transaction. Verify the target database, digest, and totals before running the second command. Apply rechecks the inventory and refuses conflicting or unreviewed data. It inserts only catalog places and links to existing client records. The import commits as one transaction, and repeating the same import reuses the existing rows. If the plan no longer matches the inventory, review an updated plan before proceeding. After a successful import, start the new build and check health, existing screens, and the Shared Locations picker.

After `npm run build`, set `TEST_DATABASE_URL` as described in [Verification](README.md#verification) and run `npm run test:auth`. It creates a database in the disposable test cluster and runs the standalone Node server against it. Verify production HTTPS, IIS, and Windows service startup during the company rollout.

## Private monitor link

For OnSign playback without login, apply the new monitor_access migration before starting this release, then create the private link in Admin → Settings. Paste the complete URL, including its key fragment, into OnSign. Use the configured HTTPS AUTH_URL so the generated URL is reachable by the player. There is one active link; replacement revokes the old link. See AUTHENTICATION.md for key storage, embedding, and player verification.

## Other hosting

The same source works on Linux Node.js servers and hosts that support Node.js plus PostgreSQL. The Dockerfile builds a standalone container without embedding environment secrets. Run `node scripts/migrate-postgres.mjs` in a one-off container with the migration connection before starting the application container. Give the application container its own database login and runtime environment variables, and put HTTPS in front. Static-only web hosting is insufficient.

For Docker deployments, mount a persistent volume at `/app/uploads` (owned by the container's `node` user). The image uses `/app/uploads/content-videos` when `CONTENT_VIDEO_DIR` is unset or blank. Create that directory and its `.content-video-active` file on the persistent volume before startup. If you use separate volumes, mount all three persistent directories and set `SCREEN_PHOTO_DIR`, `LOCATION_PHOTO_DIR` and `CONTENT_VIDEO_DIR` to their absolute paths inside the container. Mount a separate persistent volume for `CONTENT_VIDEO_ARCHIVE_DIR` when enabled. Private uploads are excluded from the build context. Back up every volume together with PostgreSQL, including complete videos, unfinished upload files and archived originals.

## Verification record — 8 October 2026

- Windows standalone build and TypeScript check pass on Next.js 16.3.8.
- All 105 integration checks pass against an isolated PostgreSQL database, including first Admin concurrency, direct credentials, role restrictions, session revocation, inventory CRUD, shared wall selection, malformed requests, concurrency, and connection recovery. Twelve additional shared selection-logic checks pass.
- Imported inventory and account rows were compared with the original SQLite database. Password hashes were preserved; passwords were not exposed.
- PostgreSQL schema generation succeeds with no pending schema changes.
- `npm audit --omit=dev` reports zero known vulnerabilities with the checked-in lockfile. The full development dependency audit still reports five high findings through the ESLint/fast-glob/micromatch/braces chain. No compatible fix was available in that audit; do not force a framework downgrade. These tools are not part of the standalone server runtime. Recheck advisories before each release and do not expose build or development tools as services.
- The scoped esbuild override patches Drizzle's legacy loader dependency; schema generation and server integration tests verify compatibility.

Local backup restoration was tested against a disposable database, with all 11 tables matching the source. This does not verify the company's scheduled/off-server backup process. Windows and Linux container builds pass. See CODE-REVIEW.md for review scope, corrections, and remaining browser/server checks.

The health endpoint checks authentication configuration and key schema access as well as database connectivity. Public AUTH_URL requires HTTPS. Loopback HTTP works locally; private IPv4 HTTP testing additionally requires ALLOW_LAN_HTTP=true. Keep that flag false for production deployment. See LAN-TESTING.md for the current private-network setup.

This is local verification, not a claim that the company server's HTTPS, IIS proxy, or Windows service recovery has been tested.


## Staged client isolation: migration 0026

Phase 2b originally served only Sephora; migration 0028 below supersedes that limit.
Back up and verify restoration first, stop the app and workers, run migrations
with the existing privileged migration login, build, then restart and check health.
Do not start the new application before migration 0026 succeeds. The migration is
transactional: inconsistent cross-client relationships fail and roll back; do not
delete or reassign existing data to force it through.

The migration creates `pixcom_sephora_runtime` as a non-login role with no
superuser, database/role creation, replication, inheritance or RLS-bypass rights.
It grants only the table operations needed by the existing application. If the
migration login cannot create/grant roles, a DBA must pre-create this role with
those exact attributes and grant it to the migration/application login before
running the migration. Existing unsafe role attributes cause the migration to fail.
In a separate PostgreSQL cluster, provision the role before restoring a backup
that includes its grants/policies; `pg_dump` does not back up cluster roles.

Application and worker connections explicitly switch to the restricted role at
startup, including when DATABASE_URL contains an `options` parameter (that parameter
is reserved for the fixed role). Migration and offline import scripts use their
own privileged connections. For least privilege in deployment, use a dedicated
application login that can SET ROLE to `pixcom_sephora_runtime`, with no table
ownership or RLS-bypass privileges, and a separate privileged migration login.
The application's DATABASE_URL must use the application login in that arrangement;
run migrations in a separate shell with the migration connection. Never expose
migration credentials to users. Existing single-login deployments remain compatible
with the startup role switch, but the login itself retains its administrative powers.

All 22 owned tables enforce the selected client policy; authentication tables
remain global behind application permissions. No company-server change is applied
by local verification. Release and company deployment still require authorization.


## Staged client settings: migration 0027

Phase 2c originally served Sephora only; migration 0028 below enables selection. Back up the database, `.env.local` and all
configured photo folders and verify migration on a restored copy first. Stop all
application and background worker processes before migration/build; restart every
process after the build so no old worker or cached account remains in memory.
Run `npm run db:migrate` with the privileged migration connection before starting
the new application. Do not run the old build after applying
the composite settings keys; rollback requires a coordinated code/database plan.

The migration changes keys, not stored values: display selection, alert recipients,
revisions and existing monitor links are preserved. Legacy integration variables
continue to work for Sephora without environment edits. Optional client JSON is
server-only; an explicit client entry replaces every legacy provider for that
client. Omitted providers are disabled, never inherited from another client. Keep
configuration private and do not put credentials in source control or client PDFs.
This configuration does not enable other workspaces. Use `npm run test:client-settings`
on a development PostgreSQL cluster; its database fixtures and transports are isolated.


Client-scoped photos: keep `SCREEN_PHOTO_DIR` and `LOCATION_PHOTO_DIR` pointed at
the same private base folders as before. New uploads use
`clients/client-sephora/<photo-key>.webp` and `<photo-key>-thumb.webp` within each
base. Old flat files stay untouched and remain Sephora-only. No database migration
or manual file move is required for this storage-only step. Do not flatten the
client folders or point the environment settings at a client subfolder. Back up
and restore each entire base directory (legacy files **and** all client folders)
with its matching PostgreSQL backup. The server account requires inherited
write/Modify access for new subfolders; do not grant broad public access. New
client routing is enabled only by the migration 0028 selection stage below.


## Client selection: migration 0028

Back up PostgreSQL, `.env.local` and both complete photo base folders. Verify a
restore and migration on a copy, stop every application/worker process, migrate,
build, then restart and check health before using `/workspaces`. Do not start this
build before migration 0028 succeeds. Existing Sephora values and files are retained;
no company-server migration is performed by local development verification.

The privileged migration login provisions one restricted NOLOGIN runtime role per
active client and grants that role to itself. If using a separate application login,
a DBA must grant each provisioned role to that login as well. Keep migration/DBA
credentials private. Migrations 0029/0030 add bounded Admin client creation. Manual operator
provisioning remains available. Account roles govern all active clients.

`pg_dump` leaves cluster roles to the DBA. Before restoring into another cluster,
provision the same runtime roles or arrange a DBA-managed restore/provisioning plan.
Apply migration `0054_archive_health_restore.sql` before taking a backup intended
for a cluster with a different migration owner.

Restart all processes after configuration changes. Each application instance can
open up to `DATABASE_POOL_SIZE` application connections per client, with a default
of 10. On demand, it can open up to three alert delivery connections, one monitor
history connection, and two archive connections per client, plus two shared
worker discovery connections. Size PostgreSQL for the number of instances and
active clients. Other clients never inherit Sephora provider credentials. Existing
Sephora public monitor links retain their format. New client monitor links carry
a client ID plus a secret in the URL fragment.


## Shared client access and common monitor: migration 0030

Use the backup, restored-copy verification, stop, migrate, build and restart sequence above. Health requires 0030. Run all migration files in order, including 0029; 0030 supersedes its assignment/platform-role behavior. Existing permission rows remain but are no longer used for access. Existing Sephora records, passwords, settings, monitor hashes and photos are preserved.

All clients Admins create clients and manage accounts. Controllers retain wall-control permissions for their available clients. See migrations 0037 and 0038 below for assigning selected clients. New clients start empty with disabled alerts and no inherited provider credentials. Use individually named accounts for audit attribution.

The new common monitoring link is optional and independent. Create it from Administration / Clients or Settings / Monitoring, then save the one-time URL privately. Its read-only wall follows the client most recently opened in Controller, with no client dropdown. Run `npm run db:migrate` to apply `0032_common_monitor_display.sql` before restarting; it initializes the common wall to Sephora without altering existing client wall settings or keys. Replacing/disabling it leaves legacy Sephora/per-client links unchanged. Verify both link types after restart, along with Admin/Controller switching and normal Sephora operations.

The owner of the SECURITY DEFINER management function is the privileged migration
login and must retain the provisioning privileges required by migration 0028,
including role creation and access through forced row-security policies. Keep
this login separate from the application login where configured; do not grant
CREATEROLE or direct access to the operator provisioner to runtime roles. The
bounded management function grants a newly provisioned runtime role to the
application connection's session user. Existing roles still need the DBA grants
described above if the application login differs from the migration login.

Run `npm run test:client-management` only on the development PostgreSQL cluster.
It creates disposable databases and UUID-named roles and cleans up its fixtures.
Client renaming, archiving and integration-settings UI are outside this stage.


Client logos (migration `0031_client_logos.sql`) are stored as small validated WebP images in PostgreSQL. The database backup includes them; no new folder or environment variable is required. Run migrations before starting the updated application. Admins manage logos under Administration → Clients → Edit client. Existing client identity rows, integration settings, inventory and photo folders are preserved.

Client card backgrounds require migration `0033_client_backgrounds.sql`. Apply it before starting this build; health checks reject missing background storage or migration records. Optional logos and backgrounds are managed together through Administration → Clients → Edit client and are both included in PostgreSQL backups. Client cards show centered logos over full-card backgrounds, with client names as fallbacks. Workspace navigation remains logo-only.


## Dashboard OnSign connections: migration 0034

Apply `0034_client_onsign_settings.sql` before starting this build. It adds an
empty settings table and a bounded Admin-only setter; existing Sephora inventory,
credentials, environment files and monitoring links are not rewritten. Use the
backup/restore rehearsal and privileged migration-account procedure above.

Administration → Clients → OnSign API manages each client's API token and
organization ID. Blank token keeps the effective token; it is never returned to
the browser. Test connection performs read-only provider requests without saving.
Save applies immediately across processes; no restart is required. Disable affects
only that client. Use server settings restores that client's environment fallback,
including the original Sephora configuration. New clients never inherit Sephora's
account. Email/WhatsApp configuration is unaffected.

Dashboard tokens are AES-256-GCM encrypted with a purpose-derived key from the
existing AUTH_SECRET and authenticated to the client ID. Back up the database and
private AUTH_SECRET together. Changing AUTH_SECRET without a credential migration
makes saved tokens unreadable; restore the original secret or replace each token.
Do not put credentials in Git or diagnostic output. The dedicated integration
suite uses disposable databases and a mocked provider (`npm run test:client-onsign`).


The OnSign API editor also supports **Load organizations**. This authenticated,
same-origin Admin operation uses the draft token or the effective saved/server
token, reads paginated organization names/IDs and does not write settings or
audit events. No organization is chosen automatically. Token edits invalidate
the loaded list; an unavailable current ID remains visible rather than silently
switching accounts. Manual ID entry remains available. This addition requires
no migration beyond 0034. Tokens and upstream error details are never returned.

## Client names and Controller group filters: migration 0035

Apply `0035_client_rename.sql` with the privileged migration account before
starting this build. Use the backup, restored-copy rehearsal, stop, migrate,
build and restart procedure above. Health requires the migration record and its
bounded rename function. The migration preserves existing data rows and extends
the management audit constraint to allow name changes.

Administration → Clients → Edit client includes the client name, logo and card
background. Save changes applies the name and branding in one transaction.
Only enabled Admins can save; duplicate names and stale editor values are
rejected. Renaming changes the display name and records the acting Admin. Client
IDs, slugs, inventory ownership, provider credentials, photo folders and monitor
keys stay the same. OnSign API remains a separate editor. Background alert
workers refresh the displayed name on their next cycle without a restart.

Controller → Groups adds Country, Region / city, Location and text filters within
the chosen group. Show filtered screens applies the matching selection; Show
entire group restores the full group. Editing or clearing draft filters leaves
the wall selection intact until applied. Zero matches cannot become an all-screen
selection. These controls use the existing display API and require no additional
schema change. Existing location browsing and individual screen selection remain
available.

Set `TEST_DATABASE_URL` and run the rename integration suite with
`node tests/client-rename.server.mjs` and the Controller
suites with `node --experimental-strip-types tests/controller-group-filters.mjs`
and `node --experimental-strip-types tests/controller-groups.server.mjs`.

## Personal client-card order: migration 0036

Apply `0036_user_client_order.sql` with the privileged migration account before
starting this build. Use the backup, restored-copy rehearsal, stop, migrate,
build and restart procedure above. Health requires the migration, its new table
and its bounded setter. The migration adds empty preference storage without
rewriting existing client, inventory, account, integration or display rows.

On Choose client, Arrange clients changes only the signed-in account's card
order. Save order persists it across logout/login and devices. Cancel discards
the draft; Reset to A–Z takes effect only after Save order. Administration stays
first for Admins. New clients follow the saved cards; archived clients are
omitted. Client renaming retains position because preferences store stable IDs.
Staff sharing one login share that account's order. No environment, photo path,
OnSign credential or monitor link change is needed.

Drag handles, Move menus and keyboard controls are available only while arranging.
Concurrent saves and tabs belonging to a different signed-in account are rejected
without overwriting a saved order. A conflict requires reloading the page.

Run `npm run test:client-card-order` on the isolated development cluster. Its
fixtures use a separate disposable database; do not run integration tests against
the company database.

## Staff client assignments: migrations 0037 and 0038

Apply `0037_controller_client_access.sql` and `0038_staff_client_access.sql` with
the migration account before starting this build. Existing accounts start with
All clients. Migration 0038 preserves any assignments already saved for
Controllers. Set a staff member's allowed clients under Administration → Users.
Only All clients Admins can manage accounts, workspaces and the common monitor
link. Changes take effect at the next sign-in because saving revokes sessions.

In a restored-copy rehearsal, compare the existing account values. Verify that
accounts from older builds get NULL in the new `controller_client_ids` field
and that assignments saved under 0037 retain their values. Check that a test
Admin and Controller can open assigned workspaces, and that a selected-client
Admin is denied access to Administration. Private monitor keys are preserved.

Older builds can treat staff with saved assignments as unrestricted. Once
assignments are in use, keep affected accounts disabled or the app offline if
rolling back to a build that ignores their assignments.

## Internal complaint alerts

Complaint alerts are off by default. After applying `0039_complaint_alerts.sql`
and `0040_common_monitor_complaint_voice.sql`, configure these values on the
Screen Control server to enable the Sephora pilot:

| Setting | Value |
| --- | --- |
| `COMPLAINT_ALERTS_ENABLED` | `true` |
| `COMPLAINT_ALERTS_MODE` | `pilot` (default) or `all_clients` |
| `COMPLAINT_ALERTS_ORIGIN` | HTTPS origin of the complaint tracker, without a path |
| `COMPLAINT_ALERTS_TOKEN` | Credential issued for complaint alert delivery |
| `COMPLAINT_ALERTS_SOURCE_CLIENT_ID` | Sephora's numeric client ID in the complaint tracker |
| `COMPLAINT_ALERTS_SOURCE_STORE_ID` | Numeric store ID approved for the pilot |
| `COMPLAINT_ALERTS_SCREEN_MAP` | JSON object mapping tracker screen IDs to existing Sephora screen IDs, such as `{"123":"screen-id"}` |
| `COMPLAINT_ALERTS_MONITOR_KEY_SHA256` | SHA-256 of the text of a separate random 64-character lowercase hex key |

Restart Screen Control after configuration. On the internal operator display,
open the common monitor URL with the alert key added to the fragment as
`/monitor?scope=all#key=<common-key>&alerts=<alert-key>`. Keep the source token
in the server configuration and the alert key in the designated internal link.
Use the existing URLs on regular monitors and OnSign players. A newly opened
operator monitor starts at the latest event and shows new complaints from the
mapped Sephora screens even when the common wall is displaying another client.
With the integration enabled, `/api/health` checks the local complaint migrations,
schema and write permissions. The collector retries an alert that could not be
saved before advancing to later complaints. A failed acknowledgment can be
retried with the same event ID.
The **Complaint voice alerts** switch in Wall Controller defaults to off and is
saved for the shared wall. The operator display follows the switch on its next
poll. Test speech on the actual OnSign player after restarting it, since the
player's browser may require interaction before allowing speech. Complaint
banners continue to show when speech is muted or unavailable.
Turn off complaint alerts by setting `COMPLAINT_ALERTS_ENABLED=false` and
restarting Screen Control.

For a central wall authorized to see every client's complaints, configure
`COMPLAINT_ALERTS_MODE=all_clients` and set `COMPLAINT_ALERTS_ALL_CLIENTS_MONITOR_KEY_SHA256`
to the digest of a new 64-character lowercase hex alert key. Use the new key
in the central wall's `alerts` fragment. The central wall shows each new alert
it receives from every client and store, with the same popup and voice settings.
The pilot client ID, store ID, and screen map apply in Pilot mode.

If needed, set `COMPLAINT_ALERTS_ALL_CLIENTS_SCREEN_MAP` to a JSON object keyed by
`Laravel client ID:store ID:screen ID`, for example
`{"42:105:307":{"clientId":"client-slug","screenId":"screen-id"}}`.
A matching tile is outlined while the popup is visible when that tile is on the
current wall page. Every new alert still gets a popup without a mapping.

Coordinate mode changes on both servers. Stop the current collector before
changing the complaint tracker's mode, then start one Screen Control consumer
for that feed by setting the matching mode on Screen Control and restarting it.
Share the central wall link with operators authorized to see all clients' alerts.

After building, set `TEST_DATABASE_URL` and run `node tests/complaint-monitor.server.mjs`.
It creates a disposable
database and replaces the complaint tracker connection with a local fixture.

## Monitoring wall after inventory deletion

Deleting the active group, location, region, or country, or deleting the last
individually selected screen, leaves the wall empty until the Controller makes
another selection. When rehearsing a release, verify that both the client and
common monitor links show zero screens after the deletion. This fix uses the
existing `display_state` storage and requires no additional migration.

The application stores an empty wall as `"screenIds":[null]`. The previous build
(`0ab6ee1`) reads this as a selection that matches zero screens. If you roll back
only the application, use the previous Controller to choose a group or location
or apply a filtered group selection before changing rotation or deleting more
inventory. The previous build can reject rotation changes with the empty state
and can clear the empty filter during a later deletion. Keep the existing
backup and rollback procedure above.
