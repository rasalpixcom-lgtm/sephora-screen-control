// Uses a new disposable database on the explicitly configured test server.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";
import { createTestMediaStorage } from "./fixtures/media-storage.mjs";
import { migrate } from "../scripts/migrate-postgres.mjs";

const name = "sephora_usage_test_" + randomBytes(8).toString("hex");
const url = requireTestDatabaseUrl();
const admin = new pg.Pool({ connectionString: url.href });
url.pathname = "/" + name;
const pool = new pg.Pool({ connectionString: url.href });
let server, media, created = false, logs = "";
const other = "usage-" + randomBytes(6).toString("hex");
const archived = "usage-" + randomBytes(6).toString("hex");
const roleFor = id => "pixcom_client_" + createHash("md5").update(id).digest("hex");
const catalog = "/api/geography";
const managed = catalog + "?manage=1";
const migration = "0068_shared_geography_usage.sql";

async function snapshot() {
  const tables = ["entities", "client_geography_links", "shared_geography_places", "clients", "group_members", "cms_updates", "cms_reports", "location_details", "location_photos"];
  const values = [];
  for (const table of tables) {
    values.push((await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows);
  }
  return values;
}

try {
  media = await createTestMediaStorage();
  await admin.query(`CREATE DATABASE "${name}"`);
  created = true;
  await migrate(pool);
  // Recreate the pre-report schema in this disposable database for the upgrade test.
  await pool.query("DROP FUNCTION public.pixcom_shared_geography_usage(text,text)");
  await pool.query("DELETE FROM server_migrations WHERE name=$1", [migration]);
  for (const [id, label] of [[other, "Other client"], [archived, "Archived client"]]) {
    await pool.query("INSERT INTO clients(id,slug,name) VALUES($1,$1,$2)", [id, label]);
    await pool.query("SELECT pixcom_provision_client($1)", [id]);
  }
  const country = randomUUID(), region = randomUUID(), location = randomUUID(), unused = randomUUID(), empty = randomUUID();
  for (const [id, type, label, parent] of [
    [country, "country", "Saudi Arabia", null], [region, "region", "Riyadh", country],
    [location, "store", "Riyadh Park", region], [unused, "store", "Unused mall", region], [empty, "store", "Empty linked mall", region],
  ]) {
    await pool.query("INSERT INTO shared_geography_places(id,type,name,parent_id) VALUES($1,$2,$3,$4)", [id, type, label, parent]);
  }

  async function entity(client, type, label, parent, place) {
    const id = randomUUID();
    await pool.query("INSERT INTO entities(id,client_id,type,name,parent_id,created_at) VALUES($1,$2,$3,$4,$5,now()::text)", [id, client, type, label, parent]);
    if (place) await pool.query("INSERT INTO client_geography_links(client_id,entity_id,place_id) VALUES($1,$2,$3)", [client, id, place]);
    return id;
  }
  for (const [client, screens] of [["sephora", 2], [other, 3], [archived, 1]]) {
    const c = await entity(client, "country", "Saudi Arabia", null, country);
    const r = await entity(client, "region", "Riyadh", c, region);
    const l = await entity(client, "store", "Riyadh Park", r, location);
    for (let i = 0; i < screens; i++) await entity(client, "screen", "Screen " + i, l);
    if (client === "sephora") {
      const unmatched = await entity(client, "store", "Legacy mall", r);
      await entity(client, "screen", "Legacy screen", unmatched);
      await entity(client, "store", "Empty legacy mall", r);
      await entity(client, "store", "Empty linked mall", r, empty);
      await entity(client, "screen", "Imported unassigned screen", null);
    }
    if (client === other) {
      // Identical labels, but no geography links. This must never be auto-matched.
      const legacyCountry = await entity(client, "country", "Saudi Arabia", null);
      const legacyRegion = await entity(client, "region", "Riyadh", legacyCountry);
      const legacyLocation = await entity(client, "store", "Riyadh Park", legacyRegion);
      await entity(client, "screen", "Unlinked copy", legacyLocation);
    }
  }
  await pool.query("UPDATE clients SET archived_at=now() WHERE id=$1", [archived]);
  const before = await snapshot();
  await migrate(pool);
  await migrate(pool);
  assert.deepEqual(await snapshot(), before, "Migration and repeat preserve existing records and links");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM server_migrations WHERE name=$1", [migration])).rows[0].n, 1);
  console.log("PASS additive migration and repeat preserve existing inventory and catalogue");

  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const token = randomBytes(32).toString("hex"), password = "Shared-Usage-Test-2026!";
  server = spawn(process.execPath, [path.resolve(".next/standalone/server.js")], {
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...media.env, DATABASE_URL: url.href, DATABASE_SSL: "false", PORT: String(port),
      HOSTNAME: "127.0.0.1", AUTH_URL: origin, AUTH_ADDITIONAL_ORIGINS: "", AUTH_SECRET: randomBytes(48).toString("hex"),
      AUTH_ADMIN_EMAIL: "shared-usage@example.test", AUTH_BOOTSTRAP_HASH: createHash("sha256").update(token).digest("hex"),
      AUTH_BOOTSTRAP_EXPIRES: String(Date.now() + 600000), PIXCOM_CLIENT_INTEGRATIONS: '{"sephora":{}}',
      PREVIEW_WORKER_DISABLED: "true", EMAIL_ALERT_WORKER_DISABLED: "true", WHATSAPP_ALERT_WORKER_DISABLED: "true", COMPLAINT_ALERTS_ENABLED: "false" },
  });
  server.stdout.on("data", bytes => logs += bytes);
  server.stderr.on("data", bytes => logs += bytes);
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(origin + "/api/health")).ok) { ready = true; break; } } catch {}
    await delay(200);
  }
  assert.ok(ready, logs.slice(-2000));
  const request = (route, cookie = "", body) => fetch(origin + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  assert.equal((await request(managed)).status, 401);
  assert.ok((await request("/api/activate", "", { token, password })).ok);
  async function signIn(email) {
    const result = await request("/api/auth/sign-in/email", "", { email, password });
    assert.ok(result.ok, await result.clone().text());
    return result.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  }
  const fullAdmin = await signIn("shared-usage@example.test");
  const adminSession = (await pool.query(`SELECT s.id AS session_id, u.id AS user_id
    FROM auth_session s JOIN auth_user u ON u.id=s.user_id WHERE u.email='shared-usage@example.test'`)).rows[0];
  const runtime = await pool.connect();
  try {
    await runtime.query(`SET ROLE "${roleFor(other)}"`);
    await assert.rejects(runtime.query("SELECT pixcom_shared_geography_usage($1,$2)", [adminSession.user_id, adminSession.session_id]), { code: "42501" });
    await runtime.query("SET ROLE pixcom_sephora_runtime");
    await assert.rejects(runtime.query("SELECT pixcom_shared_geography_usage($1,$2)", [adminSession.user_id, randomUUID()]), { code: "42501" });
  } finally {
    await runtime.query("RESET ROLE");
    runtime.release();
  }
  for (const [role, clientIds] of [["admin", ["sephora"]], ["controller", ["sephora"]]]) {
    const email = role + "-usage@example.test";
    const result = await request("/api/users", fullAdmin, { action: "create", name: email, email, password, role, clientIds });
    assert.ok(result.ok, await result.clone().text());
    const cookie = await signIn(email);
    assert.equal((await request(managed, cookie)).status, 403);
    if (role === "admin") {
      const selected = await request("/api/workspaces", cookie, { clientId: "sephora" });
      assert.ok(selected.ok);
      const scoped = cookie + "; " + selected.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
      const response = await request(catalog, scoped);
      assert.ok(response.ok);
      assert.deepEqual(Object.keys(await response.json()), ["places"], "Normal picker exposes no cross-client usage");
    }
    const account = (await pool.query("SELECT id FROM auth_user WHERE email=$1", [email])).rows[0].id;
    const session = (await pool.query("SELECT id FROM auth_session WHERE user_id=$1", [account])).rows[0].id;
    const db = await pool.connect();
    try {
      await db.query("SET ROLE pixcom_sephora_runtime");
      await assert.rejects(db.query("SELECT pixcom_shared_geography_usage($1,$2)", [account, session]), { code: "42501" });
      await db.query(`SET ROLE "${roleFor(other)}"`);
      await assert.rejects(db.query("SELECT pixcom_shared_geography_usage($1,$2)", [account, session]), { code: "42501" });
    } finally {
      await db.query("RESET ROLE");
      db.release();
    }
  }
  console.log("PASS API and database restrict usage to All clients Admins");
  async function report() {
    const response = await request(managed, fullAdmin);
    assert.ok(response.ok, await response.clone().text());
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response.json();
  }
  let data = await report();
  const totals = id => data.usage.filter(row => row.placeId === id).reduce((sum, row) => sum + row.screens, 0);
  assert.equal(data.linkedScreens, 6);
  assert.equal(totals(country), 7);
  assert.equal(totals(region), 7);
  assert.equal(totals(location), 6);
  assert.equal(data.usage.filter(row => row.placeId === location).length, 3);
  assert.equal(data.usage.find(row => row.placeId === location && row.clientId === archived).clientArchived, true);
  assert.equal(data.usage.find(row => row.placeId === empty).screens, 0);
  assert.ok(!data.usage.some(row => row.placeId === unused));
  assert.equal(data.unlinked.reduce((sum, row) => sum + row.screens, 0), 3);
  assert.equal(data.unlinked.filter(row => row.locationId !== null).length, 3);
  assert.equal(data.unlinked.find(row => row.locationName === "Riyadh Park").clientId, other);
  assert.equal(data.unlinked.find(row => row.locationName === "Empty legacy mall").screens, 0);
  assert.deepEqual(await snapshot(), before, "Reading usage must not link, merge or mutate records");
  console.log("PASS all-client totals, archived usage, zero-screen locations and unlinked inventory");
  const movable = (await pool.query("SELECT id, parent_id FROM entities WHERE client_id='sephora' AND type='screen' AND name='Screen 0'")).rows[0];
  const emptyLocal = (await pool.query("SELECT entity_id FROM client_geography_links WHERE client_id='sephora' AND place_id=$1", [empty])).rows[0].entity_id;
  await pool.query("UPDATE entities SET parent_id=$1 WHERE client_id='sephora' AND id=$2", [emptyLocal, movable.id]);
  data = await report();
  assert.equal(totals(location), 5);
  assert.equal(totals(empty), 1);
  assert.equal(totals(country), 7);
  assert.equal(data.linkedScreens, 6);
  await pool.query("UPDATE entities SET parent_id=$1 WHERE client_id='sephora' AND id=$2", [movable.parent_id, movable.id]);
  const temporaryScreen = await entity("sephora", "screen", "Temporary count check", emptyLocal);
  data = await report();
  assert.equal(data.linkedScreens, 7);
  await pool.query("DELETE FROM entities WHERE client_id='sephora' AND id=$1", [temporaryScreen]);
  data = await report();
  assert.equal(data.linkedScreens, 6);
  assert.deepEqual(await snapshot(), before);
  console.log("PASS totals refresh after screen relocation, creation and deletion");
  assert.equal((await request(catalog, fullAdmin, { action: "archive", id: country })).status, 409);
  assert.equal((await request(catalog, fullAdmin, { action: "archive", id: location })).status, 200);
  data = await report();
  assert.equal(data.places.find(place => place.id === location).archived, true);
  assert.equal(totals(location), 6);
  assert.equal(data.linkedScreens, 6);
  assert.equal((await request(catalog, fullAdmin, { action: "restore", id: location })).status, 200);
  assert.deepEqual(await snapshot(), before, "Archive and restore preserve all client inventory and existing links");
  console.log("PASS archival retains usage and restores the same catalogue record");
  await pool.query("REVOKE EXECUTE ON FUNCTION public.pixcom_shared_geography_usage(text,text) FROM pixcom_sephora_runtime");
  assert.equal((await request("/api/health")).status, 503);
  await pool.query("GRANT EXECUTE ON FUNCTION public.pixcom_shared_geography_usage(text,text) TO pixcom_sephora_runtime");
  assert.equal((await request("/api/health")).status, 200);
  console.log("PASS health verifies new restricted function grant");
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  await media?.dispose();
  await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  for (const id of [other, archived]) await admin.query(`DROP ROLE IF EXISTS "${roleFor(id)}"`);
  await admin.end();
}
