// Exercises the actual production Node server against a disposable PostgreSQL database.
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import pg from "pg";
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";
import { migrate } from "../scripts/migrate-postgres.mjs";
import { closeTestPool } from "./fixtures/postgres-pool.mjs";
const root = process.cwd();
const databaseName = "sephora_test_" + crypto.randomBytes(8).toString("hex");
const adminUrl = requireTestDatabaseUrl(); adminUrl.pathname = "/postgres";
const adminPool = new pg.Pool({ connectionString: adminUrl.toString() });
await adminPool.query('CREATE DATABASE "' + databaseName + '"');
const testUrl = requireTestDatabaseUrl(); testUrl.pathname = "/" + databaseName;
const pool = new pg.Pool({ connectionString: testUrl.toString() });
function statement(sql, values = []) {
  const execute = () => { let index = 0; return pool.query(sql.replace(/\?/g, () => "$" + ++index), values); };
  return { bind: (...params) => statement(sql, params), first: async () => (await execute()).rows[0], all: async () => ({ results: (await execute()).rows }), run: execute };
}
const db = { prepare: statement };
const probe = net.createServer();
const testHost = process.env.TEST_LAN_IP || "127.0.0.1";
await new Promise(resolve => probe.listen(0, testHost, resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = "http://" + testHost + ":" + port;
const aliasOrigin = "http://localhost:" + port;
const token = crypto.randomBytes(32).toString("hex");
const password = crypto.randomBytes(24).toString("base64url");
const malformedPasswords = ["Password\uD800fixture", "Password\uDC00fixture"];
const videoDir = path.join(root, ".server-runtime", `${databaseName}-videos`);
const serverEnv = {
  ...process.env,
  PORT: String(port), HOSTNAME: "0.0.0.0", ALLOW_LAN_HTTP: process.env.TEST_LAN_IP ? "true" : "false",
  DATABASE_URL: testUrl.toString(), AUTH_URL: origin, AUTH_ADDITIONAL_ORIGINS: aliasOrigin,
  AUTH_SECRET: crypto.randomBytes(48).toString("hex"), TRUST_PROXY: "true",
  AUTH_ADMIN_EMAIL: "  Admin@Example.Test  ", AUTH_BOOTSTRAP_HASH: crypto.createHash("sha256").update(token).digest("hex"),
  AUTH_BOOTSTRAP_EXPIRES: String(Date.now() + 600000),
  CONTENT_VIDEO_DIR: videoDir, CONTENT_VIDEO_DEFAULT_DIR: "", CONTENT_VIDEO_ARCHIVE_DIR: "",
  PIXCOM_CLIENT_INTEGRATIONS: '{"sephora":{}}', COMPLAINT_ALERTS_ENABLED: "false", PREVIEW_WORKER_DISABLED: "true",
  EMAIL_ALERT_WORKER_DISABLED: "true", WHATSAPP_ALERT_WORKER_DISABLED: "true",
};
const invalidLoginId = "legacy..account@example.test";
const browserInvalidLoginId = "admin@pixcom-.test";
let server, logs = "";
function startServer(env = serverEnv) {
  const child = spawn(process.execPath, [path.join(root, ".next/standalone/server.js")], { cwd:root, env, stdio:["ignore","pipe","pipe"] });
  child.stdout.on("data", data => { logs += data; }); child.stderr.on("data", data => { logs += data; });
  return child;
}
async function waitForServer(child) {
  for (let attempt = 0; attempt < 60 && child.exitCode === null; attempt++) {
    try { if ((await fetch(origin + "/api/health")).status === 200) return true; } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return false;
}
async function stopServer() {
  if (server && server.exitCode === null && server.signalCode === null) {
    await new Promise(resolve => { server.once("exit", resolve); server.kill(); });
  }
}
let checks = 0;
function check(condition, name) { assert.ok(condition, name); checks++; console.log(`PASS ${name}`); }
async function request(route, body, cookie = "", extra = {}) { return fetch(origin + route, { method: body === undefined ? "GET" : "POST", headers: { Origin: origin, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "manual" }); }
async function login(email, pw = password, ip = "192.0.2.10") { const response = await request("/api/auth/sign-in/email", { email, password: pw }, "", { "x-forwarded-for": ip }); const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "); return { response, cookie }; }
async function restartServer(overrides = {}) {
  await stopServer();
  server = startServer({ ...serverEnv, ...overrides });
  assert.ok(await waitForServer(server), "Test server failed to restart: " + logs.slice(-2000));
}
async function setupUnavailable() {
  const response = await request("/activate");
  const html = await response.text();
  return response.ok && html.includes("First Admin setup unavailable") && !html.includes("<form")
    && !html.toLowerCase().includes("admin@example.test") && !html.includes(browserInvalidLoginId);
}
try {
  await migrate(pool);
  await fs.promises.mkdir(videoDir, { recursive: true });
  await fs.promises.writeFile(path.join(videoDir, ".content-video-active"), "", { flag: "wx" });
  await restartServer({ AUTH_ADMIN_EMAIL: browserInvalidLoginId });
  check((await request("/api/health")).status === 200, "readiness allows a missing archive directory before any archive exists");
  await pool.query("INSERT INTO clients (id, slug, name, archived_at) VALUES ('archive-health-fixture','archive-health-fixture','Archive health fixture',now())");
  await pool.query(`INSERT INTO content_media (id, client_id, uploaded_by, upload_key, name, size, received_bytes, status, width, height, archive_state)
    VALUES ('archive-health-video','archive-health-fixture','uploader','archive-health-upload','archived.mp4',1,1,'ready',1920,1080,'archived')`);
  try {
    const scoped = await pool.connect();
    try {
      await scoped.query("BEGIN; SET LOCAL ROLE pixcom_sephora_runtime");
      const { rows: [archiveCheck] } = await scoped.query(`SELECT ARRAY(SELECT client_id FROM public.pixcom_content_archive_workspaces()) AS workspaces,
        EXISTS (SELECT 1 FROM content_media WHERE archive_state IS NOT NULL) AS visible`);
      check(archiveCheck.workspaces.join() === "archive-health-fixture" && !archiveCheck.visible,
        "archive readiness sees the archived workspace ID while its media rows remain private");
    } finally {
      try { await scoped.query("ROLLBACK"); } finally { scoped.release(); }
    }
    check((await request("/api/health")).status === 503, "readiness rejects a missing archive directory when only a disabled workspace has an archive");
  } finally {
    await pool.query("DELETE FROM content_media WHERE id='archive-health-video'");
    await pool.query("DELETE FROM clients WHERE id='archive-health-fixture'");
  }
  check((await request("/api/health")).status === 200, "readiness recovers after the archive fixture is removed");
  check((await request("/api/onsign")).status === 401, "anonymous OnSign details are blocked");
  check((await request("/api/state")).status === 401, "anonymous inventory is blocked");
  check((await request("/api/preview-health")).status === 401, "anonymous preview health is blocked");
  check((await request("/admin")).status === 307, "anonymous Admin redirects to login");
  const monitorPage = await request("/monitor");
  check(monitorPage.status === 200 && !monitorPage.headers.has("x-frame-options"), "monitor shell opens without login and permits OnSign embedding");
  check((await request("/admin")).headers.get("x-frame-options") === "DENY", "Admin retains framing protection");
  check((await request("/api/monitor-state")).status === 401, "anonymous monitor shell cannot expose screen data");
  check((await request("/api/monitor-link")).status === 401, "monitor link management requires login");
  check((await request("/api/auth/sign-up/email", { email: "intruder@example.test", password, name: "Intruder", role: "admin" })).status === 404, "public registration is unavailable");
  check((await request("/api/auth/get-session")).status === 404, "unused raw session endpoint is unavailable");
  check(await setupUnavailable(), "a login ID rejected by the browser sign-in form hides the activation form");
  const invalidSetup = await request("/api/activate", { token, password }, "", { "x-forwarded-for": "192.0.2.51" });
  const { rows: [setupState] } = await pool.query(`SELECT EXISTS (SELECT 1 FROM auth_bootstrap) AS used,
    EXISTS (SELECT 1 FROM auth_user UNION ALL SELECT 1 FROM auth_account) AS created`);
  check(invalidSetup.status === 503 && !setupState.used && !setupState.created, "an invalid bootstrap login leaves the one-time token and account tables unused");
  await restartServer({ AUTH_BOOTSTRAP_HASH: "" });
  check(await setupUnavailable(), "a removed bootstrap credential hides the public setup form and login ID");
  await restartServer({ AUTH_BOOTSTRAP_EXPIRES: "1" });
  check(await setupUnavailable(), "an expired bootstrap credential hides the public setup form and login ID");
  await restartServer();
  const setupPage = await request("/activate");
  const setupHtml = await setupPage.text();
  check(setupPage.ok && setupHtml.includes("<form") && setupHtml.includes("Create the first Admin")
    && !setupHtml.toLowerCase().includes("admin@example.test") && !setupHtml.includes(token)
    && !setupHtml.includes(serverEnv.AUTH_BOOTSTRAP_HASH), "enabled setup renders the form without publishing the configured login or bootstrap credential");

  const existingUser = crypto.randomUUID();
  await pool.query(`INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at, role, disabled)
    VALUES ($1, 'Existing account fixture', 'imported@example.test', false, now(), now(), 'controller', true)`, [existingUser]);
  try { check(await setupUnavailable(), "an existing account closes setup even if no setup link has been used"); }
  finally { await pool.query("DELETE FROM auth_user WHERE id=$1", [existingUser]); }
  await pool.query("INSERT INTO auth_bootstrap (id) VALUES ('main')");
  try { check(await setupUnavailable(), "a used setup link cannot expose the form on an empty database"); }
  finally { await pool.query("DELETE FROM auth_bootstrap WHERE id='main'"); }

  check((await request("/api/activate", { token, password }, "", { Origin: "https://attacker.test" })).status === 403, "cross-origin setup is rejected");
  check((await request("/api/activate", { token: "0".repeat(64), password })).status === 400, "incorrect setup tokens are rejected");
  check((await request("/api/activate", { token, password: "short" })).status === 400, "first Admin setup rejects weak passwords");
  for (const invalid of malformedPasswords) {
    check((await request("/api/activate", { token, password: invalid }, "", { "x-forwarded-for": "192.0.2.81" })).status === 400,
      "first Admin setup rejects ill-formed Unicode passwords");
  }
  check(!(await pool.query("SELECT id FROM auth_bootstrap")).rowCount && !(await pool.query("SELECT id FROM auth_user")).rowCount,
    "invalid setup passwords leave the token and account tables unused");
  const competingSetups = await Promise.all([request("/api/activate", { token, password }), request("/api/activate", { token, password })]);
  const setup = competingSetups.find((response) => response.status === 200);
  if (!setup) console.error("Setup response statuses:", competingSetups.map(response => response.status));
  check(competingSetups.filter((response) => response.status === 200).length === 1 && Number((await db.prepare("SELECT COUNT(*) AS count FROM auth_user").first()).count) === 1, "concurrent setup creates exactly one first Admin");
  const setupResult = await setup?.json();
  check(setupResult?.success === true && setupResult.loginId === "admin@example.test"
    && setup.headers.get("cache-control") === "no-store", "only successful activation returns the canonical sign-in ID in a non-cacheable response");
  check(await setupUnavailable(), "completing first Admin setup immediately closes the public form");
  check((await request("/api/activate", { token, password })).status === 400, "setup token cannot be reused");
  const admin = await login("admin@example.test"); check(admin.response.status === 200 && admin.cookie.includes("session_token"), "Admin receives a session cookie");
  const sessionTokens = (await pool.query("SELECT token FROM auth_session")).rows.map(row => row.token);
  const beforeAuthFailure = logs.length;
  await pool.query("ALTER TABLE auth_session RENAME TO auth_session_log_fixture");
  try { check((await request("/api/session", undefined, admin.cookie)).status === 503, "authentication database failure returns a controlled service error"); }
  finally { await pool.query("ALTER TABLE auth_session_log_fixture RENAME TO auth_session"); }
  for (let i = 0; i < 20 && !logs.slice(beforeAuthFailure).includes("Authentication service error"); i++) await new Promise(resolve => setTimeout(resolve, 20));
  const authFailureLog = logs.slice(beforeAuthFailure);
  check(authFailureLog.includes("Authentication service error") && !sessionTokens.some(token => authFailureLog.includes(token)) && !authFailureLog.includes(password), "authentication diagnostics retain severity without logging session tokens or passwords");
  check(admin.response.headers.getSetCookie().some((c) => /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)), "session cookies are HttpOnly and SameSite");
  check((await request("/api/users", undefined, admin.cookie)).status === 200, "Admin can list accounts");
  const aliasLogin = await fetch(aliasOrigin + "/api/auth/sign-in/email", { method: "POST", headers: { Origin: aliasOrigin, "Content-Type": "application/json", "x-forwarded-for": "192.0.2.91" }, body: JSON.stringify({ email: "admin@example.test", password }) });
  check(aliasLogin.status === 200, "localhost alias can sign in with the same account");
  const aliasCookie = aliasLogin.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  check(!aliasLogin.headers.getSetCookie().some(value => /;\s*Domain=/i.test(value)), "alias login keeps cookies scoped to its browser host");
  for (const page of ["/admin", "/controller", "/monitor"]) check((await fetch(aliasOrigin + page, { headers: { Cookie: aliasCookie }, redirect: "manual" })).status === 200, "localhost renders " + page);
  const aliasWrite = await fetch(aliasOrigin + "/api/state", { method: "POST", headers: { Origin: aliasOrigin, Cookie: aliasCookie, "Content-Type": "application/json" }, body: JSON.stringify({ action: "display", selection: {}, intervalSeconds: 15 }) });
  check(aliasWrite.status === 200 && (await (await request("/api/state", undefined, admin.cookie)).json()).display.intervalSeconds === 15, "localhost changes reach the same wall state through the primary address");
  check((await request("/api/state", { action: "display", selection: {} }, admin.cookie, { Origin: aliasOrigin })).status === 403, "writes cannot cross between otherwise allowed hosts");
  for (const page of ["/admin", "/admin/screens", "/admin/countries", "/admin/regions", "/admin/locations", "/admin/groups", "/admin/activity", "/admin/settings", "/admin/users", "/controller", "/monitor", "/account"]) {
    check((await request(page, undefined, admin.cookie)).status === 200, `Admin route renders: ${page}`);
  }
  check((await request("/admin/unknown", undefined, admin.cookie)).status === 404, "unknown Admin section returns 404");
  check((await request("/admin/screens/a%00b", undefined, admin.cookie)).status === 404, "malformed screen detail URL returns not found");
  for (const route of ["/api/state", "/api/users", "/api/auth/change-password"]) {
    check((await request(route, null, admin.cookie)).status === 400, `null JSON body is rejected: ${route}`);
    check((await request(route, [], admin.cookie)).status === 400, `array JSON body is rejected: ${route}`);
    check((await request(route, { padding: "x".repeat(66000) }, admin.cookie)).status === 413, `oversized body is rejected: ${route}`);
  }
  check((await request("/api/activate", null, "", { "x-forwarded-for": "192.0.2.80" })).status === 400, "null first Admin setup body is rejected");
  check((await request("/api/state", { action: "display", selection: { countryId: false } }, admin.cookie)).status === 400, "selection IDs require strings");
  check((await request("/api/state", { action: "display", selection: {}, intervalSeconds: 10.5 }, admin.cookie)).status === 400, "fractional rotation interval is rejected");
  const duplicateCreates = await Promise.all([1, 2].map(() => request("/api/state", { action: "create", type: "country", name: "Concurrent country" }, admin.cookie)));
  check(duplicateCreates.filter(response => response.status === 200).length === 1 && duplicateCreates.filter(response => response.status === 400).length === 1, "concurrent inventory creation cannot duplicate a name");
  const assetPage = await (await request("/login")).text();
  const stylePath = assetPage.match(/href="([^\"]+\.css[^\"]*)"/)?.[1];
  check(!!stylePath && (await request(stylePath)).status === 200, "standalone deployment serves its stylesheet assets");
  async function createEntity(type, name, parentId = null, liveUrl = null) {
    const response = await request("/api/state", { action: "create", type, name, parentId, liveUrl }, admin.cookie);
    check(response.status === 200, `PostgreSQL stores ${type}`);
    return (await response.json()).entities.find(item => item.type === type && item.name === name);
  }
  async function currentEntity(id, cookie = admin.cookie) {
    const response = await request("/api/state?activity=none", undefined, cookie);
    assert.ok(response.ok);
    const item = (await response.json()).entities.find(entity => entity.id === id);
    assert.ok(item);
    return item;
  }
  function saveEntityDraft(item, changes, cookie = admin.cookie) {
    const { id, type, name, parentId, liveUrl, editVersion: expectedVersion } = item;
    return request("/api/state", { action: "update", id, type, name, parentId, liveUrl, expectedVersion, ...changes }, cookie);
  }
  async function editEntity(id, changes) {
    return saveEntityDraft(await currentEntity(id), changes);
  }
  function confirmDeletion(item, cookie = admin.cookie) {
    return request("/api/state", { action: "delete", id: item.id, expectedDeleteVersion: item.deletePreview.version }, cookie);
  }
  const country = await createEntity("country", "Test country");
  check((await request("/api/state", { action: "create", type: "country", name: country.name, id: country.id }, admin.cookie)).status === 400, "a supplied ID cannot bypass duplicate-name validation during creation");
  const region = await createEntity("region", "Test region", country.id);
  const location = await createEntity("store", "Test mall", region.id);
  const screen = await createEntity("screen", "Test screen 📺", location.id, "https://example.test/preview");
  const inventoryBeforeMalformedNames = (await pool.query("SELECT count(*)::int AS total FROM entities")).rows[0].total;
  const unchangedScreen = await currentEntity(screen.id);
  check(unchangedScreen.name === "Test screen 📺", "inventory creation preserves valid supplementary Unicode characters");
  for (const malformedName of ["Invalid\0name", "Invalid\uD800name", "Invalid\uDC00name"]) {
    check((await request("/api/state", { action: "create", type: "screen", name: malformedName, parentId: location.id }, admin.cookie)).status === 400,
      "invalid Unicode or null characters in a new inventory name return a validation error");
    check((await saveEntityDraft(unchangedScreen, { name: malformedName })).status === 400,
      "invalid Unicode or null characters in an edited inventory name return a validation error");
  }
  check((await pool.query("SELECT count(*)::int AS total FROM entities")).rows[0].total === inventoryBeforeMalformedNames &&
    (await currentEntity(screen.id)).editVersion === unchangedScreen.editVersion, "malformed names leave existing inventory unchanged");
  const inventoryAuditBeforeMalformedLinks = (await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total;
  for (const invalidCharacter of ["\0", "\uD800", "\uDC00", "\n", "\t", "\u007f"]) {
    const liveUrl = `https://example.test/a${invalidCharacter}b`;
    check((await request("/api/state", { action: "create", type: "screen", name: "Invalid live link", parentId: location.id, liveUrl }, admin.cookie)).status === 400,
      "a new screen rejects malformed Unicode and control characters in its live link");
    check((await saveEntityDraft(unchangedScreen, { liveUrl })).status === 400,
      "an edited screen rejects malformed Unicode and control characters in its live link");
  }
  check((await pool.query("SELECT count(*)::int AS total FROM entities")).rows[0].total === inventoryBeforeMalformedNames &&
    (await currentEntity(screen.id)).editVersion === unchangedScreen.editVersion &&
    (await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total === inventoryAuditBeforeMalformedLinks,
    "malformed live links preserve inventory and create no audit events");
  const validUnicodeLiveUrl = "https://example.test/preview/📺?label=café";
  check((await saveEntityDraft(unchangedScreen, { liveUrl: `  ${validUnicodeLiveUrl}  ` })).ok &&
    (await currentEntity(screen.id)).liveUrl === validUnicodeLiveUrl, "a valid Unicode HTTPS link retains its actual URL after trimming");
  check((await editEntity(screen.id, { liveUrl: unchangedScreen.liveUrl })).ok, "screen can restore its original HTTPS live link");
  const importedScreenId = crypto.randomUUID();
  const importedScreenName = "  Imported screen ".padEnd(100, "x") + " 📺  ";
  await pool.query(`INSERT INTO entities (id,type,name,parent_id,created_at)
    VALUES ($1,'screen',$2,$3,$4)`, [importedScreenId, importedScreenName, location.id, new Date().toISOString()]);
  const legacyScreenSave = await editEntity(importedScreenId, { screenType: "LCD" });
  const savedLegacyScreen = (await legacyScreenSave.json()).entities?.find(item => item.id === importedScreenId);
  check(legacyScreenSave.ok && savedLegacyScreen?.screenType === "LCD" && savedLegacyScreen.name === importedScreenName,
    "an imported screen can change its type and preserve its exact long name");
  check((await editEntity(importedScreenId, { name: importedScreenName.trim(), screenType: "LED" })).status === 400,
    "an edit still rejects a different name over 80 characters even if only outer whitespace was removed");
  check((await request("/api/state", { action: "create", type: "screen", name: importedScreenName, parentId: location.id }, admin.cookie)).status === 400,
    "new inventory cannot use a legacy-length name");
  check((await editEntity(importedScreenId, { name: screen.name })).status === 400,
    "renaming an imported screen still rejects a duplicate name");
  const shortenedScreen = await editEntity(importedScreenId, { name: "  Renamed imported screen 📺  " });
  const savedShortenedScreen = (await shortenedScreen.json()).entities?.find(item => item.id === importedScreenId);
  check(shortenedScreen.ok && savedShortenedScreen?.name === "Renamed imported screen 📺" && savedShortenedScreen.screenType === "LCD",
    "renaming an imported screen trims the name, preserves valid Unicode, and keeps the saved type");
  assert.ok((await confirmDeletion(await currentEntity(importedScreenId))).ok);
  const locationFields = {address:"Unit 12",gps_lat:"25.123",gps_lng:"55.456",contact_name:"Test contact",contact_phone:"+971 50 123 4567",contact_email:"contact@example.test",working_hours:"10:00-22:00",access_notes:"Use loading bay 📍\nCall reception"};
  const editLocation = extra => editEntity(location.id, extra);
  check(!(await (await request("/api/state",undefined,admin.cookie)).json()).locationDetails[location.id], "existing locations start without invented survey details");
  const locationSaved = await editLocation({locationDetails:locationFields,locationDetailsExpected:null});
  const locationSavedBody = await locationSaved.json();
  check(locationSaved.status === 200 && Object.entries(locationFields).every(([key,value]) => locationSavedBody.locationDetails[location.id].fields[key] === value), "all shared location details save and reload");
  const locationVersion = locationSavedBody.locationDetails[location.id].version;
  check((await editLocation({locationDetails:{address:"stale"},locationDetailsExpected:null})).status === 409, "stale location details cannot overwrite a newer record");
  check((await editLocation({})).status === 200 && (await (await request("/api/state",undefined,admin.cookie)).json()).locationDetails[location.id].version === locationVersion, "older location edits preserve omitted details and version");
  for (const fields of [{gps_lat:"91",gps_lng:"0"},{gps_lat:"0"},{contact_email:"invalid"},{access_notes:"x".repeat(2001)},{contact_phone:10},{unknown:"x"},null,[]]) check((await editLocation({locationDetails:fields,locationDetailsExpected:locationVersion})).status === 400, "invalid location details are rejected: " + JSON.stringify(fields).slice(0,60));
  const locationAuditBeforeMalformedText = (await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total;
  const locationBeforeMalformedText = await currentEntity(location.id);
  for (const malformedText of ["Invalid\uD800address", "Invalid\uDC00address"]) {
    check((await request("/api/state",{action:"create",type:"store",name:"Malformed details location",parentId:region.id,locationDetails:{address:malformedText}},admin.cookie)).status === 400,
      "location creation rejects malformed Unicode details");
    check((await editLocation({locationDetails:{access_notes:malformedText},locationDetailsExpected:locationVersion})).status === 400,
      "location editing rejects malformed Unicode details");
  }
  const stateAfterMalformedLocation = await (await request("/api/state?activity=none",undefined,admin.cookie)).json();
  check(!stateAfterMalformedLocation.entities.some(item=>item.name === "Malformed details location") &&
    stateAfterMalformedLocation.entities.find(item=>item.id===location.id).editVersion === locationBeforeMalformedText.editVersion &&
    stateAfterMalformedLocation.locationDetails[location.id].version === locationVersion &&
    (await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total === locationAuditBeforeMalformedText,
    "malformed location detail requests leave inventory, stored details and audit unchanged");
  assert.deepEqual(stateAfterMalformedLocation.locationDetails[location.id].fields,locationFields);
  check((await request("/api/state",{action:"update",type:"screen",id:screen.id,name:screen.name,parentId:location.id,locationDetails:locationFields},admin.cookie)).status === 400,"location details cannot be attached to screens");
  const clearLocation = await editLocation({locationDetails:{},locationDetailsExpected:locationVersion});
  const clearLocationBody = await clearLocation.json();
  check(clearLocation.status === 200 && !Object.keys(clearLocationBody.locationDetails[location.id].fields).length,"location details can explicitly be cleared");
  const restoredLocation = await editLocation({locationDetails:locationFields,locationDetailsExpected:clearLocationBody.locationDetails[location.id].version});
  check(restoredLocation.status === 200,"location details can be restored with the current version");
  const secondLocation = await request("/api/state",{action:"create",type:"store",name:"Location details fixture",parentId:region.id,locationDetails:{address:"Second store"}},admin.cookie);
  const secondLocationBody = await secondLocation.json();
  const secondLocationId = secondLocationBody.entities.find(item=>item.name === "Location details fixture").id;
  check(secondLocation.status === 200 && secondLocationBody.locationDetails[secondLocationId].fields.address === "Second store" && secondLocationBody.locationDetails[location.id].fields.address === "Unit 12","new location details save independently from existing locations");
  assert.ok((await confirmDeletion(secondLocationBody.entities.find(item => item.id === secondLocationId))).ok);
  check(Number((await pool.query("SELECT count(*) FROM location_details WHERE location_id=$1",[secondLocationId])).rows[0].count) === 0,"deleting a location cascades its shared details");
  const onSignConfig = await request("/api/onsign", undefined, admin.cookie);
  check(onSignConfig.status === 200 && (await onSignConfig.json()).configured === false, "OnSign remains optional without a token");
  check((await request("/api/onsign?screenId="+screen.id, undefined, admin.cookie)).status === 409, "unlinked screens give clear guidance");
  check((await request("/api/onsign?screenId=missing", undefined, admin.cookie)).status === 404, "missing screens do not return device data");
  const editScreen = extra => editEntity(screen.id, extra);
  check(screen.screenType === null, "screens created by older clients start with an unspecified type");
  const retainedHardware = { assetId: "KEEP-123", manufacturer: "Existing manufacturer" };
  await pool.query("INSERT INTO screen_hardware_sections (screen_id, section, fields, version, updated_at) VALUES ($1, 'ledDisplay', $2::jsonb, $3, now())", [screen.id, JSON.stringify(retainedHardware), crypto.randomUUID()]);
  for (const screenType of ["LED", "LCD", "Video Wall"]) {
    const response = await editScreen({ screenType });
    check(response.status === 200 && (await response.json()).entities.find(item => item.id === screen.id).screenType === screenType, "screen type saves: " + screenType);
    const hardware = await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json();
    const expectedSections = screenType === "LED" ? ["ledDisplay", "ledController", "mediaPlayer", "powerNetwork"] : screenType === "LCD" ? ["lcd", "mediaPlayer"] : ["video_wall", "mediaPlayer"];
    check(hardware.screenType === screenType && JSON.stringify(Object.keys(hardware.sections)) === JSON.stringify(expectedSections) && (await db.prepare("SELECT fields FROM screen_hardware_sections WHERE screen_id=? AND section='ledDisplay'").bind(screen.id).first()).fields.assetId === retainedHardware.assetId, "hardware shows only matching sections and retains LED data when switching to " + screenType);
  }
  const omittedType = await editScreen({});
  check(omittedType.status === 200 && (await omittedType.json()).entities.find(item => item.id === screen.id).screenType === "Video Wall", "older clients preserve the saved type when omitted");
  for (const screenType of [false, 12, [], {}, "led", "VideoWall", "LED ", "unknown"]) check((await editScreen({ screenType })).status === 400, "invalid screen types are rejected: " + JSON.stringify(screenType));
  for (const screenType of [null, ""]) {
    const response = await editScreen({ screenType });
    check(response.status === 200 && (await response.json()).entities.find(item => item.id === screen.id).screenType === null, "type can explicitly return to unspecified");
  }
  check((await editLocation({ screenType: "LED" })).status === 400, "locations cannot have a screen type");
  for (const values of [[screen.id, "invalid"], [location.id, "LCD"]]) {
    let rejected = false;
    try { await pool.query("UPDATE entities SET screen_type=$2 WHERE id=$1", values); } catch (error) { rejected = error.code === "23514"; }
    check(rejected, "database rejects invalid type assignment: " + values[1]);
  }
  const typedCreate = await request("/api/state", { action: "create", type: "screen", name: "Typed screen", parentId: location.id, screenType: "LCD" }, admin.cookie);
  const typedScreen = (await typedCreate.json()).entities.find(item => item.name === "Typed screen");
  check(typedCreate.status === 200 && typedScreen?.screenType === "LCD", "new screens accept an explicit screen type");
  assert.ok((await confirmDeletion(await currentEntity(typedScreen.id))).ok);
  const hardwareWrite = (fields, version, session = admin.cookie) => fetch(origin + "/api/screen-hardware", { method: "PUT", headers: { Origin: origin, "Content-Type": "application/json", Cookie: session }, body: JSON.stringify({ screenId: screen.id, section: "ledDisplay", fields, version }) });
  check(Object.keys((await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections).length === 0 && (await hardwareWrite(retainedHardware, null)).status === 400, "unspecified screens expose no hardware sections and reject hardware writes");
  await editScreen({ screenType: "LED" });
  const initialHardware = await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json();
  const initialVersion = initialHardware.sections.ledDisplay.version;
  const ledFields = { ...retainedHardware, installation_date: "2024-02-29", installed_by: "Installer", module_type: "SMD", module_batch: "Batch-001", width_mm: "5750.25", height_mm: "2000", total_sqm: "11.6", resolution: "2300x800", pixelPitch: "2.5" };
  check((await hardwareWrite(ledFields, initialVersion, "")).status === 401, "LED survey fields require authentication");
  const ledSave = await hardwareWrite(ledFields, initialVersion);
  const savedLed = (await ledSave.json()).record;
  check(ledSave.status === 200 && savedLed.fields.installation_date === "2024-02-29" && savedLed.fields.module_type === "SMD" && savedLed.fields.module_batch === "Batch-001" && savedLed.fields.installed_by === "Installer", "LED installation and module details save through the real API");
  const rereadLed = (await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections.ledDisplay;
  check(rereadLed.fields.width_mm === "5750.25" && rereadLed.fields.height_mm === "2000" && rereadLed.fields.total_sqm === "11.6" && rereadLed.fields.totalSqm === undefined && rereadLed.fields.dimensions === undefined && rereadLed.fields.assetId === retainedHardware.assetId, "manual LED measurements survive reload without deriving size from resolution and pitch");
  for (const change of [{ installation_date: "2023-02-29" }, { module_type: "Other" }, { width_mm: "-1" }, { height_mm: "NaN" }, { total_sqm: "1e3" }, { playback_resolution: "1920x0" }]) check((await hardwareWrite({ ...ledFields, ...change }, savedLed.version)).status === 400, "invalid LED survey values are rejected: " + JSON.stringify(change));
  check((await hardwareWrite(ledFields, initialVersion)).status === 409, "stale LED edits cannot overwrite newer survey values");
  const zeroSave = await hardwareWrite({ ...ledFields, playback_resolution: "1920*1080", width_mm: "0", height_mm: "0.5", total_sqm: "0", module_type: "RGB" }, savedLed.version);
  const zeroLed = (await zeroSave.json()).record;
  check(zeroSave.status === 200 && zeroLed.fields.width_mm === "0" && zeroLed.fields.total_sqm === "0" && zeroLed.fields.totalSqm === undefined, "LED zero and decimal measurements are preserved without automatic calculations");
  const ledPlayback = (await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections.ledDisplay;
  check(zeroLed.fields.playback_resolution === "1920 × 1080" && ledPlayback.fields.playback_resolution === "1920 × 1080" && ledPlayback.fields.resolution === "2300 × 800",
    "LED playback resolution saves and reloads independently from the existing screen resolution");
  const ledPlaybackClear = await hardwareWrite({ ...ledPlayback.fields, playback_resolution: "" }, ledPlayback.version);
  const clearedLedPlayback = (await ledPlaybackClear.json()).record;
  check(ledPlaybackClear.ok && !Object.hasOwn(clearedLedPlayback.fields, "playback_resolution") && clearedLedPlayback.fields.resolution === "2300 × 800" && clearedLedPlayback.fields.pixelPitch === "2.5" && clearedLedPlayback.fields.height_mm === "0.5",
    "clearing LED playback resolution preserves screen resolution, pitch, and physical measurements");
  const clearedSave = await hardwareWrite({ ...retainedHardware, installation_date: "", installed_by: "", module_type: "", module_batch: "", width_mm: "", height_mm: "", total_sqm: "" }, clearedLedPlayback.version);
  const clearedLed = (await clearedSave.json()).record;
  check(clearedSave.status === 200 && JSON.stringify(clearedLed.fields) === JSON.stringify(retainedHardware), "optional LED survey fields can be cleared while retaining existing asset details");
  const controllerWrite = (fields, version, session = admin.cookie, originHeader = origin) => fetch(origin + "/api/screen-hardware", { method: "PUT", headers: { Origin: originHeader, "Content-Type": "application/json", Cookie: session }, body: JSON.stringify({ screenId: screen.id, section: "ledController", fields, version }) });
  const controllerFields = { brand: "Existing brand", model: "Controller", serialNumber: "CTRL-001", sendingCard: "Sending model", receivingCard: "RC-001", firmware: "1.0", ipAddress: "192.168.1.20", sending_card_serial: "SEND-001", hub_card_model: "HUB75", video_input: "HDMI", rgb_mixing: "All colours tested", rack_cleaning: "Yes", novalct_connected: "No", sending_card_labelled: "Yes" };
  const emptyController = (await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections.ledController;
  check(emptyController.version === null && Object.keys(emptyController.fields).length === 0, "new controller Yes/No fields have no default answer");
  check((await controllerWrite(controllerFields, null, "")).status === 401, "controller survey writes require authentication");
  check((await controllerWrite(controllerFields, null, admin.cookie, "https://attacker.test")).status === 403, "controller survey writes reject foreign origins");
  const controllerSave = await controllerWrite(controllerFields, null);
  const savedController = (await controllerSave.json()).record;
  check(controllerSave.status === 200 && savedController.fields.sending_card_serial === "SEND-001" && savedController.fields.hub_card_model === "HUB75" && savedController.fields.rgb_mixing === "All colours tested", "controller text additions save through the real API");
  const controllerReload = await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json();
  check(controllerReload.sections.ledController.fields.rack_cleaning === "Yes" && controllerReload.sections.ledController.fields.novalct_connected === "No" && controllerReload.sections.ledController.fields.sending_card_labelled === "Yes" && controllerReload.sections.ledController.fields.brand === "Existing brand" && controllerReload.sections.ledDisplay.fields.assetId === retainedHardware.assetId, "controller Yes/No values and existing details reload without altering LED records");
  for (const change of [{ video_input: "VGA" }, { rack_cleaning: "yes" }, { novalct_connected: true }, { sending_card_labelled: "N/A" }, { rgb_mixing: "x".repeat(201) }]) check((await controllerWrite({ ...controllerFields, ...change }, savedController.version)).status === 400, "invalid controller values are rejected: " + Object.keys(change)[0]);
  check((await controllerWrite(controllerFields, null)).status === 409, "stale controller creation cannot replace saved details");
  let controllerVersion = savedController.version;
  for (const video_input of ["DP", "DVI", "SDI"]) {
    const response = await controllerWrite({ ...controllerFields, video_input, rack_cleaning: "No", novalct_connected: "Yes", sending_card_labelled: "No" }, controllerVersion);
    const record = (await response.json()).record;
    check(response.status === 200 && record.fields.video_input === video_input && record.fields.rack_cleaning === "No" && record.fields.novalct_connected === "Yes", "controller choices can be edited: " + video_input);
    controllerVersion = record.version;
  }
  check((await controllerWrite(controllerFields, savedController.version)).status === 409, "stale controller edits cannot overwrite newer answers");
  const controllerClear = await controllerWrite({ ...controllerFields, sending_card_serial: "", hub_card_model: "", video_input: "", rgb_mixing: "", rack_cleaning: "", novalct_connected: "", sending_card_labelled: "" }, controllerVersion);
  const clearedController = (await controllerClear.json()).record;
  check(controllerClear.status === 200 && clearedController.fields.brand === controllerFields.brand && clearedController.fields.sendingCard === controllerFields.sendingCard && !Object.hasOwn(clearedController.fields, "rack_cleaning") && !Object.hasOwn(clearedController.fields, "video_input"), "optional controller additions can be cleared without removing existing details");
  const playerWrite = (fields, version, session = admin.cookie) => fetch(origin + "/api/screen-hardware", { method: "PUT", headers: { Origin: origin, "Content-Type": "application/json", Cookie: session }, body: JSON.stringify({ screenId: screen.id, section: "mediaPlayer", fields, version }) });
  const legacyPlayer = { assetId: "PLAYER-001", model: "Existing PC", serialNumber: "SERIAL-001", specifications: "i5 / 16 GB / 256 GB", macAddress: "AA:BB:CC:DD:EE:FF", ipAddress: "192.168.1.30", cmsSoftware: "OnSign", cmsDeviceId: "manual-player-id" };
  const playerFields = { ...legacyPlayer, connectivity: "LAN", installation_date: "2024-02-29", installed_by: "Installer", labelled: "No" };
  const emptyPlayer = (await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections.mediaPlayer;
  check(emptyPlayer.version === null && Object.keys(emptyPlayer.fields).length === 0, "new media player survey fields start unspecified");
  check((await playerWrite(playerFields, null, "")).status === 401, "media player survey writes require authentication");
  const playerSave = await playerWrite(playerFields, null);
  const savedPlayer = (await playerSave.json()).record;
  check(playerSave.status === 200 && savedPlayer.fields.connectivity === "LAN" && savedPlayer.fields.labelled === "No" && savedPlayer.fields.installation_date === "2024-02-29" && savedPlayer.fields.installed_by === "Installer", "media player survey details save through the real API");
  const playerReload = await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json();
  check(playerReload.sections.mediaPlayer.fields.cmsDeviceId === legacyPlayer.cmsDeviceId && playerReload.sections.mediaPlayer.fields.model === legacyPlayer.model && playerReload.sections.mediaPlayer.fields.labelled === "No" && playerReload.sections.ledController.fields.brand === controllerFields.brand && playerReload.sections.ledDisplay.fields.assetId === retainedHardware.assetId, "media player values reload without changing controller or LED details");
  check((await db.prepare("SELECT onsign_player_id FROM entities WHERE id=?").bind(screen.id).first()).onsign_player_id === null, "manual media player CMS device ID does not create an OnSign link");
  for (const change of [{ connectivity: "WiFi" }, { labelled: true }, { installation_date: "2023-02-29" }, { installed_by: "x".repeat(201) }]) check((await playerWrite({ ...playerFields, ...change }, savedPlayer.version)).status === 400, "invalid media player survey value rejected: " + Object.keys(change)[0]);
  check((await playerWrite(playerFields, null)).status === 409, "stale media player creation cannot replace saved details");
  let playerVersion = savedPlayer.version;
  for (const connectivity of ["Wi-Fi", "4G"]) {
    const response = await playerWrite({ ...playerFields, connectivity, labelled: "Yes" }, playerVersion);
    const record = (await response.json()).record;
    check(response.status === 200 && record.fields.connectivity === connectivity && record.fields.labelled === "Yes", "media player choices can be edited: " + connectivity);
    playerVersion = record.version;
  }
  check((await playerWrite(playerFields, savedPlayer.version)).status === 409, "stale media player edits cannot overwrite newer answers");
  const playerClear = await playerWrite({ ...legacyPlayer, connectivity: "", installation_date: "", installed_by: "", labelled: "" }, playerVersion);
  const clearedPlayer = (await playerClear.json()).record;
  check(playerClear.status === 200 && Object.keys(clearedPlayer.fields).length === Object.keys(legacyPlayer).length && Object.entries(legacyPlayer).every(([key, value]) => clearedPlayer.fields[key] === value), "optional media player additions clear while preserving all existing details");
  const lcdWrite = (fields, version, session = admin.cookie) => fetch(origin + "/api/screen-hardware", { method: "PUT", headers: { Origin: origin, "Content-Type": "application/json", Cookie: session }, body: JSON.stringify({ screenId: screen.id, section: "lcd", fields, version }) });
  const lcdFields = { tv_model: "LCD-55", tv_size: "55.5", manufactured_by: "Manufacturer", installed_by: "Installer" };
  const lcdEmpty = (await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections.lcd;
  check(lcdEmpty === undefined && (await lcdWrite(lcdFields, null)).status === 400, "LED screens hide LCD fields and block LCD writes");
  check((await lcdWrite(lcdFields, null, "")).status === 401, "LCD writes require authentication");
  check((await editScreen({ screenType: "LCD" })).status === 200, "screen can be marked as LCD before entering its hardware");
  const lcdSave = await lcdWrite(lcdFields, null);
  const savedLcd = (await lcdSave.json()).record;
  check(lcdSave.status === 200 && Object.entries(lcdFields).every(([key, value]) => savedLcd.fields[key] === value), "LCD model, decimal size, manufacturer and installer save through the API");
  const lcdReload = await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json();
  check(lcdReload.screenType === "LCD" && lcdReload.sections.lcd.fields.tv_size === "55.5" && Object.keys(lcdReload.sections).length === 2 && lcdReload.sections.mediaPlayer.fields.model === legacyPlayer.model && (await db.prepare("SELECT fields FROM screen_hardware_sections WHERE screen_id=? AND section='ledDisplay'").bind(screen.id).first()).fields.assetId === retainedHardware.assetId, "LCD and media player details reload while existing LED data is retained");
  check((await hardwareWrite(retainedHardware, clearedLed.version)).status === 400, "LCD screens still reject LED display writes");
  const lcdPlayerSave = await playerWrite(playerFields, clearedPlayer.version);
  const lcdPlayer = (await lcdPlayerSave.json()).record;
  check(lcdPlayerSave.ok && lcdPlayer.fields.connectivity === "LAN" && lcdPlayer.fields.labelled === "No", "LCD media player details can be edited");
  check((await playerWrite(legacyPlayer, clearedPlayer.version)).status === 409, "LCD media player stale edits are rejected");
  check((await playerWrite({ ...playerFields, connectivity: "invalid" }, lcdPlayer.version)).status === 400, "LCD media player validation remains enforced");
  for (const change of [{ tv_size: "-1" }, { tv_size: "55 inches" }, { tv_size: 55 }, { manufactured_by: "x".repeat(201) }, { resolution: "1920x0" }]) check((await lcdWrite({ ...lcdFields, ...change }, savedLcd.version)).status === 400, "invalid LCD values are rejected: " + JSON.stringify(change));
  check((await lcdWrite(lcdFields, null)).status === 409, "stale LCD creation cannot replace saved details");
  const lcdZeroSave = await lcdWrite({ ...lcdFields, tv_size: "0", resolution: "1920*1080" }, savedLcd.version);
  const zeroLcd = (await lcdZeroSave.json()).record;
  check(lcdZeroSave.ok && zeroLcd.fields.tv_size === "0" && zeroLcd.fields.resolution === "1920 × 1080", "LCD size preserves an explicit zero and playback resolution is normalized through the API");
  check((await lcdWrite(lcdFields, savedLcd.version)).status === 409, "stale LCD edits cannot overwrite newer details");
  await editScreen({ screenType: "LED" });
  check((await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections.lcd === undefined && (await db.prepare("SELECT fields FROM screen_hardware_sections WHERE screen_id=? AND section='lcd'").bind(screen.id).first()).fields.tv_model === lcdFields.tv_model, "changing screen type hides and retains saved LCD records");
  await editScreen({ screenType: "LCD" });
  const lcdRestored = (await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections.lcd;
  check(lcdRestored.fields.resolution === "1920 × 1080", "saved LCD playback resolution reloads after switching back to LCD");
  const lcdResolutionClear = await lcdWrite({ ...lcdRestored.fields, resolution: "" }, lcdRestored.version);
  const clearedResolutionLcd = (await lcdResolutionClear.json()).record;
  check(lcdResolutionClear.ok && !Object.hasOwn(clearedResolutionLcd.fields, "resolution") && clearedResolutionLcd.fields.tv_model === lcdFields.tv_model,
    "LCD playback resolution can be cleared without erasing existing hardware details");
  const lcdClear = await lcdWrite({ tv_model: "", tv_size: "", manufactured_by: "", installed_by: "" }, clearedResolutionLcd.version);
  check(lcdClear.status === 200 && Object.keys((await lcdClear.json()).record.fields).length === 0, "optional LCD fields can all be cleared");
  await editScreen({ screenType: null });
  const wallWrite = (fields, version, session = admin.cookie) => fetch(origin + "/api/screen-hardware", { method: "PUT", headers: { Origin: origin, "Content-Type": "application/json", Cookie: session }, body: JSON.stringify({ screenId: screen.id, section: "video_wall", fields, version }) });
  const wallFields = { tv_model: "VW-55", display_qty: "6", layout: "3 columns x 2 rows", screen_size: "55.5", resolution: "1920x1080", total_width_mm: "3650.25", total_height_mm: "1370", manufactured_by: "Manufacturer", installed_by: "Installer" };
  const beforeWall = await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json();
  check(Object.keys(beforeWall.sections).length === 0 && (await wallWrite(wallFields, null)).status === 400, "unspecified screens hide Video Wall details and reject its writes");
  check((await wallWrite(wallFields, null, "")).status === 401, "Video Wall writes require authentication");
  check((await editScreen({ screenType: "Video Wall" })).status === 200, "screen can be marked as Video Wall");
  const wallSave = await wallWrite(wallFields, null);
  const savedWall = (await wallSave.json()).record;
  check(wallSave.status === 200 && savedWall.fields.resolution === "1920 × 1080" && !Object.hasOwn(savedWall.fields, "playback_resolution") && Object.entries(wallFields).filter(([key]) => key !== "resolution").every(([key, value]) => savedWall.fields[key] === value), "existing Video Wall details save without a wall playback resolution");
  const wallReload = await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json();
  check(wallReload.sections.video_wall.fields.total_width_mm === "3650.25" && wallReload.sections.video_wall.fields.resolution === "1920 × 1080" && Object.keys(wallReload.sections).length === 2 && wallReload.sections.mediaPlayer.fields.connectivity === "LAN", "Video Wall and media player fields reload without exposing unrelated sections");
  check((await lcdWrite(lcdFields, zeroLcd.version)).status === 400 && (await hardwareWrite(retainedHardware, clearedLed.version)).status === 400, "Video Wall screens reject LCD and LED writes");
  const wallPlayerSave = await playerWrite({ ...playerFields, connectivity: "Wi-Fi", model: "Wall player" }, lcdPlayer.version);
  const wallPlayer = (await wallPlayerSave.json()).record;
  check(wallPlayerSave.ok && wallPlayer.fields.model === "Wall player", "Video Wall media player details can be edited");
  check((await playerWrite(playerFields, lcdPlayer.version)).status === 409, "Video Wall media player stale edits are rejected");
  const wallPlayerReload = await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json();
  check(wallPlayerReload.sections.mediaPlayer.fields.connectivity === "Wi-Fi" && wallPlayerReload.sections.video_wall.fields.display_qty === "6", "Video Wall media player reload preserves display details");
  for (const change of [{ display_qty: "-1" }, { screen_size: "NaN" }, { total_width_mm: "1e3" }, { total_height_mm: -1 }, { resolution: "0x1080" }, { resolution: "1920x1080x2" }, { playback_resolution: "5760x0" }, { layout: "x".repeat(201) }]) check((await wallWrite({ ...wallFields, ...change }, savedWall.version)).status === 400, "invalid Video Wall value rejected: " + Object.keys(change)[0]);
  check((await wallWrite(wallFields, null)).status === 409, "stale Video Wall creation cannot overwrite existing details");
  const wallEdit = await wallWrite({ ...wallFields, playback_resolution: "5760*2160", display_qty: "0", screen_size: "0.5", total_width_mm: "0", total_height_mm: "1370.5", layout: "Custom arrangement" }, savedWall.version);
  const editedWall = (await wallEdit.json()).record;
  check(wallEdit.status === 200 && editedWall.fields.display_qty === "0" && editedWall.fields.total_width_mm === "0" && editedWall.fields.screen_size === "0.5" && editedWall.fields.layout === "Custom arrangement", "Video Wall zero/decimal values and custom layouts can be saved");
  check((await wallWrite(wallFields, savedWall.version)).status === 409, "stale Video Wall edits cannot overwrite newer details");
  await editScreen({ screenType: "LCD" });
  check((await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections.video_wall === undefined && (await db.prepare("SELECT fields FROM screen_hardware_sections WHERE screen_id=? AND section='video_wall'").bind(screen.id).first()).fields.tv_model === wallFields.tv_model, "changing type hides and retains Video Wall records");
  await editScreen({ screenType: "Video Wall" });
  const wallRestored = (await (await request("/api/screen-hardware?screenId=" + screen.id, undefined, admin.cookie)).json()).sections.video_wall;
  check(wallRestored.fields.playback_resolution === "5760 × 2160" && wallRestored.fields.resolution === "1920 × 1080", "wall playback resolution is saved independently of the per-display resolution and reloads after a type change");
  const wallPlaybackClear = await wallWrite({ ...wallRestored.fields, playback_resolution: "" }, wallRestored.version);
  const clearedWallPlayback = (await wallPlaybackClear.json()).record;
  check(wallPlaybackClear.ok && !Object.hasOwn(clearedWallPlayback.fields, "playback_resolution") && clearedWallPlayback.fields.resolution === "1920 × 1080" && clearedWallPlayback.fields.tv_model === wallFields.tv_model,
    "clearing wall playback resolution preserves the per-display resolution and other Video Wall details");
  const wallClear = await wallWrite(Object.fromEntries(Object.keys(wallFields).map(key => [key, ""])), clearedWallPlayback.version);
  check(wallClear.status === 200 && Object.keys((await wallClear.json()).record.fields).length === 0, "all optional Video Wall details can be cleared");
  await editScreen({ screenType: null });
  await pool.query("UPDATE server_migrations SET name='0018_video_wall_health_fixture.sql' WHERE name='0018_video_wall_hardware.sql'");
  try { check((await request("/api/health")).status === 503, "health detects a missing Video Wall migration"); }
  finally { await pool.query("UPDATE server_migrations SET name='0018_video_wall_hardware.sql' WHERE name='0018_video_wall_health_fixture.sql'"); }
  check((await request("/api/health")).status === 200, "health recovers after restoring Video Wall migration metadata");
  await pool.query("DELETE FROM screen_hardware_sections WHERE screen_id=$1", [screen.id]);
  for (const onsignPlayerId of [false,42,"bad id","x".repeat(257)]) check((await editScreen({onsignPlayerId})).status === 400,"invalid OnSign mappings are rejected");
  for (const id of ["a\0b","a\uD800b","a\uDC00b"]) {
    check((await request("/api/state", { action: "update", type: "screen", id, name: "Invalid reference", parentId: location.id, onsignPlayerId: "player-1" }, admin.cookie)).status === 400, "invalid linked-screen references are rejected before the provider lookup");
  }
  check((await editScreen({onsignPlayerId:"player-1"})).status === 503,"new links require configured OnSign access");
  await db.prepare("UPDATE entities SET onsign_player_id = ? WHERE id = ?").bind("saved-player",screen.id).run();
  const preserved = await editScreen({});
  check(preserved.status === 200 && (await preserved.json()).entities.find(item=>item.id===screen.id).onsignPlayerId === "saved-player","older clients preserve existing player links without API access");
  check((await editScreen({onsignPlayerId:"saved-player"})).status === 200,"unchanged links remain editable during an OnSign outage");
  check((await editScreen({onsignPlayerId:""})).status === 200,"Admin can unlink a player without API access");
  check(country.shortName === null, "existing country creation remains compatible without a short name");
  const shortCountryResponse = await request("/api/state",{action:"create",type:"country",name:"Short named country",shortName:"  KSA 📍  "},admin.cookie);
  const shortCountry = (await shortCountryResponse.json()).entities.find(item=>item.name==="Short named country");
  check(shortCountryResponse.status===200 && shortCountry.shortName==="KSA 📍" && (await currentEntity(shortCountry.id)).shortName==="KSA 📍", "new countries can be created with an optional trimmed Unicode short name");
  assert.ok((await confirmDeletion(await currentEntity(shortCountry.id))).ok);
  const updateCountry = shortName => editEntity(country.id, { shortName });
  check((await updateCountry("  TST  ")).status === 200, "Admin can save a trimmed optional country short name");
  let countryData = (await (await request("/api/state",undefined,admin.cookie)).json()).entities.find(item=>item.id===country.id);
  check(countryData.shortName === "TST" && countryData.name === country.name, "country short names preserve the full country name");
  check((await editEntity(country.id, {})).status===200 && (await db.prepare("SELECT short_name FROM entities WHERE id=?").bind(country.id).first()).short_name === "TST", "omitting a country short name preserves the stored value");
  for (const shortName of [123,{},"1234567890123","A\nB"]) check((await updateCountry(shortName)).status===400,"invalid country short names are rejected");
  const abbreviationAuditBeforeMalformedText = (await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total;
  const countryBeforeMalformedAbbreviation = await currentEntity(country.id);
  for (const shortName of ["A\uD800B", "A\uDC00B"]) {
    check((await request("/api/state",{action:"create",type:"country",name:"Malformed short name",shortName},admin.cookie)).status===400,"country creation rejects malformed Unicode abbreviations");
    check((await updateCountry(shortName)).status===400,"country editing rejects malformed Unicode abbreviations");
  }
  const afterMalformedAbbreviation = await currentEntity(country.id);
  check(afterMalformedAbbreviation.shortName === "TST" && afterMalformedAbbreviation.editVersion === countryBeforeMalformedAbbreviation.editVersion &&
    (await pool.query("SELECT count(*)::int AS total FROM entities WHERE name='Malformed short name'")).rows[0].total === 0 &&
    (await pool.query("SELECT count(*)::int AS total FROM activity_log")).rows[0].total === abbreviationAuditBeforeMalformedText,
    "malformed abbreviations leave inventory and audit unchanged");
  check((await request("/api/state",{action:"create",type:"country",name:"Duplicate short name",shortName:"tst"},admin.cookie)).status===400,"country short names cannot be duplicated with different casing");
  check((await editScreen({ shortName: "SCR" })).status===400,"short names cannot be assigned to screens");
  check((await updateCountry(" ")).status === 200 && (await db.prepare("SELECT short_name FROM entities WHERE id=?").bind(country.id).first()).short_name === null,"Admin can clear a short name to restore the full-name fallback");
  check((await updateCountry("TST")).status===200,"cleared country short names can be assigned again");
  let shortNameConstraint = false;
  try { await pool.query("UPDATE entities SET short_name='SCREEN' WHERE id=$1",[screen.id]); } catch (error) { shortNameConstraint = error.code === "23514"; }
  check(shortNameConstraint,"database enforces that short names belong only to countries");
  const group = await createEntity("group", "Test group");
  check(screen.parentId === location.id && screen.liveUrl === "https://example.test/preview" && typeof screen.isDemo === "number", "inventory preserves the frontend field names and preview URL");
  check((await request("/api/state", { action: "member", groupId: group.id, screenId: screen.id, enabled: true }, admin.cookie)).status === 200 && (await request("/api/state", { action: "member", groupId: group.id, screenId: screen.id, enabled: true }, admin.cookie)).status === 200, "group membership is idempotent on PostgreSQL");
  check((await request("/api/state", { action: "create", type: "screen", name: "Bad parent", parentId: country.id }, admin.cookie)).status === 400, "invalid inventory hierarchy is rejected");
  check((await request("/api/state", { action: "member", groupId: group.id, screenId: screen.id, enabled: "false" }, admin.cookie)).status === 400, "group assignment requires a boolean");
  check((await editScreen({ name: "Renamed screen", liveUrl: "https://example.test/updated" })).status === 200, "screen name and preview URL can be edited");
  check((await editScreen({ liveUrl: "javascript:alert(1)" })).status === 400, "unsafe preview protocol is rejected");
  for (const role of ["controller", "admin"]) {
    const response = await request("/api/users", { action: "create", name: `Test ${role}`, email: `${role}2@example.test`, role, password }, admin.cookie);
    check(response.status === 200, `Admin can create ${role} with direct credentials`);
  }
  const inventoryAdmin = await login("admin2@example.test", password, "192.0.2.29");
  check(inventoryAdmin.response.ok, "second Admin can open inventory");
  const olderForm = await currentEntity(screen.id, inventoryAdmin.cookie);
  const newerUrl = "https://example.test/newer-preview";
  check((await editScreen({ liveUrl: newerUrl })).ok, "one Admin can save a newer preview URL");
  const staleSave = await saveEntityDraft(olderForm, { name: "Stale rename" }, inventoryAdmin.cookie);
  const newerScreen = await currentEntity(screen.id, inventoryAdmin.cookie);
  check(staleSave.status === 409 && newerScreen.name === olderForm.name && newerScreen.liveUrl === newerUrl,
    "an older form cannot overwrite another Admin's newer edit");
  check((await saveEntityDraft(newerScreen, { name: "Unversioned rename", expectedVersion: undefined }, inventoryAdmin.cookie)).status === 409,
    "an inventory form from before the version check must be reopened");
  check((await saveEntityDraft(newerScreen, { liveUrl: "https://example.test/updated" }, inventoryAdmin.cookie)).ok,
    "an Admin can reopen the current inventory and save");

  const deleteLocation = await createEntity("store", "Delete confirmation fixture", region.id);
  const emptyDelete = await currentEntity(deleteLocation.id, inventoryAdmin.cookie);
  check(emptyDelete.deletePreview.descendants === 0 &&
    (await request("/api/state", { action: "delete", id: deleteLocation.id }, inventoryAdmin.cookie)).status === 409,
  "an inventory delete requires a confirmation snapshot, including for a location with no descendants");
  const addedScreen = await createEntity("screen", "New descendant after preview", deleteLocation.id);
  check((await confirmDeletion(emptyDelete, inventoryAdmin.cookie)).status === 409 &&
    (await currentEntity(addedScreen.id)).parentId === deleteLocation.id,
  "a stale confirmation cannot delete a newly added screen");
  const beforeRename = await currentEntity(deleteLocation.id, inventoryAdmin.cookie);
  check(beforeRename.deletePreview.descendants === 1 && (await editEntity(deleteLocation.id, { name: "Renamed delete fixture" })).ok &&
    (await confirmDeletion(beforeRename, inventoryAdmin.cookie)).status === 409,
  "renaming the target invalidates the original confirmation");
  const beforeMove = await currentEntity(deleteLocation.id, inventoryAdmin.cookie);
  assert.ok((await editEntity(addedScreen.id, { parentId: location.id })).ok);
  const replacementScreen = await createEntity("screen", "Replacement descendant", deleteLocation.id);
  const freshDelete = await currentEntity(deleteLocation.id, inventoryAdmin.cookie);
  check(freshDelete.deletePreview.descendants === beforeMove.deletePreview.descendants &&
    (await confirmDeletion(beforeMove, inventoryAdmin.cookie)).status === 409 &&
    (await currentEntity(replacementScreen.id)).parentId === deleteLocation.id,
  "a subtree change invalidates the confirmation even when the descendant count is unchanged");
  check((await confirmDeletion(freshDelete, inventoryAdmin.cookie)).status === 409 &&
    (await currentEntity(replacementScreen.id)).parentId === deleteLocation.id,
  "even a current confirmation cannot delete a location containing a screen");
  assert.ok((await editEntity(replacementScreen.id, { parentId: location.id })).ok);
  const deletedEmptyLocation = await confirmDeletion(await currentEntity(deleteLocation.id, inventoryAdmin.cookie), inventoryAdmin.cookie);
  assert.ok(deletedEmptyLocation.ok);
  const afterFreshDelete = (await deletedEmptyLocation.json()).entities;
  check(!afterFreshDelete.some(item => item.id === deleteLocation.id) &&
    [addedScreen.id, replacementScreen.id].every(id => afterFreshDelete.some(item => item.id === id && item.parentId === location.id)),
  "an emptied duplicate location can be deleted without deleting the relocated screens");
  for (const id of [addedScreen.id, replacementScreen.id]) assert.ok((await confirmDeletion(await currentEntity(id))).ok);

  const { id: inventoryWriterId } = await db.prepare("SELECT id FROM auth_user WHERE email = ?").bind("admin2@example.test").first();
  const formBeforeRevocation = await currentEntity(screen.id, inventoryAdmin.cookie);
  const locker = await pool.connect();
  let queuedSave;
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT pg_advisory_xact_lock(724017, hashtext('sephora'))");
    queuedSave = saveEntityDraft(formBeforeRevocation, { name: "Revoked draft rename" }, inventoryAdmin.cookie);
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      const { rowCount } = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", [locker.processID],
      );
      waiting = rowCount > 0;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(waiting, "the save already passed its initial authorization and is waiting for the inventory lock");
    check((await request("/api/users", { action: "revoke", id: inventoryWriterId }, admin.cookie)).ok,
      "another Admin can revoke the queued writer's access");
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
  check((await queuedSave).status === 401 && (await currentEntity(screen.id)).editVersion === formBeforeRevocation.editVersion,
    "the queued save is blocked after session revocation without changing inventory");
  check((await request("/api/users", { action: "create", name: "Viewer 📺", email: "viewer2@example.test", role: "controller", password }, admin.cookie)).status === 200, "Admin creates another Controller with a valid supplementary Unicode name");
  check((await request("/api/users", { action: "create", name: "Retired", email: "retired@example.test", role: "wall", password }, admin.cookie)).status === 400, "retired monitor role cannot be created");
  check((await request("/api/users", { action: "create", name: "Duplicate", email: "controller2@example.test", role: "controller", password }, admin.cookie)).status === 400, "duplicate login IDs are rejected");
  check((await request("/api/users", { action: "create", name: "Weak", email: "weak@example.test", role: "controller", password: "short" }, admin.cookie)).status === 400, "short passwords are rejected");
  const controller = await login("controller2@example.test", password, "192.0.2.11"); const viewer = await login("viewer2@example.test", password, "192.0.2.12");
  check(controller.response.status === 200 && viewer.response.status === 200, "staff credentials work without email verification");
  check(!Object.keys((await (await request("/api/state",undefined,controller.cookie)).json()).locationDetails).length,"Controller inventory excludes store contacts and access notes");
  check((await request("/api/state",{action:"update",type:"store",id:location.id,name:location.name,parentId:region.id,locationDetails:{address:"forbidden"}},controller.cookie)).status === 403,"Controller cannot modify shared location details");
  // Exercise background discovery before inserting the OnSign-shaped history fixtures.
  const { rows: previewSources } = await pool.query("SELECT live_url AS url FROM entities WHERE live_url IS NOT NULL");
  assert.ok(previewSources.every(({url}) => new URL(url).hostname.endsWith(".test")),
    "Background discovery must run only against reserved test hostnames");
  await restartServer({ PREVIEW_WORKER_DISABLED: "false", PREVIEW_HEALTH_DISABLED: "false" });
  const healthResponse = await request("/api/preview-health", undefined, controller.cookie);
  const healthSnapshot = await healthResponse.json();
  check(healthResponse.status === 200 && Array.isArray(healthSnapshot.checks), "Controller can read background preview checks");
  check(healthResponse.headers.get("cache-control") === "no-store", "preview observations are never cached");
  check(!JSON.stringify(healthSnapshot).includes("liveUrl") && !JSON.stringify(healthSnapshot).includes("token"), "preview health does not expose preview URLs or tokens");
  check((await request("/api/preview-health", undefined, admin.cookie)).status === 200, "Admin can read preview checks");
  check((await request("/api/preview-health", {}, controller.cookie)).status === 405, "preview health endpoint cannot mutate wall state");
  let checkedScreen;
  for (let attempt = 0; attempt < 20; attempt++) {
    const snapshot = await (await request("/api/preview-health", undefined, controller.cookie)).json();
    checkedScreen = snapshot.checks.find(item => item.screenId === screen.id);
    if (checkedScreen?.status === "unsupported") break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  check(checkedScreen?.status === "unsupported", "background checker discovers saved screens and distinguishes unsupported links");
  await restartServer();
  const durations = (await db.prepare("SELECT u.role, EXTRACT(EPOCH FROM (s.expires_at - s.created_at)) * 1000 AS duration FROM auth_session s JOIN auth_user u ON s.user_id = u.id").all()).results;
  check(durations.length > 0 && durations.every((s) => s.duration > 100 * 365 * 24 * 3600 * 1000), "staff sessions have no practical application expiry");
  await pool.query("UPDATE auth_session SET created_at=now()-interval '10 days',updated_at=now()-interval '10 days'");
  for (const [role, loginSession] of [["Admin",admin],["Controller",controller]]) {
    const issued = loginSession.response.headers.getSetCookie().find(value => /session_token=/.test(value));
    check(!!issued && /Max-Age=34560000/i.test(issued) && /HttpOnly/i.test(issued) && /SameSite=Lax/i.test(issued) && !/;\s*Domain=/i.test(issued),
      `${role} sign-in issues a protected host-only cookie for 400 days`);
    for (const route of ["/api/session", "/api/state"]) {
      const response = await request(route, undefined, loginSession.cookie);
      check(response.status === 200 && !response.headers.has("set-cookie"), `${role} remains signed in beyond the old eight-hour limit without writing cookies on ${route}`);
    }
  }
  await pool.query("UPDATE auth_session SET expires_at=now()+interval '2 hours' WHERE user_id=(SELECT id FROM auth_user WHERE email='admin@example.test')");
  const legacySession = await request("/api/session", undefined, admin.cookie);
  check(legacySession.status === 200 && !legacySession.headers.has("set-cookie")
    && Number((await pool.query("SELECT count(*) FROM auth_session WHERE user_id=(SELECT id FROM auth_user WHERE email='admin@example.test') AND expires_at='9999-12-31T23:59:59Z'")).rows[0].count) > 0,
  "a still-valid legacy session upgrades in the database without writing a browser cookie");
  const tampered = await request("/api/session",undefined,admin.cookie.replace(/(session_token=)[^;]+/,"$1tampered"));
  check(tampered.status === 401 && !tampered.headers.has("set-cookie"), "invalid session reads are rejected without writing a browser cookie");
  check((await request("/account", undefined, controller.cookie)).status === 200, "Controller can manage own password");
  check((await request("/admin/screens", undefined, controller.cookie)).status === 307, "Controller cannot open Admin pages");
  check((await request("/controller", undefined, viewer.cookie)).status === 200, "Controller can open Controller");
  check((await request("/monitor", undefined, viewer.cookie)).status === 200, "Controller can open Monitor");
  check((await request("/api/onsign", undefined, controller.cookie)).status === 403, "Controller cannot access device network details");
  check((await request("/api/users", undefined, controller.cookie)).status === 403, "Controller cannot read user accounts");
  check((await request("/api/users", { action: "create", name: "Forbidden", email: "forbidden@example.test", role: "admin", password }, viewer.cookie)).status === 403, "Controller cannot create accounts");
  check((await request("/api/state", { action: "create", type: "country", name: "Forbidden" }, controller.cookie)).status === 403, "Controller cannot modify inventory");
  check((await request("/api/state", { action: "display", selection: {}, autoAdvance: true, intervalSeconds: 10 }, viewer.cookie)).status === 200, "another Controller can control selection");
  check((await request("/api/state", { action: "display", selection: {}, autoAdvance: true, intervalSeconds: 10 }, controller.cookie)).status === 200, "Controller can change wall selection");
  const state = await (await request("/api/state", undefined, viewer.cookie)).json(); check(state.activity.length === 0, "non-admin state excludes audit history");
  check((await request("/api/state", { action: "display", selection: { countryId: country.id, regionId: region.id, storeId: location.id }, autoAdvance: true, intervalSeconds: 15 }, controller.cookie)).status === 200, "Controller can select a saved country, region, and location");
  const monitorState = await (await request("/api/state", undefined, viewer.cookie)).json();
  check(monitorState.display.selection.storeId === location.id && monitorState.display.intervalSeconds === 15 && monitorState.members.some(member => member.groupId === group.id && member.screenId === screen.id), "Monitor sees the shared Controller selection and group membership");
  for (const account of [controller, viewer]) {
    check((await request("/api/monitor-link", undefined, account.cookie)).status === 403, "non-Admin cannot read link management");
    check((await request("/api/monitor-link", { action: "create" }, account.cookie)).status === 403, "non-Admin cannot create monitor links");
  }
  check((await request("/api/monitor-link", { action: "create" }, admin.cookie, { Origin: "https://attacker.test" })).status === 403, "cross-origin monitor link creation is rejected");
  check((await request("/api/monitor-link", null, admin.cookie)).status === 400, "monitor link management rejects invalid bodies");
  const competingLinks = await Promise.all([request("/api/monitor-link", { action: "create" }, admin.cookie), request("/api/monitor-link", { action: "create" }, admin.cookie)]);
  check(competingLinks.filter(response => response.status === 200).length === 1 && competingLinks.filter(response => response.status === 409).length === 1, "concurrent creation produces only one active monitor link");
  const firstLink = await competingLinks.find(response => response.status === 200).json();
  // Simulate an upgrade from the old role model in this disposable database only.
  await request("/api/users", {action:"create",name:"Legacy monitor",email:"legacy@example.test",role:"controller",password},admin.cookie);
  const legacy = await login("legacy@example.test",password,"192.0.2.31");
  const legacyUser = await db.prepare("SELECT id FROM auth_user WHERE email = ?").bind("legacy@example.test").first();
  const monitorBefore = await pool.query("SELECT * FROM monitor_access");
  await pool.query("ALTER TABLE auth_user DROP CONSTRAINT auth_user_supported_roles");
  await db.prepare("UPDATE auth_user SET role = 'wall', disabled = false WHERE id = ?").bind(legacyUser.id).run();
  check((await request("/api/state",undefined,legacy.cookie)).status === 401,"legacy monitor sessions are rejected by the current role policy");
  check((await login("legacy@example.test",password,"192.0.2.32")).response.status===401,"retired monitor credentials cannot sign in");
  const retirement = await pool.connect();
  try {
    await retirement.query("BEGIN");
    await retirement.query(fs.readFileSync("db/postgres-migrations/0003_retire_monitor_accounts.sql","utf8"));
    await retirement.query("COMMIT");
  } catch (error) { await retirement.query("ROLLBACK"); throw error; } finally { retirement.release(); }
  check((await db.prepare("SELECT disabled FROM auth_user WHERE id = ?").bind(legacyUser.id).first()).disabled===true,"migration preserves and disables the legacy monitor account");
  check((await db.prepare("SELECT COUNT(*)::integer AS count FROM auth_session WHERE user_id = ?").bind(legacyUser.id).first()).count===0,"migration revokes every legacy monitor session");
  check(JSON.stringify((await pool.query("SELECT * FROM monitor_access")).rows)===JSON.stringify(monitorBefore.rows),"migration preserves the active private monitor link exactly");
  check(!(await (await request("/api/users",undefined,admin.cookie)).json()).users.some(user=>user.id===legacyUser.id),"retired monitor accounts are excluded from staff management");
  check((await request("/api/users",{action:"update",id:legacyUser.id,role:"controller",disabled:false},admin.cookie)).status===404,"retired accounts cannot be silently re-enabled");
  let blocked = false;
  try { await pool.query("UPDATE auth_user SET disabled=false WHERE id=$1",[legacyUser.id]); } catch (error) { blocked = error.code === "23514"; }
  check(blocked,"database prevents an enabled retired monitor role");
  const key = new URLSearchParams(new URL(firstLink.link).hash.slice(1)).get("key");
  check((await request("/api/preview-health", undefined, "", { Authorization: "Bearer " + key })).status === 401, "private monitor link cannot read all-screen preview checks");
  check(new URL(firstLink.link).origin === origin && !new URL(firstLink.link).search && /^[a-f0-9]{64}$/.test(key), "generated OnSign link uses a random key in the fragment only");
  const storedLink = await db.prepare("SELECT * FROM monitor_access").all();
  check(storedLink.results.length === 1 && storedLink.results[0].token_hash === crypto.createHash("sha256").update(key).digest("hex") && !JSON.stringify(storedLink).includes(key), "PostgreSQL stores one key hash without the raw private link");
  const metadata = await (await request("/api/monitor-link", undefined, admin.cookie)).json();
  check(metadata.active && metadata.generation === firstLink.generation && !JSON.stringify(metadata).includes(key) && !Object.hasOwn(metadata, "link"), "metadata never returns the raw link again");
  const monitorRead = keyValue => request("/api/monitor-state", undefined, "", { Authorization: "Bearer " + keyValue });
  const readWithoutLogin = await monitorRead(key);
  check(readWithoutLogin.status === 200 && !readWithoutLogin.headers.has("set-cookie") && readWithoutLogin.headers.get("cache-control") === "no-store", "private monitor works without login, cookies, or cached data");
  const viewData = await readWithoutLogin.json();
  check(Object.keys(viewData).sort().join(",") === "clientId,clientName,display,entities,members,previewIncidents,previewObservedAt,previewSummary" && viewData.clientId === "sephora" && viewData.clientName === "Sephora" && viewData.entities.filter(entity => entity.type === "screen").length === 1 && viewData.entities.some(entity => entity.id === screen.id) && !viewData.entities.some(entity => entity.name === "Concurrent country"), "monitor data contains only the selected screens and labels");
  check(Number.isFinite(Date.parse(viewData.previewObservedAt)) && Math.abs(Date.now()-Date.parse(viewData.previewObservedAt))<10000,"monitor provides server time for device-clock-independent outage durations");
  check(viewData.previewSummary.counts.total === 1 && viewData.previewSummary.counts.unsupported === 1 && viewData.previewSummary.countries.length === 1, "private monitor preview counts include only the selected location and distinguish unverified providers");
  check(viewData.previewSummary.countries[0].shortName === "TST" && viewData.previewSummary.countries[0].name === country.name,"monitor country badges receive short and full names without changing selection labels");
  check(!JSON.stringify(viewData.previewSummary).includes("source_fingerprint") && !JSON.stringify(viewData.previewSummary).includes("screenId"), "monitor header exposes aggregate counts without source tokens or individual health records");
  check(Object.keys(viewData.previewIncidents).every(id => viewData.entities.some(entity => entity.id === id && entity.type === "screen")), "monitor incident dates are restricted to selected screens");
  check(viewData.previewSummary.historyStale === false, "monitor shows current incident history when reads work");
  const historyLock = await pool.connect();
  try {
    await historyLock.query("BEGIN");
    await historyLock.query("LOCK TABLE preview_incident IN ACCESS EXCLUSIVE MODE");
    const response = await fetch(origin + "/api/monitor-state", {
      headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(4000),
    });
    const degraded = await response.json();
    check(response.ok && degraded.previewSummary.historyStale === true && degraded.previewSummary.counts.total === 1
      && degraded.entities.some(entity => entity.id === screen.id) && Object.keys(degraded.previewIncidents).length === 0,
      "locked incident history returns live monitor data and a warning within the poll budget");
  } finally {
    try { await historyLock.query("ROLLBACK"); } finally { historyLock.release(); }
  }
  check((await (await monitorRead(key)).json()).previewSummary.historyStale === false, "the monitor warning clears when the history lock is released");
  await pool.query("REVOKE SELECT ON preview_incident FROM pixcom_sephora_runtime");
  try {
    const historyFailure = await monitorRead(key);
    const degraded = await historyFailure.json();
    check(historyFailure.ok && degraded.previewSummary.historyStale === true && degraded.previewSummary.counts.total === 1 && Object.keys(degraded.previewIncidents).length === 0,
      "monitor keeps live counts and flags stale history when incident reads fail");
  } finally { await pool.query("GRANT SELECT ON preview_incident TO pixcom_sephora_runtime"); }
  check((await (await monitorRead(key)).json()).previewSummary.historyStale === false, "monitor clears the history warning after storage recovers");
  const outageStart = new Date(Date.now() - 17 * 3600000 - 15 * 60000).toISOString();
  const footerToken = "footer-test-" + crypto.randomBytes(12).toString("hex");
  await pool.query("UPDATE entities SET live_url=$2 WHERE id=$1", [screen.id, "https://app.onsign.tv/embed/" + footerToken]);
  const footerFingerprint = crypto.createHash("sha256").update(footerToken).digest("hex");
  const controllerInventory = await (await request("/api/state",undefined,controller.cookie)).json();
  check(controllerInventory.clientId === healthSnapshot.clientId && controllerInventory.entities.find(entity => entity.id === screen.id)?.previewSourceFingerprint === footerFingerprint,
    "Controller inventory identifies the same workspace and current source as the scoped preview checks");
  await pool.query("INSERT INTO preview_incident (id,screen_id,source_fingerprint,started_at,last_checked_at) VALUES ($1,$2,$3,$4,now())", [crypto.randomUUID(), screen.id, footerFingerprint, outageStart]);
  check((await (await monitorRead(key)).json()).previewIncidents[screen.id] === outageStart, "monitor footer uses the persistent Reports incident start");
  const shortOutageStart = new Date(Date.now() - 5 * 60000).toISOString();
  await pool.query("UPDATE preview_incident SET started_at=$2 WHERE screen_id=$1 AND resolved_at IS NULL", [screen.id, shortOutageStart]);
  check((await (await monitorRead(key)).json()).previewIncidents[screen.id] === shortOutageStart, "monitor footer includes outages below the Reports 20-minute threshold");
  await pool.query("UPDATE entities SET live_url=$2 WHERE id=$1", [screen.id, "https://app.onsign.tv/embed/changed-" + footerToken]);
  check(!(await (await monitorRead(key)).json()).previewIncidents[screen.id], "changed preview sources cannot display an old outage duration");
  await pool.query("UPDATE entities SET live_url=$2 WHERE id=$1", [screen.id, "https://app.onsign.tv/embed/" + footerToken]);
  await pool.query("UPDATE preview_incident SET resolved_at=now(),resolution_reason='recovered' WHERE screen_id=$1 AND resolved_at IS NULL", [screen.id]);
  check(!(await (await monitorRead(key)).json()).previewIncidents[screen.id], "recovered incidents disappear from monitor footer data");
  await pool.query("UPDATE entities SET live_url=$2 WHERE id=$1", [screen.id, "https://example.test/updated"]);
  check((await monitorRead("not-a-key")).status === 401 && (await monitorRead("0".repeat(64))).status === 401, "malformed and unknown monitor keys are rejected");
  for (const route of ["/api/users", "/api/state", "/api/monitor-link"]) check((await request(route, undefined, "", { Authorization: "Bearer " + key })).status === 401, "private key cannot read " + route);
  check((await request("/api/state", { action: "display", selection: {} }, "", { Authorization: "Bearer " + key })).status === 401, "private key cannot control or modify the wall");
  check((await request("/api/monitor-state", {}, "", { Authorization: "Bearer " + key })).status === 405, "private monitor endpoint has no write operation");
  check((await request("/api/monitor-state?key=" + key)).status === 401, "query-string keys cannot authorize monitor data");
  check((await request("/api/state", { action: "display", selection: { groupId: group.id }, intervalSeconds: 20 }, controller.cookie)).status === 200, "Controller can switch a private monitor to a group");
  const groupView = await (await monitorRead(key)).json();
  check(groupView.display.selection.groupId === group.id && groupView.members.some(member => member.screenId === screen.id) && groupView.entities.some(entity => entity.id === location.id), "private monitor follows groups with location captions intact");
  check(groupView.previewSummary.counts.total === groupView.entities.filter(entity => entity.type === "screen").length, "group header counts follow the selected group");
  check((await request("/api/state", { action: "display", selection: { storeId: location.id }, intervalSeconds: 15 }, controller.cookie)).status === 200, "Controller restores the private monitor location selection");
  const replacements = await Promise.all([request("/api/monitor-link", { action: "replace", generation: firstLink.generation }, admin.cookie), request("/api/monitor-link", { action: "replace", generation: firstLink.generation }, admin.cookie)]);
  check(replacements.filter(response => response.status === 200).length === 1 && replacements.filter(response => response.status === 409).length === 1, "concurrent replacement cannot silently invalidate a newly issued link");
  const replacementLink = await replacements.find(response => response.status === 200).json();
  const nextKey = new URLSearchParams(new URL(replacementLink.link).hash.slice(1)).get("key");
  check((await monitorRead(key)).status === 401 && (await monitorRead(nextKey)).status === 200, "replacement immediately rejects the old key and accepts the new key");
  check((await request("/api/monitor-state", undefined, admin.cookie, { Authorization: "Bearer " + key })).status === 401, "an Admin cookie cannot rescue a revoked private link");
  check((await request("/api/monitor-link", { action: "disable", generation: firstLink.generation }, admin.cookie)).status === 409, "stale controls cannot disable the current link");
  check((await request("/api/monitor-link", { action: "disable", generation: replacementLink.generation }, admin.cookie)).status === 200 && (await monitorRead(nextKey)).status === 401, "disabling the link revokes monitor data access");
  check((await request("/api/monitor-state", undefined, admin.cookie)).status === 200, "signed-in staff can still view the normal monitor page");
  check(!(await (await request("/api/monitor-link", undefined, admin.cookie)).json()).active, "Admin sees disabled link status");
  const recreated = await request("/api/monitor-link", { action: "create" }, admin.cookie);
  check(recreated.status === 200 && Number((await db.prepare("SELECT COUNT(*) AS count FROM monitor_access").first()).count) === 1, "creating after disable reuses the single monitor access record");
  const activityAfterLinks = await (await request("/api/state", undefined, admin.cookie)).json();
  check(activityAfterLinks.activity.some(item => item.action === "Replaced monitor link") && !JSON.stringify(activityAfterLinks).includes(key) && !JSON.stringify(activityAfterLinks).includes(nextKey), "link changes are audited without exposing private keys");
  const persistentLink = await recreated.json();
  const persistentKey = new URLSearchParams(new URL(persistentLink.link).hash.slice(1)).get("key");
  await new Promise(resolve => { server.once("exit", resolve); server.kill(); });
  server = spawn(process.execPath, [path.join(root, ".next/standalone/server.js")], { cwd:root, env:serverEnv, stdio:["ignore","pipe","pipe"] });
  server.stdout.on("data", data => { logs += data; }); server.stderr.on("data", data => { logs += data; });
  let restarted = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try { if ((await fetch(origin + "/api/health")).status === 200) { restarted = true; break; } } catch {}
    if (server.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  check(restarted && (await monitorRead(persistentKey)).status === 200 && (await monitorRead(key)).status === 401, "server restart preserves the active link and keeps old links revoked");
  check((await request("/api/session",undefined,admin.cookie)).status===200 && (await request("/api/session",undefined,controller.cookie)).status===200, "server restart preserves Admin and Controller sessions");
  if (process.env.TEST_MONITOR_UI === "true") {
    const fixture = path.join(root, ".server-runtime", "monitor-ui-fixture.json");
    const resume = path.join(root, ".server-runtime", "monitor-ui-resume");
    fs.mkdirSync(path.dirname(fixture), { recursive: true });
    fs.rmSync(resume, { force: true });
    fs.writeFileSync(fixture, JSON.stringify({ origin, aliasOrigin, databaseName, email: "admin@example.test", password, link: persistentLink.link }), { mode: 0o600 });
    console.log("UI fixture ready on isolated test server " + origin + "; private credentials retained only in ignored runtime files.");
    try {
      const deadline = Date.now() + 600000;
      while (!fs.existsSync(resume) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 500));
      check(fs.existsSync(resume), "browser verification completed before the fixture timeout");
    } finally { fs.rmSync(fixture, { force: true }); fs.rmSync(resume, { force: true }); }
  }
  await pool.query("INSERT INTO entities (id, type, name, parent_id, is_demo, created_at) SELECT 'load-' || i, 'screen', 'Load screen ' || i, $1, 0, $2 FROM generate_series(1, 1000) i", [location.id, new Date().toISOString()]);
  const loadStarted = performance.now();
  const loadReads = await Promise.all(Array.from({ length: 30 }, () => request("/api/state", undefined, viewer.cookie)));
  check(loadReads.every(response => response.status === 200) && (await loadReads[0].json()).entities.filter(item => item.type === "screen").length === 1001, "30 concurrent monitor reads handle an inventory of 1001 screens");
  console.log(`Local load smoke check: 30 reads completed in ${Math.round(performance.now() - loadStarted)} ms (not a production capacity benchmark).`);
  const interrupted = await pool.query("SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity WHERE datname = $1 AND application_name = 'sephora-screen-control' AND state = 'idle'", [databaseName]);
  check(interrupted.rows.some(row => row.terminated), "recovery test interrupts real application database connections");
  await new Promise(resolve => setTimeout(resolve, 250));
  check((await request("/api/health")).status === 200 && (await request("/api/state", undefined, viewer.cookie)).status === 200, "server recovers after its idle database connections are interrupted");
  for (const id of [country.id, region.id, location.id]) {
    check((await confirmDeletion(await currentEntity(id))).status === 409, "non-empty geography cannot be deleted with a fresh confirmation");
  }
  check((await currentEntity(screen.id)).parentId === location.id &&
    Number((await pool.query("SELECT count(*) FROM entities WHERE client_id='sephora' AND type='screen'")).rows[0].count) === 1001,
    "blocked geography deletion preserves all existing screen records");
  const emptyRacingCountry = await createEntity("country", "Empty racing country");
  const countryToDelete = await currentEntity(emptyRacingCountry.id);
  const [racingCreate, racingDelete] = await Promise.all([
    request("/api/state", { action: "create", type: "region", name: "Racing region", parentId: emptyRacingCountry.id }, admin.cookie),
    confirmDeletion(countryToDelete),
  ]);
  check((racingCreate.status === 400 && racingDelete.status === 200) || (racingCreate.status === 200 && racingDelete.status === 409),
    "concurrent child creation either follows deletion or invalidates the stale deletion preview");
  if (racingDelete.status === 409) {
    const freshCountry = await currentEntity(emptyRacingCountry.id);
    check((await confirmDeletion(freshCountry)).status === 409, "a newly added child prevents even fresh parent deletion");
    const racingRegion = (await racingCreate.json()).entities.find(item => item.parentId === emptyRacingCountry.id);
    assert.ok((await confirmDeletion(await currentEntity(racingRegion.id))).ok);
    assert.ok((await confirmDeletion(await currentEntity(emptyRacingCountry.id))).ok);
  }
  check(Number((await pool.query("SELECT COUNT(*) AS count FROM entities e LEFT JOIN entities p ON e.parent_id = p.id WHERE e.parent_id IS NOT NULL AND p.id IS NULL")).rows[0].count) === 0,
    "concurrent parent deletion and child creation cannot leave orphans");
  // Dispose only of the synthetic load-test rows, then explicitly remove the
  // fixture screen before the now-empty location, region and country.
  await pool.query("DELETE FROM entities WHERE client_id='sephora' AND id LIKE 'load-%'");
  for (const id of [screen.id, location.id, region.id, country.id]) assert.ok((await confirmDeletion(await currentEntity(id))).ok);
  const afterDelete = await (await request("/api/state", undefined, admin.cookie)).json();
  check(!afterDelete.entities.some(item => [country.id,region.id,location.id,screen.id].includes(item.id)) && !afterDelete.members.length, "explicit screen deletion and empty geography cleanup clear group memberships");
  check(!afterDelete.display.selection.countryId && !afterDelete.display.selection.regionId && !afterDelete.display.selection.storeId && (await request("/api/state", { action: "display", selection: afterDelete.display.selection, intervalSeconds: 10 }, controller.cookie)).status === 200, "deletion removes obsolete wall filters so Controller rotation remains editable");
  check((await request("/api/state", { action: "create", type: "country", name: "Spoof" }, controller.cookie, { "oai-authenticated-user-email": "admin@example.test", "x-role": "admin" })).status === 403, "client headers cannot elevate roles");
  check((await request("/api/users", { action: "create", name: "CSRF", email: "csrf@example.test", role: "admin", password }, admin.cookie, { Origin: "https://attacker.test" })).status === 403, "cross-origin Admin mutations are rejected");
  const users = (await (await request("/api/users", undefined, admin.cookie)).json()).users;
  const c = users.find((u) => u.role === "controller"); const w = users.find((u) => u.email === "viewer2@example.test"); const self = users.find((u) => u.email === "admin@example.test");
  const submitUserEdit = (target, fields, cookie = admin.cookie) => request("/api/users", {
    action: "update", id: target.id, expectedVersion: target.editVersion, ...fields,
  }, cookie);
  for (const id of ["a\0b","a\uD800b","a\uDC00b"]) {
    check((await request("/api/users", { action: "revoke", id }, admin.cookie)).status === 400, "account mutations reject malformed account references");
  }
  check(w.name === "Viewer 📺", "user creation preserves valid supplementary Unicode characters");
  const malformedUserEmail = "malformed-name@example.test";
  for (const name of ["Invalid\0name", "Invalid\uD800name", "Invalid\uDC00name", "Invalid\nname"]) {
    check((await request("/api/users", { action: "create", name, email: malformedUserEmail, role: "controller", password }, admin.cookie)).status === 400,
      "malformed new display names produce validation errors");
    check((await submitUserEdit(w, { name, role: w.role, disabled: w.disabled })).status === 400,
      "malformed edited display names produce validation errors");
  }
  const usersAfterInvalidNames = (await (await request("/api/users", undefined, admin.cookie)).json()).users;
  const unchangedUser = usersAfterInvalidNames.find(user => user.id === w.id);
  check(!usersAfterInvalidNames.some(user => user.email === malformedUserEmail) && unchangedUser.name === w.name && unchangedUser.editVersion === w.editVersion &&
    (await request("/api/session", undefined, viewer.cookie)).status === 200, "invalid display names neither create nor change accounts or revoke sessions");
  const malformedPasswordEmail = "malformed-password@example.test";
  const passwordBeforeInvalidReset = (await pool.query("SELECT password FROM auth_account WHERE user_id=$1 AND provider_id='credential'", [w.id])).rows[0].password;
  for (const invalid of malformedPasswords) {
    check((await request("/api/users", { action: "create", name: "Invalid password fixture", email: malformedPasswordEmail, role: "controller", password: invalid }, admin.cookie)).status === 400,
      "account creation rejects ill-formed Unicode passwords");
    check((await request("/api/users", { action: "reset", id: w.id, password: invalid }, admin.cookie)).status === 400,
      "administrator password resets reject ill-formed Unicode passwords");
  }
  check(!(await pool.query("SELECT id FROM auth_user WHERE email=$1", [malformedPasswordEmail])).rowCount &&
    (await pool.query("SELECT password FROM auth_account WHERE user_id=$1 AND provider_id='credential'", [w.id])).rows[0].password === passwordBeforeInvalidReset &&
    (await request("/api/session", undefined, viewer.cookie)).status === 200,
    "malformed new passwords neither create an account nor replace existing credentials or revoke sessions");
  const editController = async fields => {
    const { users: currentUsers } = await (await request("/api/users", undefined, admin.cookie)).json();
    return submitUserEdit(currentUsers.find(user => user.id === c.id), fields);
  };
  check((await submitUserEdit(self, { role: "controller", disabled: false })).status === 400, "Admin cannot remove own Admin access");
  check((await submitUserEdit(c, { role: "controller", disabled: true })).status === 200, "Admin can disable staff");
  check((await request("/api/state", undefined, controller.cookie)).status === 401, "disabling revokes existing sessions immediately");
  check((await login(c.email, password, "192.0.2.13")).response.status === 401, "disabled credentials receive a normal login rejection");
  const replacement = crypto.randomBytes(24).toString("base64url");
  check((await request("/api/users", { action: "reset", id: w.id, password: replacement }, admin.cookie)).status === 200, "Admin can set a new password without email");
  check((await request("/api/state", undefined, viewer.cookie)).status === 401, "password reset revokes existing sessions");
  check((await login(w.email, password, "192.0.2.14")).response.status === 401, "old password stops working");
  const newWall = await login(w.email, replacement, "192.0.2.15"); check(newWall.response.status === 200, "new password works");
  check((await request("/api/auth/sign-out", {}, newWall.cookie)).status === 200 && (await request("/api/state", undefined, newWall.cookie)).status === 401, "sign-out invalidates the server session");
  const passwordChange = await login(w.email, replacement, "192.0.2.16"); const nextPassword = crypto.randomBytes(24).toString("base64url") + "\u212B\uFFFD\u{1F680}";
  const otherWallSession = await login(w.email, replacement, "192.0.2.22");
  const passwordBeforeInvalidChange = (await pool.query("SELECT password FROM auth_account WHERE user_id=$1 AND provider_id='credential'", [w.id])).rows[0].password;
  for (const invalid of malformedPasswords) {
    check((await request("/api/auth/change-password", { currentPassword: replacement, newPassword: invalid }, passwordChange.cookie, { "x-forwarded-for": "192.0.2.82" })).status === 400,
      "self password changes reject ill-formed Unicode passwords");
  }
  check((await pool.query("SELECT password FROM auth_account WHERE user_id=$1 AND provider_id='credential'", [w.id])).rows[0].password === passwordBeforeInvalidChange &&
    (await request("/api/session", undefined, passwordChange.cookie)).status === 200 &&
    (await request("/api/session", undefined, otherWallSession.cookie)).status === 200,
    "invalid password changes preserve the password and existing sessions");
  await pool.query("UPDATE auth_session SET created_at=now()-interval '10 days' WHERE user_id=$1",[w.id]);
  check((await request("/api/auth/change-password",{currentPassword:"incorrect-password",newPassword:nextPassword},passwordChange.cookie)).status!==200, "a long-lived session must still supply the correct current password");
  check((await request("/api/auth/change-password", { currentPassword: "wrong-password", newPassword: nextPassword, revokeOtherSessions: true }, passwordChange.cookie)).status === 400, "self password changes require the current password");
  check((await request("/api/auth/change-password", { currentPassword: replacement, newPassword: nextPassword, revokeOtherSessions: false }, passwordChange.cookie)).status === 200, "Controller can change its own password");
  check((await request("/api/state", undefined, otherWallSession.cookie)).status === 401, "password changes revoke other sessions even if a client requests otherwise");
  check((await login(w.email, replacement, "192.0.2.17")).response.status === 401 && (await login(w.email, nextPassword.normalize("NFKC"), "192.0.2.18")).response.status === 200,
    "self password change replaces credentials and preserves valid Unicode and NFKC normalization");

  // Older versions allowed ill-formed UTF-16 input. Keep existing hashes usable until the account changes its password.
  const legacyPasswordEmail = "legacy-password@example.test";
  const legacyPassword = malformedPasswords[0];
  const legacyPasswordAccount = await request("/api/users", { action: "create", name: "Legacy password fixture", email: legacyPasswordEmail, role: "controller", password }, admin.cookie);
  check(legacyPasswordAccount.ok, "create a disposable legacy password account");
  const legacyPasswordUserId = (await legacyPasswordAccount.json()).users.find(user => user.email === legacyPasswordEmail).id;
  const legacyPasswordSalt = crypto.randomBytes(16).toString("hex");
  const legacyPasswordHash = crypto.scryptSync(legacyPassword.normalize("NFKC"), legacyPasswordSalt, 64, { N: 16384, r: 16, p: 1, maxmem: 64 * 1024 * 1024 });
  await pool.query("UPDATE auth_account SET password=$1 WHERE user_id=$2 AND provider_id='credential'", [`${legacyPasswordSalt}:${legacyPasswordHash.toString("hex")}`, legacyPasswordUserId]);
  const legacyPasswordSession = await login(legacyPasswordEmail, legacyPassword, "192.0.2.83");
  check(legacyPasswordSession.response.ok, "existing ill-formed password hashes can still sign in");
  const newLegacyPassword = crypto.randomBytes(24).toString("base64url");
  check((await request("/api/auth/change-password", { currentPassword: legacyPassword, newPassword: newLegacyPassword }, legacyPasswordSession.cookie, { "x-forwarded-for": "192.0.2.84" })).status === 200 &&
    (await login(legacyPasswordEmail, newLegacyPassword, "192.0.2.85")).response.ok,
    "an existing ill-formed current password can be replaced with a normal password");

  async function queueCredentialRequests(...sendRequests) {
    const gate = await pool.connect(), pending = [];
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock(724016)");
      for (const send of sendRequests) {
        pending.push(send());
        let waiting = 0;
        for (let attempt = 0; attempt < 100 && waiting < pending.length; attempt++) {
          const { rows: [state] } = await pool.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname=current_database() AND query='SELECT pg_advisory_xact_lock(724016)' AND wait_event_type='Lock'`);
          waiting = state.waiting;
          if (waiting < pending.length) await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.ok(waiting >= pending.length, "each credential writer should wait on the account lock after initial authentication");
      }
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
    }
    return Promise.all(pending);
  }
  const raceEmail = "credential-order@example.test";
  const createdRaceAccount = await request("/api/users", { action: "create", name: "Credential fixture", email: raceEmail, role: "controller", password }, admin.cookie);
  check(createdRaceAccount.ok, "create a disposable credential concurrency account");
  const raceId = (await createdRaceAccount.json()).users.find(user => user.email === raceEmail).id;
  const signIns = await Promise.all([
    login(raceEmail, password, "192.0.2.77"),
    login(raceEmail, password, "192.0.2.77"),
  ]);
  check(signIns.every(result => result.response.ok && result.cookie.includes("session_token")),
    "concurrent legitimate sign-ins can share a new rate-limit record");
  const raceAccount = await login(raceEmail, password, "192.0.2.70");
  const resetPassword = crypto.randomBytes(24).toString("base64url");
  const newPasswordA = crypto.randomBytes(24).toString("base64url");
  const newPasswordB = crypto.randomBytes(24).toString("base64url");
  const rotate = (session, currentPassword, newPassword, ip) => request("/api/auth/change-password", { currentPassword, newPassword }, session.cookie, { "x-forwarded-for": ip });
  const [resetFirst, changeAfterReset] = await queueCredentialRequests(
    () => request("/api/users", { action: "reset", id: raceId, password: resetPassword }, admin.cookie),
    () => rotate(raceAccount, password, newPasswordA, "192.0.2.71"),
  );
  check(resetFirst.ok && changeAfterReset.status === 401, "an administrator reset revokes a password change waiting for the account lock");
  const rotationOne = await login(raceEmail, resetPassword, "192.0.2.72");
  const rotationTwo = await login(raceEmail, resetPassword, "192.0.2.73");
  check(rotationOne.response.ok && rotationTwo.response.ok, "the administrator reset is the usable credential");
  const rotations = await queueCredentialRequests(
    () => rotate(rotationOne, resetPassword, newPasswordA, "192.0.2.74"),
    () => rotate(rotationTwo, resetPassword, newPasswordB, "192.0.2.75"),
  );
  check(rotations.filter(response => response.ok).length === 1 && rotations.some(response => response.status === 401),
    "only one queued password rotation can succeed with the same former credential");
  const winner = rotations[0].ok ? newPasswordA : newPasswordB;
  const loser = rotations[0].ok ? newPasswordB : newPasswordA;
  check((await login(raceEmail, winner, "192.0.2.76")).response.ok && (await login(raceEmail, loser, "192.0.2.77")).response.status === 401,
    "the successful rotation is the durable credential");

  await db.prepare("UPDATE auth_session SET expires_at = to_timestamp(0) WHERE user_id = ?").bind(w.id).run();
  check((await request("/api/state", undefined, passwordChange.cookie)).status === 401, "expired sessions cannot access inventory");
  check((await editController({ role: "controller", disabled: false })).status === 200, "Admin can re-enable staff");
  const enabled = await login(c.email, password, "192.0.2.19");
  check((await editController({ role: "admin", disabled: false })).status === 200 && (await request("/api/state", undefined, enabled.cookie)).status === 401, "changing roles revokes the old session");
  const changed = await login(c.email, password, "192.0.2.20");
  check((await request("/admin", undefined, changed.cookie)).status === 200, "new sessions enforce the changed role");
  const renamedStaff = await editController({ name: "Updated staff 📺", email: "updated@example.test", role: "controller", disabled: false });
  check(renamedStaff.status === 200 && (await renamedStaff.json()).users.some(user => user.id === c.id && user.name === "Updated staff 📺"), "Admin can edit a user's name and login ID while preserving valid Unicode");
  check((await request("/api/state", undefined, changed.cookie)).status === 401, "editing an account revokes its existing sessions");
  check((await login(c.email, password, "192.0.2.23")).response.status === 401 && (await login("updated@example.test", password, "192.0.2.24")).response.status === 200, "edited login ID replaces the old credentials without changing the password");
  check((await editController({ name: "Updated staff", email: self.email, role: "controller", disabled: false })).status === 400, "editing cannot duplicate another account's login ID");
  check((await editController({ name: " ", email: "updated@example.test", role: "controller", disabled: false })).status === 400, "editing rejects an empty name");
  for (const email of [invalidLoginId, browserInvalidLoginId]) {
    check((await request("/api/users", { action: "create", name: "Invalid login", email, role: "controller", password }, admin.cookie)).status === 400,
      `Admin cannot create an account with invalid login ID ${email}`);
    check((await editController({ email, role: "controller", disabled: false })).status === 400,
      `Admin cannot replace a valid login ID with ${email}`);
  }
  const legacyLoginId = "desk:staff@example.test";
  await pool.query("UPDATE auth_user SET email=$1 WHERE id=$2", [legacyLoginId, c.id]);
  const unchangedLegacy = await editController({ name: "Renamed legacy account", email: legacyLoginId, role: "controller", disabled: true });
  check(unchangedLegacy.ok && (await unchangedLegacy.json()).users.some(user => user.id === c.id && user.email === legacyLoginId && user.disabled),
    "Admin can change other account fields while retaining an existing invalid login ID");
  check((await editController({ email: "  Repaired@Example.Test  ", role: "controller", disabled: false })).ok &&
    (await login("repaired@example.test", password, "192.0.2.52")).response.ok, "correcting a legacy login preserves its password and normalizes the new ID");
  const hashes=JSON.stringify((await db.prepare("SELECT password FROM auth_account").all()).results);
  check(!hashes.includes(password) && !hashes.includes(replacement) && hashes.includes(":"), "database stores hashes, not plaintext passwords");
  for (let i = 0; i < 6; i++) { const attempt = await login("unknown@example.test", password, "192.0.2.50"); if (i === 5) check(attempt.response.status === 429, "repeated login attempts are rate limited"); }
  const second = users.find((u) => u.email === "admin2@example.test"); const secondLogin = await login(second.email, password, "192.0.2.21");
  await Promise.all([submitUserEdit(second, { role: "controller", disabled: false }), submitUserEdit(self, { role: "controller", disabled: false }, secondLogin.cookie)]);
  check((await db.prepare("SELECT COUNT(*) AS count FROM auth_user WHERE role = 'admin' AND disabled = false").first()).count >= 1, "concurrent changes cannot remove the last Admin");
  console.log(`\n${checks} integration checks passed on isolated PostgreSQL.`);
} catch (error) { console.error(logs.slice(-4000)); throw error; } finally {
  try {
    await stopServer();
    await closeTestPool(pool);
    await adminPool.query('DROP DATABASE "' + databaseName + '" WITH (FORCE)');
    await closeTestPool(adminPool);
  } finally { await fs.promises.rm(videoDir, { recursive: true, force: true }); }
}
