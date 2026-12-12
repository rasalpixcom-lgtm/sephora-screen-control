// Run from the built app directory in the network-none restore lab namespace.
// Set SHARED_GEOGRAPHY_LAB=1 and SHARED_GEOGRAPHY_RESTORE_URL explicitly, then run:
// node --experimental-strip-types tests/shared-geography.server.mjs
// For backups containing videos, set SHARED_GEOGRAPHY_ACTIVE_VIDEOS and, when
// applicable, SHARED_GEOGRAPHY_ARCHIVE_VIDEOS to the matched backup mounts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { hashPassword } from "../lib/password.ts";
import { galleryPhotoUrl, photoCategoryApplies, validPhotoCategory } from "../lib/screen-gallery-shared.ts";
import { migrate } from "../scripts/migrate-postgres.mjs";

const restoreName = "sephora_location_restore";
assert.equal(process.env.SHARED_GEOGRAPHY_LAB, "1", "Set SHARED_GEOGRAPHY_LAB=1 in the isolated restore lab");
assert.ok(process.platform === "linux" && Object.values(networkInterfaces()).flat().every(address => address.internal),
  "Run in the Linux network namespace of the network-none PostgreSQL lab");

let restoreUrl;
try { restoreUrl = new URL(process.env.SHARED_GEOGRAPHY_RESTORE_URL); }
catch { throw new Error("Set SHARED_GEOGRAPHY_RESTORE_URL to the isolated restore database URL"); }
assert.ok(["postgres:", "postgresql:"].includes(restoreUrl.protocol) && restoreUrl.hostname === "127.0.0.1" &&
  restoreUrl.pathname === `/${restoreName}` && !restoreUrl.search && !restoreUrl.hash,
"The restore URL must target the named PostgreSQL restore over IPv4 loopback with no connection overrides");

const stamp = randomBytes(8).toString("hex");
const labName = `sephora_location_rehearsal_${stamp}`;
const appRole = `sephora_location_login_${stamp}`;
const serverEntry = path.resolve(".next/standalone/server.js");
await fs.access(serverEntry);
assert.ok(!(await fs.readdir(path.dirname(serverEntry))).some(name => name.startsWith(".env")),
  "Prepare a standalone build without application .env files before running the rehearsal");
const savedScreenPhotos = process.env.SHARED_GEOGRAPHY_SCREEN_PHOTOS;
const savedLocationPhotos = process.env.SHARED_GEOGRAPHY_LOCATION_PHOTOS;
const savedActiveVideos = process.env.SHARED_GEOGRAPHY_ACTIVE_VIDEOS;
const savedArchiveVideos = process.env.SHARED_GEOGRAPHY_ARCHIVE_VIDEOS;
assert.equal(Boolean(savedScreenPhotos), Boolean(savedLocationPhotos), "Supply the two read-only photo backup mounts together");
for (const directory of [savedScreenPhotos, savedLocationPhotos].filter(Boolean)) {
  assert.ok(path.isAbsolute(directory) && (await fs.stat(directory)).isDirectory(), "Photo backup mounts must be absolute directories");
}
const adminUrl = new URL(restoreUrl);
adminUrl.pathname = "/postgres";
const labUrl = new URL(restoreUrl);
labUrl.pathname = `/${labName}`;
const poolFor = url => new pg.Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
const admin = poolFor(adminUrl);
const restore = poolFor(restoreUrl);
const lab = poolFor(labUrl);
const quote = name => '"' + name.replaceAll('"', '""') + '"';
const scratch = await fs.mkdtemp(path.join(tmpdir(), "shared-geography-lab-"));
let created = false;
let appRoleCreated = false;
let server;
let syntheticRole;
let unprovisionedRole;
let restoreClosed = false;

async function verifyConnection(pool, name) {
  const { rows: [connection] } = await pool.query("SELECT current_database() AS name, host(inet_server_addr()) AS address");
  assert.ok(connection.name === name && connection.address === "127.0.0.1", "Unexpected PostgreSQL database or network address");
}

async function tableColumns() {
  const { rows } = await lab.query(`SELECT t.table_name AS name, array_agg(c.column_name::text ORDER BY c.ordinal_position) AS columns
    FROM information_schema.tables t JOIN information_schema.columns c USING (table_schema, table_name)
    WHERE t.table_schema='public' AND t.table_type='BASE TABLE' GROUP BY t.table_name ORDER BY t.table_name`);
  return rows;
}

const roleForClient = id => id === "sephora" ? "pixcom_sephora_runtime" : "pixcom_client_" + createHash("md5").update(id).digest("hex");

async function mountedPhoto(rows, directory) {
  for (const row of rows) {
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.key)) continue;
    const folders = [path.join(directory, "clients", `client-${row.client_id}`)];
    if (row.client_id === "sephora") folders.push(directory);
    for (const folder of folders) {
      try { return { ...row, bytes: await fs.readFile(path.join(folder, `${row.key}.webp`)) }; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
}

async function stageVideoStorage(source, kind) {
  const destination = path.join(scratch, `${kind}-videos`);
  if (source) {
    assert.ok(path.isAbsolute(source) && (await fs.lstat(source)).isDirectory(),
      `The ${kind} video backup mount must be an absolute directory.`);
    const directories = new Set([destination]);
    await fs.cp(source, destination, {
      recursive: true, force: false, errorOnExist: true,
      filter: async entry => {
        const stat = await fs.lstat(entry);
        assert.ok(stat.isDirectory() || stat.isFile(), "Video backups must contain only directories and regular files.");
        if (stat.isDirectory()) directories.add(path.join(destination, path.relative(source, entry)));
        return true;
      },
    });
    // Keep read-only source modes from blocking probes and scratch cleanup.
    for (const directory of directories) await fs.chmod(directory, 0o700);
  } else {
    await fs.mkdir(destination, { mode: 0o700 });
  }

  const marker = path.join(destination, `.content-video-${kind}`);
  await fs.writeFile(marker, "", { flag: "wx" }).catch(error => { if (error.code !== "EEXIST") throw error; });
  assert.ok((await fs.lstat(marker)).isFile(), `The ${kind} video storage marker must be a regular file.`);
  return destination;
}

async function fingerprint({ name, columns }, migrationNames) {
  const selection = columns.map(quote).join(", ");
  const migrations = name === "server_migrations" ? "WHERE name=ANY($1::text[])" : "";
  const { rows: [summary] } = await lab.query(`SELECT count(*)::text AS count,
    md5(COALESCE(string_agg(row_digest, ',' ORDER BY row_digest), '')) AS digest
    FROM (SELECT md5(to_jsonb(t)::text) AS row_digest FROM
      (SELECT ${selection} FROM public.${quote(name)} ${migrations}) t) digests`,
  migrations ? [migrationNames] : []);
  return `${summary.count}:${summary.digest}`;
}

async function fixtureStaff(label, role, clients, passwordHash) {
  const id = randomUUID();
  const email = `${label}-${stamp}@example.test`;
  await lab.query(`INSERT INTO auth_user (id,name,email,email_verified,created_at,updated_at,role,disabled,controller_client_ids)
    VALUES ($1,$2,$3,false,now(),now(),$4,false,$5::text[])`, [id, `Shared geography ${label}`, email, role, clients]);
  await lab.query(`INSERT INTO auth_account (id,account_id,provider_id,user_id,password,created_at,updated_at)
    VALUES ($1,$2,'credential',$2,$3,now(),now())`, [randomUUID(), id, passwordHash]);
  return email;
}

async function loopbackPort() {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  const closed = once(probe, "close");
  probe.close();
  await closed;
  return port;
}

try {
  await verifyConnection(restore, restoreName);
  await verifyConnection(admin, "postgres");
  const { rows: [dba] } = await admin.query("SELECT rolsuper FROM pg_roles WHERE rolname=current_user");
  assert.ok(dba?.rolsuper, "Use the isolated lab PostgreSQL DBA to compare every restored row and create the disposable database");
  await restore.end();
  restoreClosed = true;
  await admin.query(`CREATE DATABASE ${quote(labName)} TEMPLATE ${quote(restoreName)}`);
  created = true;
  await verifyConnection(lab, labName);

  const { rows: migrationRows } = await lab.query("SELECT name FROM server_migrations ORDER BY name");
  const migrationNames = migrationRows.map(row => row.name);
  assert.ok(migrationNames.length > 0, "The template must be a restored Screen Control database");
  const oldTables = await tableColumns();
  const beforeMigration = new Map();
  for (const table of oldTables) beforeMigration.set(table.name, await fingerprint(table, migrationNames));
  await migrate(lab);
  const migrationHistory = () => lab.query("SELECT name,checksum,applied_at FROM server_migrations ORDER BY name");
  const applied = (await migrationHistory()).rows;
  assert.ok(applied.some(row => row.name === "0041_shared_geography.sql"), "The shared geography migration must be applied");
  assert.ok(applied.some(row => row.name === "0042_shared_geography_restore.sql"), "The shared geography restore migration must be applied");
  assert.ok(applied.some(row => row.name === "0043_email_alert_recipient_progress.sql"), "The email alert recipient progress migration must be applied");
  await migrate(lab);
  assert.deepEqual((await migrationHistory()).rows, applied, "Rerunning the migrations must not change migration history");
  for (const table of oldTables) {
    assert.ok(await fingerprint(table, migrationNames) === beforeMigration.get(table.name),
      `Migration changed existing columns or rows in ${table.name}`);
  }
  console.log(`PASS existing values and migration records preserved across ${oldTables.length} tables after applying and rerunning migrations`);

  const { rows: [videoStorage] } = await lab.query(`SELECT
    EXISTS(SELECT 1 FROM public.pixcom_content_active_storage_samples()) AS active,
    public.pixcom_content_archive_required() AS archive`);
  assert.ok(!videoStorage.active || savedActiveVideos, "Supply the matched active video backup via SHARED_GEOGRAPHY_ACTIVE_VIDEOS.");
  assert.ok(!videoStorage.archive || savedArchiveVideos, "Supply the matched archive video backup via SHARED_GEOGRAPHY_ARCHIVE_VIDEOS.");
  const activeVideos = await stageVideoStorage(savedActiveVideos, "active");
  const archiveVideos = savedArchiveVideos ? await stageVideoStorage(savedArchiveVideos, "archive") : "";

  const { rows: clients } = await lab.query(`SELECT c.id FROM clients c JOIN pg_roles r ON r.rolname=
    CASE WHEN c.id='sephora' THEN 'pixcom_sephora_runtime' ELSE 'pixcom_client_'||md5(c.id) END
    WHERE c.archived_at IS NULL AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcanlogin OR
      r.rolcreaterole OR r.rolcreatedb OR r.rolinherit OR r.rolreplication)
    ORDER BY (c.id='sephora') DESC,c.id`);
  assert.equal(clients[0]?.id, "sephora", "The isolated restore must contain an active Sephora workspace with the production-equivalent restricted role");
  const firstClient = clients[0].id;
  let secondClient = clients[1]?.id;
  if (!secondClient) {
    secondClient = `client-${randomUUID()}`;
    const role = roleForClient(secondClient);
    assert.equal((await admin.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount, 0);
    syntheticRole = role;
    await lab.query("INSERT INTO clients (id,slug,name) VALUES ($1,$1,$2)", [secondClient, `Shared geography test ${stamp}`]);
    await lab.query("SELECT pixcom_provision_client($1)", [secondClient]);
  }

  const dbPassword = randomBytes(32).toString("hex");
  await admin.query(`CREATE ROLE ${quote(appRole)} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${dbPassword}'`);
  appRoleCreated = true;
  // Readiness covers all provisioned workspaces, even though the rehearsal opens only two.
  const runtimeRoles = new Set([...clients.map(client => roleForClient(client.id)), roleForClient(secondClient)]);
  await admin.query(`GRANT ${[...runtimeRoles].map(quote).join(", ")} TO ${quote(appRole)}`);
  await lab.query(`GRANT CONNECT ON DATABASE ${quote(labName)} TO ${quote(appRole)}`);
  const appUrl = new URL(labUrl);
  appUrl.username = appRole;
  appUrl.password = dbPassword;

  const password = randomBytes(32).toString("base64url");
  const passwordHash = await hashPassword(password);
  const adminEmail = await fixtureStaff("admin", "admin", null, passwordHash);
  const scopedEmail = await fixtureStaff("scoped", "admin", [firstClient], passwordHash);
  const controllerEmail = await fixtureStaff("controller", "controller", [firstClient], passwordHash);
  const port = await loopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [serverEntry], { cwd: path.dirname(serverEntry), stdio: "ignore", env: {
    NODE_ENV: "production", PORT: String(port), HOSTNAME: "127.0.0.1", AUTH_URL: origin,
    AUTH_SECRET: randomBytes(48).toString("hex"), DATABASE_URL: appUrl.href, DATABASE_POOL_SIZE: "3",
    SCREEN_PHOTO_DIR: savedScreenPhotos ?? path.join(scratch, "screen-photos"),
    LOCATION_PHOTO_DIR: savedLocationPhotos ?? path.join(scratch, "location-photos"),
    CONTENT_VIDEO_DIR: activeVideos, CONTENT_VIDEO_ARCHIVE_DIR: archiveVideos,
    PIXCOM_CLIENT_INTEGRATIONS: "{}", COMPLAINT_ALERTS_ENABLED: "false", PREVIEW_WORKER_DISABLED: "true",
    EMAIL_ALERT_WORKER_DISABLED: "true", WHATSAPP_ALERT_WORKER_DISABLED: "true",
  } });

  async function request(route, { body, cookie = "", headers = {} } = {}) {
    return fetch(origin + route, { method: body === undefined ? "GET" : "POST", redirect: "manual",
      headers: { Cookie: cookie, Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
  }
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready && server.exitCode === null; attempt++) {
    try { ready = (await request("/api/health")).ok; } catch { /* Server may still be starting. */ }
    if (!ready) await delay(200);
  }
  assert.ok(ready, "The standalone app must be healthy against the disposable rehearsal database");

  const clientRuntime = quote(roleForClient(secondClient));
  const globalRuntime = quote(roleForClient(firstClient));
  const requiredGeographyGrants = [
    ["SELECT ON TABLE public.shared_geography_places", clientRuntime],
    ["SELECT ON TABLE public.client_geography_links", clientRuntime],
    ["INSERT ON TABLE public.client_geography_links", clientRuntime],
    ["DELETE ON TABLE public.client_geography_links", clientRuntime],
    ["EXECUTE ON FUNCTION public.pixcom_list_shared_geography(text,text)", globalRuntime],
    ["EXECUTE ON FUNCTION public.pixcom_manage_shared_geography(text,text,text,text,text,text,text)", globalRuntime],
    ["EXECUTE ON FUNCTION public.pixcom_restore_shared_geography(text,text,text)", globalRuntime],
  ];
  for (const [grant, role] of requiredGeographyGrants) {
    await lab.query(`REVOKE ${grant} FROM ${role}`);
    try {
      const unavailable = await request("/api/health");
      assert.equal(unavailable.status, 503, `Health must detect missing ${grant}`);
      assert.equal(unavailable.headers.get("cache-control"), "no-store");
      assert.deepEqual(await unavailable.json(), { status: "unavailable" });
    } finally {
      await lab.query(`GRANT ${grant} TO ${role}`);
    }
    const recovered = await request("/api/health");
    assert.equal(recovered.status, 200, `Health must recover after restoring ${grant}`);
    assert.deepEqual(await recovered.json(), { status: "ok" });
  }
  console.log("PASS readiness detects and recovers from missing scoped and global geography grants");

  const awaitingClient = `client-${randomUUID()}`;
  const awaitingRole = roleForClient(awaitingClient);
  await admin.query(`CREATE ROLE ${quote(awaitingRole)} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  unprovisionedRole = awaitingRole;
  await lab.query("INSERT INTO clients (id,slug,name) VALUES ($1,$1,$2)", [awaitingClient, "Shared geography client awaiting setup"]);
  const awaitingSetup = await request("/api/health");
  assert.equal(awaitingSetup.status, 200, "A cluster role without local database grants must not block health");
  assert.deepEqual(await awaitingSetup.json(), { status: "ok" });
  console.log("PASS readiness allows an active client awaiting local role setup");

  const cookies = response => response.headers.getSetCookie().map(cookie => cookie.split(";")[0]).join("; ");
  async function signIn(email) {
    const response = await request("/api/auth/sign-in/email", { body: { email, password } });
    assert.equal(response.status, 200, "Fixture account must sign in");
    return cookies(response);
  }
  async function select(clientId, session) {
    const response = await request("/api/workspaces", { cookie: session, body: { clientId } });
    assert.equal(response.status, 200, "Fixture account must select the client");
    return `${session}; ${cookies(response)}`;
  }

  const fullAdmin = await signIn(adminEmail);
  const scopedAdmin = await select(firstClient, await signIn(scopedEmail));
  const controller = await select(firstClient, await signIn(controllerEmail));
  const firstWorkspace = await select(firstClient, fullAdmin);
  const secondWorkspace = await select(secondClient, fullAdmin);
  if (savedScreenPhotos && savedLocationPhotos) {
    const workspaceCookies = new Map([[firstClient, firstWorkspace], [secondClient, secondWorkspace]]);
    const workspaceIds = [...workspaceCookies.keys()];
    const { rows: screenPhotoRows } = await lab.query(`SELECT e.id,e.client_id,e.photo_key AS key FROM entities e
      WHERE e.type='screen' AND e.photo_key IS NOT NULL AND e.client_id=ANY($1::text[])
      ORDER BY EXISTS (SELECT 1 FROM location_photos l WHERE l.client_id=e.client_id AND l.location_id=e.parent_id) DESC,e.id`, [workspaceIds]);
    const { rows: locationPhotoRows } = await lab.query("SELECT id,client_id,location_id,id AS key FROM location_photos WHERE client_id=ANY($1::text[]) ORDER BY id", [workspaceIds]);
    let screenPhoto = await mountedPhoto(screenPhotoRows, savedScreenPhotos);
    if (!screenPhoto) {
      const { rows: referenceRows } = await lab.query(`SELECT e.id,e.client_id,e.screen_type,p.category,p.photo_key AS key
        FROM screen_reference_photos p JOIN entities e ON e.client_id=p.client_id AND e.id=p.screen_id
        WHERE e.type='screen' AND e.client_id=ANY($1::text[]) ORDER BY e.id,p.category`, [workspaceIds]);
      screenPhoto = await mountedPhoto(referenceRows.filter(row => validPhotoCategory(row.category) &&
        photoCategoryApplies(row.category, row.screen_type)), savedScreenPhotos);
    }
    const locationPhoto = await mountedPhoto(locationPhotoRows, savedLocationPhotos);
    assert.ok(screenPhoto && locationPhoto, "The photo backups must contain a screen photo and location photo referenced by the restore");
    async function verifyImage(route, sample) {
      const response = await request(route, { cookie: workspaceCookies.get(sample.client_id) });
      assert.equal(response.status, 200, "A restored photo must open through its authenticated endpoint");
      assert.equal(response.headers.get("content-type"), "image/webp");
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(sample.bytes), "The photo endpoint must serve the backed-up bytes");
    }
    const screenPhotoRoute = screenPhoto.category ? galleryPhotoUrl(screenPhoto.id, screenPhoto.category, screenPhoto.key, true)
      : `/api/screen-photo?${new URLSearchParams({ screenId: screenPhoto.id, v: screenPhoto.key, size: "full" })}`;
    await verifyImage(screenPhotoRoute, screenPhoto);
    await verifyImage(`/api/location-photo?${new URLSearchParams({ locationId: locationPhoto.location_id, id: locationPhoto.id, size: "full" })}`, locationPhoto);
    const pdf = await request(`/api/reports/screen-details/pdf?${new URLSearchParams({ screenId: screenPhoto.id, locationPhotos: "1" })}`,
      { cookie: workspaceCookies.get(screenPhoto.client_id) });
    assert.equal(pdf.status, 200, "The restored screen's authenticated PDF must open");
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    const pdfBytes = Buffer.from(await pdf.arrayBuffer());
    assert.ok(pdfBytes.subarray(0, 5).toString() === "%PDF-" && pdfBytes.includes("/Subtype /Image"),
      "The restored screen PDF must contain an embedded image");
    console.log("PASS a restored screen photo, location photo and screen-details PDF open through their authenticated endpoints");
  }
  const geography = "/api/geography";
  const fixture = `Shared check ${stamp}`;
  const countryBody = { action: "create", type: "country", name: `${fixture} country`, parentId: null };
  assert.equal((await request(geography)).status, 401);
  assert.equal((await request(geography, { cookie: controller })).status, 403);
  assert.equal((await request(geography + "?manage=1", { cookie: fullAdmin })).status, 200);
  assert.equal((await request(geography, { cookie: scopedAdmin })).status, 200);
  for (const cookie of [controller, scopedAdmin]) {
    assert.equal((await request(geography + "?manage=1", { cookie })).status, 403);
    assert.equal((await request(geography, { cookie, body: countryBody })).status, 403);
  }
  assert.equal((await request(geography, { cookie: fullAdmin, body: countryBody,
    headers: { Origin: "http://127.0.0.2" } })).status, 403);
  console.log("PASS catalog writes and management require a same-origin All clients Admin session");

  async function catalogWrite(body, status) {
    const response = await request(geography, { cookie: fullAdmin, body });
    assert.equal(response.status, status, `Unexpected status for a ${body.action} catalog request`);
    return response.json();
  }
  const { place: country } = await catalogWrite(countryBody, 201);
  await catalogWrite({ ...countryBody, name: countryBody.name.toUpperCase() }, 409);
  await catalogWrite({ action: "create", type: "store", parentId: country.id, name: `${fixture} wrong parent` }, 409);
  const { place: region } = await catalogWrite({ action: "create", type: "region", parentId: country.id, name: `${fixture} region` }, 201);
  const { place: store } = await catalogWrite({ action: "create", type: "store", parentId: region.id, name: `${fixture} store` }, 201);
  const catalog = await (await request(geography, { cookie: scopedAdmin })).json();
  for (const place of [country, region, store]) {
    assert.deepEqual(catalog.places.find(candidate => candidate.id === place.id), place);
  }
  assert.deepEqual([country.parentId, region.parentId, store.parentId], [null, country.id, region.id]);
  await catalogWrite({ action: "archive", id: country.id }, 409);
  console.log("PASS hierarchy enforces parent types, normalized sibling names and active descendants");

  async function createInventory(cookie, fields) {
    const response = await request("/api/state", { cookie, body: { action: "create", ...fields } });
    assert.equal(response.status, 200, "Inventory fixture should save");
    const { entities } = await response.json();
    const item = entities.find(entity => entity.type === fields.type && entity.name === fields.name);
    assert.ok(item, "Saved inventory item should exist in the client's state");
    return item;
  }
  let parentId = null;
  const legacyIds = [];
  for (const { type, name } of [country, region, store]) {
    const local = await createInventory(firstWorkspace, { type, name, parentId });
    legacyIds.push(local.id);
    parentId = local.id;
  }
  const legacyScreen = await createInventory(firstWorkspace, { type: "screen", name: `${fixture} existing screen`, parentId });
  const fromShared = (cookie, suffix) => createInventory(cookie, { type: "screen", name: `${fixture} ${suffix}`, sharedLocationId: store.id });
  const first = await fromShared(firstWorkspace, "old path screen");
  const second = await fromShared(secondWorkspace, "new path screen");
  const third = await fromShared(secondWorkspace, "reuse screen");
  assert.equal(first.parentId, legacyScreen.parentId, "Existing local geography must be adopted without shifting screens");
  assert.equal(second.parentId, third.parentId, "Additional screens must reuse the newly linked local hierarchy");
  assert.notEqual(first.parentId, second.parentId, "Clients need separate local location IDs");

  const { rows: links } = await lab.query(`SELECT l.client_id,l.entity_id,l.place_id,e.parent_id
    FROM client_geography_links l JOIN entities e ON e.client_id=l.client_id AND e.id=l.entity_id
    WHERE l.place_id=ANY($1::text[]) ORDER BY l.client_id,l.place_id`, [[country.id, region.id, store.id]]);
  assert.equal(links.length, 6, "One client-owned link per hierarchy level in each of two clients");
  const clientPath = id => [country, region, store].map(place => links.find(link => link.client_id === id && link.place_id === place.id));
  const firstPath = clientPath(firstClient);
  const secondPath = clientPath(secondClient);
  assert.deepEqual(firstPath.map(link => link.entity_id), legacyIds);
  assert.deepEqual(secondPath.map(link => link.parent_id), [null, secondPath[0].entity_id, secondPath[1].entity_id]);
  assert.ok(secondPath.every((link, index) => link.entity_id !== legacyIds[index]));
  console.log("PASS Add Screen adopts legacy paths and creates/reuses independent client-owned links");

  const newName = `${fixture} renamed store`;
  const { place: renamed } = await catalogWrite({ action: "rename", id: store.id, name: newName, expectedName: store.name }, 200);
  assert.equal(renamed.name, newName);
  await catalogWrite({ action: "rename", id: store.id, name: `${fixture} outdated rename`, expectedName: store.name }, 409);
  const afterConflict = await (await request(geography + "?manage=1", { cookie: fullAdmin })).json();
  assert.equal(afterConflict.places.find(place => place.id === store.id)?.name, newName, "A stale rename must preserve the saved name");
  assert.equal((await fromShared(firstWorkspace, "renamed path screen")).parentId, legacyScreen.parentId);
  const { place: archived } = await catalogWrite({ action: "archive", id: store.id }, 200);
  assert.equal(archived.archived, true);
  await catalogWrite({ action: "archive", id: region.id }, 200);
  await catalogWrite({ action: "archive", id: country.id }, 200);
  const active = await (await request(geography, { cookie: scopedAdmin })).json();
  const fixturePlaceIds = new Set([country.id, region.id, store.id]);
  assert.ok(!active.places.some(place => fixturePlaceIds.has(place.id)));
  const managed = await (await request(geography + "?manage=1", { cookie: fullAdmin })).json();
  assert.ok(managed.places.some(place => place.id === store.id && place.archived));
  assert.equal((await request("/api/state", { cookie: firstWorkspace,
    body: { action: "create", type: "screen", name: `${fixture} archived screen`, sharedLocationId: store.id } })).status, 409);
  const final = await (await request("/api/state", { cookie: firstWorkspace })).json();
  assert.deepEqual(final.entities.find(item => item.id === legacyScreen.id), legacyScreen);
  assert.equal(final.entities.find(item => item.id === first.id)?.parentId, legacyScreen.parentId);
  assert.equal(final.entities.find(item => item.id === legacyScreen.parentId)?.name, store.name);
  console.log("PASS renaming and archiving the shared path preserve existing client labels and screens");

  const restoreStore = { action: "restore", id: store.id };
  for (const cookie of [controller, scopedAdmin]) {
    assert.equal((await request(geography, { cookie, body: restoreStore })).status, 403);
  }
  await catalogWrite({ ...restoreStore, id: randomUUID() }, 404);
  await catalogWrite(restoreStore, 409);
  await catalogWrite({ action: "restore", id: region.id }, 409);
  assert.deepEqual((await catalogWrite({ action: "restore", id: country.id }, 200)).place, country);
  assert.deepEqual((await catalogWrite({ action: "restore", id: region.id }, 200)).place, region);
  assert.deepEqual((await catalogWrite(restoreStore, 200)).place, renamed);
  assert.deepEqual((await catalogWrite(restoreStore, 200)).place, renamed, "Retrying restore must return the same place");
  const restored = await (await request(geography, { cookie: scopedAdmin })).json();
  assert.deepEqual(restored.places.find(place => place.id === store.id), renamed);
  assert.equal((await fromShared(firstWorkspace, "restored path screen")).parentId, legacyScreen.parentId);
  assert.equal((await fromShared(secondWorkspace, "restored path screen")).parentId, second.parentId);
  console.log("PASS authorized restore respects the parent order and reuses existing place IDs and client links");
} finally {
  try {
    if (server && server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, "exit");
      server.kill();
      await stopped;
    }
    if (!restoreClosed) await restore.end();
    await lab.end();
    if (created) {
      // Let closed app and fixture connections finish disconnecting before dropping the database.
      for (let attempt = 0; ; attempt++) {
        try {
          await admin.query(`DROP DATABASE ${quote(labName)}`);
          break;
        } catch (error) {
          if (error.code !== "55006" || attempt === 4) throw error;
          await delay(100);
        }
      }
    }
    if (appRoleCreated) await admin.query(`DROP ROLE ${quote(appRole)}`);
    if (syntheticRole) await admin.query(`DROP ROLE IF EXISTS ${quote(syntheticRole)}`);
    if (unprovisionedRole) await admin.query(`DROP ROLE ${quote(unprovisionedRole)}`);
  } finally {
    await admin.end();
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
console.log("Shared Locations rehearsal passed. The original restore was used only as a template.");
