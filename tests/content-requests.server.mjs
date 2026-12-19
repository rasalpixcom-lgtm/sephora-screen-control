// Verify the production HTTP routes with synthetic records in a disposable loopback database.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { contentAssignmentsChanged, reviewContentAssignments } from "../lib/content-requests.ts";
import { migrate } from "../scripts/migrate-postgres.mjs";
import { progressiveContentVideoFixture } from "./fixtures/content-media.mjs";
import { closeTestPool } from "./fixtures/postgres-pool.mjs";
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";

const base = requireTestDatabaseUrl({
  variable: process.env.TEST_DATABASE_URL === undefined && process.env.CONTENT_REQUESTS_TEST_DATABASE_URL !== undefined
    ? "CONTENT_REQUESTS_TEST_DATABASE_URL" : "TEST_DATABASE_URL",
});
const serverPath = path.resolve(".next/standalone/server.js");
await access(serverPath);
const temporaryDirectory = await realpath(tmpdir());
const storageFixture = await mkdtemp(path.join(temporaryDirectory, "sephora-content-requests-"));
const mediaDirectory = path.join(storageFixture, "active");
const archiveDirectory = path.join(storageFixture, "archive");
const archiveGate = path.join(storageFixture, "archive-copy");
const archiveMarker = path.join(archiveDirectory, ".content-video-archive");
const maxVideoBytes = 1024 * 1024;
const maxWorkspaceVideoBytes = 4 * maxVideoBytes;

const name = "sephora_content_requests_test_" + randomBytes(8).toString("hex");
const adminUrl = new URL(base);
adminUrl.pathname = "/postgres";
const testUrl = new URL(base);
testUrl.pathname = "/" + name;
const adminPool = new pg.Pool({ connectionString: adminUrl.href });
const pool = new pg.Pool({ connectionString: testUrl.href });
let server, created = false, secondaryRole, logs = "";

function retainCookies(response, previous = "") {
  const cookies = new Map();
  const entries = [...previous.split("; "), ...response.headers.getSetCookie().map(value => value.split(";")[0])];
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    if (equals > 0) cookies.set(entry.slice(0, equals), entry);
  }
  return [...cookies.values()].join("; ");
}

try {
  await mkdir(mediaDirectory);
  await writeFile(path.join(mediaDirectory, ".content-video-active"), "");
  await mkdir(archiveDirectory);
  await writeFile(archiveMarker, "");
  await adminPool.query(`CREATE DATABASE "${name}"`);
  created = true;
  await migrate(pool);

  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const token = randomBytes(32).toString("hex");
  const password = randomBytes(24).toString("base64url");
  const adminEmail = "content-admin@example.test";
  const archiveFixture = pathToFileURL(path.resolve("tests/fixtures/pause-archive-copy.mjs")).href;
  server = spawn(process.execPath, [`--import=${archiveFixture}`, serverPath], {
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: {
      ...process.env, PORT: String(port), HOSTNAME: "127.0.0.1", DATABASE_URL: testUrl.href, DATABASE_SSL: "false",
      AUTH_URL: origin, AUTH_ADDITIONAL_ORIGINS: "", ALLOW_LAN_HTTP: "false", TRUST_PROXY: "false",
      AUTH_SECRET: randomBytes(48).toString("hex"), AUTH_ADMIN_EMAIL: adminEmail,
      AUTH_BOOTSTRAP_HASH: createHash("sha256").update(token).digest("hex"),
      AUTH_BOOTSTRAP_EXPIRES: String(Date.now() + 600000), PIXCOM_CLIENT_INTEGRATIONS: '{"sephora":{}}',
      ONSIGN_API_TOKEN: "", ALERT_EMAIL_USER: "", ALERT_EMAIL_APP_PASSWORD: "", ULTRAMSG_TOKEN: "",
      PREVIEW_WORKER_DISABLED: "true", EMAIL_ALERT_WORKER_DISABLED: "true", WHATSAPP_ALERT_WORKER_DISABLED: "true",
      COMPLAINT_ALERTS_ENABLED: "false",
      CONTENT_VIDEO_DIR: "", CONTENT_VIDEO_DEFAULT_DIR: mediaDirectory, CONTENT_VIDEO_ARCHIVE_DIR: archiveDirectory,
      CONTENT_ARCHIVE_TEST_GATE: archiveGate, DATABASE_POOL_SIZE: "1",
      CONTENT_VIDEO_MAX_BYTES: String(maxVideoBytes), CONTENT_VIDEO_CLIENT_MAX_BYTES: String(maxWorkspaceVideoBytes),
    },
  });
  for (const stream of [server.stdout, server.stderr]) stream.on("data", data => { logs = (logs + data).slice(-3000); });

  function request(route, { body, session, clientId = session?.clientId, method, extraHeaders } = {}) {
    const headers = { Origin: origin, ...extraHeaders };
    if (session) headers.Cookie = session.cookie;
    if (clientId) headers["x-client-id"] = clientId;
    const binary = Buffer.isBuffer(body);
    if (body !== undefined) headers["Content-Type"] = binary ? "application/octet-stream" : "application/json";
    return fetch(origin + route, {
      method: method ?? (body === undefined ? "GET" : "POST"), headers, redirect: "manual",
      signal: AbortSignal.timeout(15000),
      ...(body === undefined ? {} : { body: binary ? body : JSON.stringify(body) }),
    });
  }

  async function bodyAt(responseOrPromise, status, label) {
    const response = await responseOrPromise;
    const data = await response.json();
    assert.equal(response.status, status, `${label}${data.error ? ` (${data.error})` : ""}`);
    return data;
  }

  async function waitForVideoGate(gate) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await access(`${gate}.entered`).then(() => true, () => false)) return;
      await delay(20);
    }
    await access(`${gate}.entered`);
  }

  let ready = false;
  for (let attempt = 0; attempt < 100 && server.exitCode === null; attempt += 1) {
    try {
      if ((await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1500) })).ok) {
        ready = true;
        break;
      }
    } catch { /* Wait for the standalone server to start. */ }
    await delay(200);
  }
  assert.ok(ready, "The pilot test server must be healthy.");
  const activeMarker = path.join(mediaDirectory, ".content-video-active");
  const hiddenMarker = path.join(storageFixture, "active-marker-hidden");
  await rename(activeMarker, hiddenMarker);
  try {
    assert.deepEqual(await bodyAt(request("/api/health"), 503, "missing active marker blocks readiness"), { status: "unavailable" });
    const diagnostic = "Readiness check failed active video storage | ENOENT";
    for (let attempt = 0; attempt < 40 && !logs.includes(diagnostic); attempt++) await delay(25);
    assert.ok(logs.includes(diagnostic), "the service log identifies the failing storage check and safe file error code");
    assert.ok(!logs.includes(mediaDirectory) && !logs.includes(testUrl.href), "the health diagnostic omits private paths and database configuration");
  } finally {
    await rename(hiddenMarker, activeMarker);
  }
  assert.equal((await request("/api/health")).status, 200, "restoring the active marker restores readiness");

  const readinessPublishGate = `${archiveGate}.publish`;
  const readinessFaultFiles = ["pause", "resume", "fail"].map(suffix => `${readinessPublishGate}.${suffix}`);
  await Promise.all(readinessFaultFiles.map(file => writeFile(file, "")));
  try {
    assert.equal((await request("/api/health")).status, 503, "an archive volume that cannot create a hard link fails readiness");
  } finally {
    await Promise.all([...readinessFaultFiles, `${readinessPublishGate}.entered`].map(file => rm(file, { force: true })));
  }
  assert.equal((await request("/api/health")).status, 200, "archive publication support restores readiness");
  console.log("PASS archive readiness rejects a failed hard link and recovers when publication is available");
  await pool.query("REVOKE INSERT ON public.content_media_folder_entries FROM pixcom_sephora_runtime");
  try {
    assert.equal((await request("/api/health")).status, 503, "missing database folder grants block readiness");
  } finally {
    await pool.query("SELECT public.pixcom_grant_content_runtime('sephora')");
  }
  assert.equal((await request("/api/health")).status, 200, "folder grants restore readiness");
  await bodyAt(request("/api/activate", { body: { token, password } }), 200, "fixture activation");

  async function signIn(email) {
    const response = await request("/api/auth/sign-in/email", { body: { email, password } });
    await bodyAt(response, 200, `sign in ${email}`);
    const cookie = retainCookies(response);
    assert.match(cookie, /session_token=/);
    return { cookie };
  }

  async function choose(session, clientId, expectedNext, next = expectedNext) {
    const response = await request("/api/workspaces", { session, clientId: false, body: { clientId, next } });
    const result = await bodyAt(response, 200, "select fixture client");
    assert.equal(result.next, expectedNext);
    return { cookie: retainCookies(response, session.cookie), clientId };
  }

  const globalAdmin = await signIn(adminEmail);
  const primaryId = "sephora";
  const { clientId: secondaryId } = await bodyAt(request("/api/clients", {
    session: globalAdmin, body: { action: "create", name: "Secondary content fixture" },
  }), 201, "create a second scoped client");
  assert.match(secondaryId, /^client-[a-f0-9-]{36}$/);
  secondaryRole = "pixcom_client_" + createHash("md5").update(secondaryId).digest("hex");
  const primaryAdmin = await choose(globalAdmin, primaryId, "/admin/content-requests");
  const secondaryAdmin = await choose(globalAdmin, secondaryId, "/admin/content-requests");

  async function createEntity(session, type, name, parentId = null) {
    const { entities } = await bodyAt(request("/api/state", {
      session, body: { action: "create", type, name, parentId },
    }), 200, `create fixture ${type} in ${session.clientId}`);
    const result = entities.find(row => row.name === name && row.type === type && row.parentId === parentId);
    assert.ok(result, `fixture inventory contains ${name}`);
    return result.id;
  }

  async function createInventory(session, label, screenNames) {
    const country = await createEntity(session, "country", label + " country");
    const region = await createEntity(session, "region", label + " region", country);
    const location = await createEntity(session, "store", label + " location", region);
    const group = await createEntity(session, "group", label + " group");
    const screens = [];
    for (const name of screenNames) screens.push(await createEntity(session, "screen", name, location));
    await bodyAt(request("/api/state", {
      session, body: { action: "member", groupId: group, screenId: screens[0], enabled: true },
    }), 200, "assign a screen to a group");
    return { screens, group };
  }

  const primary = await createInventory(primaryAdmin, "Primary", ["Landscape 1920*1080", "Portrait 420×1008", "Wide 1200×600"]);
  const secondary = await createInventory(secondaryAdmin, "Secondary", ["Secondary 1920×1080"]);
  const [landscape, portrait, wide] = primary.screens;
  const [secondaryScreen] = secondary.screens;

  const users = "/api/users";
  const uploaderInput = { action: "create", name: "Primary test uploader", email: "content-uploader@example.test", password, role: "client_uploader" };
  for (const clientIds of [null, []]) {
    await bodyAt(request(users, { session: globalAdmin, body: { ...uploaderInput, clientIds } }), 400, "uploader needs at least one client");
  }
  const primaryAccount = await bodyAt(request(users, {
    session: globalAdmin, body: { ...uploaderInput, clientIds: [primaryId] },
  }), 200, "create a primary client uploader");
  assert.deepEqual(primaryAccount.users.find(user => user.email === uploaderInput.email).clientIds, [primaryId]);
  const secondaryEmail = "secondary-content-uploader@example.test";
  const secondaryAccount = await bodyAt(request(users, {
    session: globalAdmin, body: { ...uploaderInput, name: "Secondary uploader", email: secondaryEmail, clientIds: [secondaryId] },
  }), 200, "create a secondary client uploader");
  assert.deepEqual(secondaryAccount.users.find(user => user.email === secondaryEmail).clientIds, [secondaryId]);
  const controllerEmail = "content-controller@example.test";
  await bodyAt(request(users, { session: globalAdmin, body: {
    ...uploaderInput, name: "Fixture controller", email: controllerEmail, role: "controller", clientIds: [primaryId],
  } }), 200, "create a scoped Controller");

  const route = "/api/content-requests";
  const cms = "/api/cms-support";
  const uploader = { ...await signIn(uploaderInput.email), clientId: primaryId };
  const secondaryUploader = { ...await signIn(secondaryEmail), clientId: secondaryId };
  for (const session of [uploader, secondaryUploader]) {
    const landing = await request("/workspaces", { session, clientId: false });
    assert.equal(landing.status, 307);
    assert.equal(new URL(landing.headers.get("location"), origin).pathname, "/content-requests");
    const portal = await request("/content-requests", { session, clientId: false });
    assert.equal(portal.status, 200);
    const html = await portal.text();
    assert.match(html, /Content Requests/i);
    assert.match(html, new RegExp(`data-client-workspace="${session.clientId}"`));
    assert.doesNotMatch(html, /Switch client/i);
  }
  const accountPage = await request("/account", { session: uploader, clientId: false });
  assert.equal(accountPage.status, 200);
  assert.match(await accountPage.text(), /href="\/content-requests"[^>]*>Back to workspace/);
  await bodyAt(request("/api/workspaces", { session: uploader, body: { clientId: secondaryId } }), 403, "workspace selection enforces assignments");

  const multiEmail = "multi-content-uploader@example.test";
  await bodyAt(request(users, { session: globalAdmin, body: {
    ...uploaderInput, name: "Multi-client uploader", email: multiEmail, clientIds: [primaryId, secondaryId],
  } }), 200, "create a multi-client uploader");
  const unscopedMultiUploader = await signIn(multiEmail);
  const chooser = await request("/workspaces", { session: unscopedMultiUploader });
  assert.equal(chooser.status, 200);
  assert.match(await chooser.text(), /Choose client/i);
  await bodyAt(request(route, { session: unscopedMultiUploader }), 403, "multi-client uploader still needs a signed selection");
  const multiUploader = await choose(unscopedMultiUploader, primaryId, "/content-requests", "/admin");
  const multiPortal = await request("/content-requests", { session: multiUploader });
  assert.equal(multiPortal.status, 200);
  assert.match(await multiPortal.text(), /Switch client/i);

  const controller = await choose(await signIn(controllerEmail), primaryId, "/controller", "/content-requests");
  for (const session of [globalAdmin, controller]) {
    const chooser = await request("/workspaces", { session });
    assert.equal(chooser.status, 200);
    assert.match(await chooser.text(), /Choose client/i);
  }
  console.log("PASS single-client uploader lands in Content Requests and other eligible users can still choose clients");
  for (const [session, destination] of [[primaryAdmin, "/admin/content-requests"], [controller, "/workspaces"]]) {
    const redirect = await request("/content-requests", { session });
    assert.equal(redirect.status, 307);
    assert.equal(new URL(redirect.headers.get("location"), origin).pathname, destination);
  }
  const adminQueue = await request("/admin/content-requests", { session: primaryAdmin });
  assert.equal(adminQueue.status, 200);
  assert.match(await adminQueue.text(), /Content Requests/i);
  await bodyAt(request(route), 401, "anonymous request list is private");
  await bodyAt(request(route, { session: controller }), 403, "Controller cannot open the request list");
  await bodyAt(request(route, { session: controller, body: { action: "save", id: randomUUID() } }), 403, "Controller cannot save a request");
  await bodyAt(request(route, { session: uploader, clientId: secondaryId }), 403, "stale workspace header is rejected");
  for (const blocked of ["/api/state", "/api/monitor-state", "/api/monitor-state?scope=all", "/api/monitor-clients", cms, users]) {
    await bodyAt(request(blocked, { session: uploader }), 403, `uploader has no access to ${blocked}`);
  }
  await bodyAt(request(cms, { session: uploader, body: { action: "create" } }), 403, "uploader cannot create CMS updates");

  const ownInventory = await bodyAt(request(route, { session: uploader }), 200, "get request-specific screen list");
  assert.deepEqual(ownInventory.screens.map(({ id, width, height }) => [id, width, height]), [
    [landscape, 1920, 1080], [portrait, 420, 1008], [wide, 1200, 600],
  ]);
  assert.deepEqual(ownInventory.groups.map(group => group.id), [primary.group]);
  assert.deepEqual(ownInventory.screens[0].groupIds, [primary.group]);
  assert.ok(ownInventory.screens.every(screen => !Object.hasOwn(screen, "liveUrl") && !Object.hasOwn(screen, "photoKey")));
  const otherInventory = await bodyAt(request(route, { session: secondaryUploader }), 200, "get secondary screen list");
  assert.deepEqual(otherInventory.screens.map(screen => screen.id), [secondaryScreen]);
  assert.deepEqual(otherInventory.groups.map(group => group.id), [secondary.group]);
  console.log("PASS uploader role, signed workspace, restricted inventory and two-client visibility");

  const media = "/api/content-media";
  const folders = media + "/folders";
  await bodyAt(request(folders, { body: { name: "BENEFIT" } }), 401, "folder creation requires sign-in");
  await bodyAt(request(folders, { session: controller, body: { name: "BENEFIT" } }), 403, "controller cannot create folders");
  const { folder: benefitFolder } = await bodyAt(request(folders, { session: uploader, body: { name: "BENEFIT" } }), 200, "uploader creates a library folder");
  const { folder: otherFolder } = await bodyAt(request(folders, { session: primaryAdmin, body: { name: "Another campaign" } }), 200, "administrator creates a library folder");
  const { folder: duplicateFolder } = await bodyAt(request(folders, { session: uploader, body: { name: " benefit " } }), 200, "folder creation can be retried by name");
  assert.equal(duplicateFolder.id, benefitFolder.id);
  const { folder: secondaryFolder } = await bodyAt(request(folders, { session: secondaryUploader, body: { name: "BENEFIT" } }), 200, "a provisioned client has its own library folders");
  assert.notEqual(secondaryFolder.id, benefitFolder.id);
  await bodyAt(request(`${media}?folder=${benefitFolder.id}`, { session: secondaryUploader }), 404, "known folder IDs cannot cross clients");
  const { folders: secondaryFolders, assets: secondaryMetadataAssets } = await bodyAt(request(`${media}?folder=metadata`, { session: secondaryUploader }), 200, "library metadata lists only the active client's folders");
  assert.deepEqual(secondaryFolders.map(folder => folder.id), [secondaryFolder.id]);
  assert.deepEqual(secondaryMetadataAssets, []);
  const renameFolder = (session, id, name, expectedName) => request(folders, { session, method: "PATCH", body: { id, name, expectedName } });
  await bodyAt(renameFolder(uploader, benefitFolder.id, "Changed folder", benefitFolder.name), 403, "uploaders cannot rename a shared folder");
  const foreignFolder = await bodyAt(renameFolder(secondaryAdmin, benefitFolder.id, "Changed folder", benefitFolder.name), 409, "folder rename remains scoped to its client");
  assert.equal(foreignFolder.folder, undefined);
  await bodyAt(renameFolder(primaryAdmin, otherFolder.id, "BENEFIT", otherFolder.name), 409, "folder rename rejects duplicates");
  for (const expectedName of ["Invalid\0name", "Invalid\uD800name", "Invalid\uDC00name"]) {
    await bodyAt(renameFolder(primaryAdmin, otherFolder.id, "Changed folder", expectedName), 400, "folder rename rejects malformed original names");
  }
  assert.equal((await pool.query("SELECT name FROM content_media_folders WHERE client_id=$1 AND id=$2",[primaryId,otherFolder.id])).rows[0].name,otherFolder.name);
  const { folder: renamedFolder } = await bodyAt(renameFolder(primaryAdmin, otherFolder.id, "Renamed campaign", otherFolder.name), 200, "rename an existing folder");
  assert.equal(renamedFolder.id, otherFolder.id);
  const renameConflict = await bodyAt(renameFolder(primaryAdmin, otherFolder.id, otherFolder.name, otherFolder.name), 409, "folder rename rejects stale changes");
  assert.deepEqual(renameConflict.folder, renamedFolder);
  await bodyAt(renameFolder(primaryAdmin, otherFolder.id, renamedFolder.name, otherFolder.name), 200, "retry a rename whose response was lost");
  await bodyAt(renameFolder(primaryAdmin, otherFolder.id, otherFolder.name, renameConflict.folder.name), 200, "retry using the name supplied with the conflict");
  function uploadReservation(name, bytes) {
    const fileDigest = createHash("sha256").update(bytes).digest("hex");
    const nameDigest = createHash("sha256").update(name).digest("hex").slice(0, 32);
    return { name, size: bytes.length, uploadKey: `sha256-${fileDigest}-${nameDigest}` };
  }
  async function uploadVideo(session, name, dimensions, checkResume = false, folderId) {
    const bytes = progressiveContentVideoFixture(dimensions);
    const start = { ...uploadReservation(name, bytes), folderId };
    const { asset: pending, existingFolder } = await bodyAt(request(media, { session, body: start }), 200, "reserve a private video");
    assert.equal(existingFolder, undefined);
    assert.equal(pending.status, "uploading");
    assert.equal(pending.receivedBytes, 0);
    const video = `${media}/${pending.id}`;
    const split = Math.floor(bytes.length / 2);
    const chunk = (offset, body) => request(video, { session, body, method: "PATCH", extraHeaders: { "Upload-Offset": String(offset) } });
    const { asset: partial } = await bodyAt(chunk(0, bytes.subarray(0, split)), 200, "upload the first chunk");
    assert.equal(partial.receivedBytes, split);
    assert.equal(partial.status, "uploading");
    if (checkResume) {
      await bodyAt(request(video, { session }), 404, "video cannot be read while uploading");
      const { asset: resumed } = await bodyAt(request(media, { session, body: start }), 200, "resume a previous upload");
      assert.equal(resumed.id, pending.id);
      assert.equal(resumed.receivedBytes, split);
      const stale = await chunk(0, bytes.subarray(0, split));
      assert.equal(stale.headers.get("upload-offset"), String(split));
      const conflict = await bodyAt(stale, 409, "stale offset returns the saved resume point");
      assert.equal(conflict.asset.receivedBytes, split);
    }
    const complete = await chunk(split, bytes.subarray(split));
    assert.equal(complete.headers.get("upload-offset"), String(bytes.length));
    const { asset } = await bodyAt(complete, 200, "complete the upload and read MP4 dimensions");
    assert.equal(asset.id, pending.id);
    assert.equal(asset.status, "ready");
    assert.equal(asset.receivedBytes, bytes.length);
    assert.deepEqual([asset.width, asset.height], [dimensions.width, dimensions.height]);
    if (checkResume) {
      const { asset: reused } = await bodyAt(request(media, { session, body: start }), 200, "reuse the verified identical upload");
      assert.equal(reused.id, asset.id);
      assert.equal(reused.status, "ready");
    }
    return { id: asset.id, bytes, video };
  }
  const { id: landscapeVideo, bytes, video } = await uploadVideo(uploader, "landscape.mp4", { width: 1920, height: 1080 }, true, benefitFolder.id);
  const { id: portraitVideo } = await uploadVideo(uploader, "portrait.mp4", { width: 420, height: 1008 }, false, "unfiled");
  const { id: otherVideo } = await uploadVideo(secondaryUploader, "secondary.mp4", { width: 1920, height: 1080 }, false, secondaryFolder.id);
  const { asset: reusedFromUnfiled, existingFolder } = await bodyAt(request(media, { session: uploader,
    body: { ...uploadReservation("landscape.mp4", bytes), folderId: "unfiled" } }), 200, "return the folder of an identical video from Unfiled");
  assert.equal(reusedFromUnfiled.id, landscapeVideo);
  assert.equal(reusedFromUnfiled.status, "ready");
  assert.deepEqual(existingFolder, benefitFolder);
  const { assets: unfiled } = await bodyAt(request(`${media}?folder=unfiled`, { session: uploader }), 200, "existing unfiled videos remain available");
  assert.deepEqual(unfiled.map(asset => asset.id), [portraitVideo]);
  const portraitReservation = uploadReservation("portrait.mp4", progressiveContentVideoFixture({ width: 420, height: 1008 }));
  await bodyAt(request(media, { session: uploader, body: { ...portraitReservation, folderId: secondaryFolder.id } }), 404, "upload cannot be filed under a different client's folder");
  for (const folder of [benefitFolder, otherFolder]) {
    const { asset } = await bodyAt(request(media, { session: uploader, body: { ...portraitReservation, folderId: folder.id } }), 200, "file an identical upload without storing it again");
    assert.equal(asset.id, portraitVideo);
    assert.equal(asset.status, "ready");
  }
  const { assets: benefitVideos } = await bodyAt(request(`${media}?folder=${benefitFolder.id}`, { session: uploader }), 200, "one campaign folder contains its videos at multiple resolutions");
  assert.deepEqual(new Set(benefitVideos.map(asset => asset.id)), new Set([landscapeVideo, portraitVideo]));
  const { assets: otherVideos } = await bodyAt(request(`${media}?folder=${otherFolder.id}`, { session: primaryAdmin }), 200, "admin sees only the videos in the chosen folder");
  assert.deepEqual(otherVideos.map(asset => asset.id), [portraitVideo]);
  console.log("PASS private folders, filtered library, unfiled migration compatibility and reuse of identical video uploads");

  const { folder: recoveryFolder } = await bodyAt(request(folders, { session: uploader,
    body: { name: "Storage recovery" } }), 200, "create a destination for a reused upload");
  const reuse = (folderId) => request(media, { session: uploader,
    body: { ...uploadReservation("landscape.mp4", bytes), folderId } });
  const readyPath = path.join(mediaDirectory, "clients", `client-${primaryId}`, `${landscapeVideo}.mp4`);
  const savedPath = readyPath + ".saved";
  await rename(readyPath, savedPath);
  try {
    await bodyAt(request(video, { session: uploader }), 404, "missing saved video cannot be played");
    await bodyAt(reuse(), 503, "an identical upload cannot reuse a missing file from All folders");
    await bodyAt(reuse(recoveryFolder.id), 503, "an identical upload cannot add a missing file to a folder");
    await writeFile(readyPath, bytes.subarray(0, -1));
    try {
      await bodyAt(reuse(recoveryFolder.id), 503, "an identical upload cannot reuse a truncated file");
    } finally { await unlink(readyPath); }
    const { assets: unavailableVideos } = await bodyAt(request(`${media}?folder=${recoveryFolder.id}`, { session: uploader }), 200,
      "failed reuse leaves the destination folder empty");
    assert.deepEqual(unavailableVideos, []);
  } finally { await rename(savedPath, readyPath); }
  const { asset: reusedAfterRestore } = await bodyAt(reuse(recoveryFolder.id), 200, "reuse the original after restoring it");
  assert.equal(reusedAfterRestore.status, "ready");
  assert.equal(reusedAfterRestore.id, landscapeVideo);
  const { assets: restoredVideos } = await bodyAt(request(`${media}?folder=${recoveryFolder.id}`, { session: uploader }), 200,
    "restoring the original allows it to be added to the destination folder");
  assert.deepEqual(restoredVideos.map(asset => asset.id), [landscapeVideo]);
  console.log("PASS video reuse recovers after storage restoration and leaves no folder entry for missing or truncated files");

  await bodyAt(request(video), 401, "video bytes require sign-in");
  await bodyAt(request(video, { session: controller }), 403, "Controller cannot read video bytes");
  await bodyAt(request(video, { session: secondaryUploader }), 404, "known video ID cannot cross clients");
  const head = await request(video, { session: primaryAdmin, method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "video/mp4");
  // Next.js strips Content-Length from streamed responses. Content-Range below
  // verifies the total byte count without relying on framework framing headers.
  assert.equal(head.headers.get("accept-ranges"), "bytes");
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const range = await request(video, { session: uploader, extraHeaders: { Range: "bytes=4-12" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-range"), `bytes 4-12/${bytes.length}`);
  assert.equal(range.headers.get("accept-ranges"), "bytes");
  assert.match(range.headers.get("cache-control"), /private.*no-store/);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(4, 13));
  const invalidRange = await request(video, { session: uploader, extraHeaders: { Range: `bytes=${bytes.length}-` } });
  assert.equal(invalidRange.status, 416);
  assert.equal(invalidRange.headers.get("content-range"), `bytes */${bytes.length}`);
  const download = await request(video + "?download=1", { session: primaryAdmin });
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition"), /^attachment/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  const unfinishedStart = uploadReservation("pause-and-discard.mp4", bytes);
  const { asset: unfinished } = await bodyAt(request(media, { session: uploader, body: unfinishedStart }), 200, "reserve a video to discard");
  const unfinishedPath = `${media}/${unfinished.id}`;
  await bodyAt(request(unfinishedPath, { session: uploader, body: bytes.subarray(0, 12), method: "PATCH",
    extraHeaders: { "Upload-Offset": "0" } }), 200, "write part of the disposable video");
  const legacyKey = randomUUID();
  await pool.query("UPDATE content_media SET upload_key=$1 WHERE client_id=$2 AND id=$3", [legacyKey, primaryId, unfinished.id]);
  const { assets: existingAssets } = await bodyAt(request(media, { session: uploader }), 200, "check which older uploads can resume");
  assert.equal(existingAssets.find(asset => asset.id === unfinished.id)?.resumable, false);
  await bodyAt(request(media, { session: uploader, body: { ...unfinishedStart, uploadKey: legacyKey } }), 409,
    "require verified identity even for the original upload key");
  await bodyAt(request(unfinishedPath, { session: uploader, body: bytes.subarray(12), method: "PATCH",
    extraHeaders: { "Upload-Offset": "12" } }), 409, "restart an unfinished legacy upload without appending unverifiable bytes");
  assert.equal((await request(unfinishedPath, { session: uploader, method: "DELETE" })).status, 204);
  assert.equal((await request(unfinishedPath, { session: uploader, method: "DELETE" })).status, 204);
  await pool.query("UPDATE content_media SET upload_key=$1 WHERE client_id=$2 AND id=$3", [randomUUID(), primaryId, landscapeVideo]);
  assert.deepEqual(Buffer.from(await (await request(video, { session: uploader })).arrayBuffer()), bytes,
    "completed pre-verification videos stay accessible and available for assignment");
  await bodyAt(request(video, { session: uploader, method: "DELETE" }), 409, "ready originals are retained");
  console.log("PASS MP4 resume, validated dimensions, private playback and byte ranges");

  const original = uploadReservation("video-content-check.mp4", bytes);
  const replacement = Buffer.from(bytes);
  replacement[replacement.length - 1] ^= 1;
  const changed = uploadReservation(original.name, replacement);
  const { asset: originalUpload } = await bodyAt(request(media, { session: uploader, body: original }), 200, "reserve original bytes");
  const { asset: changedUpload } = await bodyAt(request(media, { session: uploader, body: changed }), 200, "same name and length with different bytes gets a separate upload");
  assert.notEqual(changedUpload.id, originalUpload.id);
  const originalVideo = `${media}/${originalUpload.id}`;
  await bodyAt(request(originalVideo, { session: uploader, body: bytes.subarray(0, 12), method: "PATCH",
    extraHeaders: { "Upload-Offset": "0" } }), 200, "accept original first bytes");
  const { asset: rejected } = await bodyAt(request(originalVideo, { session: uploader, body: replacement.subarray(12), method: "PATCH",
    extraHeaders: { "Upload-Offset": "12" } }), 200, "verify final video content before marking it playable");
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.error, /uploaded bytes do not match/i);
  await bodyAt(request(originalVideo, { session: uploader }), 404, "mixed bytes never become a playable video");
  assert.equal((await request(originalVideo, { session: uploader, method: "DELETE" })).status, 204);
  assert.equal((await request(`${media}/${changedUpload.id}`, { session: uploader, method: "DELETE" })).status, 204);
  console.log("PASS full-file identity separates replacements and rejects mixed bytes while preserving existing completed originals");

  const checkpointStart = uploadReservation("verification-checkpoint.mp4", bytes);
  const { asset: checkpointUpload } = await bodyAt(request(media, { session: uploader, body: checkpointStart }), 200, "reserve a video for slow verification");
  const checkpointUrl = `${media}/${checkpointUpload.id}`;
  const verificationGate = `${archiveGate}.verify-${checkpointUpload.id}`;
  const checkpointPatch = (offset, body) => request(checkpointUrl, {
    session: uploader, body, method: "PATCH", extraHeaders: { "Upload-Offset": String(offset) },
  });
  await writeFile(`${verificationGate}.pause`, "");
  const verifying = checkpointPatch(0, bytes);
  const detachedVerificationVolume = path.join(storageFixture, "detached-verification");
  let verificationVolumeDetached = false;
  try {
    await waitForVideoGate(verificationGate);
    const { asset: checked } = await bodyAt(request(media, { session: uploader, body: checkpointStart }), 200, "resume with one application connection while disk verification is paused");
    assert.equal(checked.id, checkpointUpload.id);
    assert.equal(checked.receivedBytes, bytes.length);
    assert.equal(checked.status, "uploading");
    await bodyAt(request(checkpointUrl, { session: uploader }), 404, "fully received bytes stay private until verification succeeds");
    await rename(mediaDirectory, detachedVerificationVolume);
    verificationVolumeDetached = true;
    await writeFile(`${verificationGate}.resume`, "");
    const disconnectedVerification = await bodyAt(verifying, 503, "a disconnected volume during verification returns a retryable storage error");
    assert.match(disconnectedVerification.error, /active volume is mounted/i);
    const { asset: savedCheckpoint } = await bodyAt(request(media, { session: uploader, body: checkpointStart }), 200,
      "load the saved checkpoint while the volume is disconnected");
    assert.equal(savedCheckpoint.receivedBytes, bytes.length);
    assert.equal(savedCheckpoint.status, "uploading");
  } finally {
    await writeFile(`${verificationGate}.resume`, "");
    if (verificationVolumeDetached) await rename(detachedVerificationVolume, mediaDirectory);
  }
  await unlink(`${verificationGate}.pause`);

  const replacementVolume = path.join(storageFixture, "replacement-active");
  await mkdir(replacementVolume);
  await writeFile(path.join(replacementVolume, ".content-video-active"), "");
  const checkpointFile = path.join(mediaDirectory, "clients", `client-${primaryId}`, `${checkpointUpload.id}.mp4`);
  const replacementFile = path.join(storageFixture, "replacement-video.mp4");
  await writeFile(replacementFile, bytes);
  const uploadPublishGate = `${archiveGate}.publish-upload-${checkpointUpload.id}`;
  for (const [originalPath, replacementPath, label] of [
    [mediaDirectory, replacementVolume, "marked storage volume"],
    [checkpointFile, replacementFile, "video file on the same volume"],
  ]) {
    const detachedPath = `${originalPath}.detached`;
    let originalDetached = false;
    let replacementInstalled = false;
    await writeFile(`${uploadPublishGate}.pause`, "");
    const publishing = checkpointPatch(bytes.length - 1, bytes.subarray(-1));
    try {
      await waitForVideoGate(uploadPublishGate);
      await rename(originalPath, detachedPath);
      originalDetached = true;
      await rename(replacementPath, originalPath);
      replacementInstalled = true;
      await writeFile(`${uploadPublishGate}.resume`, "");
      await bodyAt(publishing, 503, `replacing the ${label} before commit returns a retryable storage error`);
      await bodyAt(request(checkpointUrl, { session: uploader }), 404, "the replaced upload stays private");
      const { asset: savedCheckpoint } = await bodyAt(request(media, { session: uploader, body: checkpointStart }), 200,
        "reload the checkpoint after a storage replacement");
      assert.equal(savedCheckpoint.receivedBytes, bytes.length);
      assert.equal(savedCheckpoint.status, "uploading");
    } finally {
      await writeFile(`${uploadPublishGate}.resume`, "");
      if (replacementInstalled) await rename(originalPath, replacementPath);
      if (originalDetached) await rename(detachedPath, originalPath);
    }
    await Promise.all(["pause", "entered", "resume"].map(suffix => unlink(`${uploadPublishGate}.${suffix}`)));
  }
  const retriedUploads = await Promise.all([1, 2].map(() => bodyAt(checkpointPatch(bytes.length - 1, bytes.subarray(-1)), 200,
    "concurrent retries verify saved bytes without appending the repeated final byte")));
  for (const { asset: retried } of retriedUploads) assert.equal(retried.status, "ready");
  assert.deepEqual(Buffer.from(await (await request(checkpointUrl, { session: uploader })).arrayBuffer()), bytes);
  assert.equal((await request(checkpointUrl, { session: primaryAdmin, method: "DELETE" })).status, 204);
  console.log("PASS full upload checkpoints stay private and recover after a disconnect or a replacement at commit");

  const recoveryReservation = uploadReservation("partial-upload-recovery.mp4", bytes);
  const { asset: partialUpload } = await bodyAt(request(media, { session: uploader, body: recoveryReservation }), 200,
    "reserve a video for middle-chunk recovery");
  const recoveryUrl = media + "/" + partialUpload.id;
  const recoveryChunk = (url, offset, body) => request(url, {
    session: uploader, body, method: "PATCH", extraHeaders: { "Upload-Offset": String(offset) },
  });
  await bodyAt(recoveryChunk(recoveryUrl, 0, bytes.subarray(0, 12)), 200, "save the first upload checkpoint");
  const chunkGate = archiveGate + ".chunk-" + partialUpload.id;
  const detachedChunkVolume = path.join(storageFixture, "detached-chunk");
  let chunkVolumeDetached = false;
  await writeFile(chunkGate + ".pause", "");
  const pausedChunk = recoveryChunk(recoveryUrl, 12, bytes.subarray(12, 24));
  try {
    await waitForVideoGate(chunkGate);
    await rename(mediaDirectory, detachedChunkVolume);
    chunkVolumeDetached = true;
    await writeFile(chunkGate + ".resume", "");
    const interruption = await bodyAt(pausedChunk, 503, "a disconnect during the chunk open asks the uploader to retry");
    assert.match(interruption.error, /active volume is mounted and retry/i);
    const { rows: [savedPartial] } = await pool.query("SELECT received_bytes::int AS bytes,status FROM content_media WHERE id=$1", [partialUpload.id]);
    assert.deepEqual(savedPartial, { bytes: 12, status: "uploading" });
  } finally {
    await writeFile(chunkGate + ".resume", "");
    await pausedChunk.catch(() => {});
    await unlink(chunkGate + ".pause");
    if (chunkVolumeDetached) await rename(detachedChunkVolume, mediaDirectory);
  }
  const { asset: resumedPartial } = await bodyAt(recoveryChunk(recoveryUrl, 12, bytes.subarray(12, 24)), 200,
    "resume the original middle chunk after reconnect");
  assert.equal(resumedPartial.receivedBytes, 24);
  const recoveryFile = path.join(mediaDirectory, "clients", "client-" + primaryId, partialUpload.id + ".mp4");
  assert.deepEqual(await readFile(recoveryFile), bytes.subarray(0, 24));
  console.log("PASS a middle-chunk disconnect preserves the upload checkpoint and allows resume");

  await unlink(recoveryFile);
  const missingPartial = await bodyAt(recoveryChunk(recoveryUrl, 24, bytes.subarray(24)), 409,
    "a genuinely missing partial file can be discarded and restarted");
  assert.match(missingPartial.error, /discard this upload/i);
  assert.equal((await request(recoveryUrl, { session: uploader, method: "DELETE" })).status, 204);
  assert.equal((await request(recoveryUrl, { session: uploader, method: "DELETE" })).status, 204);
  assert.equal((await pool.query("SELECT 1 FROM content_media WHERE id=$1", [partialUpload.id])).rowCount, 0);
  const { asset: freshUpload } = await bodyAt(request(media, { session: uploader, body: recoveryReservation }), 200, "reserve the identical file after releasing the missing upload");
  assert.notEqual(freshUpload.id, partialUpload.id);
  assert.equal(freshUpload.receivedBytes, 0);
  const replacementUrl = media + "/" + freshUpload.id;
  const { asset: replacementUpload } = await bodyAt(recoveryChunk(replacementUrl, 0, bytes), 200, "complete the replacement upload");
  assert.equal(replacementUpload.status, "ready");
  assert.deepEqual(Buffer.from(await (await request(replacementUrl, { session: uploader })).arrayBuffer()), bytes);
  assert.equal((await request(replacementUrl, { session: primaryAdmin, method: "DELETE" })).status, 204);
  console.log("PASS discarding a confirmed missing upload frees quota and lets the identical file restart");

  const disposable = await uploadVideo(uploader, "unused.mp4", { width: 1920, height: 1080 });
  const storedVideo = path.join(mediaDirectory, "clients", `client-${primaryId}`, `${disposable.id}.mp4`);
  const abandonedCopy = path.join(archiveDirectory, "clients", `client-${primaryId}`, `${disposable.id}.mp4.${randomUUID()}.pending`);
  await mkdir(path.dirname(abandonedCopy), { recursive: true });
  await writeFile(abandonedCopy, bytes.subarray(0, 12));
  await access(storedVideo);
  assert.equal((await request(disposable.video, { session: secondaryAdmin, method: "DELETE" })).status, 204);
  await access(storedVideo);
  await access(abandonedCopy);
  assert.equal((await request(disposable.video, { session: primaryAdmin, method: "DELETE" })).status, 204);
  await assert.rejects(access(storedVideo), { code: "ENOENT" });
  await assert.rejects(access(abandonedCopy), { code: "ENOENT" });
  await bodyAt(request(disposable.video, { session: uploader }), 404, "removed ready video bytes are unavailable");

  const { storage: beforeReservations } = await bodyAt(request(media, { session: primaryAdmin }), 200, "get active video quota");
  const quotaBytes = Buffer.alloc(1048576);
  const reserve = (index) => uploadReservation(`quota-${index}.mp4`, quotaBytes);
  const reservations = [];
  for (let index = 0; index < 3; index++) {
    const { asset } = await bodyAt(request(media, { session: uploader, body: reserve(index) }), 200, "reserve an incomplete upload");
    reservations.push(asset.id);
  }
  const { assets: managedAssets, storage: reservedStorage } = await bodyAt(request(media, { session: primaryAdmin }), 200, "staff can see workspace upload reservations");
  assert.equal(reservedStorage.usedBytes, beforeReservations.usedBytes + 3 * quotaBytes.length);
  assert.equal(reservedStorage.limitBytes, beforeReservations.limitBytes);
  assert.ok(reservations.every(assetId => managedAssets.some(asset => asset.id === assetId && asset.inUse === false)));
  const overflow = reserve(3);
  await bodyAt(request(media, { session: uploader, body: overflow }), 413, "reject a reservation exceeding the quota");
  assert.equal((await request(`${media}/${reservations.shift()}`, { session: primaryAdmin, method: "DELETE" })).status, 204);
  const { asset: retriedReservation } = await bodyAt(request(media, { session: uploader, body: overflow }), 200, "retry after staff frees quota");
  for (const assetId of [...reservations, retriedReservation.id]) {
    assert.equal((await request(`${media}/${assetId}`, { session: primaryAdmin, method: "DELETE" })).status, 204);
  }
  const { storage: afterReservations } = await bodyAt(request(`${media}?folder=${benefitFolder.id}`, { session: uploader }), 200, "video quota counts the whole client even in a folder");
  assert.deepEqual(afterReservations, beforeReservations);
  console.log("PASS client-scoped administrator cleanup removes unused files and releases incomplete upload reservations");

  const id = randomUUID();
  const content = {
    id, campaignName: "Holiday fixture 📺", playbackStart: "2026-12-09", playbackEnd: "2026-12-12",
    mode: "replace", notes: "Schedule the supplied videos 📺.",
    targets: [{ screenId: landscape, assetId: landscapeVideo }, { screenId: portrait, assetId: portraitVideo }, { screenId: wide, assetId: null }],
  };
  const write = (session, body, status, label) => bodyAt(request(route, { session, body }), status, label);
  async function reviewAssignments(session, draft) {
    const [{ screens }, { assets }, saved] = await Promise.all([
      bodyAt(request(route, { session }), 200, "load the current screen inventory for review"),
      bodyAt(request(media, { session }), 200, "load the current videos for review"),
      draft.version ? bodyAt(request(`${route}?id=${draft.id}`, { session }), 200, "load linked assignments from the existing request") : null,
    ]);
    const linked = new Set(saved?.request.targets.filter(target => target.cmsId).map(target => target.screen.id));
    return reviewContentAssignments(draft, new Map(screens.map(screen => [screen.id, screen])),
      new Map(assets.map(asset => [asset.id, asset])), linked);
  }
  const incompleteAcknowledgement = async draft => (await reviewAssignments(uploader, draft)).fingerprint;
  async function submitReviewed(session, draft, status, label) {
    const { fingerprint, warningCount } = await reviewAssignments(session, draft);
    assert.equal(warningCount, 0, "reviewed ready submissions do not have incomplete warnings");
    return write(session, { ...draft, action: "submit", assignmentFingerprint: fingerprint }, status, label);
  }
  await write(primaryAdmin, { ...content, action: "save" }, 403, "Admin cannot create a client-owned request");
  await write(secondaryUploader, { ...content, id: randomUUID(), action: "save" }, 409, "foreign screen IDs are rejected");
  await write(secondaryUploader, { ...content, id: randomUUID(), action: "save",
    targets: [{ screenId: secondaryScreen, assetId: landscapeVideo }] }, 409, "foreign video IDs are rejected");
  const secondaryRequestId = randomUUID();
  await submitReviewed(secondaryUploader, { ...content, id: secondaryRequestId,
    targets: [{ screenId: secondaryScreen, assetId: otherVideo }] }, 200, "submit an independent secondary request");

  const firstSave = { ...content, action: "save" };
  for (const malformedText of ["Invalid\0text", "Invalid\uD800text", "Invalid\uDC00text"]) {
    await write(uploader, { ...firstSave, campaignName: malformedText }, 400, "reject malformed text in a campaign name");
    await write(uploader, { ...firstSave, notes: malformedText }, 400, "reject malformed text in client instructions");
  }
  await bodyAt(request(`${route}?id=${id}`, { session: uploader }), 404, "malformed requests are not saved");
  const [{ request: draft }, { request: draftRetry }] = await Promise.all([
    write(uploader, firstSave, 200, "save an incomplete draft"),
    write(uploader, firstSave, 200, "retry the initial draft save without a response version"),
  ]);
  assert.deepEqual(draftRetry, draft, "the retry keeps the original version and timestamps");
  assert.equal(draft.campaignName, content.campaignName, "valid supplementary Unicode is preserved in campaign names");
  assert.equal(draft.notes, content.notes, "valid supplementary Unicode is preserved in instructions");
  for (const malformedText of ["Invalid\uD800text", "Invalid\uDC00text"]) {
    await write(uploader, { ...firstSave, version: draft.version, campaignName: malformedText }, 400, "reject malformed text in an edited campaign name");
    await write(uploader, { ...firstSave, version: draft.version, notes: malformedText }, 400, "reject malformed text in edited instructions");
  }
  const { request: preservedDraftText } = await bodyAt(request(`${route}?id=${id}`, { session: uploader }), 200, "reload the valid draft after rejected edits");
  assert.deepEqual(preservedDraftText, draft, "rejected text edits preserve the stored draft");
  await write(uploader, { ...firstSave, notes: "A changed form without a version." }, 409, "an unversioned retry cannot edit the saved draft");
  await write(uploader, { ...firstSave, version: randomUUID() }, 409, "an explicit stale version still fails");
  await write(multiUploader, firstSave, 404, "an identical retry by another uploader remains private");
  assert.equal(draft.status, "draft");
  assert.equal(draft.editable, true);
  const managed = await bodyAt(request(media, { session: primaryAdmin }), 200, "mark videos in use by a draft");
  assert.equal(managed.assets.find(asset => asset.id === landscapeVideo)?.inUse, true);
  await bodyAt(request(video, { session: primaryAdmin, method: "DELETE" }), 409, "keep a video referenced by a draft");
  assert.deepEqual(draft.targets.map(target => [target.screen.id, target.match]), [
    [landscape, "ready"], [portrait, "ready"], [wide, "missing"],
  ]);
  const adminDrafts = await bodyAt(request(route, { session: primaryAdmin }), 200, "Admin sees submitted work only");
  assert.ok(!adminDrafts.requests.some(request => request.id === id));
  const submit = { ...content, action: "submit", version: draft.version };
  await write(uploader, { ...submit, playbackEnd: "" }, 400, "client Content Requests still require a playback end date on submission");
  const skipped = await write(uploader, submit, 409, "unconfirmed incomplete submission fails");
  assert.match(skipped.error, /matching video|confirmed size/);
  const ownDrafts = await bodyAt(request(route, { session: uploader }), 200, "read the still-unsubmitted draft");
  assert.deepEqual(ownDrafts.requests.map(request => [request.id, request.status, request.version]), [[id, "draft", draft.version]]);
  await write(uploader, { ...submit, allowIncomplete: true }, 409, "a generic approval cannot submit incomplete assignments");
  await write(uploader, { ...submit, incompleteAcknowledgement: true }, 400, "malformed acknowledgement is rejected");
  const reviewed = await incompleteAcknowledgement(submit);
  await write(uploader, { ...submit, assignmentFingerprint: reviewed }, 409, "reviewed incomplete assignments still require explicit acknowledgement");
  const { rows: [originalScreen] } = await pool.query("SELECT name FROM entities WHERE client_id=$1 AND id=$2", [primaryId, wide]);
  await pool.query("UPDATE entities SET name=$1 WHERE client_id=$2 AND id=$3", ["Updated wide display 2500x800", primaryId, wide]);
  try {
    const stale = await write(uploader, { ...submit, incompleteAcknowledgement: reviewed }, 409, "a changed size cannot use the acknowledgement from the same screen's previous warning");
    assert.equal(stale.code, contentAssignmentsChanged);
    assert.notEqual(await incompleteAcknowledgement(submit), reviewed);
    const { request: preservedDraft } = await bodyAt(request(`${route}?id=${id}`, { session: uploader }), 200, "read the draft after the rejected acknowledgement");
    assert.equal(preservedDraft.version, draft.version);
    assert.equal(preservedDraft.status, "draft");
  } finally {
    await pool.query("UPDATE entities SET name=$1 WHERE client_id=$2 AND id=$3", [originalScreen.name, primaryId, wide]);
  }
  const { request: submitted } = await write(uploader, { ...submit, incompleteAcknowledgement: reviewed }, 200, "acknowledging the unchanged warning permits submission");
  assert.equal(submitted.status, "submitted");
  assert.equal(submitted.editable, false);
  await write(uploader, firstSave, 409, "retrying a draft save cannot reopen a submitted request");
  await write(uploader, { id, action: "cms", version: submitted.version }, 403, "uploader cannot convert requests");
  await write(secondaryAdmin, { id, action: "cms", version: submitted.version }, 404, "foreign request ID cannot be converted");
  const secondaryQueue = await bodyAt(request(route, { session: secondaryAdmin }), 200, "read secondary queue");
  assert.deepEqual(secondaryQueue.requests.map(request => request.id), [secondaryRequestId]);
  const primaryQueue = await bodyAt(request(route, { session: primaryAdmin }), 200, "read primary queue");
  assert.deepEqual(primaryQueue.requests.map(request => request.id), [id]);
  await pool.query(`UPDATE content_requests SET payload=jsonb_set(payload,'{playbackStart}',to_jsonb(to_char(now() AT TIME ZONE 'Asia/Dubai','YYYY-MM-DD'))) WHERE id=$1`, [id]);
  try {
    const { requests: upcoming } = await bodyAt(request(`${route}?starts=soon`, { session: primaryAdmin }), 200, "filter to campaigns starting in the next seven days");
    assert.deepEqual(upcoming.map(item => item.id), [id]);
  } finally {
    await pool.query("UPDATE content_requests SET payload=jsonb_set(payload,'{playbackStart}',to_jsonb($2::text)) WHERE id=$1", [id, content.playbackStart]);
  }
  console.log("PASS incomplete submission requires confirmation and request queues stay client-scoped");

  const conversion = { action: "cms", id, version: submitted.version };
  const portraitSource = path.join(mediaDirectory, "clients", `client-${primaryId}`, `${portraitVideo}.mp4`);
  await rename(portraitSource, portraitSource + ".offline");
  try {
    const blocked = await write(primaryAdmin, conversion, 503, "block conversion when an assigned video is missing");
    assert.match(blocked.error, /portrait\.mp4.*unavailable/i);
    const { request: stillSubmitted } = await bodyAt(request(`${route}?id=${id}`, { session: primaryAdmin }), 200,
      "a failed conversion leaves the original submission retryable");
    assert.equal(stillSubmitted.status, "submitted");
    assert.equal(stillSubmitted.version, submitted.version);
    assert.ok(stillSubmitted.targets.every(target => target.cmsId === null));
    const { rows: [draftCount] } = await pool.query("SELECT count(*)::int AS total FROM cms_updates WHERE client_id=$1", [primaryId]);
    assert.equal(draftCount.total, 0, "one unavailable video rolls back drafts for all groups in the conversion");
  } finally { await rename(portraitSource + ".offline", portraitSource); }
  const [first, retry] = await Promise.all([
    write(primaryAdmin, conversion, 200, "create drafts for ready targets"),
    write(primaryAdmin, conversion, 200, "retry duplicate draft conversion"),
  ]);
  assert.deepEqual(new Set(first.cmsIds), new Set(retry.cmsIds));
  assert.equal(first.cmsIds.length, 2);
  const counts = await pool.query("SELECT count(*)::int AS total FROM cms_updates WHERE client_id=$1", [primaryId]);
  assert.equal(counts.rows[0].total, 2, "conversion and retry create two CMS drafts exactly once");
  assert.deepEqual(first.request.targets.map(target => [target.screen.id, Boolean(target.cmsId)]), [
    [landscape, true], [portrait, true], [wide, false],
  ]);
  const linkedHistoryPath = cmsId => `${cms}?id=${encodeURIComponent(cmsId)}&history=1`;
  const linkedHistory = (cmsId, label) => bodyAt(request(linkedHistoryPath(cmsId), { session: primaryAdmin }), 200, label);
  const now = new Date().toISOString();
  for (const [screenId, asset, playback] of [[landscape, landscapeVideo, "Verified"], [portrait, portraitVideo, "Not verified"]]) {
    const target = first.request.targets.find(row => row.screen.id === screenId);
    const { record } = await bodyAt(request(`${cms}?id=${target.cmsId}`, { session: primaryAdmin }), 200, "open linked CMS draft");
    assert.deepEqual(await linkedHistory(target.cmsId, "read history of a new linked CMS draft"), { entries: [], nextCursor: null });
    assert.equal(record.payload.resizedBy, "Administrator", "the new CMS draft records the preparing administrator's display name");
    assert.equal(record.payload.contentAssetId, asset);
    assert.equal(record.payload.requestNotes, content.notes);
    assert.equal(record.payload.remarks, "");
    assert.deepEqual(record.payload.screens.map(screen => screen.screenId), [screenId]);
    const payload = { ...record.payload, scheduledAt: now, requestNotes: "Client instructions can only change through the request.",
      remarks: screenId === landscape ? "Staff confirmed the rotation slot." : "",
      screens: [{ ...record.payload.screens[0], scheduling: "Scheduled", playback, checkedAt: playback === "Verified" ? now : "" }] };
    const updated = await bodyAt(request(cms, {
      session: primaryAdmin, body: { action: "update", id: record.id, version: record.version, payload },
    }), 200, "record scheduling/playback through CMS Support");
    assert.equal(updated.record.payload.contentAssetId, asset, "editing keeps the original uploaded video linked");
    assert.equal(updated.record.payload.requestNotes, content.notes, "editing cannot replace the owner's instructions");
    const history = await linkedHistory(record.id, "read linked campaign details changed through CMS Support");
    assert.equal(history.entries.length, 1);
    assert.equal(history.nextCursor, null);
    assert.equal(history.entries[0].changedBy, adminEmail);
    assert.equal(history.entries[0].changedAt, updated.record.updatedAt);
    assert.deepEqual(history.entries[0].changes, [
      { field: "scheduledAt", previous: "", revised: now },
      ...(screenId === landscape ? [{ field: "remarks", previous: "", revised: "Staff confirmed the rotation slot." }] : []),
    ], "linked CMS history only records saved campaign details, not playback results or an ignored request-notes edit");
  }
  const { requests: [progress] } = await bodyAt(request(route, { session: uploader }), 200, "uploader sees CMS progress");
  assert.equal(progress.id, id);
  assert.notEqual(progress.status, "complete");
  assert.deepEqual(progress.targets.map(target => [target.screen.id, target.progress]), [
    [landscape, "verified"], [portrait, "scheduled"], [wide, "pending"],
  ]);
  console.log("PASS ready targets create two CMS drafts once and client progress follows CMS updates");

  await write(primaryAdmin, { action: "review", id, version: progress.version,
    status: "changes_requested", reviewNote: "Invalid\uD800review" }, 400, "reject malformed text in a review note");
  const { request: correction } = await write(primaryAdmin, { action: "review", id, version: progress.version,
    status: "changes_requested", reviewNote: "Please add a 1200 × 600 version for the wide screen." }, 200, "request the third size");
  const { id: wideVideo } = await uploadVideo(uploader, "wide.mp4", { width: 1200, height: 600 });
  const landscapeCmsId = first.request.targets.find(target => target.screen.id === landscape).cmsId;
  const portraitCmsId = first.request.targets.find(target => target.screen.id === portrait).cmsId;
  await pool.query(`UPDATE cms_updates SET payload=(payload - 'requestNotes') || jsonb_build_object('remarks', $1::text)
    WHERE client_id=$2 AND id=$3`, [content.notes, primaryId, portraitCmsId]);
  const landscapeHistoryBefore = await linkedHistory(landscapeCmsId, "read landscape CMS history before a private correction");
  const portraitHistoryBefore = await linkedHistory(portraitCmsId, "read legacy portrait CMS history before a private correction");
  const revised = { ...content, notes: "Use the evening rotation.\nContact the store before playback 📺.",
    targets: [...content.targets.slice(0, 2), { screenId: wide, assetId: wideVideo }] };
  const { request: revisedDraft } = await write(uploader, { ...revised, action: "save", version: correction.version }, 200, "save revised notes without resubmitting");
  assert.equal(revisedDraft.correctionDraft.notes, revised.notes, "valid supplementary Unicode and line breaks are preserved in corrections");
  assert.deepEqual(revisedDraft.correctionDraft.targets, revised.targets);
  assert.equal(revisedDraft.updatedAt, correction.updatedAt, "private work does not change the published timestamp");
  assert.deepEqual(revisedDraft.targets, correction.targets, "private work preserves published screen progress");
  const { requests: editingOwnerList } = await bodyAt(request(route, { session: uploader }), 200, "resume a private correction from the request list");
  assert.equal(editingOwnerList.find(item => item.id === id)?.correctionDraft?.notes, revised.notes);
  for (const session of [primaryAdmin, multiUploader]) {
    const { request: publicRequest } = await bodyAt(request(`${route}?id=${id}`, { session }), 200, "read only the submitted snapshot while the owner edits");
    assert.equal(publicRequest.notes, content.notes);
    assert.equal(publicRequest.correctionDraft, undefined);
    assert.deepEqual(publicRequest.targets, correction.targets);
    const { requests } = await bodyAt(request(route, { session }), 200, "keep the correction private in the request list");
    assert.equal(requests.find(item => item.id === id)?.correctionDraft, undefined);
    const { requests: unpublishedMatches } = await bodyAt(request(`${route}?search=evening+rotation`, { session }), 200,
      "exclude unpublished instructions from request search");
    assert.deepEqual(unpublishedMatches, []);
  }
  const { assets: editingAssets } = await bodyAt(request(media, { session: primaryAdmin }), 200, "hold media assigned only to a private correction");
  assert.equal(editingAssets.find(item => item.id === wideVideo)?.inUse, true);
  assert.equal(editingAssets.find(item => item.id === wideVideo)?.canArchive, false);
  await bodyAt(request(`${media}/${wideVideo}`, { session: primaryAdmin, method: "DELETE" }), 409, "private correction media cannot be deleted");
  const { record: waitingForNotes } = await bodyAt(request(`${cms}?id=${portraitCmsId}`, { session: primaryAdmin }), 200, "keep existing notes while the client is editing");
  assert.equal(waitingForNotes.payload.remarks, content.notes);
  assert.equal(waitingForNotes.payload.requestNotes, undefined);
  assert.deepEqual(await linkedHistory(landscapeCmsId, "keep the private correction out of landscape CMS history"), landscapeHistoryBefore);
  assert.deepEqual(await linkedHistory(portraitCmsId, "keep the private correction out of portrait CMS history"), portraitHistoryBefore);
  const { request: corrected } = await submitReviewed(uploader, { ...revised, version: revisedDraft.version }, 200, "resubmit with all three sizes");
  assert.equal(corrected.correctionDraft, undefined);
  assert.equal(corrected.notes, revised.notes);
  assert.deepEqual(corrected.targets.map(target => target.match), ["ready", "ready", "ready"]);
  const landscapeResubmissionHistory = await linkedHistory(landscapeCmsId, "read newly published landscape request-note change");
  assert.equal(landscapeResubmissionHistory.entries[0].changedBy, uploaderInput.email);
  assert.deepEqual(landscapeResubmissionHistory.entries[0].changes, [
    { field: "requestNotes", previous: content.notes, revised: revised.notes },
  ]);
  assert.deepEqual(landscapeResubmissionHistory.entries.slice(1), landscapeHistoryBefore.entries);
  const portraitResubmissionHistory = await linkedHistory(portraitCmsId, "read newly published legacy portrait request-note change");
  assert.equal(portraitResubmissionHistory.entries[0].changedBy, uploaderInput.email);
  assert.deepEqual(portraitResubmissionHistory.entries[0].changes, [
    { field: "remarks", previous: content.notes, revised: "" },
    { field: "requestNotes", previous: "", revised: revised.notes },
  ]);
  assert.deepEqual(portraitResubmissionHistory.entries.slice(1), portraitHistoryBefore.entries);
  await bodyAt(request(linkedHistoryPath(landscapeCmsId), { session: uploader }), 403, "client uploader cannot read internal linked CMS history");
  await bodyAt(request(linkedHistoryPath(landscapeCmsId), { session: secondaryAdmin }), 404, "a different client workspace cannot read linked CMS history");
  const third = await write(primaryAdmin, { action: "cms", id, version: corrected.version }, 200, "create the final linked CMS draft");
  assert.equal(third.cmsIds.length, 3);
  assert.ok(first.cmsIds.every(existingId => third.cmsIds.includes(existingId)));
  for (const target of third.request.targets) {
    const { record } = await bodyAt(request(`${cms}?id=${target.cmsId}`, { session: primaryAdmin }), 200, "read submitted instructions in every CMS draft");
    assert.equal(record.payload.requestNotes, revised.notes);
    assert.equal(record.payload.remarks, target.screen.id === landscape ? "Staff confirmed the rotation slot." : "");
    if (target.screen.id === wide) {
      assert.deepEqual(await linkedHistory(record.id, "new wide-screen linked CMS draft has its own empty change history"), { entries: [], nextCursor: null });
    }
  }
  assert.deepEqual(await linkedHistory(landscapeCmsId, "conversion preserves the landscape CMS change history"), landscapeResubmissionHistory);
  assert.deepEqual(await linkedHistory(portraitCmsId, "conversion preserves the portrait CMS change history"), portraitResubmissionHistory);
  console.log("PASS resubmission syncs instructions across existing and new drafts while preserving staff remarks");
  console.log("PASS linked CMS history records only published detail changes with the correct actor and remains private to its workspace administrators");

  const animationTables = await createInventory(primaryAdmin, "Animation Tables", Array.from({ length: 47 }, (_, index) =>
    `Animation Table ${String(index + 1).padStart(2, "0")} 1920×1080`));
  const lateScreen = animationTables.screens.at(-1);
  const batch = {
    ...content, id: randomUUID(), campaignName: "Animation Table rollout",
    targets: animationTables.screens.map(screenId => ({ screenId, assetId: screenId === lateScreen ? null : landscapeVideo })),
  };
  const { request: batchSubmitted } = await write(uploader, { ...batch, action: "submit", incompleteAcknowledgement: await incompleteAcknowledgement(batch) }, 200,
    "submit one video for 46 of the 47 selected screens");
  const batchConversion = { id: batch.id, action: "cms", version: batchSubmitted.version };
  const [batchFirst, batchRetry] = await Promise.all([
    write(primaryAdmin, batchConversion, 200, "create one shared CMS draft"),
    write(primaryAdmin, batchConversion, 200, "retry creating the shared draft"),
  ]);
  assert.equal(batchFirst.cmsIds.length, 1);
  assert.deepEqual(batchRetry.cmsIds, batchFirst.cmsIds);
  const [sharedCmsId] = batchFirst.cmsIds;
  assert.ok(!third.cmsIds.includes(sharedCmsId), "separate requests using the same upload have separate drafts");
  const sharedCmsPath = `${cms}?id=${sharedCmsId}`;
  const { record: sharedDraft } = await bodyAt(request(sharedCmsPath, { session: primaryAdmin }), 200, "open the shared draft");
  assert.equal(sharedDraft.payload.contentAssetId, landscapeVideo);
  assert.deepEqual(sharedDraft.linkedPlaybackPeriod, { playbackStart: batch.playbackStart, playbackEnd: batch.playbackEnd });
  assert.deepEqual(sharedDraft.payload.screens.map(screen => screen.screenId), animationTables.screens.slice(0, -1));
  assert.equal(batchFirst.request.targets.find(target => target.screen.id === lateScreen).cmsId, null);
  await bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "update", id: sharedDraft.id, version: sharedDraft.version,
    payload: { ...sharedDraft.payload, playbackStart: "2026-12-10" },
  } }), 409, "keep linked playback dates consistent with the request");
  await bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "update", id: sharedDraft.id, version: sharedDraft.version,
    payload: { ...sharedDraft.payload, playbackEnd: "" },
  } }), 409, "the optional CMS end date cannot remove the end date specified by a linked client request");

  const verifiedScreen = animationTables.screens[0];
  const playbackResult = { scheduling: "Scheduled", playback: "Verified", checkedAt: now, remarks: "Playback confirmed" };
  const { record: recorded } = await bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "update", id: sharedDraft.id, version: sharedDraft.version,
    payload: {
      ...sharedDraft.payload, scheduledAt: now, resizedBy: "CMS Support Engineer", internalNotes: `${sharedDraft.payload.internalNotes} Staff confirmed the first screen.`,
      screens: sharedDraft.payload.screens.map(screen =>
        screen.screenId === verifiedScreen ? { ...screen, ...playbackResult, playbackEndOverride: "2090-01-03" } : screen),
    },
  } }), 200, "record playback for one screen in the shared draft");
  const { request: adjustedBatch } = await bodyAt(request(`${route}?id=${batch.id}`, { session: uploader }), 200,
    "show the extended CMS screen date on the client's original request");
  assert.equal(adjustedBatch.playbackEnd, batch.playbackEnd);
  assert.deepEqual(adjustedBatch.targets.slice(0, 2).map(target => [target.cmsPlaybackEnd, target.cmsPlaybackEndOverridden, target.progress]),
    [["2090-01-03", true, "verified"], [batch.playbackEnd, false, "pending"]]);
  const { reportId } = await bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "finalize", id: recorded.id, version: recorded.version,
  } }), 200, "finalize a snapshot of the shared draft");
  const reportPath = `${cms}/pdf?reportId=${reportId}`;
  const report = await request(reportPath, { session: primaryAdmin });
  assert.equal(report.status, 200);
  const reportBytes = Buffer.from(await report.arrayBuffer());
  assert.equal(reportBytes.subarray(0, 4).toString(), "%PDF");

  const { references } = await bodyAt(request(`${media}/${landscapeVideo}?usage=1`, { session: primaryAdmin }), 200, "list video usage for staff");
  assert.ok(references.some(ref => ref.kind === "request" && ref.id === batch.id));
  await bodyAt(request(`${media}/${landscapeVideo}?usage=1`, { session: uploader }), 403, "usage lookup is staff-only");
  await bodyAt(request(`${media}/${landscapeVideo}?usage=1`, { session: secondaryAdmin }), 404, "usage does not cross client boundaries");
  const requestPdf = `${route}?id=${batch.id}&reportId=${reportId}`;
  await bodyAt(request(requestPdf, { session: uploader }), 404, "unshared final report stays private");
  const requestVersion = { id: batch.id, version: batchFirst.request.version };
  for (const action of ["claim", "unclaim"]) {
    await write(primaryAdmin, { ...requestVersion, action }, 400, "per-request staff assignment is unavailable");
  }
  const shareReport = { ...requestVersion, action: "shareReport", reportId };
  await write(uploader, shareReport, 403, "only staff can share a finalized request report");
  const { request: sharedReport } = await write(primaryAdmin, shareReport, 200, "share a finalized request report");
  const { reports: clientReports } = await bodyAt(request(`${route}?reports=${batch.id}`, { session: uploader }), 200, "owner can list shared reports");
  assert.deepEqual(clientReports.map(item => item.id), [reportId]);
  assert.deepEqual(Buffer.from(await (await request(requestPdf, { session: uploader })).arrayBuffer()), reportBytes);
  await bodyAt(request(requestPdf, { session: multiUploader }), 404, "another uploader cannot download the shared report");
  const { request: unsharedReport } = await write(primaryAdmin, { id: batch.id, version: sharedReport.version, action: "unshareReport", reportId }, 200, "stop sharing the report");
  await bodyAt(request(requestPdf, { session: uploader }), 404, "revoking access stops the download");
  const { reports: revokedReports } = await bodyAt(request(`${route}?reports=${batch.id}`, { session: uploader }), 200, "owner can reload the final reports");
  assert.deepEqual(revokedReports, []);

  const { request: batchCorrection } = await write(primaryAdmin, { id: batch.id, action: "review", version: unsharedReport.version,
    status: "changes_requested", reviewNote: "Assign the same video to the final Animation Table." }, 200, "request the final screen assignment");
  const { request: batchCorrected } = await submitReviewed(uploader, { ...batch, version: batchCorrection.version,
    targets: batch.targets.map(target => ({ ...target, assetId: landscapeVideo })) }, 200, "assign the same upload to the final screen");
  const append = { id: batch.id, action: "cms", version: batchCorrected.version };
  const { record: beforeAppend } = await bodyAt(request(sharedCmsPath, { session: primaryAdmin }), 200, "read the draft before appending");
  await rename(readyPath, savedPath);
  try {
    await writeFile(readyPath, bytes.subarray(0, -1));
    try {
      await write(primaryAdmin, append, 503, "block adding a screen when the shared source video is truncated");
      const { record: unchangedDraft } = await bodyAt(request(sharedCmsPath, { session: primaryAdmin }), 200,
        "failed extension preserves the existing CMS draft");
      assert.equal(unchangedDraft.version, beforeAppend.version);
      assert.deepEqual(unchangedDraft.payload.screens, beforeAppend.payload.screens);
      const { request: unchangedRequest } = await bodyAt(request(`${route}?id=${batch.id}`, { session: primaryAdmin }), 200,
        "failed extension keeps the screen eligible for retry");
      assert.equal(unchangedRequest.version, batchCorrected.version);
      assert.equal(unchangedRequest.targets.find(target => target.screen.id === lateScreen).cmsId, null);
    } finally { await unlink(readyPath); }
  } finally { await rename(savedPath, readyPath); }
  const [appended, repeatedAppend] = await Promise.all([
    write(primaryAdmin, append, 200, "append the final screen to the existing draft"),
    write(primaryAdmin, append, 200, "retry appending the final screen"),
  ]);
  assert.deepEqual(appended.cmsIds, [sharedCmsId]);
  assert.deepEqual(repeatedAppend.cmsIds, [sharedCmsId]);
  assert.ok(appended.request.targets.every(target => target.cmsId === sharedCmsId));
  assert.equal(appended.request.targets[0].cmsPlaybackEnd, "2090-01-03", "appending preserves the existing extended screen date");
  assert.equal(appended.request.targets.find(target => target.screen.id === lateScreen).cmsPlaybackEnd, batch.playbackEnd,
    "newly appended rows inherit the original campaign date");
  assert.equal(appended.request.targets.find(target => target.screen.id === lateScreen).cmsPlaybackEndOverridden, false);
  const { record: expanded } = await bodyAt(request(sharedCmsPath, { session: primaryAdmin }), 200, "open the expanded shared draft");
  assert.deepEqual(expanded.payload.screens.map(screen => screen.screenId), animationTables.screens);
  assert.deepEqual([...expanded.linkedScreenIds].sort(), [...animationTables.screens].sort());
  assert.deepEqual(expanded.payload.screens[0], recorded.payload.screens[0], "adding a screen preserves previously recorded results");
  assert.equal(expanded.payload.resizedBy, "CMS Support Engineer", "automatic screen expansion preserves the saved preparer");
  assert.equal(expanded.payload.internalNotes, recorded.payload.internalNotes, "adding a screen preserves staff notes");
  assert.deepEqual(expanded.reports.map(item => item.id), [reportId]);

  const updateSharedScreens = (draft, screens) => request(cms, { session: primaryAdmin, body: {
    action: "update", id: draft.id, version: draft.version, payload: { ...draft.payload, screens },
  } });
  const blockedRemoval = await bodyAt(updateSharedScreens(expanded, expanded.payload.screens.slice(0, -1)), 409, "protect linked screen rows");
  assert.equal(blockedRemoval.error, "Keep the screens linked to the client request in this update.");
  const manualScreen = { screenId: landscape, network: "Not checked", scheduling: "Pending", playback: "Not verified", checkedAt: "", remarks: "" };
  const { record: withManualScreen } = await bodyAt(updateSharedScreens(expanded, [...expanded.payload.screens, manualScreen]), 200,
    "staff can add a screen to an existing CMS update");
  assert.equal(withManualScreen.payload.screens.length, 48);
  assert.deepEqual(withManualScreen.linkedScreenIds, expanded.linkedScreenIds);
  const { record: afterRemoval } = await bodyAt(updateSharedScreens(withManualScreen,
    withManualScreen.payload.screens.filter(screen => screen.screenId !== landscape)), 200, "staff can remove a manually added screen");
  assert.deepEqual(afterRemoval.payload.screens, expanded.payload.screens);

  const { updates } = await bodyAt(request(`${cms}?search=${encodeURIComponent(batch.campaignName)}`, { session: primaryAdmin }), 200,
    "find the shared draft in the CMS Support list");
  assert.deepEqual(updates.map(update => [update.id, update.screens]), [[sharedCmsId, 47]]);
  const savedReport = await request(reportPath, { session: primaryAdmin });
  assert.equal(savedReport.status, 200);
  assert.deepEqual(Buffer.from(await savedReport.arrayBuffer()), reportBytes, "the finalized report remains the original snapshot");
  const { request: batchProgress } = await bodyAt(request(`${route}?id=${batch.id}`, { session: uploader }), 200, "read each screen's progress");
  assert.deepEqual(batchProgress.targets.map(target => [target.screen.id, target.progress]), animationTables.screens.map(screenId =>
    [screenId, screenId === verifiedScreen ? "verified" : "pending"]));
  console.log("PASS CMS draft creation and expansion recover after missing or truncated source videos are restored");
  console.log("PASS one upload creates one draft for 47 screens with independent results, retry safety and an unchanged finalized report");

  const allAtOnce = {
    ...batch, id: randomUUID(), campaignName: "All screens in one submission", folderId: benefitFolder.id,
    targets: animationTables.screens.map(screenId => ({ screenId, assetId: landscapeVideo })),
  };
  const { request: allSaved } = await write(uploader, { ...allAtOnce, action: "save" }, 200, "save the selected folder with all 47 screens");
  assert.equal(allSaved.folderId, benefitFolder.id);
  const { request: allReopened } = await bodyAt(request(`${route}?id=${allAtOnce.id}`, { session: uploader }), 200, "reopen the draft's request-wide folder");
  assert.equal(allReopened.folderId, benefitFolder.id);
  await write(uploader, { ...allAtOnce, version: allSaved.version, folderId: otherFolder.id, action: "submit", incompleteAcknowledgement: "0".repeat(64) }, 409,
    "an out-of-folder assignment cannot be submitted as incomplete");
  const { request: allSubmitted } = await submitReviewed(uploader, { ...allAtOnce, version: allSaved.version }, 200, "submit the same folder video for all 47 screens at once");
  const allConverted = await write(primaryAdmin, { id: allAtOnce.id, version: allSubmitted.version, action: "cms" }, 200,
    "create one draft for the complete selection");
  assert.equal(allConverted.cmsIds.length, 1);
  assert.notEqual(allConverted.cmsIds[0], sharedCmsId);
  assert.ok(allConverted.request.targets.every(target => target.assetId === landscapeVideo && target.cmsId === allConverted.cmsIds[0]));
  const { record: allDraft } = await bodyAt(request(cms + "?id=" + allConverted.cmsIds[0], { session: primaryAdmin }), 200, "load all 47 original screen assignments");
  assert.equal(allDraft.payload.contentAssetId, landscapeVideo);
  assert.deepEqual(allDraft.payload.screens.map(row => row.screenId), animationTables.screens);
  console.log("PASS all 47 screens can share one folder video and one CMS draft in a single submission");

  const oldPreparation = {
    ...batch, id: randomUUID(), campaignName: "Legacy preparation fixture",
    targets: [{ screenId: verifiedScreen, assetId: landscapeVideo }, { screenId: lateScreen, assetId: null }],
  };
  const { request: oldPreparationSubmitted } = await write(uploader, { ...oldPreparation, action: "submit",
    incompleteAcknowledgement: await incompleteAcknowledgement(oldPreparation) }, 200, "submit a request with one pending screen");
  const oldPreparationConverted = await write(primaryAdmin, { id: oldPreparation.id, version: oldPreparationSubmitted.version, action: "cms" }, 200,
    "create the original draft before simulating an older record");
  const [oldPreparationCmsId] = oldPreparationConverted.cmsIds;
  await pool.query("UPDATE cms_updates SET payload=jsonb_set(payload,'{resizedBy}',to_jsonb(''::text)) WHERE client_id=$1 AND id=$2", [primaryId, oldPreparationCmsId]);
  const { request: oldPreparationCorrection } = await write(primaryAdmin, { id: oldPreparation.id, action: "review", status: "changes_requested",
    version: oldPreparationConverted.request.version, reviewNote: "Assign the second screen." }, 200, "request the missing screen assignment");
  const { request: oldPreparationCorrected } = await submitReviewed(uploader, { ...oldPreparation, version: oldPreparationCorrection.version,
    targets: oldPreparation.targets.map(target => ({ ...target, assetId: landscapeVideo })) }, 200, "assign the second screen");
  const oldPreparationExpanded = await write(primaryAdmin, { id: oldPreparation.id, version: oldPreparationCorrected.version, action: "cms" }, 200,
    "extend a legacy CMS draft without a recorded preparer");
  assert.deepEqual(oldPreparationExpanded.cmsIds, [oldPreparationCmsId]);
  const { record: oldPreparationRecord } = await bodyAt(request(`${cms}?id=${oldPreparationCmsId}`, { session: primaryAdmin }), 200, "read the extended legacy CMS draft");
  assert.equal(oldPreparationRecord.payload.resizedBy, "Administrator", "adding screens fills the missing legacy preparer with the authenticated administrator");
  assert.equal(oldPreparationRecord.payload.screens.length, 2);
  console.log("PASS generated CMS drafts record the preparer and subsequent expansions preserve or populate it");

  // Simulate a legacy update saved when linked dates could still be changed.
  const legacyVersion = randomUUID();
  await pool.query("UPDATE cms_updates SET version=$1,payload=jsonb_set(payload,'{playbackStart}',to_jsonb($2::text)) WHERE client_id=$3 AND id=$4",
    [legacyVersion, "2026-12-10", primaryId, sharedCmsId]);
  const { request: mismatchedPeriod } = await bodyAt(request(`${route}?id=${batch.id}`, { session: uploader }), 200, "read a legacy date mismatch");
  assert.ok(mismatchedPeriod.targets.every(target => target.progress === "pending" && !target.playbackVerified && target.cmsId === sharedCmsId));
  await bodyAt(request(cms, { session: primaryAdmin, body: { action: "finalize", id: sharedCmsId, version: legacyVersion } }), 409,
    "require source dates before creating a new PDF");
  await bodyAt(request(`${cms}/pdf?id=${sharedCmsId}`, { session: primaryAdmin }), 409, "block draft PDF preview for stale dates");
  await bodyAt(request(`${cms}/pdf?id=${sharedCmsId}&filtered=1&version=${legacyVersion}`, { session: primaryAdmin }), 409,
    "block filtered draft PDF for stale dates");
  const archivedReport = await request(reportPath, { session: primaryAdmin });
  assert.equal(archivedReport.status, 200);
  assert.deepEqual(Buffer.from(await archivedReport.arrayBuffer()), reportBytes, "date repair leaves the historical revision readable");
  const { record: legacyCms } = await bodyAt(request(sharedCmsPath, { session: primaryAdmin }), 200, "open a draft with legacy dates");
  const { record: repaired } = await bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "update", id: sharedCmsId, version: legacyVersion,
    payload: { ...legacyCms.payload, playbackStart: batch.playbackStart },
  } }), 200, "repair a linked draft to its source dates");
  assert.equal(repaired.payload.playbackStart, batch.playbackStart);
  assert.equal(repaired.payload.scheduledAt, "");
  assert.ok(repaired.payload.screens.every(row => row.scheduling === "Pending" && row.playback === "Not verified" && !row.checkedAt));
  assert.deepEqual(Buffer.from(await (await request(reportPath, { session: primaryAdmin })).arrayBuffer()), reportBytes);
  for (const pdfPath of [`${cms}/pdf?id=${sharedCmsId}`, `${cms}/pdf?id=${sharedCmsId}&filtered=1&version=${repaired.version}`]) {
    const reopenedDraft = await request(pdfPath, { session: primaryAdmin });
    assert.equal(reopenedDraft.status, 200);
    assert.equal(reopenedDraft.headers.get("content-type"), "application/pdf");
    await reopenedDraft.arrayBuffer();
  }

  const { record: partlyWaived } = await bodyAt(updateSharedScreens(repaired, repaired.payload.screens.map((row, index) => ({
    ...row, scheduling: index === 0 ? "Pending" : "Not required",
    playback: index === 0 ? "Verified" : index === 1 ? "Not verified" : "Not applicable", checkedAt: index === 0 ? now : "",
  }))), 200, "record independent scheduling and playback waivers");
  const { request: partial } = await bodyAt(request(`${route}?id=${batch.id}`, { session: uploader }), 200, "keep screens with one unfinished step pending");
  assert.equal(partial.status, "in_review");
  assert.deepEqual(partial.targets.slice(0, 2).map(target => target.progress), ["pending", "pending"]);
  assert.deepEqual(partial.targets.filter(target => target.playbackVerified).map(target => target.screen.id), [verifiedScreen]);
  assert.ok(partial.targets.slice(2).every(target => target.progress === "skipped"));

  const { request: openCorrection } = await write(primaryAdmin, { id: batch.id, action: "review", version: partial.version,
    status: "changes_requested", reviewNote: "Please reconfirm the instructions." }, 200, "request a correction before the remaining results arrive");
  await write(primaryAdmin, { id: batch.id, action: "review", version: openCorrection.version, status: "in_review", reviewNote: "" },
    409, "staff cannot reopen review before the client resubmits");

  const { record: closedCms } = await bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "update", id: sharedCmsId, version: partlyWaived.version,
    payload: { ...partlyWaived.payload, scheduledAt: now, screens: partlyWaived.payload.screens.map(row => row.screenId === verifiedScreen
      ? { ...row, ...playbackResult } : { ...row, scheduling: "Not required", playback: "Not applicable" }) },
  } }), 200, "record verified and skipped screens separately");
  assert.equal(closedCms.payload.screens.length, 47);
  const { request: stillEditable } = await bodyAt(request(`${route}?id=${batch.id}`, { session: uploader }), 200, "keep corrections editable after recording the final result");
  assert.equal(stillEditable.status, "changes_requested");
  assert.equal(stillEditable.editable, true);
  const assigneesPath = `${route}?assignees=${batch.id}`;
  const eligibleAssignees = await bodyAt(request(assigneesPath, { session: primaryAdmin }), 200, "list eligible uploaders for a correction");
  const originalUploaderId = primaryAccount.users.find(user => user.email === uploaderInput.email).id;
  const nextUploaderId = eligibleAssignees.uploaders.find(user => user.email === multiEmail).id;
  assert.equal(eligibleAssignees.ownerId, originalUploaderId);
  assert.deepEqual(new Set(eligibleAssignees.uploaders.map(user => user.email)), new Set([uploaderInput.email, multiEmail]));
  await bodyAt(request(assigneesPath, { session: uploader }), 403, "uploader cannot list reassignment candidates");
  await bodyAt(request(assigneesPath, { session: secondaryAdmin }), 404, "foreign admin cannot open reassignment candidates");
  const { request: privateBeforeTransfer } = await write(uploader, {
    ...batch, action: "save", version: stillEditable.version, notes: "Private instructions for the next uploader.",
    targets: batch.targets.map(target => ({ ...target, assetId: landscapeVideo })),
  }, 200, "save a correction before handing over ownership");
  const handover = { action: "reassign", id: batch.id, version: privateBeforeTransfer.version, assigneeId: nextUploaderId };
  await write(uploader, handover, 403, "uploader cannot transfer a request");
  await write(primaryAdmin, { ...handover, assigneeId: secondaryAccount.users.find(user => user.email === secondaryEmail).id }, 409,
    "cannot transfer a request to an uploader for a different client");
  const reassignmentSnapshot = async () => ({
    request: (await pool.query("SELECT to_jsonb(t) AS row FROM content_requests t WHERE client_id=$1 AND id=$2", [primaryId, batch.id])).rows[0].row,
    audit: (await pool.query("SELECT count(*)::int AS total FROM activity_log WHERE client_id=$1 AND entity_id=$2", [primaryId, batch.id])).rows[0].total,
  });
  const beforeInvalidAssignees = await reassignmentSnapshot();
  for (const assigneeId of ["Invalid\0id", "Invalid\uD800id", "Invalid\uDC00id"]) {
    await write(primaryAdmin, { ...handover, assigneeId }, 400, "malformed assignee reference receives a validation error");
  }
  assert.deepEqual(await reassignmentSnapshot(), beforeInvalidAssignees, "malformed assignee references preserve the request and its audit history");
  const { request: transferred } = await write(primaryAdmin, handover, 200, "transfer a request awaiting correction");
  await write(primaryAdmin, handover, 409, "cannot repeat a stale transfer");
  assert.equal(transferred.status, "changes_requested");
  assert.equal(transferred.correctionDraft, undefined);
  assert.deepEqual(transferred.targets, stillEditable.targets);
  const { request: formerOwnerView } = await bodyAt(request(`${route}?id=${batch.id}`, { session: uploader }), 200, "previous owner retains read access");
  assert.equal(formerOwnerView.editable, false);
  assert.equal(formerOwnerView.correctionDraft, undefined);
  await write(uploader, { ...batch, action: "submit", version: transferred.version }, 404, "previous owner cannot edit the transferred request");
  const { request: newOwnerView } = await bodyAt(request(`${route}?id=${batch.id}`, { session: multiUploader }), 200, "new assignee can continue correcting the request");
  assert.equal(newOwnerView.editable, true);
  assert.deepEqual(newOwnerView.correctionDraft, privateBeforeTransfer.correctionDraft);
  const { rows: [ownership] } = await pool.query("SELECT created_by, assigned_to FROM content_requests WHERE client_id=$1 AND id=$2", [primaryId, batch.id]);
  assert.deepEqual(ownership, { created_by: originalUploaderId, assigned_to: nextUploaderId });
  console.log("PASS a scoped Admin can transfer correction ownership and preserve the original submitter and screen results");
  const { request: completeBatch } = await submitReviewed(multiUploader, { ...newOwnerView.correctionDraft, id: batch.id, version: transferred.version }, 200, "finish the reassigned correction on a request with skipped screens");
  assert.equal(completeBatch.notes, privateBeforeTransfer.correctionDraft.notes);
  assert.equal(completeBatch.correctionDraft, undefined);
  assert.equal(completeBatch.status, "complete");
  assert.equal(completeBatch.targets.filter(target => target.progress === "verified").length, 1);
  assert.equal(completeBatch.targets.filter(target => target.progress === "skipped").length, 46);
  console.log("PASS date repair gates new PDFs, both phases must resolve, and outstanding corrections remain editable");

  const longVideoTitle = "x".repeat(159);
  const unicodeVideo = await uploadVideo(uploader, longVideoTitle + "🪩.mp4", { width: 1920, height: 1080 });
  const mixedPendingScreen = animationTables.screens[1];
  const pendingCorrection = {
    ...content, id: randomUUID(), campaignName: "Correct pending CMS drafts",
    targets: [
      { screenId: landscape, assetId: unicodeVideo.id },
      { screenId: mixedPendingScreen, assetId: unicodeVideo.id },
      { screenId: portrait, assetId: portraitVideo },
    ],
  };
  const correctionPath = `${route}?id=${pendingCorrection.id}`;
  const { request: pendingSubmitted } = await submitReviewed(uploader, pendingCorrection, 200, "submit enabled videos with a Unicode filename");
  assert.equal(pendingSubmitted.releasableCmsScreenIds, undefined);
  const pendingConverted = await write(primaryAdmin, { action: "cms", id: pendingCorrection.id, version: pendingSubmitted.version }, 200,
    "create a grouped draft from a long filename that crosses the label boundary at an emoji");
  assert.equal(pendingConverted.cmsIds.length, 2);
  assert.deepEqual(pendingConverted.request.releasableCmsScreenIds, [landscape, mixedPendingScreen, portrait]);
  const pendingCms = pendingConverted.request.targets.find(target => target.screen.id === landscape).cmsId;
  const { record: originalPending } = await bodyAt(request(`${cms}?id=${pendingCms}`, { session: primaryAdmin }), 200, "read the long CMS title");
  assert.equal(originalPending.payload.contentName, longVideoTitle);

  const releaseRequest = {
    action: "releaseCms", id: pendingCorrection.id, version: pendingConverted.request.version,
    expectedScreenIds: [portrait, mixedPendingScreen, landscape], reviewNote: "Replace the selected clip and correct the dates.",
  };
  await write(uploader, releaseRequest, 403, "uploaders cannot withdraw pending CMS associations");
  await write(secondaryAdmin, releaseRequest, 404, "other clients cannot withdraw pending CMS associations");
  await write(primaryAdmin, { ...releaseRequest, expectedScreenIds: undefined }, 409, "require the reviewed screen selection");
  await write(primaryAdmin, { ...releaseRequest, expectedScreenIds: [portrait, mixedPendingScreen] }, 409, "confirm all eligible screens before releasing");
  const { request: released } = await write(primaryAdmin, releaseRequest, 200, "release both entirely untouched drafts");
  assert.equal(released.status, "changes_requested");
  assert.equal(released.reviewNote, releaseRequest.reviewNote);
  assert.deepEqual(released.releasableCmsScreenIds, []);
  assert.ok(released.targets.every(target => !target.cmsId));
  await write(primaryAdmin, releaseRequest, 409, "a stale release cannot operate again");
  const { record: withdrawn } = await bodyAt(request(`${cms}?id=${pendingCms}`, { session: primaryAdmin }), 200, "retain original pending snapshots in a withdrawn record");
  assert.deepEqual(withdrawn.payload, { ...originalPending.payload, withdrawn: true });
  assert.deepEqual(withdrawn.reports, []);
  const { updates: withdrawnDrafts } = await bodyAt(request(`${cms}?playbackStatus=Withdrawn`, { session: primaryAdmin }), 200, "filter withdrawn CMS drafts");
  assert.deepEqual(new Set(withdrawnDrafts.map(update => update.id)), new Set(pendingConverted.cmsIds));
  await bodyAt(request(`${cms}/pdf?id=${pendingCms}`, { session: primaryAdmin }), 409, "withdrawn drafts cannot export a client preview");
  await bodyAt(request(cms, { session: primaryAdmin, body: { action: "finalize", id: pendingCms, version: withdrawn.version } }), 409,
    "withdrawn drafts cannot finalize");
  await bodyAt(request(cms, { session: primaryAdmin, body: { action: "update", id: pendingCms, version: withdrawn.version, payload: withdrawn.payload } }), 409,
    "withdrawn drafts cannot be reactivated in CMS");

  const revisedPending = {
    ...pendingCorrection, playbackStart: "2026-12-10", playbackEnd: "2026-12-13",
    targets: pendingCorrection.targets.map(target => target.assetId === unicodeVideo.id ? { ...target, assetId: landscapeVideo } : target),
  };
  const { request: provisional } = await write(uploader, {
    ...revisedPending, action: "save", version: released.version, campaignName: "An unpublished campaign name",
    targets: revisedPending.targets.slice(0, 2),
  }, 200, "save provisional campaign details and target removal after releasing all links");
  assert.equal(provisional.correctionDraft.campaignName, "An unpublished campaign name");
  assert.equal(provisional.correctionDraft.playbackStart, revisedPending.playbackStart);
  assert.equal(provisional.correctionDraft.targets.length, 2);
  const { request: visibleProvisional } = await bodyAt(request(correctionPath, { session: primaryAdmin }), 200, "keep provisional campaign, dates and removals private");
  assert.equal(visibleProvisional.campaignName, pendingCorrection.campaignName);
  assert.equal(visibleProvisional.playbackStart, pendingCorrection.playbackStart);
  assert.deepEqual(visibleProvisional.targets, released.targets);
  const { request: acceptedCorrection } = await submitReviewed(uploader, { ...revisedPending, version: provisional.version }, 200,
    "replace the mistaken clip and dates after all associations are released");
  const { assets: afterPendingCorrection } = await bodyAt(request(media, { session: primaryAdmin }), 200, "check retired media references");
  assert.equal(afterPendingCorrection.find(asset => asset.id === unicodeVideo.id)?.inUse, false);
  const rebuilt = await write(primaryAdmin, { action: "cms", id: pendingCorrection.id, version: acceptedCorrection.version }, 200,
    "generate replacement drafts without reusing withdrawn records");
  assert.ok(rebuilt.cmsIds.every(cmsId => !pendingConverted.cmsIds.includes(cmsId)));
  const mixedCms = rebuilt.request.targets.find(target => target.screen.id === landscape).cmsId;
  const finalizedPendingCms = rebuilt.request.targets.find(target => target.screen.id === portrait).cmsId;
  const { record: beforePartial } = await bodyAt(request(`${cms}?id=${mixedCms}`, { session: primaryAdmin }), 200, "open the grouped replacement");
  const { record: withSchedule } = await bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "update", id: mixedCms, version: beforePartial.version,
    payload: {
      ...beforePartial.payload, scheduledAt: now,
      screens: beforePartial.payload.screens.map(screen => screen.screenId === landscape ? { ...screen, ...playbackResult } : screen),
    },
  } }), 200, "record a result for one of the two grouped screens");
  const { record: finalizedPendingRecord } = await bodyAt(request(`${cms}?id=${finalizedPendingCms}`, { session: primaryAdmin }), 200, "read another untouched draft");
  const { reportId: protectedReportId } = await bodyAt(request(cms, {
    session: primaryAdmin, body: { action: "finalize", id: finalizedPendingCms, version: finalizedPendingRecord.version },
  }), 200, "retain a finalized PDF even when that draft's screens are pending");
  const protectedReportPath = `${cms}/pdf?reportId=${protectedReportId}`;
  const protectedReport = await request(protectedReportPath, { session: primaryAdmin });
  assert.equal(protectedReport.status, 200);
  const protectedReportBytes = Buffer.from(await protectedReport.arrayBuffer());
  const { request: alreadyCorrecting } = await write(primaryAdmin, { id: pendingCorrection.id, action: "review", status: "changes_requested",
    version: rebuilt.request.version, reviewNote: "Check the pending screen." }, 200, "request a correction while some screen links remain");
  const { request: privateBeforeRelease } = await write(uploader, { ...revisedPending, action: "save", version: alreadyCorrecting.version,
    notes: "Keep this draft during partial release." }, 200, "save a private correction before a pending screen is released");
  const { request: canReleaseOne } = await bodyAt(request(correctionPath, { session: primaryAdmin }), 200, "see only the pending unreported target as eligible");
  assert.deepEqual(canReleaseOne.releasableCmsScreenIds, [mixedPendingScreen]);
  const releaseOne = { ...releaseRequest, version: canReleaseOne.version, expectedScreenIds: canReleaseOne.releasableCmsScreenIds };
  const { record: swappedResults } = await bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "update", id: mixedCms, version: withSchedule.version,
    payload: {
      ...withSchedule.payload,
      screens: beforePartial.payload.screens.map(screen => screen.screenId === mixedPendingScreen ? { ...screen, ...playbackResult } : screen),
    },
  } }), 200, "record the result on the other screen while leaving one pending");
  const { request: afterResultSwap } = await bodyAt(request(correctionPath, { session: primaryAdmin }), 200, "read the changed release selection");
  assert.equal(afterResultSwap.version, canReleaseOne.version);
  assert.deepEqual(afterResultSwap.releasableCmsScreenIds, [landscape]);
  await write(primaryAdmin, releaseOne, 409, "reject a stale release when a different screen is now pending");
  const { record: afterStaleRelease } = await bodyAt(request(`${cms}?id=${mixedCms}`, { session: primaryAdmin }), 200, "check that stale release left both screens linked");
  assert.equal(afterStaleRelease.version, swappedResults.version);
  assert.deepEqual(afterStaleRelease.payload, swappedResults.payload);
  const { request: afterStaleRequest } = await bodyAt(request(correctionPath, { session: primaryAdmin }), 200, "check that stale release left the request unchanged");
  assert.deepEqual(afterStaleRequest, afterResultSwap);
  await bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "update", id: mixedCms, version: swappedResults.version, payload: withSchedule.payload,
  } }), 200, "restore the original screen result");
  const { request: partiallyReleased } = await write(primaryAdmin, releaseOne, 200, "release only the unchecked pending target of a partially scheduled group");
  assert.deepEqual(partiallyReleased.targets.map(target => target.cmsId), [mixedCms, null, finalizedPendingCms]);
  const { request: ownerAfterRelease } = await bodyAt(request(correctionPath, { session: uploader }), 200, "keep the owner's private draft through a partial release");
  assert.deepEqual(ownerAfterRelease.correctionDraft, privateBeforeRelease.correctionDraft);
  assert.equal(ownerAfterRelease.targets.find(target => target.screen.id === mixedPendingScreen).cmsId, null);
  const { record: retainedGroup } = await bodyAt(request(`${cms}?id=${mixedCms}`, { session: primaryAdmin }), 200, "retain scheduled and verified row details");
  assert.deepEqual(retainedGroup.payload.screens, withSchedule.payload.screens.filter(screen => screen.screenId === landscape));
  assert.equal(retainedGroup.payload.scheduledAt, now);
  assert.equal(retainedGroup.payload.withdrawn, undefined);
  assert.deepEqual(Buffer.from(await (await request(protectedReportPath, { session: primaryAdmin })).arrayBuffer()), protectedReportBytes);
  await submitReviewed(uploader, { ...revisedPending, version: partiallyReleased.version, playbackStart: "2026-12-11" }, 409,
    "preserve the playback dates for screens that are still linked");
  const { request: partiallyCorrected } = await submitReviewed(uploader, {
    ...revisedPending, version: partiallyReleased.version,
    targets: revisedPending.targets.map(target => target.screenId === mixedPendingScreen ? { ...target, assetId: unicodeVideo.id } : target),
  }, 200, "replace the clip for a released pending screen");
  assert.equal(partiallyCorrected.targets.find(target => target.screen.id === landscape).progress, "verified");
  assert.equal(partiallyCorrected.targets.find(target => target.screen.id === mixedPendingScreen).assetId, unicodeVideo.id);
  console.log("PASS pending CMS corrections protect results and PDFs, preserve withdrawn drafts, and support long Unicode filenames");

  const racingVideo = await uploadVideo(uploader, "cleanup-race.mp4", { width: 1920, height: 1080 });
  const racingDraft = { ...content, id: randomUUID(), action: "submit", targets: [{ screenId: landscape, assetId: racingVideo.id }] };
  const { fingerprint: racingFingerprint } = await reviewAssignments(uploader, racingDraft);
  const [assignment, cleanup] = await Promise.all([
    request(route, { session: uploader, body: { ...racingDraft, assignmentFingerprint: racingFingerprint } }),
    request(racingVideo.video, { session: primaryAdmin, method: "DELETE" }),
  ]);
  assert.deepEqual([assignment.status, cleanup.status], assignment.ok ? [200, 409] : [409, 204]);
  assert.equal((await request(racingVideo.video, { session: primaryAdmin, method: "HEAD" })).status, assignment.ok ? 200 : 404);
  console.log("PASS administrator cleanup and concurrent screen assignment cannot leave a broken video link");

  const removable = await uploadVideo(uploader, "removal-with-storage-disconnected.mp4", { width: 1920, height: 1080 });
  const disconnectedUpload = uploadReservation("resume-after-reconnect.mp4", bytes);
  const { asset: pendingReconnect } = await bodyAt(request(media, { session: uploader, body: disconnectedUpload }), 200, "reserve a video before disconnect");
  const reconnectUploadPath = media + "/" + pendingReconnect.id;
  const writeReconnectUpload = () => request(reconnectUploadPath, { session: uploader, body: bytes, method: "PATCH", extraHeaders: { "Upload-Offset": "0" } });
  const disconnected = path.join(storageFixture, "disconnected-active");
  const removablePath = path.join("clients", `client-${primaryId}`, `${removable.id}.mp4`);
  await rename(mediaDirectory, disconnected);
  await mkdir(path.join(mediaDirectory, path.dirname(removablePath)), { recursive: true });
  try {
    await bodyAt(request(media, { session: uploader, body: uploadReservation("bare-mount.mp4", bytes) }), 503, "reject a new reservation on the bare mount");
    await bodyAt(writeReconnectUpload(), 503, "an existing reservation cannot write to bare replacement storage");
    const { rows: [checkpoint] } = await pool.query("SELECT received_bytes::int AS bytes FROM content_media WHERE id=$1", [pendingReconnect.id]);
    assert.equal(checkpoint.bytes, 0);
    await assert.rejects(access(path.join(mediaDirectory, path.dirname(removablePath), pendingReconnect.id + ".mp4")), { code: "ENOENT" });
    await bodyAt(request(removable.video, { session: primaryAdmin, method: "DELETE" }), 503, "empty replacement storage cannot confirm removal");
    const { rows: [reservation] } = await pool.query("SELECT status,storage_released FROM content_media WHERE id=$1", [removable.id]);
    assert.deepEqual(reservation, { status: "rejected", storage_released: false });
    assert.deepEqual(await readFile(path.join(disconnected, removablePath)), removable.bytes);
  } finally {
    await rmdir(path.join(mediaDirectory, path.dirname(removablePath)));
    await rmdir(path.join(mediaDirectory, "clients"));
    await rmdir(mediaDirectory);
    await rename(disconnected, mediaDirectory);
  }
  const { asset: afterReconnect } = await bodyAt(writeReconnectUpload(), 200, "retry the original upload after reconnect");
  assert.equal(afterReconnect.status, "ready");
  assert.equal((await request(reconnectUploadPath, { session: primaryAdmin, method: "DELETE" })).status, 204);
  assert.equal((await request(removable.video, { session: primaryAdmin, method: "DELETE" })).status, 204);
  assert.equal((await pool.query("SELECT 1 FROM content_media WHERE id=$1", [removable.id])).rowCount, 0);
  await assert.rejects(access(path.join(mediaDirectory, removablePath)), { code: "ENOENT" });
  await assert.rejects(access(path.join(mediaDirectory, removablePath + ".removed")), { code: "ENOENT" });
  await assert.rejects(access(path.join(mediaDirectory, removablePath + ".removal")), { code: "ENOENT" });
  console.log("PASS removal retains the upload and quota with empty replacement storage and succeeds after reconnect");

  const historicalVideo = await uploadVideo(uploader, "historical-original.mp4", { width: 1920, height: 1080 });
  const archive = (session, extraHeaders = {}) => request(historicalVideo.video, { session, method: "POST", extraHeaders });
  await bodyAt(archive(uploader), 403, "an uploader cannot archive media");
  await bodyAt(archive(primaryAdmin, { Origin: "https://different.example.test" }), 403, "archive changes require the application origin");
  await bodyAt(archive(secondaryAdmin), 404, "another client's Admin cannot archive these bytes");
  await bodyAt(archive(primaryAdmin), 409, "unreferenced files use ordinary cleanup");

  const historicalRequest = {
    ...content, id: randomUUID(), campaignName: "Historical video fixture", playbackStart: "2020-01-02", playbackEnd: "2020-01-03",
    targets: [{ screenId: landscape, assetId: historicalVideo.id }],
  };
  const { request: historicalSubmitted } = await submitReviewed(uploader, historicalRequest, 200, "submit an expired request");
  const historicalLinked = await write(primaryAdmin, { id: historicalRequest.id, version: historicalSubmitted.version, action: "cms" }, 200,
    "create a historical CMS draft with the original");
  const [historicalCmsId] = historicalLinked.cmsIds;
  assert.ok(historicalCmsId);
  const rollbackWriter = await pool.connect();
  try {
    await rollbackWriter.query("BEGIN; SET LOCAL ROLE pixcom_sephora_runtime");
    const { rows: [beforeRollback] } = await rollbackWriter.query("SELECT version,payload FROM cms_updates WHERE id=$1", [historicalCmsId]);
    const rejectOldWrite = async (sql, params, error) => {
      await rollbackWriter.query("SAVEPOINT old_cms_write");
      await assert.rejects(rollbackWriter.query(sql, params), { code: "23514", message: error });
      await rollbackWriter.query("ROLLBACK TO SAVEPOINT old_cms_write");
      await rollbackWriter.query("RELEASE SAVEPOINT old_cms_write");
    };
    const { contentAssetId, requestNotes, ...oldPayload } = beforeRollback.payload;
    assert.equal(contentAssetId, historicalVideo.id);
    assert.equal(typeof requestNotes, "string");
    await rejectOldWrite("UPDATE cms_updates SET payload=$1 WHERE id=$2", [oldPayload, historicalCmsId],
      "CMS updates must retain their request attachment and notes.");
    await rejectOldWrite("UPDATE cms_updates SET payload=$1 WHERE id=$2", [{ ...beforeRollback.payload, playbackEnd: "2020-01-04" }, historicalCmsId],
      "Keep the playback dates from linked client requests.");
    await rejectOldWrite("INSERT INTO cms_reports (id,update_id,revision,source_version,pdf,created_by) VALUES ($1,$2,1,$3,$4,$5)",
      [randomUUID(), historicalCmsId, beforeRollback.version, Buffer.from("%PDF-1.7"), "old-build@example.test"],
      "Finalize reports for client requests in the current application.");
    const { rows: [protectedRecord] } = await rollbackWriter.query("SELECT version,payload FROM cms_updates WHERE id=$1", [historicalCmsId]);
    assert.deepEqual(protectedRecord, beforeRollback);
  } finally {
    try { await rollbackWriter.query("ROLLBACK"); }
    finally { rollbackWriter.release(); }
  }
  const readHistoricalCms = async () => (await bodyAt(request(`${cms}?id=${historicalCmsId}`, { session: primaryAdmin }), 200,
    "read the historical draft's effective screen date")).record;
  let historicalScreenDates = await readHistoricalCms();
  const postHistoricalOverride = async (playbackEndOverride, status = 200) => bodyAt(request(cms, { session: primaryAdmin, body: {
    action: "update", id: historicalCmsId, version: historicalScreenDates.version,
    payload: { ...historicalScreenDates.payload, screens: historicalScreenDates.payload.screens.map(screen => ({ ...screen, playbackEndOverride })) },
  } }), status, "set the effective date on an expired linked campaign screen");
  for (const end of ["2090-01-03", ""]) {
    ({ record: historicalScreenDates } = await postHistoricalOverride(end));
    const { request: activeScreenRequest } = await bodyAt(request(`${route}?id=${historicalRequest.id}`, { session: primaryAdmin }), 200,
      "read the historical request with a current CMS screen date");
    assert.equal(activeScreenRequest.playbackEnd, historicalRequest.playbackEnd);
    assert.equal(activeScreenRequest.targets[0].cmsPlaybackEnd, end);
    assert.equal(activeScreenRequest.targets[0].cmsPlaybackEndOverridden, true);
    assert.equal(activeScreenRequest.targets[0].progress, "pending");
    assert.deepEqual(activeScreenRequest.releasableCmsScreenIds, [], "an explicitly changed screen date is not an untouched draft row");
    await write(primaryAdmin, { id: historicalRequest.id, version: activeScreenRequest.version, action: "releaseCms",
      expectedScreenIds: [landscape], reviewNote: "Try to release a changed screen" }, 409, "release cannot discard an explicit screen date");
    const { assets: protectedVideos } = await bodyAt(request(media, { session: primaryAdmin }), 200, "check video archive eligibility for adjusted dates");
    assert.equal(protectedVideos.find(asset => asset.id === historicalVideo.id)?.canArchive, false);
    await bodyAt(archive(primaryAdmin), 409, "an extended or open-ended screen blocks archiving even after the original requested date");
  }
  // Old application versions cannot remove a screen-specific date, create a
  // report that omits it, or move its still-active video to the archive.
  const screenDateRollbackWriter = await pool.connect();
  try {
    await screenDateRollbackWriter.query("BEGIN; SET LOCAL ROLE pixcom_sephora_runtime");
    const rejectOldScreenDateWrite = async (sql, params, error) => {
      await screenDateRollbackWriter.query("SAVEPOINT old_screen_date_write");
      await assert.rejects(screenDateRollbackWriter.query(sql, params), { code: "23514", message: error });
      await screenDateRollbackWriter.query("ROLLBACK TO SAVEPOINT old_screen_date_write");
      await screenDateRollbackWriter.query("RELEASE SAVEPOINT old_screen_date_write");
    };
    await rejectOldScreenDateWrite("UPDATE cms_updates SET payload=$1 WHERE id=$2", [{ ...historicalScreenDates.payload,
      screens: historicalScreenDates.payload.screens.map(screen => ({ ...screen, playbackEndOverride: undefined })) }, historicalCmsId],
      "Edit individual screen playback dates in the current application.");
    await screenDateRollbackWriter.query("SELECT set_config('pixcom.cms_request_report','validated',true)");
    await rejectOldScreenDateWrite("INSERT INTO cms_reports (id,update_id,revision,source_version,pdf,created_by) VALUES ($1,$2,1,$3,$4,$5)",
      [randomUUID(), historicalCmsId, historicalScreenDates.version, Buffer.from("%PDF-1.7"), "old-build@example.test"],
      "Finalize reports with individual screen playback dates in the current application.");
    await rejectOldScreenDateWrite("UPDATE content_media SET archive_state='copied' WHERE id=$1", [historicalVideo.id],
      "Videos used by current CMS screen playback cannot be archived.");
  } finally {
    try { await screenDateRollbackWriter.query("ROLLBACK"); }
    finally { screenDateRollbackWriter.release(); }
  }
  // Model a copy checkpoint committed by an earlier build. A retry must still
  // refuse to release the active original while a screen has an open end.
  await pool.query("UPDATE content_media SET archive_state='copied' WHERE id=$1", [historicalVideo.id]);
  try {
    await bodyAt(archive(primaryAdmin), 409, "an interrupted archive cannot remove video for open-ended screen playback");
    assert.deepEqual((await pool.query("SELECT archive_state,storage_released FROM content_media WHERE id=$1", [historicalVideo.id])).rows[0],
      { archive_state: "copied", storage_released: false });
    const legacyArchiveWriter = await pool.connect();
    try {
      await legacyArchiveWriter.query("BEGIN; SET LOCAL ROLE pixcom_sephora_runtime");
      await assert.rejects(legacyArchiveWriter.query("UPDATE content_media SET archive_state='archived' WHERE id=$1", [historicalVideo.id]),
        { code: "23514", message: "Videos used by current CMS screen playback cannot be archived." });
    } finally {
      try { await legacyArchiveWriter.query("ROLLBACK"); }
      finally { legacyArchiveWriter.release(); }
    }
  } finally { await pool.query("UPDATE content_media SET archive_state=NULL WHERE id=$1", [historicalVideo.id]); }
  ({ record: historicalScreenDates } = await postHistoricalOverride(undefined));
  assert.equal(historicalScreenDates.payload.screens[0].playbackEndOverride, undefined);
  await pool.query("UPDATE content_media SET archive_state='copied' WHERE id=$1", [historicalVideo.id]);
  try {
    await postHistoricalOverride("2090-01-03", 409);
    await postHistoricalOverride("", 409);
    assert.equal((await readHistoricalCms()).version, historicalScreenDates.version, "a copied asset cannot be reactivated by changing a screen's date");
  } finally { await pool.query("UPDATE content_media SET archive_state=NULL WHERE id=$1", [historicalVideo.id]); }
  const { assets: unblockedVideos } = await bodyAt(request(media, { session: primaryAdmin }), 200, "restore archive eligibility after reverting to the original past date");
  assert.equal(unblockedVideos.find(asset => asset.id === historicalVideo.id)?.canArchive, true);
  const historicalWithoutCms = { ...historicalRequest, id: randomUUID(), campaignName: "Historical request without a CMS draft" };
  const { request: historicalUnlinked } = await submitReviewed(uploader, historicalWithoutCms, 200, "submit another expired request without creating a CMS draft");
  const { request: futureDraft } = await write(uploader, { ...historicalRequest, id: randomUUID(), action: "save",
    campaignName: "Unsubmitted archive blocker", playbackStart: "", playbackEnd: "" }, 200, "reuse the original in an unsent draft");
  await bodyAt(archive(primaryAdmin), 409, "a pending request blocks archiving even when another reference is historical");
  await write(uploader, { ...historicalRequest, id: futureDraft.id, version: futureDraft.version, action: "save",
    campaignName: futureDraft.campaignName, targets: [] }, 200, "remove the archive blocker");

  const activeVideo = await uploadVideo(uploader, "active-original.mp4", { width: 1920, height: 1080 });
  const activeRequest = {
    ...content, id: randomUUID(), campaignName: "Active video fixture", playbackStart: "2020-01-02", playbackEnd: "2090-01-03",
    targets: [{ screenId: landscape, assetId: activeVideo.id }],
  };
  const { request: activeSubmitted } = await submitReviewed(uploader, activeRequest, 200, "submit an active request");
  await write(primaryAdmin, { id: activeRequest.id, version: activeSubmitted.version, action: "cms" }, 200, "create an active CMS draft");
  await bodyAt(request(activeVideo.video, { session: primaryAdmin, method: "POST" }), 409, "an active reference blocks archiving");

  // Fill the active quota exactly before verifying the archive makes room for
  // the same number of bytes without removing the old original.
  const { rows: [{ usedBytes }] } = await pool.query(`SELECT COALESCE(SUM(size), 0)::int AS "usedBytes"
    FROM content_media WHERE client_id=$1 AND NOT storage_released`, [primaryId]);
  const quotaHolds = [];
  for (let freeBytes = maxWorkspaceVideoBytes - usedBytes; freeBytes > 0;) {
    const holdBytes = Math.min(maxVideoBytes, freeBytes);
    const { asset } = await bodyAt(request(media, { session: uploader,
      body: uploadReservation(`archive-quota-${quotaHolds.length}.mp4`, Buffer.alloc(holdBytes)) }), 200, "fill active upload quota");
    quotaHolds.push(asset.id);
    freeBytes -= holdBytes;
  }
  const replacementReservation = uploadReservation("space-after-archive.mp4", historicalVideo.bytes);
  await bodyAt(request(media, { session: uploader, body: replacementReservation }), 413, "full hot quota rejects another file");
  const originalRelativePath = path.join("clients", `client-${primaryId}`, `${historicalVideo.id}.mp4`);
  const archivePath = path.join(archiveDirectory, originalRelativePath);
  const activePath = path.join(mediaDirectory, originalRelativePath);
  await mkdir(path.dirname(archivePath), { recursive: true });
  const wrongArchive = Buffer.from(historicalVideo.bytes);
  wrongArchive[wrongArchive.length - 1] ^= 1;
  await writeFile(activePath, wrongArchive);
  try {
    await bodyAt(archive(primaryAdmin), 409, "reject same-size damage to a verified active original against the accepted upload checksum");
    await assert.rejects(access(archivePath), { code: "ENOENT" });
    assert.deepEqual(await readFile(activePath), wrongArchive);
    const { rows: [unchanged] } = await pool.query("SELECT archive_state,archive_sha256,upload_key FROM content_media WHERE id=$1", [historicalVideo.id]);
    assert.deepEqual(unchanged, { archive_state: null, archive_sha256: null,
      upload_key: uploadReservation("historical-original.mp4", historicalVideo.bytes).uploadKey });
  } finally {
    await writeFile(activePath, historicalVideo.bytes);
  }

  await pool.query("UPDATE content_media SET upload_key=$1 WHERE client_id=$2 AND id=$3",
    [randomUUID(), primaryId, historicalVideo.id]);
  await writeFile(archivePath, wrongArchive);
  await pool.query("UPDATE content_media SET archive_state='copied' WHERE id=$1", [historicalVideo.id]);
  await bodyAt(archive(primaryAdmin), 409, "legacy retries cross-check the active original before releasing it");
  assert.deepEqual(await readFile(activePath), historicalVideo.bytes);
  const expectedArchiveHash = createHash("sha256").update(historicalVideo.bytes).digest("hex");
  await pool.query("UPDATE content_media SET archive_sha256=$2 WHERE id=$1", [historicalVideo.id, expectedArchiveHash]);
  await bodyAt(archive(primaryAdmin), 409, "same-size corrupt archive is rejected against the recorded digest");
  assert.deepEqual(await readFile(activePath), historicalVideo.bytes);
  assert.deepEqual(Buffer.from(await (await request(historicalVideo.video, { session: primaryAdmin })).arrayBuffer()), historicalVideo.bytes);
  await writeFile(archivePath, historicalVideo.bytes);
  await rename(mediaDirectory, disconnected);
  await mkdir(path.join(mediaDirectory, path.dirname(originalRelativePath)), { recursive: true });
  try {
    await bodyAt(archive(primaryAdmin), 503, "a verified copy cannot release active quota while its volume is disconnected");
    const { rows: [retained] } = await pool.query("SELECT archive_state,storage_released FROM content_media WHERE id=$1", [historicalVideo.id]);
    assert.deepEqual(retained, { archive_state: "copied", storage_released: false });
    assert.deepEqual(await readFile(path.join(disconnected, originalRelativePath)), historicalVideo.bytes);
    assert.deepEqual(Buffer.from(await (await request(historicalVideo.video, { session: primaryAdmin })).arrayBuffer()), historicalVideo.bytes);
  } finally {
    await rmdir(path.join(mediaDirectory, path.dirname(originalRelativePath)));
    await rmdir(path.join(mediaDirectory, "clients"));
    await rmdir(mediaDirectory);
    await rename(disconnected, mediaDirectory);
  }
  await writeFile(activePath, historicalVideo.bytes.subarray(0, 8));
  try {
    assert.equal((await request("/api/health")).status, 200);
    assert.equal((await request(historicalVideo.video, { session: primaryAdmin, method: "HEAD" })).status, 200);
    const copiedRange = await request(historicalVideo.video, { session: primaryAdmin, extraHeaders: { Range: "bytes=4-12" } });
    assert.equal(copiedRange.status, 206);
    assert.deepEqual(Buffer.from(await copiedRange.arrayBuffer()), historicalVideo.bytes.subarray(4, 13));
    const copiedDownload = await request(historicalVideo.video + "?download=1", { session: uploader });
    assert.equal(copiedDownload.status, 200);
    assert.deepEqual(Buffer.from(await copiedDownload.arrayBuffer()), historicalVideo.bytes);
  } finally {
    await writeFile(activePath, historicalVideo.bytes);
  }
  await pool.query("UPDATE content_media SET archive_state=NULL,archive_sha256=NULL WHERE id=$1", [historicalVideo.id]);
  await unlink(archivePath);

  await writeFile(`${archiveGate}.pause`, "");
  const copying = archive(primaryAdmin);
  try {
    await waitForVideoGate(archiveGate);
    await bodyAt(archive(primaryAdmin), 409, "a second archive request cannot start the same copy");
    const refreshedDraft = await bodyAt(request(`${route}?id=${futureDraft.id}`, { session: uploader }), 200, "open a saved draft during archive copy");
    await write(uploader, { ...historicalRequest, id: futureDraft.id, version: refreshedDraft.request.version, action: "save" }, 200,
      "allow a new reference while the archive is still preparing");
  } finally {
    await writeFile(`${archiveGate}.resume`, "");
  }
  await bodyAt(copying, 409, "recheck eligibility and retain a video reused during the copy");
  await assert.rejects(access(archivePath), { code: "ENOENT" });
  assert.deepEqual(await readFile(activePath), historicalVideo.bytes);
  const blockingDraft = await bodyAt(request(`${route}?id=${futureDraft.id}`, { session: uploader }), 200, "open the draft that just reused the video");
  await write(uploader, { ...historicalRequest, id: futureDraft.id, version: blockingDraft.request.version, action: "save", targets: [] }, 200,
    "remove the new archive blocker");
  await unlink(`${archiveGate}.pause`);
  const publishGate = `${archiveGate}.publish`;
  await writeFile(`${publishGate}.pause`, "");
  const publishing = archive(primaryAdmin);
  try {
    await waitForVideoGate(publishGate);
    const { rows: [claimed] } = await pool.query("SELECT archive_state,archive_sha256 FROM content_media WHERE id=$1", [historicalVideo.id]);
    assert.deepEqual(claimed, { archive_state: "copied", archive_sha256: expectedArchiveHash }, "record verified bytes before publishing them");
    await assert.rejects(access(archivePath), { code: "ENOENT" });
    assert.deepEqual(await readFile(activePath), historicalVideo.bytes);
    const { request: reusableDraft } = await bodyAt(request(`${route}?id=${futureDraft.id}`, { session: uploader }), 200, "open a draft during archive publication");
    await write(uploader, { ...historicalRequest, id: futureDraft.id, version: reusableDraft.version, action: "save" }, 409,
      "prevent new references once the archive checkpoint is committed");
    await writeFile(`${publishGate}.fail`, "");
  } finally {
    await writeFile(`${publishGate}.resume`, "");
  }
  await bodyAt(publishing, 503, "simulate interruption after the digest was committed and before the archive was published");
  await assert.rejects(access(archivePath), { code: "ENOENT" });
  assert.deepEqual(await readFile(activePath), historicalVideo.bytes);
  await unlink(`${publishGate}.pause`);
  const cleanupGate = archiveGate + ".archive-cleanup";
  const detachedArchive = path.join(storageFixture, "detached-archive");
  let archiveVolumeDetached = false;
  await writeFile(cleanupGate + ".pause", "");
  const cleaning = archive(primaryAdmin);
  try {
    await waitForVideoGate(cleanupGate);
    assert.deepEqual(await readFile(archivePath), historicalVideo.bytes);
    await rename(archiveDirectory, detachedArchive);
    archiveVolumeDetached = true;
    await writeFile(cleanupGate + ".resume", "");
    await bodyAt(cleaning, 503, "a disconnected archive before cleanup keeps the active original");
    const { rows: [cleanupCheckpoint] } = await pool.query("SELECT archive_state, storage_released FROM content_media WHERE id=$1", [historicalVideo.id]);
    assert.deepEqual(cleanupCheckpoint, { archive_state: "copied", storage_released: false });
    assert.deepEqual(await readFile(activePath), historicalVideo.bytes);
    assert.deepEqual(Buffer.from(await (await request(historicalVideo.video, { session: primaryAdmin })).arrayBuffer()), historicalVideo.bytes);
  } finally {
    await writeFile(cleanupGate + ".resume", "");
    await unlink(cleanupGate + ".pause");
    if (archiveVolumeDetached) await rename(detachedArchive, archiveDirectory);
  }
  console.log("PASS disconnecting the published archive before cleanup preserves the active original and quota");
  const { asset: archived } = await bodyAt(archive(primaryAdmin), 200, "move the expired legacy video to the private archive");
  assert.equal(archived.id, historicalVideo.id);
  assert.equal(archived.archiveState, "archived");
  const { asset: archivedAgain } = await bodyAt(archive(primaryAdmin), 200, "retry archiving the same historical original");
  assert.equal(archivedAgain.id, archived.id);
  assert.equal(archivedAgain.archiveState, "archived");
  assert.equal(Object.hasOwn(archivedAgain, "uploadKey"), false);
  await assert.rejects(access(path.join(mediaDirectory, originalRelativePath)), { code: "ENOENT" });
  assert.deepEqual(await readFile(archivePath), historicalVideo.bytes);
  const archiveClients = path.join(archiveDirectory, "clients");
  const detachedClients = path.join(archiveDirectory, "clients-readiness-fixture");
  await rename(archiveClients, detachedClients);
  try {
    await writeFile(archiveClients, "invalid clients directory fixture", { flag: "wx" });
    assert.equal((await request("/api/health")).status, 503, "a blocked archive clients path fails readiness");
    await bodyAt(request(historicalVideo.video, { session: primaryAdmin }), 503, "a blocked archive clients path prevents archived downloads");
  } finally {
    await rm(archiveClients, { force: true });
    await rename(detachedClients, archiveClients);
  }
  assert.equal((await request("/api/health")).status, 200, "restoring the archive clients directory restores readiness");
  assert.deepEqual(Buffer.from(await (await request(historicalVideo.video, { session: primaryAdmin })).arrayBuffer()), historicalVideo.bytes);
  console.log("PASS archive readiness detects an unusable clients path and recovers with archived downloads");
  const archiveWorkspace = path.dirname(archivePath);
  const detachedWorkspace = path.join(archiveDirectory, "workspace-readiness-fixture");
  await rename(archiveWorkspace, detachedWorkspace);
  try {
    assert.equal((await request("/api/health")).status, 503, "a missing workspace archive path with recorded archives fails readiness");
    await writeFile(archiveWorkspace, "invalid workspace directory fixture", { flag: "wx" });
    assert.equal((await request("/api/health")).status, 503, "a blocked workspace archive path fails readiness");
    await bodyAt(request(historicalVideo.video, { session: primaryAdmin }), 503, "a blocked workspace archive path prevents archived downloads");
  } finally {
    await rm(archiveWorkspace, { force: true });
    await rename(detachedWorkspace, archiveWorkspace);
  }
  assert.equal((await request("/api/health")).status, 200, "restoring the workspace archive path restores readiness");
  const restoredArchive = await request(historicalVideo.video, { session: primaryAdmin });
  assert.equal(restoredArchive.status, 200, "restoring the workspace archive path restores downloads");
  assert.deepEqual(Buffer.from(await restoredArchive.arrayBuffer()), historicalVideo.bytes);
  console.log("PASS archive readiness detects missing and unusable workspace paths and recovers with archived downloads");
  assert.equal((await pool.query("SELECT archive_sha256 FROM content_media WHERE id=$1", [archived.id])).rows[0].archive_sha256, expectedArchiveHash);
  await unlink(archivePath);
  try {
    await bodyAt(archive(primaryAdmin), 409, "an archive retry reports a missing original");
    await writeFile(archivePath, historicalVideo.bytes.subarray(0, -1));
    await bodyAt(archive(primaryAdmin), 409, "an archive retry reports a truncated original");
    const changedArchive = Buffer.from(historicalVideo.bytes);
    changedArchive[changedArchive.length - 1] ^= 1;
    await writeFile(archivePath, changedArchive);
    await bodyAt(archive(primaryAdmin), 409, "an archive retry verifies the checksum even when the file size matches");
  } finally {
    await writeFile(archivePath, historicalVideo.bytes);
  }
  await bodyAt(archive(primaryAdmin), 200, "a restored archive original can be confirmed");
  await pool.query("UPDATE content_media SET archive_sha256=NULL WHERE id=$1", [archived.id]);
  try {
    const unverifiable = await bodyAt(archive(primaryAdmin), 409, "an older archive without a recorded checksum cannot be verified");
    assert.match(unverifiable.error, /no recorded checksum/i);
    const legacyDownload = await request(historicalVideo.video, { session: primaryAdmin });
    assert.equal(legacyDownload.status, 200);
    assert.deepEqual(Buffer.from(await legacyDownload.arrayBuffer()), historicalVideo.bytes);
  } finally {
    await pool.query("UPDATE content_media SET archive_sha256=$1 WHERE id=$2", [expectedArchiveHash, archived.id]);
  }
  await unlink(archiveMarker);
  assert.equal((await request("/api/health")).status, 503, "a bare archive mountpoint fails readiness");
  await bodyAt(request(historicalVideo.video, { session: primaryAdmin }), 503, "archived downloads report an unavailable volume");
  await bodyAt(archive(primaryAdmin), 503, "archive retries report an unavailable volume");
  await assert.rejects(access(archiveMarker), { code: "ENOENT" });
  await writeFile(archiveMarker, "");
  const { assets: archivedLibrary } = await bodyAt(request(media, { session: primaryAdmin }), 200, "show historical assets in Media library");
  assert.equal(archivedLibrary.find(asset => asset.id === archived.id)?.archiveState, "archived");
  const { asset: freedSpace } = await bodyAt(request(media, { session: uploader, body: replacementReservation }), 200, "allocate the space freed by archiving");
  for (const hold of [...quotaHolds, freedSpace.id]) {
    assert.equal((await request(`${media}/${hold}`, { session: primaryAdmin, method: "DELETE" })).status, 204);
  }
  await bodyAt(request(historicalVideo.video, { session: primaryAdmin, method: "DELETE" }), 409, "normal cleanup keeps the historical original");

  const { record: historicalCms } = await bodyAt(request(`${cms}?id=${historicalCmsId}`, { session: primaryAdmin }), 200, "open the historical CMS draft");
  assert.equal(historicalCms.payload.contentAssetId, archived.id);
  historicalScreenDates = historicalCms;
  await postHistoricalOverride("2090-01-03", 409);
  await postHistoricalOverride("", 409);
  assert.deepEqual((await readHistoricalCms()).payload, historicalCms.payload, "archived asset date changes cannot reactivate playback");
  ({ record: historicalScreenDates } = await postHistoricalOverride(undefined));
  assert.deepEqual(historicalScreenDates.payload, historicalCms.payload, "unchanged historical dates remain editable");
  const historicalDownload = await request(historicalVideo.video + "?download=1", { session: uploader });
  assert.equal(historicalDownload.status, 200);
  assert.match(historicalDownload.headers.get("content-disposition"), /^attachment/);
  assert.deepEqual(Buffer.from(await historicalDownload.arrayBuffer()), historicalVideo.bytes);
  const archivedRange = await request(historicalVideo.video, { session: primaryAdmin, extraHeaders: { Range: "bytes=4-12" } });
  assert.equal(archivedRange.status, 206);
  assert.equal(archivedRange.headers.get("content-range"), `bytes 4-12/${historicalVideo.bytes.length}`);
  assert.deepEqual(Buffer.from(await archivedRange.arrayBuffer()), historicalVideo.bytes.subarray(4, 13));
  await bodyAt(request(historicalVideo.video, { session: secondaryAdmin }), 404, "archived downloads stay scoped");

  await write(uploader, { ...historicalRequest, id: randomUUID(), playbackEnd: "2090-01-03", action: "submit" }, 409,
    "reject an archived original for a new assignment");
  const { request: expiredCorrection } = await write(primaryAdmin, { id: historicalWithoutCms.id, version: historicalUnlinked.version,
    action: "review", status: "changes_requested", reviewNote: "Check the dates." }, 200, "request a correction without a linked CMS draft");
  await write(uploader, { ...historicalWithoutCms, version: expiredCorrection.version, playbackEnd: "2090-01-03", action: "submit" },
    409, "reject reactivating an unlinked historical request with an archived video");
  const { request: archiveCorrection } = await write(primaryAdmin, { id: historicalRequest.id, version: historicalLinked.request.version,
    action: "review", status: "changes_requested", reviewNote: "Clarify the historical note." }, 200, "request a historical correction");
  const { request: correctedArchive } = await submitReviewed(uploader, { ...historicalRequest, version: archiveCorrection.version,
    notes: "Historical clarification." }, 200, "allow retaining the archived link on the original request");
  assert.equal(correctedArchive.targets[0].assetId, historicalVideo.id);
  assert.equal(correctedArchive.targets[0].cmsId, historicalCmsId);
  console.log("PASS historical MP4s move to private archive, free active quota, and retain scoped byte-for-byte links");

  const strandedVideo = await uploadVideo(uploader, "draft-only-video.mp4", { width: 1920, height: 1080 });
  const privateDraft = {
    ...content, id: randomUUID(), campaignName: "Unsubmitted draft", action: "save",
    targets: [{ screenId: landscape, assetId: strandedVideo.id }],
  };
  const { request: savedPrivateDraft } = await write(uploader, privateDraft, 200, "save a private draft with a video");
  const privatePath = `${route}?id=${privateDraft.id}`;
  const privateCandidates = `${route}?assignees=${privateDraft.id}`;
  await bodyAt(request(privatePath, { session: primaryAdmin }), 404, "enabled uploader draft stays private from staff");
  await bodyAt(request(privateCandidates, { session: primaryAdmin }), 404, "enabled uploader draft cannot be reassigned");
  await pool.query("UPDATE auth_user SET disabled=true WHERE id=$1", [originalUploaderId]);
  const { requests: nowRecoverable } = await bodyAt(request(route, { session: primaryAdmin }), 200, "find abandoned drafts in the workspace request list");
  assert.equal(nowRecoverable.find(item => item.id === privateDraft.id)?.orphanedDraft, true);
  await bodyAt(request(privatePath, { session: secondaryAdmin }), 404, "other workspace cannot open the abandoned draft");
  await bodyAt(request(privatePath, { session: multiUploader }), 404, "another uploader cannot read the abandoned draft");
  const { ownerId: draftOwner } = await bodyAt(request(privateCandidates, { session: primaryAdmin }), 200, "list handover candidates for the abandoned draft");
  assert.equal(draftOwner, originalUploaderId);
  const draftTransfer = { action: "reassign", id: privateDraft.id, version: savedPrivateDraft.version, assigneeId: nextUploaderId };
  await pool.query("UPDATE auth_user SET disabled=false WHERE id=$1", [originalUploaderId]);
  await write(primaryAdmin, draftTransfer, 404, "recheck privacy if the uploader regained access");
  await pool.query("UPDATE auth_user SET disabled=true WHERE id=$1", [originalUploaderId]);
  const recoveredDraft = await write(primaryAdmin, draftTransfer, 200, "recover the abandoned draft for a new owner");
  assert.equal(recoveredDraft.draftTransferred, true);
  await bodyAt(request(privatePath, { session: primaryAdmin }), 404, "reassigned draft becomes private again");
  const { request: ownedDraft } = await bodyAt(request(privatePath, { session: multiUploader }), 200, "new uploader can open their draft");
  assert.equal(ownedDraft.editable, true);
  assert.equal(ownedDraft.targets[0].assetId, strandedVideo.id);
  await write(multiUploader, { ...privateDraft, version: ownedDraft.version, targets: [] }, 200, "clear the unused draft video assignment");
  assert.equal((await request(strandedVideo.video, { session: primaryAdmin, method: "DELETE" })).status, 204);
  console.log("PASS staff can protect active draft privacy and recover video space from an unavailable uploader's draft");

  const fillerPayload = { campaignName: "Newer requests", playbackStart: "2026-12-09", playbackEnd: "2026-12-20", mode: "replace", notes: "Queue fixture", targets: [] };
  await pool.query(`INSERT INTO content_requests(client_id,id,version,created_by,status,payload,submitted_at,updated_at)
    SELECT $1,gen_random_uuid()::text,gen_random_uuid()::text,$2,'submitted',$3::jsonb,now(),now() FROM generate_series(1,51)`,
    [primaryId, nextUploaderId, JSON.stringify(fillerPayload)]);
  const filteredQueue = (session, params, label) => bodyAt(request(`${route}?${new URLSearchParams(params)}`, { session }), 200, label);
  const newestPage = await filteredQueue(primaryAdmin, { page: "1" }, "read the first unfiltered page");
  assert.equal(newestPage.hasMore, true);
  assert.ok(!newestPage.requests.some(item => item.id === batch.id));
  const completeMatches = await filteredQueue(primaryAdmin, { search: "ANIMATION table rollout", status: "complete" },
    "search beyond the newest requests and derive full playback status");
  assert.deepEqual(completeMatches.requests.map(item => item.id), [batch.id]);
  assert.equal(completeMatches.hasMore, false);
  const selectionGate = archiveGate + ".request-list";
  const { rows: [beforeConcurrentEdit] } = await pool.query("SELECT payload FROM cms_updates WHERE id=$1 AND client_id=$2", [sharedCmsId, primaryId]);
  await writeFile(selectionGate + ".pause", "");
  const filteredDuringEdit = filteredQueue(primaryAdmin, { search: "Animation table rollout", status: "complete" }, "load a filtered page during a CMS edit");
  try {
    await waitForVideoGate(selectionGate);
    await pool.query("UPDATE cms_updates SET payload=jsonb_set(payload,'{playbackEnd}',to_jsonb('2026-12-21'::text)) WHERE id=$1 AND client_id=$2",
      [sharedCmsId, primaryId]);
    await writeFile(selectionGate + ".resume", "");
    const result = await filteredDuringEdit;
    assert.deepEqual(result.requests.map(item => [item.id, item.status]), [[batch.id, "complete"]]);
    const afterConcurrentEdit = await filteredQueue(primaryAdmin, { search: "Animation table rollout", status: "complete" }, "see the edit on the next page request");
    assert.deepEqual(afterConcurrentEdit.requests, []);
  } finally {
    await unlink(selectionGate + ".pause");
    await writeFile(selectionGate + ".resume", "");
    await filteredDuringEdit.catch(() => {});
    await pool.query("UPDATE cms_updates SET payload=$3::jsonb WHERE id=$1 AND client_id=$2",
      [sharedCmsId, primaryId, JSON.stringify(beforeConcurrentEdit.payload)]);
  }
  console.log("PASS the request status filter and screen progress share a snapshot during a concurrent CMS edit");
  const wrongStatusMatches = await filteredQueue(primaryAdmin, { search: "ANIMATION table rollout", status: "scheduled" }, "combine the search and status filters");
  assert.deepEqual(wrongStatusMatches.requests, []);
  const filteredSecondPage = await filteredQueue(primaryAdmin, { search: "Newer requests", status: "submitted", page: "2" },
    "paginate only matching requests");
  assert.equal(filteredSecondPage.requests.length, 1);
  assert.equal(filteredSecondPage.hasMore, false);
  const hiddenDraftMatches = await filteredQueue(primaryAdmin, { search: "Unsubmitted draft", status: "draft" }, "keep reassigned drafts private in search");
  const ownerDraftMatches = await filteredQueue(multiUploader, { search: "Unsubmitted draft", status: "draft" }, "find the owner's older private draft");
  assert.deepEqual(hiddenDraftMatches.requests, []);
  assert.deepEqual(ownerDraftMatches.requests.map(item => item.id), [privateDraft.id]);
  const foreignMatches = await filteredQueue(secondaryAdmin, { search: "Animation table rollout", status: "complete" }, "keep request search scoped to the client");
  assert.deepEqual(foreignMatches.requests, []);
  await bodyAt(request(`${route}?status=unknown`, { session: primaryAdmin }), 400, "reject invalid queue statuses");
  console.log("PASS request search and derived status filter before pagination with private drafts and other clients excluded");

  const cmsSearch = "CMS second page fixture";
  const paginationPayload = {
    ...beforeConcurrentEdit.payload, contentName: cmsSearch, campaignName: "",
    screens: beforeConcurrentEdit.payload.screens.slice(0, 1),
  };
  const { rows: paginationRows } = await pool.query(`INSERT INTO cms_updates(client_id,id,version,payload,updated_by)
    SELECT $1,gen_random_uuid()::text,gen_random_uuid()::text,$2::jsonb,'pagination@example.test'
    FROM generate_series(1,26) RETURNING id`, [primaryId, JSON.stringify(paginationPayload)]);
  const cmsListGate = archiveGate + ".cms-list";
  const secondCmsPage = cms + "?" + new URLSearchParams({ search: cmsSearch, page: "2" });
  await writeFile(cmsListGate + ".pause", "");
  const pageDuringEdit = bodyAt(request(secondCmsPage, { session: primaryAdmin }), 200, "read the CMS page during a concurrent edit");
  try {
    await waitForVideoGate(cmsListGate);
    await pool.query("UPDATE cms_updates SET payload=jsonb_set(payload,'{contentName}',to_jsonb('Renamed fixture'::text)) WHERE id=$1",
      [paginationRows[0].id]);
    await writeFile(cmsListGate + ".resume", "");
    const beforeEdit = await pageDuringEdit;
    assert.equal(beforeEdit.total, 26);
    assert.equal(beforeEdit.updates.length, 1);
  } finally {
    await writeFile(cmsListGate + ".resume", "");
    await unlink(cmsListGate + ".pause");
    await pageDuringEdit.catch(() => {});
  }
  const afterCmsEdit = await bodyAt(request(secondCmsPage, { session: primaryAdmin }), 200, "read the CMS page after the edit");
  assert.equal(afterCmsEdit.total, 25);
  assert.deepEqual(afterCmsEdit.updates, []);
  console.log("PASS the CMS list count and rows share a snapshot during a concurrent edit");

  await pool.query("UPDATE entities SET name='Secondary LCD 1280×720', screen_type='LCD' WHERE (client_id,id)=($1,$2)",
    [secondaryId, secondaryScreen]);
  const secondaryRequestPath = `${route}?id=${secondaryRequestId}`;
  const { request: beforeLcdResolution } = await bodyAt(request(secondaryRequestPath, { session: secondaryUploader }), 200,
    "read an LCD assignment using the screen name");
  assert.deepEqual([beforeLcdResolution.targets[0].screen.width, beforeLcdResolution.targets[0].screen.height], [1280, 720]);
  assert.equal(beforeLcdResolution.targets[0].match, "mismatch");
  assert.equal(beforeLcdResolution.targets[0].screen.resolutionWarning, undefined);

  const lcdHardware = { screenId: secondaryScreen, section: "lcd", version: null, fields: { resolution: "1920x1080" } };
  const { record: savedLcdHardware } = await bodyAt(request("/api/screen-hardware", { session: secondaryAdmin, method: "PUT", body: lcdHardware }),
    200, "set the LCD playback resolution in hardware inventory");
  const { request: matchingLcd } = await bodyAt(request(secondaryRequestPath, { session: secondaryAdmin }), 200,
    "review the assignment using the saved LCD resolution");
  assert.deepEqual([matchingLcd.targets[0].screen.width, matchingLcd.targets[0].screen.height], [1920, 1080]);
  assert.equal(matchingLcd.targets[0].match, "ready");
  assert.match(matchingLcd.targets[0].screen.resolutionWarning, /1280 × 720.*saved playback resolution of 1920 × 1080/);
  const lcdCms = await write(secondaryAdmin, { id: secondaryRequestId, version: matchingLcd.version, action: "cms" }, 200,
    "create a CMS draft for a video matching the saved LCD resolution");
  assert.equal(lcdCms.cmsIds.length, 1);

  await bodyAt(request("/api/screen-hardware", { session: secondaryAdmin, method: "PUT",
    body: { ...lcdHardware, version: savedLcdHardware.version, fields: { resolution: "" } } }), 200,
    "clear the LCD playback resolution");
  const { request: clearedLcd } = await bodyAt(request(secondaryRequestPath, { session: secondaryUploader }), 200,
    "read the LCD assignment after clearing the saved value");
  assert.deepEqual([clearedLcd.targets[0].screen.width, clearedLcd.targets[0].screen.height], [1280, 720]);
  assert.equal(clearedLcd.targets[0].match, "mismatch");
  assert.equal(clearedLcd.targets[0].screen.resolutionWarning, undefined);
  console.log("PASS LCD inventory resolution drives matching and CMS drafts, warns on disagreement, and falls back to the name when cleared");

  const wallName = "Video Wall fixture 4098 × 1536";
  const { entities: wallEntities } = await bodyAt(request("/api/state", { session: secondaryAdmin, body: {
    action: "create", type: "screen", screenType: "Video Wall", name: wallName,
    parentId: otherInventory.screens[0].locationId,
  } }), 200, "create a Video Wall with a size in its name");
  const wallScreen = wallEntities.find(entity => entity.name === wallName);
  assert.ok(wallScreen);
  async function readWallInventory() {
    const { screens } = await bodyAt(request(route, { session: secondaryUploader }), 200, "read Video Wall playback size in request inventory");
    const screen = screens.find(item => item.id === wallScreen.id);
    assert.ok(screen);
    return screen;
  }
  const updateWallHardware = (fields, version = null) => bodyAt(request("/api/screen-hardware", { session: secondaryAdmin,
    method: "PUT", body: { screenId: wallScreen.id, section: "video_wall", fields, version } }), 200, "update Video Wall hardware");
  const { record: perDisplay } = await updateWallHardware({ resolution: "1366x768", layout: "3 columns × 2 rows", display_qty: "6" });
  assert.equal((await readWallInventory()).hasSavedPlaybackResolution, undefined, "a name or per-display size cannot qualify for auto-matching");
  const { id: wallVideo } = await uploadVideo(secondaryUploader, "wall-playback.mp4", { width: 1366, height: 768 }, false, secondaryFolder.id);
  const wallDraft = { ...content, id: randomUUID(), campaignName: "Video Wall playback fixture", folderId: secondaryFolder.id,
    targets: [{ screenId: wallScreen.id, assetId: wallVideo }] };
  const { request: namedWall } = await write(secondaryUploader, { ...wallDraft, action: "save" }, 200, "save a Video Wall draft using the name fallback");
  const [namedTarget] = namedWall.targets;
  assert.deepEqual([namedTarget.screen.width, namedTarget.screen.height], [4098, 1536]);
  assert.equal(namedTarget.match, "mismatch", "a per-display size alone does not set the expected upload size");
  assert.equal(namedTarget.screen.resolutionWarning, undefined);

  const { record: savedWall } = await updateWallHardware({ ...perDisplay.fields, playback_resolution: "1366*768" }, perDisplay.version);
  assert.equal((await readWallInventory()).hasSavedPlaybackResolution, true);
  const { request: publishedWall } = await submitReviewed(secondaryUploader, { ...wallDraft, version: namedWall.version }, 200,
    "submit a video matching the saved wall playback resolution");
  const [wallTarget] = publishedWall.targets;
  assert.deepEqual([wallTarget.screen.width, wallTarget.screen.height], [1366, 768]);
  assert.equal(wallTarget.match, "ready");
  assert.match(wallTarget.screen.resolutionWarning, /4098 × 1536.*saved playback resolution of 1366 × 768/);
  const wallCms = await write(secondaryAdmin, { id: publishedWall.id, version: publishedWall.version, action: "cms" }, 200,
    "create a CMS draft from the saved wall playback match");
  assert.equal(wallCms.cmsIds.length, 1);
  assert.equal(wallCms.request.targets[0].cmsId, wallCms.cmsIds[0]);

  const { record: clearedWall } = await updateWallHardware({ ...savedWall.fields, playback_resolution: "" }, savedWall.version);
  assert.equal((await readWallInventory()).hasSavedPlaybackResolution, undefined);
  assert.equal(clearedWall.fields.resolution, "1366 × 768");
  assert.equal(clearedWall.fields.playback_resolution, undefined);
  const { request: wallAfterClear } = await bodyAt(request(`${route}?id=${wallDraft.id}`, { session: secondaryUploader }), 200,
    "read the Video Wall assignment after clearing playback resolution");
  const [clearedWallTarget] = wallAfterClear.targets;
  assert.deepEqual([clearedWallTarget.screen.width, clearedWallTarget.screen.height], [4098, 1536]);
  assert.equal(clearedWallTarget.match, "mismatch");
  assert.equal(clearedWallTarget.screen.resolutionWarning, undefined);
  console.log("PASS Video Wall playback matches the uploaded MP4, creates a CMS draft, and uses the name again when cleared");

  const ledName = "LED playback fixture 2300 × 800";
  const { entities: ledEntities } = await bodyAt(request("/api/state", { session: secondaryAdmin, body: {
    action: "create", type: "screen", screenType: "LED", name: ledName,
    parentId: otherInventory.screens[0].locationId,
  } }), 200, "create an LED with a size in its name");
  const ledScreen = ledEntities.find(entity => entity.name === ledName);
  assert.ok(ledScreen);
  const updateLedHardware = (fields, version = null) => bodyAt(request("/api/screen-hardware", { session: secondaryAdmin,
    method: "PUT", body: { screenId: ledScreen.id, section: "ledDisplay", fields, version } }), 200, "update LED display hardware");
  const { record: savedLed } = await updateLedHardware({ resolution: "2300x800", playback_resolution: "1366x768" });
  const { request: submittedLed } = await submitReviewed(secondaryUploader, {
    ...content, id: randomUUID(), campaignName: "LED playback fixture", folderId: secondaryFolder.id,
    targets: [{ screenId: ledScreen.id, assetId: wallVideo }],
  }, 200, "submit a video matching the saved LED playback resolution");
  const [ledTarget] = submittedLed.targets;
  assert.deepEqual([ledTarget.screen.width, ledTarget.screen.height], [1366, 768]);
  assert.equal(ledTarget.match, "ready");
  assert.equal(ledTarget.screen.resolutionWarning, undefined, "the physical LED size may legitimately differ from playback");
  const ledCms = await write(secondaryAdmin, { id: submittedLed.id, version: submittedLed.version, action: "cms" }, 200,
    "create a CMS draft from the saved LED playback match");
  assert.equal(ledCms.cmsIds.length, 1);
  assert.equal(ledCms.request.targets[0].cmsId, ledCms.cmsIds[0]);

  const { record: clearedLed } = await updateLedHardware({ ...savedLed.fields, playback_resolution: "" }, savedLed.version);
  assert.equal(clearedLed.fields.resolution, "2300 × 800");
  const { request: ledAfterClear } = await bodyAt(request(`${route}?id=${submittedLed.id}`, { session: secondaryUploader }), 200,
    "read the LED assignment after clearing playback resolution");
  const [clearedLedTarget] = ledAfterClear.targets;
  assert.deepEqual([clearedLedTarget.screen.width, clearedLedTarget.screen.height], [2300, 800]);
  assert.equal(clearedLedTarget.match, "mismatch");
  console.log("PASS LED playback matches the uploaded MP4 and clearing it restores the existing LED screen size rules");

  const originalLocation = otherInventory.screens[0].locationId;
  const movedLocation = await createEntity(secondaryAdmin, "store", "New destination fixture", otherInventory.screens[0].regionId);
  const movingName = "Move candidate 1920 × 1080";
  const movingId = await createEntity(secondaryAdmin, "screen", movingName, originalLocation);
  const movingDraft = { ...content, id: randomUUID(), campaignName: "Location review fixture", folderId: secondaryFolder.id,
    targets: [{ screenId: movingId, assetId: otherVideo }] };
  const { request: savedMove } = await write(secondaryUploader, { ...movingDraft, action: "save" }, 200, "save a matching assignment before its screen moves");
  const movingSubmission = { ...movingDraft, version: savedMove.version, action: "submit" };
  const originalReview = await reviewAssignments(secondaryUploader, movingSubmission);
  assert.equal(originalReview.warningCount, 0);
  const noReview = await write(secondaryUploader, movingSubmission, 409, "older ready submissions must reload to review assignment locations");
  assert.equal(noReview.code, contentAssignmentsChanged);
  assert.match(noReview.error, /reload this page/i);
  const { entities: movingInventory } = await bodyAt(request("/api/state", { session: secondaryAdmin }), 200, "read the screen inventory before moving it");
  const movingScreen = movingInventory.find(entity => entity.id === movingId);
  await bodyAt(request("/api/state", { session: secondaryAdmin, body: {
    action: "update", type: "screen", id: movingId, name: movingName, parentId: movedLocation, expectedVersion: movingScreen.editVersion,
  } }), 200, "move the screen through the admin inventory path");
  const staleMove = await write(secondaryUploader, { ...movingSubmission, assignmentFingerprint: originalReview.fingerprint }, 409,
    "reject a ready submission reviewed at the old location");
  assert.equal(staleMove.code, contentAssignmentsChanged);
  assert.match(staleMove.error, /updated locations/i);
  const { request: moveAfterConflict } = await bodyAt(request(`${route}?id=${movingDraft.id}`, { session: secondaryUploader }), 200,
    "the rejected submission leaves the saved draft untouched");
  assert.equal(moveAfterConflict.status, "draft");
  assert.equal(moveAfterConflict.version, savedMove.version);
  assert.equal(moveAfterConflict.targets[0].screen.locationId, originalLocation);
  const updatedReview = await reviewAssignments(secondaryUploader, movingSubmission);
  assert.equal(updatedReview.warningCount, 0);
  assert.notEqual(updatedReview.fingerprint, originalReview.fingerprint);
  const { request: movedRequest } = await write(secondaryUploader, { ...movingSubmission, assignmentFingerprint: updatedReview.fingerprint }, 200,
    "submit the ready assignment after reviewing the updated destination");
  assert.equal(movedRequest.assignmentFingerprint, updatedReview.fingerprint);
  assert.equal(movedRequest.targets[0].screen.locationId, movedLocation);
  const movedCms = await write(secondaryAdmin, { id: movedRequest.id, version: movedRequest.version, action: "cms" }, 200,
    "create a CMS draft for the reviewed destination");
  assert.equal(movedCms.cmsIds.length, 1);
  const { record: movedUpdate } = await bodyAt(request(`${cms}?id=${movedCms.cmsIds[0]}`, { session: secondaryAdmin }), 200,
    "read the CMS draft for the moved screen");
  assert.equal(movedUpdate.payload.screens[0].location, "New destination fixture");
  console.log("PASS ready requests require review of updated screen locations before submitting and creating CMS drafts");

  const { folder: automaticFolder } = await bodyAt(request(folders, { session: secondaryUploader,
    body: { name: "Automatic matching fixture" } }), 200, "create an isolated folder for automatic matching");
  const { entities: automaticInventory } = await bodyAt(request("/api/state", { session: secondaryAdmin,
    body: { action: "create", type: "screen", screenType: "LCD", name: "Automatic fixture 1488 x 744", parentId: originalLocation },
  }), 200, "create a screen whose name includes its playback size");
  const automaticScreen = automaticInventory.find(entity => entity.name === "Automatic fixture 1488 x 744");
  assert.ok(automaticScreen);
  const automaticHardware = { screenId: automaticScreen.id, section: "lcd", version: null, fields: { resolution: "1488x744" } };
  const updateAutomaticHardware = body => bodyAt(request("/api/screen-hardware", { session: secondaryAdmin, method: "PUT", body }),
    200, "update saved playback resolution during automatic matching");
  const { record: confirmedHardware } = await updateAutomaticHardware(automaticHardware);

  const automaticDraft = { ...content, id: randomUUID(), campaignName: "Automatic matching fixture", folderId: automaticFolder.id,
    targets: [{ screenId: automaticScreen.id, assetId: null, autoMatch: true }, { screenId: secondaryScreen, assetId: null, autoMatch: false }] };
  const { request: waitingForMatch } = await write(secondaryUploader, { ...automaticDraft, action: "save" }, 200, "save while waiting for automatic matches");
  const { request: reopenedAutomatic } = await bodyAt(request(`${route}?id=${automaticDraft.id}`, { session: secondaryUploader }),
    200, "reopen the request with pending and deliberately blank assignments");
  assert.deepEqual(reopenedAutomatic.targets.map(target => [target.assetId, target.autoMatch]), [[null, true], [null, false]]);

  const videoSize = { width: 1488, height: 744 };
  const selectedAutomaticVideo = await uploadVideo(secondaryUploader, "automatic-first.mp4", videoSize, false, automaticFolder.id);
  const automaticSubmission = { ...automaticDraft, version: waitingForMatch.version,
    targets: [{ screenId: automaticScreen.id, assetId: selectedAutomaticVideo.id, autoMatch: true }] };
  const { request: uniqueSubmission } = await submitReviewed(secondaryUploader, { ...automaticSubmission, id: randomUUID(), version: undefined },
    200, "submit a unique automatic match");
  assert.equal(uniqueSubmission.targets[0].assetId, selectedAutomaticVideo.id);
  assert.equal(uniqueSubmission.targets[0].autoMatch, undefined, "a submitted assignment is fixed for subsequent review");
  const automaticReview = await reviewAssignments(secondaryUploader, automaticSubmission);
  const checkedAutomaticSubmission = { ...automaticSubmission, action: "submit", assignmentFingerprint: automaticReview.fingerprint };
  const { record: clearedAutomatic } = await updateAutomaticHardware({ ...automaticHardware, version: confirmedHardware.version, fields: { resolution: "" } });
  const lostPlaybackSize = await write(secondaryUploader, checkedAutomaticSubmission, 409, "reject an automatic match when only the name still supplies the size");
  assert.equal(lostPlaybackSize.code, contentAssignmentsChanged);
  assert.match(lostPlaybackSize.error, /Automatic matches changed/);
  await updateAutomaticHardware({ ...automaticHardware, version: clearedAutomatic?.version ?? null });

  const secondAutomaticVideo = await uploadVideo(secondaryUploader, "automatic-second.mp4", videoSize, false, automaticFolder.id);
  assert.notEqual(secondAutomaticVideo.id, selectedAutomaticVideo.id);
  const newlyAmbiguous = await write(secondaryUploader, checkedAutomaticSubmission, 409, "reject a formerly unique match after a second video becomes ready");
  assert.equal(newlyAmbiguous.code, contentAssignmentsChanged);
  assert.match(newlyAmbiguous.error, /Automatic matches changed/);
  const manualSubmission = { ...automaticSubmission, targets: [{ screenId: automaticScreen.id, assetId: selectedAutomaticVideo.id }] };
  const { request: confirmedAutomatic } = await submitReviewed(secondaryUploader, manualSubmission, 200, "accept an explicit choice from the ambiguous folder");
  assert.equal(confirmedAutomatic.targets[0].assetId, selectedAutomaticVideo.id);
  console.log("PASS pending matches survive saving and submissions recheck saved resolutions and folder uniqueness");

  const { folder: correctionMatchFolder } = await bodyAt(request(folders, { session: secondaryUploader,
    body: { name: "Automatic correction fixture" } }), 200, "create the correction matching folder");
  const readyForCorrection = await uploadVideo(secondaryUploader, "correction-first.mp4", videoSize, false, correctionMatchFolder.id);
  const pendingSize = { width: 1280, height: 720 };
  await updateLedHardware({ ...clearedLed.fields, playback_resolution: "1280x720" }, clearedLed.version);
  const incompleteAutomatic = { ...content, id: randomUUID(), campaignName: "Automatic correction fixture", folderId: correctionMatchFolder.id,
    targets: [
      { screenId: automaticScreen.id, assetId: readyForCorrection.id, autoMatch: true },
      { screenId: ledScreen.id, assetId: null, autoMatch: true },
      { screenId: secondaryScreen, assetId: null, autoMatch: false },
    ] };
  const incompleteReview = await reviewAssignments(secondaryUploader, incompleteAutomatic);
  assert.equal(incompleteReview.warningCount, 2);
  const { request: incompleteSubmitted } = await write(secondaryUploader, { ...incompleteAutomatic, action: "submit",
    assignmentFingerprint: incompleteReview.fingerprint, incompleteAcknowledgement: incompleteReview.fingerprint,
  }, 200, "submit an automatic choice with pending and deliberately blank screens");
  assert.deepEqual(incompleteSubmitted.targets.map(target => target.autoMatch), [undefined, true, false]);
  const convertedReady = await write(secondaryAdmin, { id: incompleteSubmitted.id, version: incompleteSubmitted.version, action: "cms" },
    200, "create a linked CMS draft for the ready screen only");
  assert.equal(convertedReady.cmsIds.length, 1);
  await write(secondaryAdmin, { id: incompleteSubmitted.id, version: convertedReady.request.version, action: "review",
    status: "changes_requested", reviewNote: "Upload the remaining matching video.",
  }, 200, "request a correction after linking the ready screen");
  const { request: correctionReopened } = await bodyAt(request(`${route}?id=${incompleteSubmitted.id}`, { session: secondaryUploader }),
    200, "reopen a partially linked request for correction");
  assert.deepEqual(correctionReopened.targets.map(target => target.autoMatch), [undefined, true, false]);
  const replacementForCorrection = await uploadVideo(secondaryUploader, "correction-pending.mp4", pendingSize, false, correctionMatchFolder.id);
  const correctedAutomatic = { ...incompleteAutomatic, version: correctionReopened.version, targets: correctionReopened.targets.map(({ screen, assetId, autoMatch }) => ({
    screenId: screen.id, assetId: autoMatch ? replacementForCorrection.id : assetId, autoMatch,
  })) };
  const correctedReview = await reviewAssignments(secondaryUploader, correctedAutomatic);
  assert.equal(correctedReview.warningCount, 1);
  const { request: revisedAutomatic } = await write(secondaryUploader, { ...correctedAutomatic, action: "submit",
    assignmentFingerprint: correctedReview.fingerprint, incompleteAcknowledgement: correctedReview.fingerprint,
  }, 200, "resubmit the new automatic match while retaining the linked and deliberately blank screens");
  assert.deepEqual(revisedAutomatic.targets.map(target => [target.assetId, target.cmsId, target.autoMatch]), [
    [readyForCorrection.id, convertedReady.cmsIds[0], undefined], [replacementForCorrection.id, null, undefined], [null, null, false],
  ]);
  console.log("PASS incomplete submissions retain automatic matching and manual clears through a CMS-linked correction");

  {
    const historicalStart = new Date(Date.now() + 4 * 3600000).toISOString().slice(0, 10);
    const historicalEnd = new Date(Date.now() + 28 * 3600000).toISOString().slice(0, 10);
    const legacyCampaignRequest = { ...content, id: randomUUID(), campaignName: "Completed historical CMS fixture",
      playbackStart: historicalStart, playbackEnd: historicalEnd, folderId: secondaryFolder.id,
      targets: [{ screenId: movingId, assetId: otherVideo }] };
    const { request: historicalSubmitted } = await submitReviewed(secondaryUploader, legacyCampaignRequest, 200,
      "submit a request for the historical CMS regression");
    const { cmsIds: [historicalCms] } = await write(secondaryAdmin, { id: historicalSubmitted.id, version: historicalSubmitted.version, action: "cms" }, 200,
      "create the completed historical CMS fixture");
    const readSecondaryCms = async id => (await bodyAt(request(`${cms}?id=${id}`, { session: secondaryAdmin }), 200, "read secondary CMS record")).record;
    const postSecondaryCms = (body, status, label) => bodyAt(request(cms, { session: secondaryAdmin, body }), status, label);
    const readHistoricalPayload = async id => (await pool.query("SELECT payload FROM cms_updates WHERE client_id=$1 AND id=$2", [secondaryId, id])).rows[0].payload;
    // Simulate records already stored while the campaign cancellation feature was available.
    async function seedHistoricalCms(id) {
      const version = randomUUID();
      const legacy = { reason: "Historical client instruction", cancelledAt: new Date().toISOString(), cancelledBy: "historical@example.test" };
      const { rows } = await pool.query(`UPDATE cms_updates SET version=$1,payload=payload || jsonb_build_object('cancellation',$2::jsonb)
        WHERE client_id=$3 AND id=$4 RETURNING payload`, [version, JSON.stringify(legacy), secondaryId, id]);
      assert.equal(rows.length, 1);
      return { version, payload: rows[0].payload };
    }
    const historicalDraft = await readSecondaryCms(historicalCms);
    const checkedAt = new Date().toISOString();
    const { record: verifiedBeforeHistory } = await postSecondaryCms({ action: "update", id: historicalCms, version: historicalDraft.version,
      payload: { ...historicalDraft.payload, scheduledAt: checkedAt,
        screens: historicalDraft.payload.screens.map(screen => ({ ...screen, network: "Online", scheduling: "Scheduled", playback: "Verified", checkedAt })) } }, 200,
      "record completed playback before preserving the historical fixture");
    const { reportId: originalHistoricalReport } = await postSecondaryCms({ action: "finalize", id: historicalCms, version: verifiedBeforeHistory.version }, 200,
      "finalize the original campaign report");
    const { request: completedBeforeHistory } = await bodyAt(request(`${route}?id=${legacyCampaignRequest.id}`, { session: secondaryAdmin }), 200,
      "read completed request");
    assert.equal(completedBeforeHistory.status, "complete");
    await write(secondaryAdmin, { action: "shareReport", id: legacyCampaignRequest.id,
      version: completedBeforeHistory.version, reportId: originalHistoricalReport }, 200, "share original confirmed report");
    const historicalReportPath = reportId => `${route}?id=${legacyCampaignRequest.id}&reportId=${reportId}`;
    const originalHistoricalPdf = Buffer.from(await (await request(historicalReportPath(originalHistoricalReport), { session: secondaryUploader })).arrayBuffer());
    assert.equal(originalHistoricalPdf.subarray(0, 4).toString(), "%PDF");
    await postSecondaryCms({ action: "cancel", id: historicalCms, version: verifiedBeforeHistory.version,
      reason: "Disabled action" }, 400, "the removed campaign cancellation action is rejected");
    assert.deepEqual(await readHistoricalPayload(historicalCms), verifiedBeforeHistory.payload);
    const { requests: startingBeforeHistory } = await filteredQueue(secondaryAdmin, { search: legacyCampaignRequest.campaignName, starts: "soon" },
      "completed campaign is counted by upcoming scheduled dates");
    assert.equal(startingBeforeHistory.length, 1);
    const beforeAttention = await bodyAt(request("/api/clients/overview", { session: globalAdmin }), 200, "read client upcoming campaign count");
    const completedHistoricalCms = await seedHistoricalCms(historicalCms);
    for (const session of [secondaryAdmin, secondaryUploader]) {
      const { request: requestHistory } = await bodyAt(request(`${route}?id=${legacyCampaignRequest.id}`, { session }), 200,
        "legacy historical CMS progress is shown to staff and the request owner");
      assert.equal(requestHistory.status, "in_review");
      assert.equal(requestHistory.historicalCmsOnly, true);
      assert.equal(requestHistory.editable, false);
      assert.deepEqual(requestHistory.targets.map(target => [target.cmsId, target.progress, target.playbackVerified]), [[historicalCms, "failed", false]]);
      await bodyAt(request(`${route}?status=cancelled`, { session }), 400, "the former cancellation filter is rejected");
      const { requests: filteredReview } = await filteredQueue(session, { search: legacyCampaignRequest.campaignName, status: "in_review" },
        "historical request matches the in-review status filter");
      assert.deepEqual(filteredReview.map(item => item.id), [legacyCampaignRequest.id]);
      const { requests: filteredComplete } = await filteredQueue(session, { search: legacyCampaignRequest.campaignName, status: "complete" },
        "historical request is excluded from complete requests");
      assert.equal(filteredComplete.length, 0);
      const { requests: startingHistorical } = await filteredQueue(session, { search: legacyCampaignRequest.campaignName, starts: "soon" },
        "historical request is excluded from the starting-soon list");
      assert.equal(startingHistorical.length, 0);
    }
    const afterAttention = await bodyAt(request("/api/clients/overview", { session: globalAdmin }), 200, "read client upcoming campaign count with historical CMS");
    const startingCount = overview => overview.clients.find(client => client.id === secondaryId).attention.starting;
    assert.equal(startingCount(afterAttention), startingCount(beforeAttention) - 1);
    const { reports: stillShared } = await bodyAt(request(`${route}?reports=${legacyCampaignRequest.id}`, { session: secondaryUploader }), 200,
      "previously shared finalized report remains available from historical CMS");
    assert.deepEqual(stillShared.map(report => report.id), [originalHistoricalReport]);
    assert.deepEqual(Buffer.from(await (await request(historicalReportPath(originalHistoricalReport), { session: secondaryUploader })).arrayBuffer()), originalHistoricalPdf);
    await postSecondaryCms({ action: "finalize", id: historicalCms, version: completedHistoricalCms.version }, 409,
      "a legacy historical CMS update cannot finalize another report");

    const historicalAppendScreen = await createEntity(secondaryAdmin, "screen", "Historical append fixture 1920×1080", originalLocation);
    const partialHistory = { ...legacyCampaignRequest, id: randomUUID(), campaignName: "Partial historical CMS fixture",
      targets: [{ screenId: movingId, assetId: otherVideo }, { screenId: historicalAppendScreen, assetId: null }] };
    const partialReview = await reviewAssignments(secondaryUploader, partialHistory);
    assert.equal(partialReview.warningCount, 1);
    const { request: partialSubmitted } = await write(secondaryUploader, { ...partialHistory, action: "submit",
      assignmentFingerprint: partialReview.fingerprint, incompleteAcknowledgement: partialReview.fingerprint }, 200, "submit a request with one pending assignment");
    const { cmsIds: [firstHistoricalCms] } = await write(secondaryAdmin, { id: partialSubmitted.id, version: partialSubmitted.version, action: "cms" }, 200,
      "link only the ready screen");
    const { request: beforePartialHistory } = await bodyAt(request(`${route}?id=${partialHistory.id}`, { session: secondaryAdmin }), 200,
      "read the pending linked target");
    assert.deepEqual(beforePartialHistory.releasableCmsScreenIds, [movingId]);
    const firstHistoricalRecord = await seedHistoricalCms(firstHistoricalCms);
    const { request: partiallyHistorical } = await bodyAt(request(`${route}?id=${partialHistory.id}`, { session: secondaryAdmin }), 200,
      "other unlinked target remains pending alongside a historical target");
    assert.equal(partiallyHistorical.status, "in_review");
    assert.equal(partiallyHistorical.historicalCmsOnly, undefined);
    assert.deepEqual(partiallyHistorical.targets.map(target => [target.cmsId, target.progress]), [[firstHistoricalCms, "failed"], [null, "pending"]]);
    assert.deepEqual(partiallyHistorical.releasableCmsScreenIds, []);
    await write(secondaryAdmin, { id: partialHistory.id, version: partiallyHistorical.version, action: "releaseCms",
      expectedScreenIds: [movingId], reviewNote: "Stale attempt to release the historical target" }, 409, "cannot release historical CMS");
    const { request: partialCorrection } = await write(secondaryAdmin, { id: partialHistory.id, version: partiallyHistorical.version,
      action: "review", status: "changes_requested", reviewNote: "Complete the other screen." }, 200, "request changes for the remaining assignment");
    const { request: correctionCompleted } = await submitReviewed(secondaryUploader, { ...partialHistory, version: partialCorrection.version,
      notes: "Updated note for the remaining screen", targets: partialHistory.targets.map(target => ({ ...target, assetId: otherVideo })) },
      200, "resubmit remaining target with the same asset as the historical target");
    assert.deepEqual(await readHistoricalPayload(firstHistoricalCms), firstHistoricalRecord.payload, "resubmission cannot change historical CMS notes");
    const { cmsIds: appendedCmsIds, request: correctionConverted } = await write(secondaryAdmin, { id: partialHistory.id, version: correctionCompleted.version,
      action: "cms" }, 200, "create a new CMS draft for the remaining screen without altering the historical one");
    assert.equal(appendedCmsIds.length, 2);
    const secondHistoricalCms = correctionConverted.targets.find(target => target.screen.id === historicalAppendScreen).cmsId;
    assert.notEqual(secondHistoricalCms, firstHistoricalCms);
    assert.deepEqual(correctionConverted.targets.map(target => target.progress), ["failed", "pending"]);
    assert.deepEqual(await readHistoricalPayload(firstHistoricalCms), firstHistoricalRecord.payload, "append cannot modify historical CMS");
    const { request: pendingSecondCorrection } = await write(secondaryAdmin, { id: partialHistory.id, version: correctionConverted.version,
      action: "review", status: "changes_requested", reviewNote: "Review pending for the other target" }, 200, "request changes before making the final legacy fixture");
    await seedHistoricalCms(secondHistoricalCms);
    const { request: fullyHistoricalCorrection } = await bodyAt(request(`${route}?id=${partialHistory.id}`, { session: secondaryUploader }), 200,
      "fully historical request supersedes a pending correction");
    assert.equal(fullyHistoricalCorrection.status, "in_review");
    assert.equal(fullyHistoricalCorrection.historicalCmsOnly, true);
    assert.equal(fullyHistoricalCorrection.editable, false);
    assert.equal(fullyHistoricalCorrection.correctionDraft, undefined);
    assert.ok(fullyHistoricalCorrection.targets.every(target => target.progress === "failed"));
    for (const action of ["review", "releaseCms", "cms", "reassign"]) {
      await write(secondaryAdmin, { id: partialHistory.id, version: fullyHistoricalCorrection.version, action, status: "in_review", reviewNote: "Historical request",
        expectedScreenIds: [movingId], assigneeId: nextUploaderId }, 409, `fully historical requests cannot ${action}`);
    }
    for (const action of ["save", "submit"]) await write(secondaryUploader, { ...partialHistory, version: fullyHistoricalCorrection.version, action }, 409,
      `fully historical correction cannot ${action}`);
    await bodyAt(request(`${route}?assignees=${partialHistory.id}`, { session: secondaryAdmin }), 409, "fully historical requests cannot expose reassignment options");
    assert.equal(fullyHistoricalCorrection.version, pendingSecondCorrection.version);
    console.log("PASS removed campaign cancellation leaves historical reports, partial assignments and request history protected");
  }

  await pool.query("UPDATE clients SET archived_at=now() WHERE id=$1", [secondaryId]);
  const unavailablePortal = await request("/content-requests", { session: secondaryUploader });
  assert.equal(unavailablePortal.status, 307);
  assert.equal(new URL(unavailablePortal.headers.get("location"), origin).pathname, "/workspaces");
  const noWorkspace = await request("/workspaces", { session: secondaryUploader });
  assert.equal(noWorkspace.status, 200);
  assert.match(await noWorkspace.text(), /No clients are available/i);
  console.log("PASS an archived sole assignment shows an access message without redirecting in a loop");
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  try {
    await closeTestPool(pool);
    if (created) await adminPool.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    if (secondaryRole) await adminPool.query(`DROP ROLE IF EXISTS "${secondaryRole}"`);
  } finally {
    try { await closeTestPool(adminPool); }
    finally {
      assert.equal(path.dirname(path.resolve(storageFixture)), temporaryDirectory);
      assert.match(path.basename(storageFixture), /^sephora-content-requests-[a-z0-9]+$/i);
      await rm(storageFixture, { recursive: true, force: true });
    }
  }
}
