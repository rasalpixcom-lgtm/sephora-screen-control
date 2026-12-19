# Sephora Screen Control

Central screen management with three workspaces:
- Admin: countries, regions, locations, screens, groups, accounts, activity, and reports.
- Controller: choose the shared wall selection and page rotation.
- Monitor: read-only live-preview cards, using a private OnSign link or staff session.

## Stack

Standard Next.js + React + TypeScript, Node.js 24 LTS, PostgreSQL, Drizzle ORM, and Better Auth. The application does not require Cloudflare Workers, D1, Sites hosting, or ChatGPT sign-in.

## Local use

Configure .env.local using deploy/server.env.example. Install dependencies and apply migrations:

```powershell
npm ci
npm run db:migrate
npm run dev
```

The development URL is http://127.0.0.1:5174. Other projects' ports 5000 and 5173 remain available. The migrated local PostgreSQL database uses port 55432 in the separate sephora-server-postgres Docker container. Its credentials are stored in ignored local files.

The current production-mode LAN test server supports http://localhost:5174 on this PC and http://192.168.2.131:5174 from other devices. See LAN-TESTING.md for the explicit login origins and scoped firewall configuration.

For a production build:
```powershell
npm run build
npm start
```

The build includes a standalone Node server and its static assets. Run db:migrate before starting a new release. Set HOSTNAME and PORT in .env.local; production defaults are documented in deploy/server.env.example.

## OnSign device details

This optional, read-only integration links an existing screen to an OnSign player. It does not modify OnSign devices or change preview monitoring or alert rules.

1. Create a read-only API access key in OnSign with `player:read` permission and confirm API access is enabled for your organization.
2. Add `ONSIGN_API_TOKEN="your-token"` to the server's private `.env.local`. Never use a `NEXT_PUBLIC_` name or commit the token.
   The server finds the unique organization named **Sephora** (matching the whole name, ignoring letter case and outer spaces) across the token's organizations. It uses that organization's ID for every player-list and device-detail request, never the account's default organization. Missing, ambiguous or inaccessible organizations produce an error, without falling back to another brand.
   Optionally set `ONSIGN_ORGANIZATION_ID="sephora-organization-id"` in `.env.local` to pin the selection to its stable ID. This takes precedence over name discovery and continues working after a rename. Use only the intended Sephora organization's ID, then restart the server. Organization discovery is cached for five minutes; changes to credentials or the configured ID invalidate cached data.
3. Apply the new database migration with `npm run db:migrate`, build, and restart the server.
4. In Admin → Screens → Add/Edit, search for and select the matching OnSign player. The link is optional; existing screens continue working without it.
5. Select **Details** beside Preview link to open the screen's dedicated Admin page. Overview shows connection, last contact, downloads and diagnostics. Expand the device/software, network, schedule, location and management/license cards for all documented player fields, including serial number, MAC address, tags, custom attributes and notes when reported. Use **Back to screens** to return to the list. The page can be bookmarked or opened in a new tab. Refresh reloads the view; shared results are cached for up to one minute. The player selection list is cached for five minutes.

Alerts, existing screen captures, player groups and published playback loops load only when opened. Lists fetch 20 records per page; use **Load more** for additional records. Group content is available inside its group entry, with membership checked against the linked player. Published content requires `content:read` in addition to `player:read`; a section permission error does not hide the basic device information. The six playback loops include read-only trigger/action metadata. Content and trigger URLs are displayed as text and never executed. Saved captures have an explicit HTTPS download link; the page does not request new captures or load their images automatically. Published assignments do not prove current playback, and nested playlists are shown as assignments rather than recursively expanding the media library.

The token stays on the server. Only Admins can fetch device details. Missing information is shown as not reported, zero and false values are preserved, and API failures show unknown connection status rather than marking the device disconnected. Schedule times use the player's local time zone; other timestamps are labelled GST. Empty working-exception ranges mean no working hours on that date. One player can be linked to multiple screens when it drives multiple displays. Select **No player linked** to remove an association.

The Details page shows reported download progress and the last completed download in Overview. Content & downloads shows the last content or settings change and elapsed download timing. Published loop items offer HTTPS media links when OnSign supplies them. These open OnSign server copies, not files retrieved from the player; the browser may display or download the media. Campaigns, playlists and items without a download URL have no file link. Published assignments and 100% progress do not prove the current playback or an exact device cache inventory. Expired links can be refreshed through Refresh section (API results are cached for up to one minute).

Connection status describes communication with OnSign, not physical TV power or correct playback. The existing preview link and preview alerts remain separate. No scheduled OnSign polling or new alert behavior is added.

Official API references: [requests and authentication](https://app.onsign.tv/developer/guides/calls/), [player schema](https://app.onsign.tv/developer/reference/query/).

Verification: `npm run test:onsign` exercises the API client and production server using mocked OnSign responses and a disposable PostgreSQL database. `npm run test:auth` also covers absent credentials, permissions, mapping validation, and older-client compatibility. A real account check is still needed after configuring the token.

## Screens PDF report

Admin → Screens has **Download PDF** beside the result count. It exports every screen matching the current search and country, region, and location filters. The report lists saved inventory details, preview-link status, linked OnSign player ID, and whether a photo is saved. When one country is selected, its name appears in the heading instead of repeating in every row. It does not include photos, preview URLs, API credentials, or live device status. Only Admins can download it.

## CMS Support

Admin → **CMS Support** records content/campaign updates and creates client **CMS Upload Report** PDFs. Each update has content and campaign names, a screen category, received/missing-file/scheduling timestamps in GST, playback dates, an optional approver, a required Prepared by name, client remarks and internal notes. Select up to 500 existing screens using existing groups, country, region, location and text filters. Group and location filters combine. Add screens from one group, switch groups and add more; overlapping screens are included once. The saved update records the selected screens, not a live group assignment, so subsequent membership changes do not alter it. Each screen has independent manually confirmed network, scheduling and playback statuses, a playback-check timestamp and client remarks. Bulk changes apply only to selected result rows. A verified playback result requires a check time; a Scheduled result requires a scheduling-completion time. These records do not publish content to OnSign or infer playback from a live preview.

Records open in view mode with Edit, Save and Cancel. Concurrent edits are rejected, and inventory names are preserved in saved records even when screens are renamed or removed. Search updates by content/campaign/category, country, location, scheduling status and overlapping playback dates. Lists show 25 records per page. Images accept one private JPG/PNG/WebP up to 5 MB using the existing re-encoding and metadata stripping rules. CMS images are stored in PostgreSQL, so they require no new filesystem folder or permissions.

Each screen can follow the campaign end date, have its own end date, or have no end date. The **Upcoming**, **Active** and **Expired** labels use the scheduled playback dates in GST and appear in CMS Support and PDFs. The recorded network, scheduling and playback verification results remain visible, including after the playback period ends.

**Change history** records saved revisions to the campaign details, linked request details and content image, with the editor, GST timestamp and previous and revised values. History starts when its database migration is applied. Per-screen edits remain in the screen results. The campaign cancellation action has been retired. The Prepared by field retains saved values from the former Resized by field. Complete any missing preparer name before saving the update or creating a new PDF. Existing finalized reports remain available.

An optional **Content video URL** adds a manual-play video beside the photo in view mode, stacking below it on small screens. Use a direct browser-compatible video URL over HTTPS. The client PDF includes a clickable **Watch content video** link to that URL. External videos remain hosted at their source, so expiring links still expire. A draft created from a Content Request also links the original from the app's private Media Library.

**Preview PDF** opens a draft with campaign details, image and screen status table. **Finalize report** saves a fixed numbered PDF revision; download it under Finalized reports. Repeating finalization without saving changes returns the existing revision, even after a playback period changes with the calendar. Preview PDF uses the current GST date. Later edits do not change earlier reports. Client PDFs exclude internal notes and per-screen playback-check times; those check times remain in CMS Support. Reports use GST, repeated table headings, wrapping text, report references and page numbers. Nothing is emailed or sent to the client automatically. Final reports and content images are included in PostgreSQL backups.

Apply all migrations through `0067_cms_change_history.sql` using `npm run db:migrate` before starting this release. Admin access is required for the page, records, change history, images and PDFs. `npm run test:cms` validates data and runs the real production API against a disposable PostgreSQL database; run it on the development test cluster after a build, not on the company database. Its PDF regressions use Python with pypdf/pdfplumber; set `PDF_TEST_PYTHON` to the appropriate Python executable when needed.

## Client Content Requests pilot

Run the database migrations, then create a **Client Uploader** in **Administration → Users** and assign the pilot client. The uploader can upload MP4 videos to **Media Library** and submit a **Content Request** with playback dates in GST and specific screens. The picker shows exact video sizes from uploaded files. Video matching uses the saved playback resolution for LED, LCD and Video Wall screens. For LCD and Video Wall, the picker warns when dimensions in the screen name differ from the saved playback resolution. When playback resolution is blank, LED matching uses a single clear size from the recorded screen resolution or the name. If both supply dimensions, they must agree. LCD and Video Wall matching can use a single clear size from the name. The picker flags unknown or conflicting sizes for review.

**Admin → Content Requests** shows submitted requests within the selected client. Staff can send a review note back to the uploader and create linked **CMS Support** drafts for matching screens. If a linked screen is still pending and has no recorded work or finalized report, enter a review note and choose **Release pending screens for correction**. Saved correction drafts are available to the assigned uploader. The team sees the last submitted request and linked screen results until the uploader resubmits. Then create CMS drafts for the corrected assignments.

If the assigned uploader is unavailable, choose **Request changes**, then **Reassign request** to hand the request and its saved correction draft to another enabled uploader for that client. Admins can also filter for **Drafts needing reassignment** and assign an unsubmitted draft whose uploader no longer has access. The draft then appears in the new uploader's private list. Staff publish videos in their CMS and record scheduling and playback in CMS Support. The request displays each screen's progress from its linked draft.

The local pilot defaults to 1 GiB per video and 10 GiB of active or reserved video per client. Set `CONTENT_VIDEO_MAX_BYTES` and `CONTENT_VIDEO_CLIENT_MAX_BYTES` to change those limits. Administrators can remove unused videos and incomplete uploads in **Content Requests → Media library**. With a private `CONTENT_VIDEO_ARCHIVE_DIR` on a separate volume, select **Archive video** for originals used exclusively by past requests or updates. This frees active storage after verification and keeps existing downloads available. Upload a new copy to use an archived video on another request.

Store active originals and incomplete uploads in a private persistent `CONTENT_VIDEO_DIR`. Create an empty `.content-video-active` file on that mounted volume. Locally the unset setting defaults to `uploads/content-videos`. Back up both video folders with the database. Select the identical file to resume an interrupted upload. Incomplete uploads started before full-file verification must be discarded and restarted from Media Library. Test this with the largest representative video before opening the pilot to clients.

## Screen hardware inventory

**Screen Details PDF:** open a screen and choose **Download PDF**. The admin-only report uses saved hardware details for the selected screen type, PPM inspection, location details and screen photos. **Include location photos** is optional and starts unchecked. Photos retain their proportions; missing photo files show an unavailable message. Reports are generated on demand with GST time and page numbers; they do not change saved records or require a new migration. Run `npm run test:screen-details-pdf` for PDF layout and isolated server checks (PDF checks require Python with pdfplumber and pypdf; set `PDF_TEST_PYTHON` to its executable if needed).

Screens have an optional **Screen type**: LED, LCD or Video Wall. Set it in Add/Edit screen and view it in Hardware inventory. Existing screens remain **Not specified** until selected. Changing the type preserves all hardware sections and photos. Apply the additive migration `0016_screen_type.sql` with `npm run db:migrate` before starting this version.

Admin → Screens → Details has a **Hardware inventory** tab for LED display, LED controller, media player, and power/network installation records. It works even without a linked OnSign player. Each section opens in view mode and has its own Add details/Edit, Save, and Cancel controls. Unsaved edits prompt before switching tabs or sections. These manually recorded details are separate from the live OnSign device data. The **Maintenance** tab is an empty placeholder for future work. One record per hardware section is supported for each screen.

LED display records support installation date, installer, module type (COB/SMD/RGB), module batch, manual width/height in mm and total area in m². These measurements use the existing snake_case keys (`width_mm`, `height_mm`, `total_sqm`) and accept optional non-negative decimals. **Screen resolution (px)** records the physical LED pixel dimensions. **Playback resolution (px)** records the video canvas, which can have different dimensions. Enter either optional resolution as width × height. Physical dimensions and area are never calculated from resolution or pixel pitch. The size diagram uses the entered positive width/height and shows the entered area if provided. Legacy calculated fields are hidden, not converted into manual measurements. No extra migration is required.

LED controller records also support sending card serial number, hub card model, video input (HDMI/DP/DVI/SDI), RGB colour mixing test result, rack cleaning, NovaLCT connection and sending card labelling. The three Yes/No fields start unspecified and can be cleared. Existing controller keys are retained; new fields use the survey keys and existing hardware JSON storage. No additional migration is needed.

Media player details and the optional Media player photo are available for LED, LCD and Video Wall screens. Media player records also support connectivity (LAN/Wi-Fi/4G), installation date, installer and labelled status (Yes/No). These fields are optional, use the survey keys and can be cleared. Existing media player details and the independent OnSign link are preserved. No additional migration is needed.

The **LCD TV** section supports TV model, size in inches (optional non-negative decimal), playback resolution in pixels, manufacturer and installer. Enter playback resolution as width × height, for example `1920 × 1080`. It is optional and uses the existing hardware record. The LCD TV section appears only for LCD screens. Changing the screen type hides sections that do not apply while preserving their saved records. Apply migration `0017_lcd_hardware.sql` with `npm run db:migrate` before starting this version. It expands the permitted section names without changing existing hardware values.

The **Video Wall** section supports TV model, display quantity, free-text layout, size and resolution per display, playback resolution, total width and height in mm, manufacturer and installer. The optional **Playback resolution (px)** records the MP4 dimensions the wall's playback setup expects. Enter the configured width and height as positive whole pixels, for example `1366 × 768` for a wall that accepts that upload size. Quantities and physical measurements accept non-negative decimals as specified by the survey. The card appears only for Video Wall screens. Changing the screen type hides sections that do not apply while preserving their saved records. Migration `0018_video_wall_hardware.sql` adds the Video Wall section, and the playback field uses that existing hardware record.

Apply migration `0011_screen_hardware.sql` with `npm run db:migrate` before starting this version. Hardware records are stored in PostgreSQL, removed when the screen is deleted, and editable only by Admins. Concurrent edits to the same section return a conflict instead of overwriting newer information.

The **Notes** tab holds one shared, multiline note per screen. It opens in view mode, has Add note/Edit, Save, and Cancel controls, and shows when a saved note was last edited. Notes save independently of hardware and OnSign data. Apply migration `0012_screen_notes.sql` with `npm run db:migrate` before starting this version. Only Admins can view or edit notes; concurrent edits return a conflict instead of overwriting newer text.

The **Remote access** tab stores an optional TeamViewer ID and AnyDesk ID or alias per screen. Admins can view, copy, edit, or clear these values using Edit, Save, and Cancel. Unsaved changes prompt before leaving, and concurrent edits return a conflict. Apply migration `0014_screen_remote_access.sql` with `npm run db:migrate` before starting this version. IDs are stored separately from Notes and OnSign data and removed when the screen is deleted. Passwords are not stored and remote sessions are not launched.

## Physical screen photos

Admin → Screens → Add/Edit supports one optional JPG, PNG or WebP photo up to 5 MiB and 50 megapixels. Choose a file to add/replace it, or use Remove photo. Save commits the photo together with the screen; Cancel leaves the saved photo unchanged. Undo photo change restores the saved selection. An older client that omits photo fields preserves the existing image. Concurrent photo changes return a conflict rather than silently overwriting a newer upload.

The Details page shows a small thumbnail and opens the larger image only when clicked. Images retain their proportions, support Escape/Close and keyboard focus restoration, and work without an OnSign player link. Viewing and uploading photos require Admin access. Photos are not public URLs or part of the monitoring wall.

Run `npm run db:migrate` before starting this version (migration `0010_screen_photos.sql`). The application re-encodes images as WebP, applies camera rotation, strips metadata, limits the larger image to 2400 × 2400 and generates a thumbnail within 320 × 240. It does not keep the original upload.

`SCREEN_PHOTO_DIR` optionally sets an **absolute private storage folder**, writable by the server account. The default is `uploads/screen-photos` under the project/server root, including when Next runs from `.next/standalone`; photos stay outside the replaceable build folder and Git. For production, prefer an explicit folder such as `C:/Apps/SephoraData/screen-photos`. Do not serve this folder publicly. Back up the photo folder **together with PostgreSQL** while the application is stopped, and preserve it when updating or moving the application. Database-only backups do not include photos. Replacement/removal and screen/parent deletion clean up obsolete photo files after successful database commits.

Locations can hold up to five labelled reference photos. Add, remove, label or reorder them in **Add/Edit Location**, and open the gallery from the **Locations** list. Images use the same private JPG/PNG/WebP conversion and 5 MB per-file limit as screen photos. `LOCATION_PHOTO_DIR` can set an absolute private storage folder; otherwise files live in `uploads/location-photos` outside `.next/standalone`. Back up this folder together with PostgreSQL. Deleting a location or its parent removes its gallery files after the database change succeeds.

Verification: `npm run test:screen-photo` covers storage, image conversion and bounded upload parsing; `npm run test:onsign` includes authenticated photo upload, private serving, replacement/removal, validation failures and compatibility with ordinary edits.

## Authentication and data

See AUTHENTICATION.md for roles and first Admin setup. The local accounts and inventory have been migrated to PostgreSQL with their existing password hashes. Sign in again with the same credentials. The original SQLite data remains unchanged.

For an OnSign player, create the single private monitor link in Admin → Settings. Paste the full link into OnSign once. It requires no interactive login. Replacing the link revokes its predecessor; only the random key's hash is stored. Apply the new monitor-access database migration before starting this release.

The monitoring wall always uses its dark black-and-green palette, including startup and error screens. It has no appearance menu and ignores previously saved wall appearance preferences. Admin and Controller retain their own light/dark options.

For supported `https://app.onsign.tv/embed/...` links, cards render OnSign's incoming images directly rather than embedding/cropping its viewer. A 30-second image watchdog automatically reconnects if no successfully decoded images arrive, even if the socket remains open. Heartbeats and capped retry delays handle interruptions; returning to the tab or regaining connectivity also reconnects. The previous minute-based iframe refresh has been removed. After 60 seconds of visible preview time without a decoded image, a burgundy warning with the company character replaces the preview. The warning clears automatically when an image returns. Missing-image progress survives page rotations, pauses off-page, and resets when the monitor reloads. Only the current page's browser previews connect. Unavailable cards show the saved incident duration and start time in GST. Duration uses the API server clock at minute precision, refreshed by the existing three-second state poll, so display-device clock errors do not change it. The monitor header counts all screens in the selected view using the server checker, including other rotation pages. All locations shows per-country counts; country, region, location, group, and individual selections show their own totals. Unchecked or stale previews and unsupported providers are listed separately from previewing and unavailable screens. Missing links are excluded from those status counts and can be managed in Admin. Header data is polled every three seconds; preview detection follows the existing server check schedule. Admin → Countries supports an optional abbreviation (up to 12 characters, unique without regard to casing), such as UAE or KSA. Monitor country badges use it and show the full country name on hover; Admin, Controller, and Reports keep the full name. Leaving the abbreviation empty restores the full-name badge.

Controller → Preview issues lists server observations across the entire inventory, with quick status filters, country/region/location filters, search and up to 20 rows per page. More filters provides other statuses; Details shows exact timestamps in GST. Pagination appears only for multiple pages, and the Controller keeps a stable layout when scrollbars appear. Opening the tab or changing filters does not change the wall. Show issues on wall displays the current filtered failures; Show on wall displays one screen. Recovery removes a screen from the unavailable list on the next successful server check, without automatically changing an existing wall selection.

The Node server adjusts from three to 48 concurrent OnSign preview checks per client. Each check waits up to 30 seconds for a decoded image. The usual recheck interval is 60 seconds and shortens for large inventories. Results older than three minutes become unknown. Missing and unsupported URLs have separate categories. Controller observations start fresh after a restart, and report incidents and last successful checks persist in PostgreSQL. The server needs outbound WSS access to `app.onsign.tv`. Server or network problems can affect several previews together. These observations track preview image delivery.

Admin → Reports defaults to all current unresolved preview incidents lasting 20 minutes or more. Separate ranges cover 20 minutes to under 1 hour, 1 to under 2 hours, 2 to under 3 hours, 3 to under 5 hours, 5 to under 10 hours, and 10 hours or more. Lower limits are inclusive and upper limits exclusive: exactly 2 hours belongs only to the 2-to-under-3-hour range and All. Dropdown filters update immediately; literal text search updates after a 300-millisecond pause. Filter changes reset to page one, and Clear filters restores the defaults. Results are ordered longest first with 25 rows per page. The page refreshes every minute and keeps existing rows visible during updates. Download PDF is available once the selected filters finish loading and exports the same range and filters across all pages (up to 5,000 screens), with GST timestamps, continuous serial numbers, the PIXCOM logo and repeated table headings. Checks older than five minutes are marked Verification delayed; periods without server checks are not proof of continuous physical-player downtime.

Apply all migrations, including `0004_preview_incidents.sql` and `0005_country_short_names.sql`, through `npm run db:migrate` before starting this release. Tracking begins with the first failed server check after deployment; earlier history cannot be reconstructed. Successful checks resolve incidents. Replacing/removing a preview link closes its old incident; missing and unsupported links are excluded. Deleted screens remove their incident records. Report APIs and PDF exports require an Admin session and never include private preview URLs or tokens.

This adapter uses the image protocol served by OnSign's public embed viewer, not a guaranteed versioned API. Test it on the actual OnSign player and final hosting domain; provider protocol changes may require an adapter update. The display device needs outbound HTTPS/WSS access to `app.onsign.tv`. Other providers' URLs still use iframes. Receiving images confirms preview freshness, not physical player health; an offline source cannot be repaired by reconnecting.

`npm run db:import` imports a SQLite file into an empty PostgreSQL database using the migration connection. It does not copy sessions. Never point tests or imports at a production database without reading their requirements. [Windows Server deployment](SERVER-DEPLOYMENT.md#existing-data)

## Email alerts

Admin → Settings → Email alerts lets Admins choose recipients, the unavailable duration, a grouping window, and optional recovery emails. Alerts start disabled. Defaults are 20 minutes unavailable plus a 5-minute grouping window: the first qualifying preview starts the window, and other qualifying previews join that email. A preview that recovers before sending is excluded. Emails include screen names, locations, durations, and GST timestamps. Missing and unsupported preview links and stale observations do not qualify.

Settings has four tabs: Email alerts, WhatsApp alerts, Monitoring (private monitor link and monitor overview), and Account security. Switching tabs preserves unsaved alert edits; refreshing restores the selected tab but discards unsaved edits. Delivery history initially shows the latest three entries, with an option to expand the latest ten. Failed, unconfirmed and partially accepted deliveries offer expandable details. Tabs support arrow keys, Home and End, and wrap on narrow screens.

**Send current alerts now** in Email alerts sends a manual report using the saved sender and recipients. Save edits first, review the current screen/recipient counts, then confirm Send now. It includes currently confirmed unavailable previews regardless of the alert duration, grouping window or previous automatic notification, and works even when automatic alerts are disabled. Missing/unsupported links, stale or future-dated observations, recovered previews and obsolete sources are excluded. If screens or saved recipients change before sending, review a fresh confirmation. Manual sends have a database-backed one-minute rate limit, appear separately in delivery history, and never alter the automatic incident queue or notification timing. No email is sent for an empty list. Manual emails support up to 500 screens and do not automatically retry; check delivery history/inboxes before retrying an unconfirmed send. Apply `0007_manual_email_alerts.sql` with `npm run db:migrate` before starting this version.

Configure the Gmail sender in the server's private `.env.local`:

```dotenv
ALERT_EMAIL_USER=your-address@gmail.com
ALERT_EMAIL_APP_PASSWORD=your-google-app-password
```

Use a dedicated sender account and a [Google App Password](https://support.google.com/accounts/answer/185833?hl=en). App Passwords require 2-Step Verification and may be unavailable for some account policies. Never commit the password or enter it in the browser. Gmail credentials are read only on the server; recipients are editable in Admin Settings. The server needs outbound access to Gmail SMTP on port 465.

Apply `npm run db:migrate`, rebuild, and restart the server. Save recipients, send a test email, check the inbox/spam folder, then enable alerts. “Sender configured” means credentials are present; an accepted delivery means SMTP accepted the message, which does not guarantee inbox delivery. Recipient addresses use BCC.

The background worker runs while the Node server is running, even when no browser is open. Current qualifying outages are included after enabling alerts. Successful notifications are recorded per incident to avoid repeats; a later separate outage can alert again. Definite delivery failures retry with increasing delays capped at 60 minutes. An interrupted send with an uncertain outcome is recorded as Unconfirmed and is not automatically repeated; check recipients' inboxes before taking further action. Partial acceptance is recorded without resending to everyone. Recent deliveries appear in Settings. Recovery emails are optional and only cover previously notified incidents with fresh successful checks.

## WhatsApp alerts

Admin → Settings → WhatsApp alerts has independent controls for up to 20 individual recipient numbers, the unavailable duration, grouping, optional recovery messages, test PDFs and **Send current alerts now**. Alerts default to disabled with a 20-minute threshold and 5-minute grouping window. Include country codes, such as `+971501234567`; spaces, parentheses and hyphens are normalized. Local numbers and group/chat identifiers are rejected. Only Admins can view or change recipients or send messages.

Configure UltraMsg in the server's private `.env.local`:

```dotenv
ULTRAMSG_INSTANCE_ID="instance8591"
ULTRAMSG_TOKEN="your-private-ultramsg-token"
```

Keep the token on the server; never commit it or enter it in Settings. The instance must be linked/authenticated in UltraMsg using its WhatsApp QR setup, and the server needs outbound HTTPS access to `api.ultramsg.com`. Automatic/manual alerts and tests use [UltraMsg's document endpoint](https://docs.ultramsg.com/api/post/messages/document) with a PDF encoded directly in the POST body and a short caption. Recovery updates use the chat endpoint when all screens fit in one message and the document endpoint for larger batches. No token or private preview URL is included in the message or request URL.

Apply all migrations, including `0007_manual_email_alerts.sql` and `0008_whatsapp_alerts.sql`, rebuild, and restart the Node server. Save your number, press **Send test PDF**, and confirm the attachment opens in WhatsApp before enabling automatic alerts. “API configured” confirms environment values are present, not that the instance is authenticated. “Accepted / queued” means UltraMsg accepted the request; it can queue messages while its instance is disconnected. Delivery receipts are not polled, so actual phone delivery is a separate check. The local automated tests use fake credentials and a loopback provider and do not contact UltraMsg.

The durable worker runs without a browser, checks its queue every 10 seconds, and handles up to three recipient jobs per pass. It batches database queue additions and revalidates saved numbers, preview source and fresh server observations before sending. Each qualifying outage is notified once per recipient. Adding a new number includes current qualifying outages after that number's grouping window; it does not forward an old message. Removed numbers are excluded from pending sends. Re-adding a number with a cancelled, unsent current outage restarts its grouping window; accepted notifications are not repeated. A new outage can notify again. Recovery messages cover only accepted outage notifications with a current successful preview check; an older recovery is excluded after a newer outage starts. Email timing, recipients and delivery queues stay independent.

Test and manual buttons use the saved numbers and have separate persisted one-minute cooldowns. Manual reports work with automatic alerts disabled and bypass the threshold, grouping and prior notification status. Review the current screen/recipient counts before confirming. Changed recipients/screens require a new confirmation, and previews recovered before dispatch are excluded. Empty reports are not queued. Manual reports do not consume the automatic outage queue. Automatic and manual notifications include a short caption and a branded portrait PDF with screen/country totals, longest outage, numbered rows, full locations, durations, GST timestamps, repeated headings and page numbers. PDFs are generated in memory using the existing PDF library and assets; no public download URL is created. Test PDFs contain clearly marked fictional data. Recovery PDFs list every screen in the batch with its recovery time and outage duration. Manual PDFs support up to 5,000 screens; larger requests are rejected with guidance to narrow the report. Automatic alerts split larger queues into batches of up to 5,000 screens without dropping remaining entries. Attachments are capped at 7 MB of PDF bytes to stay below UltraMsg's 10,000,000-character base64 limit. Oversized or failed PDF generation is reported as a definite local failure without attempting a provider send or text fallback. Document uploads have a 30-second timeout; uncertain requests retain the existing duplicate-prevention behavior.

Recent history shows the latest three recipient delivery entries, with expansion to ten. Explicit automatic rejections retry only the failed number, with increasing delays capped at 60 minutes. Accepted numbers are not resent. Interrupted or ambiguous requests become **Unconfirmed** and are not automatically repeated; check UltraMsg/WhatsApp before sending again. Manual and test failures are recorded without automatic retries.

## Windows Server and other hosts

See SERVER-DEPLOYMENT.md for Windows/IIS, HTTPS, service startup, database configuration, backups, first setup, and other Node.js hosting options. The old chatgpt.site URL remains a previous Cloudflare-backed publication; this server migration is not deployed there.

## Verification

Build the app and set `TEST_DATABASE_URL` to a disposable PostgreSQL cluster on an explicit loopback test port. Use its `/postgres` maintenance database with a fixture login that can create and drop test databases. The fixture URL must omit connection options and use a port other than `5432`, `55432`, or `55433`.

See CODE-REVIEW.md for the latest review, test results, browser checks and backup restoration results. Run `node tests/preview-health.mjs` for the server checker regression suite. Actual company-server verification of new releases remains a rollout step.

The current development regression commands are:
```powershell
npm run lint
npm run test:client-fetch
npm run build
$env:TEST_DATABASE_URL = 'postgresql://fixture_user:fixture_password@127.0.0.1:55434/postgres'
node --experimental-strip-types tests/network-origin.mjs
node --experimental-strip-types tests/screens.logic.mjs
node --experimental-strip-types tests/onsign-stream.mjs
node --experimental-strip-types tests/location-filters.mjs
node tests/preview-health.mjs
npm run test:auth
npm run test:activity
npm run test:reports
npm run test:email-alerts
npm run test:whatsapp-alerts
npm run test:whatsapp-pdf
npm run test:import
```
The PDF layout/content suite additionally needs a Python installation with `pypdf` and `pdfplumber`; set `PDF_TEST_PYTHON` to its executable when it is not the default `python`. These are development-only verification tools, not application runtime dependencies.

Run these in the development checkout. The npm test commands use `TEST_DATABASE_URL` for the isolated PostgreSQL suites. The application and the `db:migrate` and `db:import` commands continue to use `.env.local`.

The legacy build directory, Sites scripts, D1 schema/migrations, and .openai metadata document the previous deployment and are not part of the active server runtime.

Shared location details: Add/Edit location stores optional address, paired GPS latitude/longitude, store contact name/phone/email, working hours and access notes. Locations have a Details view; data is shared by their screens and restricted to administrators. Migration `0019_location_details.sql` adds separate versioned records without changing existing inventory or photos. Omitted details are preserved; concurrent detail edits return a conflict.

Screen photos: Screen details has a Photos tab with Screen front, Serial number labels, and Issues / damage. Each category holds one JPG, PNG or WebP up to 5 MB, with private viewing, replacement and removal. The front category uses the existing screen photo. Migration `0021_screen_reference_photos.sql` adds the two extra categories; run `npm run db:migrate` before starting an updated server. Files use the existing `SCREEN_PHOTO_DIR` and remain covered by the screen-photo folder backup. Photo changes are recorded in Activity and stale edits return a conflict.

LED screens additionally show Back & cabling, Looping diagram, Sending card, Media player, and Power & network (eight categories total). Migration `0022_led_reference_photos.sql` expands the allowed categories. Stored photos are preserved when a screen type changes; categories that do not apply are hidden and cannot be edited until the type is restored.

LCD screens have Connection diagram and Media player (five categories total). Video Wall screens have Back & cabling, Loop diagram and Media player (six categories total), sharing the cabling/loop storage with LED so type corrections retain those photos. Migration `0023_lcd_video_wall_photos.sql` adds connection-diagram storage. All categories use the same private uploads, one photo up to 5 MB per category, and existing screen-photo backup folder.

Hardware inventory follows the selected screen type in both view/edit modes and the API: LED exposes LED display, Sending card & controller, Media player and Power & network; LCD exposes LCD TV and Media player; Video Wall exposes Video Wall and Media player. The same sections are accepted by survey text import and exported before PPM inspection in screen PDFs. No additional database migration is required. Unspecified screens require a type before hardware entry. Type changes hide unrelated sections without deleting their records, and returning to the original type restores its saved details. Save validation is serialized with inventory type changes.

Survey import: In Screen details, choose Import survey details and paste one screen's Field Survey Copy fields text. Preview compares the survey with the selected screen, including its location and type. Filled survey values targeting empty fields are selected by default; replacing existing values requires explicit field selection. Blank fields do not erase saved data. Confirm the target screen, any type change, and reviewed warnings before saving. Name/resolution discrepancies and PPM Pass/Fail inconsistencies are flagged for review. Multiline PPM findings/actions are preserved. LED pixel width/height become the resolution; physical measurements and total area are imported exactly as entered, without deriving them from resolution or pitch. Hardware, type and current PPM updates save atomically and appear in Activity. Stale previews require a new preview. No photos, location details, screen names or live OnSign settings are imported. No additional database migration is needed for this importer. Verify with `npm run test:survey-import` after building (uses a disposable development database).


### Clients and shared access

The account roles are **Admin**, **Controller** and **Client Uploader**. In **Administration → Users**, an All clients Admin can give Admins and Controllers **All clients** or **Selected clients** access. All clients includes future clients and remains the default for existing users. Assign each Client Uploader at least one client for Content Requests. **Switch client** returns to the cards available to the signed-in account. The **Administration** card is for All clients Admins.

**Admin** manages inventory, settings and the private monitor links of accessible clients. Only an All clients Admin can manage accounts, client workspaces and the common monitoring link. A **Controller** controls the selected client's wall and can view its monitor. Account edits, disablement and revocation invalidate sessions. At least one enabled All clients Admin must remain. Only All clients Admins can see account changes in Activity. Those changes appear under the selected client, or under Sephora when there is no valid client selection.

Migration `0037_controller_client_access.sql` adds Controller assignments. `0038_staff_client_access.sql` extends the same setting to Admins and preserves Controller assignments. Apply both in order before starting this release. Private monitor links continue to use their independent read-only access keys.

The Clients page creates an empty workspace by name, available immediately to staff with All clients access. It provisions a restricted database role and independent disabled alert settings; it copies no Sephora inventory, credentials or photos. Client creation is recorded in `client_management_activity`. The server checks for an enabled All clients Admin and serializes creation. Runtime roles cannot provision arbitrary roles or directly change this audit trail. Client renaming, archiving and provider-configuration UI are outside this step.

Optional client logos can be added when creating a client or changed through **Administration → Clients → Edit branding**. PNG, JPG and WebP files up to 2 MB are validated and converted to a small WebP, preserving proportions and transparency. Logos appear on the client cards, Admin sidebar and Controller header; the client name and a fallback icon remain available. Upload/removal is Admin-only, version checked and audited by individual account. Migration `0031_client_logos.sql` adds separate branding storage without rewriting existing client records or photo files. Logos are stored in PostgreSQL and included in the database backup; no extra upload directory or environment setting is needed.

### Client data boundaries

Shared staff access does not mix client records. A signed, login-bound selection cookie determines the client; `X-Client-Id` is only a stale-tab guard. Switching clients in one tab makes writes from an old tab fail until reloaded. Disabled accounts and archived clients are rejected.

Each request/worker has a separate client context and database pool. All 22 owned application tables enforce PostgreSQL row security and ownership-aware foreign keys. Display selection, alert settings, monitor capabilities, OnSign caches, photos and PDF reports remain scoped to one client. `DATABASE_POOL_SIZE` is a maximum **per client pool**; size PostgreSQL capacity accordingly. Authentication records remain global.

Existing integration environment variables remain Sephora-only defaults. Server-only `PIXCOM_CLIENT_INTEGRATIONS` JSON can provide entries by client ID (see `deploy/server.env.example`). An explicit entry, including `{}`, replaces all legacy providers for that client; omitted providers are disabled. Other clients never inherit Sephora credentials. Non-Sephora OnSign entries require an explicit organization ID. Credentials stay outside browser responses and PDFs; invalid configuration fails closed.

### Common monitoring link

In **Administration / Clients** or **Admin / Settings / Monitoring**, create a **Common monitoring link**. It is one read-only URL that automatically follows the client opened in Controller and that client's saved wall controls. The monitor has no client selector. Switching clients in the Admin dashboard does not change the common wall. If multiple Controllers open clients, the most recently opened Controller sets the common wall's client; routine polling does not take control again. No staff login is required when using the saved link. Individual client links remain independent.

The key is shown once in the URL fragment; only its hash is stored. Replace/disable actions detect stale versions and revoke the previous common key. Anyone holding this link can view every active client's wall. It cannot edit data or open Admin/Controller pages. Existing per-client links, including the Sephora URL, remain valid and independent; creating or replacing the common link never changes them.

### Photos, backup and verification

Keep `SCREEN_PHOTO_DIR` and `LOCATION_PHOTO_DIR` as private **base folders**. New uploads use `clients/client-<clientId>/` below each base. Existing flat-folder Sephora photos stay in place with a Sephora-only fallback; other clients cannot use it. No file move or re-upload is required. Photo/PDF endpoints check the selected client and owning record before reading files. Paths reject invalid keys and symbolic links.

Back up PostgreSQL, `.env.local` and the complete screen photo, location photo, active video and optional video archive folders, including old files, unfinished uploads and every client subfolder. On Windows, retain inherited Modify permission for the server's task account. Test a restore and migration on a copy, then stop all app and worker processes, migrate, build and restart. Company deployment remains a separately authorized release.

Run `npm run test:client-ownership`, `test:client-permissions`, `test:client-query-isolation`, `test:client-settings`, `test:client-photos`, `test:client-selection` and `test:client-management` after building. They use disposable databases/fixtures; do not run test fixtures against production operational data.

Optional client card backgrounds are managed alongside logos through **Administration → Clients → Edit branding** (PNG, JPG or WebP, up to 2 MB per image). Backgrounds fill the entire client selection tile with a subtle dark overlay and a centered logo. Client tiles have no name/access footer; the client name appears as the centered fallback when a logo is absent or cannot load. Use transparent logo artwork to let the background show around the logo. Navigation uses only the logo and the Administration card stays plain. Migration `0033_client_backgrounds.sql` adds separate PostgreSQL background storage; existing logos and client data are retained. Branding saves validate both images and versions before updating either asset, with Admin-only writes and individual audit records.


Admins can manage each client's OnSign API connection under **Administration →
Clients → OnSign API**. Tokens are encrypted and are never returned to the browser.
Test connection does not save; saved changes apply immediately. Existing Sephora
server settings remain the fallback until explicitly overridden. See
SERVER-DEPLOYMENT.md for migration 0034 and credential backup requirements.

Use **Load organizations** in the OnSign API editor to list the names and IDs
accessible to the entered token (or the saved token when the field is blank).
Choose the correct organization, test the connection and save. Loading is read-only.
