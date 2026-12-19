import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import fs from "node:fs";
import pg from "pg";
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";
import sharp from "sharp";
import { migrate } from "../scripts/migrate-postgres.mjs";
import { closeTestPool } from "./fixtures/postgres-pool.mjs";
import { createTestMediaStorage } from "./fixtures/media-storage.mjs";

const databaseName = "sephora_onsign_test_" + crypto.randomBytes(8).toString("hex");
const adminUrl = requireTestDatabaseUrl(); adminUrl.pathname = "/postgres";
const testUrl = requireTestDatabaseUrl(); testUrl.pathname = "/" + databaseName;
const adminPool = new pg.Pool({ connectionString: adminUrl.toString() });
const pool = new pg.Pool({ connectionString: testUrl.toString() });
let server, media, logs = "", created = false, checks = 0;
const uiFinished = path.resolve(".server-runtime/onsign-ui-finished");
const check = (value, message) => { assert.ok(value, message); checks++; console.log("PASS " + message); };
const stopServer = async () => {
  if (server && server.exitCode === null && server.signalCode === null) { const exit = once(server, "exit"); server.kill(); await exit; }
};
try {
  await adminPool.query(`CREATE DATABASE "${databaseName}"`); created = true;
  await migrate(pool); await migrate(pool);
  check(true, "new migration applies and remains repeatable");
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`, token = crypto.randomBytes(32).toString("hex"), password = "OnSign-UI-Test-2026!";
  media = await createTestMediaStorage();
  const photoDirectory = media.env.SCREEN_PHOTO_DIR;
  const screenClientDirectory = path.join(photoDirectory, "clients/client-sephora");
  const locationClientDirectory = path.join(media.env.LOCATION_PHOTO_DIR, "clients/client-sephora");
  const serverEnv = { ...process.env, ...media.env, COMPLAINT_ALERTS_ENABLED: "false", PORT: String(port), HOSTNAME: "127.0.0.1", DATABASE_URL: testUrl.toString(), AUTH_URL: origin,
    AUTH_ADDITIONAL_ORIGINS: "", AUTH_SECRET: crypto.randomBytes(48).toString("hex"), AUTH_ADMIN_EMAIL: "onsign-admin@example.test",
    AUTH_BOOTSTRAP_HASH: crypto.createHash("sha256").update(token).digest("hex"), AUTH_BOOTSTRAP_EXPIRES: String(Date.now() + 600000),
    PIXCOM_CLIENT_INTEGRATIONS: "", ONSIGN_API_TOKEN: "onsign-test-token", ONSIGN_ORGANIZATION_ID: "", ALERT_EMAIL_USER: "", ALERT_EMAIL_APP_PASSWORD: "", ULTRAMSG_TOKEN: "",
  };
  async function startServer(outageLog = "") {
    server = spawn(process.execPath, ["--require", path.resolve("tests/fixtures/onsign-preload.cjs"), path.resolve(".next/standalone/server.js")], {
      cwd: process.cwd(), env: { ...serverEnv, ONSIGN_TEST_OUTAGE_LOG: outageLog }, stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout.on("data", chunk => { logs += chunk; }); server.stderr.on("data", chunk => { logs += chunk; });
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(origin + "/api/health")).ok) return; } catch {}
      if (server.exitCode !== null || server.signalCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    assert.fail("test server starts: " + logs.slice(-2000));
  }
  const outageLog = path.join(media.env.CONTENT_VIDEO_DIR, "onsign-outage-requests.log");
  await startServer(outageLog);
  const request = (route, body, cookie = "", extra = {}) => fetch(origin + route, { method: body === undefined ? "GET" : "POST", headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  check((await request("/api/onsign")).status === 401, "API requires authentication");
  check((await request("/api/activate", { token, password })).ok, "isolated admin account is activated");
  const login = await request("/api/auth/sign-in/email", { email: "onsign-admin@example.test", password });
  const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  check(login.ok, "isolated admin can sign in");
  async function create(type, name, parentId = null, extra = {}) {
    const response = await request("/api/state", { action: "create", type, name, parentId, ...extra }, cookie);
    assert.ok(response.ok, await response.clone().text());
    return (await response.json()).entities.find(item => item.name === name && item.type === type);
  }
  const country = await create("country", "Test country"), region = await create("region", "Test region", country.id), location = await create("store", "Test location", region.id);
  const outageScreen = await create("screen", "Unlinked outage fixture", location.id);
  const unlinkedSnapshot = await request("/api/onsign?view=filters", undefined, cookie);
  const unlinkedData = await unlinkedSnapshot.json();
  check(unlinkedSnapshot.ok && unlinkedData.configured && unlinkedData.players.length === 0, "unlinked inventory filter options remain available during an OnSign outage");
  async function checkOutagePdf(query, count, message) {
    const response = await request(`/api/reports/screens/pdf?${query}`, undefined, cookie);
    const bytes = Buffer.from(await response.arrayBuffer());
    check(response.ok && response.headers.get("content-type") === "application/pdf" && bytes.subarray(0, 5).toString() === "%PDF-", message);
    if (process.env.PDF_TEST_PYTHON) {
      const text = execFileSync(process.env.PDF_TEST_PYTHON, ["-c", "import io,sys\nfrom pypdf import PdfReader\nprint('\\n'.join(p.extract_text() or '' for p in PdfReader(io.BytesIO(sys.stdin.buffer.read())).pages))"], { input: bytes, encoding: "utf8" });
      assert.ok(text.split(/\r?\n/).some(line => line.trim() === `${count} ${count === 1 ? "screen" : "screens"}`), "filtered PDF contains the expected inventory count");
    }
  }
  await checkOutagePdf("connectivity=%40unlinked", 1, "unlinked filter exports without OnSign during an outage");
  await checkOutagePdf("connectivity=v:Connected", 0, "an entirely unlinked inventory has no connected candidates without OnSign");
  const linkedOutageScreen = await create("screen", "Linked outage fixture", location.id);
  // Simulate a previously saved link without attempting to validate it against the unavailable provider.
  await pool.query("UPDATE entities SET onsign_player_id = 'player-1' WHERE id = $1", [linkedOutageScreen.id]);
  await checkOutagePdf("os=%40unlinked&ssid=%40unlinked", 1, "combined unlinked filters omit linked screens without consulting OnSign");
  await checkOutagePdf("connectivity=%40unlinked&ssid=v:DSI", 0, "incompatible unlinked and Wi-Fi filters return an empty PDF during an outage");
  await checkOutagePdf("search=Unlinked%20outage&os=%40unknown", 0, "search filtering to unlinked candidates avoids OnSign data requests");
  await checkOutagePdf("search=NoMatchingOutageScreen&connectivity=v:Connected", 0, "no inventory candidates returns an empty PDF without OnSign");
  check(!fs.existsSync(outageLog), "local-only and logically empty filters never contact the unavailable provider");
  check((await request("/api/reports/screens/pdf?connectivity=v:Connected", undefined, cookie)).status === 503 && fs.existsSync(outageLog), "linked connectivity filters continue to report genuine provider failures");
  await pool.query("DELETE FROM entities WHERE id = ANY($1::text[])", [[outageScreen.id, linkedOutageScreen.id]]);
  // Start with a fresh OnSign cache for the healthy provider tests, preserving the login.
  await stopServer();
  await startServer();
  const listResponse = await request("/api/onsign", undefined, cookie), list = await listResponse.json();
  check(listResponse.ok && list.players.length === (process.env.ONSIGN_TEST_LONG_NAMES === "true" ? 32 : 2) && list.players[0].name === "Abu Dhabi Player", "authenticated endpoint discovers Sephora on a later organization page and returns only its paginated players");
  check(listResponse.headers.get("cache-control") === "no-store", "device information is not cached by browsers");
  const screen = await create("screen", "Dubai Screen", location.id, { onsignPlayerId: "player-1", liveUrl: "https://example.test/preview" });
  check((await request("/api/onsign?view=filters")).status===401,"OnSign filter snapshot requires authentication");
  check((await request("/api/onsign?view=invalid",undefined,cookie)).status===400,"invalid OnSign list view rejected");
  const filterResponse=await request("/api/onsign?view=filters",undefined,cookie), filterData=await filterResponse.json();
  check(filterResponse.ok&&filterData.players.length===1&&filterData.players[0].id==='player-1'&&filterData.players[0].ssids.includes('DSI'),"filter snapshot includes only linked inventory players across upstream pages");
  check(filterResponse.headers.get('cache-control')==='no-store'&&!JSON.stringify(filterData).includes('Private network'),"filter snapshot is private and excludes unrelated player networks");
  const filteredInventory=await request('/api/reports/screens/pdf?os='+encodeURIComponent('v:Windows 10 x86_64')+'&ssid=v:DSI&connectivity=v:Connected',undefined,cookie);
  check(filteredInventory.ok&&filteredInventory.headers.get('content-type')==='application/pdf',"screen PDF accepts combined OnSign filters");
  check((await request('/api/reports/screens/pdf?connectivity=v:Invalid',undefined,cookie)).status===400,"screen PDF rejects invalid OnSign filter values");
  fs.mkdirSync(".server-runtime", { recursive: true });
  fs.writeFileSync(path.resolve(".server-runtime/onsign-filtered-inventory.pdf"), Buffer.from(await filteredInventory.arrayBuffer()));
  const photoBytes = await sharp({ create: { width: 1600, height: 1000, channels: 3, background: "#d9e9e4" } }).composite([{ input: Buffer.from('<svg width="1600" height="1000"><rect x="480" y="180" width="640" height="520" rx="18" fill="#172823"/><rect x="505" y="205" width="590" height="470" fill="#2b8c71"/><text x="800" y="430" text-anchor="middle" fill="white" font-size="52" font-family="Arial">SCREEN PHOTO</text><text x="800" y="510" text-anchor="middle" fill="white" font-size="30" font-family="Arial">TEST FIXTURE</text><rect x="775" y="700" width="50" height="100" fill="#172823"/><rect x="650" y="800" width="300" height="25" fill="#172823"/></svg>') }]).png().withMetadata({ orientation: 6 }).toBuffer();
  fs.mkdirSync(photoDirectory, { recursive: true });
  const fixturePhoto = path.join(photoDirectory, "upload-fixture.png"); fs.writeFileSync(fixturePhoto, photoBytes);
  const upload = (metadata, bytes = photoBytes, type = "image/png", session = cookie, originHeader = origin) => {
    const form = new FormData(); form.set("metadata", JSON.stringify(metadata)); form.set("photo", new Blob([bytes], { type }), "installation.png");
    return fetch(origin + "/api/state", { method: "POST", headers: { Cookie: session, Origin: originHeader }, body: form });
  };
  const photoUpdate = { action: "update", type: "screen", id: screen.id, name: screen.name, parentId: location.id, liveUrl: screen.liveUrl, photoAction: "replace", photoExpectedKey: null, expectedVersion: screen.editVersion };
  async function confirmDeletion(id) {
    const current = await request("/api/state?activity=none", undefined, cookie);
    assert.ok(current.ok);
    const item = (await current.json()).entities.find(entity => entity.id === id);
    return request("/api/state", { action: "delete", id, expectedDeleteVersion: item.deletePreview.version }, cookie);
  }
  check((await upload(photoUpdate, photoBytes, "image/png", "")).status === 401, "photo upload requires authentication");
  check((await upload(photoUpdate, photoBytes, "image/png", cookie, "https://attacker.test")).status === 403, "cross-origin photo upload is blocked");
  check((await upload(photoUpdate, Buffer.from("<svg/>"), "image/png")).status === 400, "disguised vector files are rejected before image decoding");
  check((await upload(photoUpdate, photoBytes, "image/gif")).status === 415, "unsupported photo formats are rejected");
  check((await upload(photoUpdate, Buffer.alloc(5 * 1024 * 1024 + 1))).status === 413, "oversized photos are rejected");
  const withPhoto = await upload(photoUpdate), photoState = await withPhoto.json();
  const uploadedScreen = photoState.entities?.find(item => item.id === screen.id);
  let key = uploadedScreen?.photoKey;
  check(withPhoto.ok && typeof key === "string", "saving a photo associates its server-generated reference with the screen");
  const photoUrl = (size = "thumbnail", version = key) => `/api/screen-photo?${new URLSearchParams({ screenId: screen.id, v: version, size })}`;
  const thumb = await request(photoUrl(), undefined, cookie), thumbBytes = Buffer.from(await thumb.arrayBuffer());
  const full = await request(photoUrl("full"), undefined, cookie), fullBytes = Buffer.from(await full.arrayBuffer());
  const thumbInfo = await sharp(thumbBytes).metadata(), fullInfo = await sharp(fullBytes).metadata();
  check(thumb.ok && full.ok && thumb.headers.get("content-type") === "image/webp", "authenticated thumbnail and full images are served as WebP");
  check(thumbInfo.width <= 320 && thumbInfo.height <= 240 && fullInfo.width === 1000 && fullInfo.height === 1600, "photos preserve proportions, apply EXIF rotation and create a small thumbnail");
  check(!fullInfo.exif && !fullInfo.orientation && !fullInfo.xmp, "saved photo strips EXIF and location metadata");
  check(full.headers.get("cache-control") === "private, no-store" && full.headers.get("x-content-type-options") === "nosniff", "photo responses remain private and non-sniffable");
  check((await request(photoUrl())).status === 401 && (await request(photoUrl("full", "../../secret"), undefined, cookie)).status === 404, "private photos cannot be read anonymously or through arbitrary file paths");
  const beforeFailedSave = fs.readdirSync(screenClientDirectory).length;
  check((await upload({ ...photoUpdate, name: "", photoExpectedKey: key, expectedVersion: uploadedScreen.editVersion })).status === 400 && fs.readdirSync(screenClientDirectory).length === beforeFailedSave, "failed inventory validation removes newly prepared photo files");
  const replaced = await upload({ ...photoUpdate, photoExpectedKey: key, expectedVersion: uploadedScreen.editVersion });
  const replacedScreen = (await replaced.json()).entities.find(item => item.id === screen.id);
  const nextKey = replacedScreen.photoKey;
  check(replaced.ok && nextKey !== key && !fs.existsSync(path.join(screenClientDirectory, key + ".webp")), "replacement removes old image files only after successful save");
  check((await upload({ ...photoUpdate, photoExpectedKey: key, expectedVersion: replacedScreen.editVersion })).status === 409 && fs.readdirSync(screenClientDirectory).length === beforeFailedSave, "stale photo changes are rejected and staged files cleaned up");
  key = nextKey;
  const noPhotoChange = await request("/api/state", { action: "update", type: "screen", id: screen.id, name: screen.name, parentId: location.id, liveUrl: screen.liveUrl, expectedVersion: replacedScreen.editVersion }, cookie);
  const unchangedPhotoScreen = (await noPhotoChange.json()).entities.find(item => item.id === screen.id);
  check(noPhotoChange.ok && unchangedPhotoScreen.photoKey === key, "ordinary edits preserve the saved photo");
  const removedPhoto = await request("/api/state", { ...photoUpdate, photoAction: "remove", photoExpectedKey: key, expectedVersion: unchangedPhotoScreen.editVersion }, cookie);
  check(removedPhoto.ok && (await request(photoUrl(), undefined, cookie)).status === 404 && !fs.existsSync(path.join(screenClientDirectory, key + ".webp")), "removal revokes image access and deletes the stored image pair");
  const photoRemovedScreen = (await removedPhoto.json()).entities.find(item => item.id === screen.id);
  const finalPhoto = await upload({ ...photoUpdate, expectedVersion: photoRemovedScreen.editVersion });
  key = (await finalPhoto.json()).entities.find(item => item.id === screen.id).photoKey;
  check(finalPhoto.ok, "a new photo can be saved after removal");
  const photoCreate = await upload({ action: "create", type: "screen", name: "Photo-only Screen", parentId: location.id, photoAction: "replace", photoExpectedKey: null });
  const photoOnly = (await photoCreate.json()).entities.find(item => item.name === "Photo-only Screen");
  check(photoCreate.ok && photoOnly.photoKey && !photoOnly.onsignPlayerId, "Add Screen supports a photo independently of OnSign");
  const photoOnlyPage = await request(`/admin/screens/${photoOnly.id}`, undefined, cookie);
  check(photoOnlyPage.ok && (await photoOnlyPage.text()).includes("Screen front photo"), "unlinked screens still display the screen front photo card");
  const galleryBase = `/api/screen-gallery?screenId=${encodeURIComponent(photoOnly.id)}`;
  const galleryChange = (category, expectedKey, action = "replace", session = cookie, requestOrigin = origin, bytes = photoBytes) => {
    const form = new FormData(); form.set("metadata", JSON.stringify({ screenId: photoOnly.id, category, expectedKey, action }));
    if (action === "replace") form.set("photo", new Blob([bytes], { type: "image/png" }), "reference.png");
    return fetch(origin + "/api/screen-gallery", { method: "PUT", headers: { Cookie: session, Origin: requestOrigin }, body: form });
  };
  check((await request(galleryBase)).status === 401, "screen gallery requires authentication");
  const originalGallery = await (await request(galleryBase, undefined, cookie)).json();
  check(originalGallery.photos.front === photoOnly.photoKey && originalGallery.photos.serial === null, "gallery reuses existing front photo without copying it");
  check((await galleryChange("serial", null, "replace", "")).status === 401 && (await galleryChange("serial", null, "replace", cookie, "https://attacker.test")).status === 403, "gallery uploads reject anonymous and cross-origin requests");
  check((await galleryChange("unknown", null)).status === 400 && (await galleryChange("serial", null, "replace", cookie, origin, Buffer.from("invalid"))).status === 400, "gallery rejects unknown categories and invalid images");
  const serialResponse = await galleryChange("serial", null), serial = (await serialResponse.json()).key;
  check(serialResponse.ok && serial, "serial label photo uploads successfully");
  const serialImage = await request(galleryBase + `&category=serial&v=${serial}&size=full`, undefined, cookie);
  check(serialImage.ok && serialImage.headers.get("content-type") === "image/webp", "gallery serves protected full-size normalized images");
  check((await request(galleryBase + `&category=issues&v=${serial}`, undefined, cookie)).status === 404, "gallery cannot read a photo under a different category");
  const filesBeforeConflict = fs.readdirSync(screenClientDirectory).length;
  check((await galleryChange("serial", null)).status === 409 && fs.readdirSync(screenClientDirectory).length === filesBeforeConflict, "stale gallery edits are rejected and staged files cleaned up");
  const serialReplacement = await galleryChange("serial", serial), replacementKey = (await serialReplacement.json()).key;
  check(serialReplacement.ok && replacementKey !== serial && !fs.existsSync(path.join(screenClientDirectory, serial + ".webp")), "gallery replacement cleans old files after saving");
  check((await galleryChange("serial", replacementKey, "remove")).ok && !fs.existsSync(path.join(screenClientDirectory, replacementKey + ".webp")), "gallery removal deletes the saved image pair");
  const issuesResponse = await galleryChange("issues", null), issuesKey = (await issuesResponse.json()).key;
  check(issuesResponse.ok && issuesKey, "issues photo saves independently");
  const frontResponse = await galleryChange("front", photoOnly.photoKey), frontKey = (await frontResponse.json()).key;
  check(frontResponse.ok && (await pool.query("SELECT photo_key FROM entities WHERE id = $1", [photoOnly.id])).rows[0].photo_key === frontKey, "gallery front updates stay compatible with the existing screen photo");
  check((await galleryChange("back_cabling", null)).status === 400, "untyped screens cannot upload LED-only photos");
  await pool.query("UPDATE entities SET screen_type = 'LED' WHERE id = $1", [photoOnly.id]);
  const ledGallery = await (await request(galleryBase, undefined, cookie)).json();
  check(ledGallery.screenType === "LED" && Object.keys(ledGallery.photos).length === 8, "LED screens expose eight photo categories");
  const ledKeys = [];
  for (const category of ["back_cabling", "looping_diagram", "sending_card", "media_player", "power_network"]) {
    const saved = await galleryChange(category, null), savedKey = (await saved.json()).key;
    check(saved.ok && savedKey, `LED ${category} upload saves independently`);
    ledKeys.push(savedKey);
    check((await request(galleryBase + `&category=${category}&v=${savedKey}&size=full`, undefined, cookie)).ok, `LED ${category} full image is viewable`);
  }
  const beforeLedConflict = fs.readdirSync(screenClientDirectory).length;
  check((await galleryChange("sending_card", null)).status === 409 && fs.readdirSync(screenClientDirectory).length === beforeLedConflict, "LED photo conflicts clean staged files");
  await pool.query("UPDATE entities SET screen_type = 'LCD' WHERE id = $1", [photoOnly.id]);
  const lcdGallery = await (await request(galleryBase, undefined, cookie)).json();
  check(Object.keys(lcdGallery.photos).length === 5 && lcdGallery.photos.media_player === ledKeys[3] && lcdGallery.photos.connection_diagram === null && (await request(galleryBase + `&category=back_cabling&v=${ledKeys[0]}`, undefined, cookie)).status === 400, "LCD gallery exposes five categories including the saved media player and blocks LED-only image access");
  check((await request(galleryBase + `&category=media_player&v=${ledKeys[3]}&size=full`, undefined, cookie)).ok, "LCD media player photo opens full-size");
  const lcdPlayerPhoto = await galleryChange("media_player", ledKeys[3]), lcdPlayerKey = (await lcdPlayerPhoto.json()).key;
  check(lcdPlayerPhoto.ok && !fs.existsSync(path.join(screenClientDirectory, ledKeys[3] + ".webp")), "LCD media player replacement cleans previous files");
  check((await galleryChange("media_player", ledKeys[3])).status === 409, "LCD media player photo rejects stale edits");
  check((await galleryChange("media_player", lcdPlayerKey, "remove")).ok, "LCD optional media player photo can be removed");
  const lcdPlayerNew = await galleryChange("media_player", null); ledKeys[3] = (await lcdPlayerNew.json()).key;
  check(lcdPlayerNew.ok && ledKeys[3], "LCD media player photo can be added again");
  const connectionResponse = await galleryChange("connection_diagram", null), connectionKey = (await connectionResponse.json()).key;
  check(connectionResponse.ok && (await request(galleryBase + `&category=connection_diagram&v=${connectionKey}&size=full`, undefined, cookie)).ok, "LCD connection diagram uploads and opens full-size");
  check((await galleryChange("connection_diagram", null)).status === 409, "LCD diagram rejects stale changes");
  const replacedConnection = await galleryChange("connection_diagram", connectionKey), replacedConnectionKey = (await replacedConnection.json()).key;
  check(replacedConnection.ok && !fs.existsSync(path.join(screenClientDirectory, connectionKey + ".webp")), "LCD diagram replacement cleans old files");
  check((await galleryChange("connection_diagram", replacedConnectionKey, "remove")).ok && !fs.existsSync(path.join(screenClientDirectory, replacedConnectionKey + ".webp")), "LCD diagram removal cleans files");
  const retainedConnection = (await (await galleryChange("connection_diagram", null)).json()).key;
  check((await galleryChange("power_network", ledKeys[4])).status === 400, "screen-type changes block stale LED uploads");
  await pool.query("UPDATE entities SET screen_type = 'Video Wall' WHERE id = $1", [photoOnly.id]);
  const wallGallery = await (await request(galleryBase, undefined, cookie)).json();
  check(Object.keys(wallGallery.photos).length === 6 && wallGallery.photos.media_player === ledKeys[3] && wallGallery.photos.back_cabling === ledKeys[0] && wallGallery.photos.looping_diagram === ledKeys[1], "Video Wall exposes six categories and preserves shared cabling and loop photos");
  check((await request(galleryBase + `&category=connection_diagram&v=${retainedConnection}`, undefined, cookie)).status === 400 && (await galleryChange("connection_diagram", retainedConnection)).status === 400, "Video Wall blocks LCD-only photo reads and writes");
  for (const [category, index] of [["back_cabling", 0], ["looping_diagram", 1], ["media_player", 3]]) {
    const wallResponse = await galleryChange(category, ledKeys[index]), wallKey = (await wallResponse.json()).key;
    check(wallResponse.ok && (await request(galleryBase + `&category=${category}&v=${wallKey}&size=full`, undefined, cookie)).ok && !fs.existsSync(path.join(screenClientDirectory, ledKeys[index] + ".webp")), `Video Wall ${category} replaces and opens full-size`);
    ledKeys[index] = wallKey;
  }
  check((await galleryChange("looping_diagram", ledKeys[1], "remove")).ok && !fs.existsSync(path.join(screenClientDirectory, ledKeys[1] + ".webp")), "Video Wall loop diagram removal cleans files");
  ledKeys[1] = (await (await galleryChange("looping_diagram", null)).json()).key;
  await pool.query("UPDATE entities SET screen_type = 'LCD' WHERE id = $1", [photoOnly.id]);
  check((await (await request(galleryBase, undefined, cookie)).json()).photos.connection_diagram === retainedConnection, "LCD diagram is preserved across screen-type changes");
  await pool.query("UPDATE entities SET screen_type = 'LED' WHERE id = $1", [photoOnly.id]);
  const restoredLed = await (await request(galleryBase, undefined, cookie)).json();
  check(Object.keys(restoredLed.photos).length === 8 && (await galleryChange("connection_diagram", null)).status === 400, "LED keeps eight categories and rejects LCD-only uploads");
  check(restoredLed.photos.back_cabling === ledKeys[0] && (await request(galleryBase + `&category=back_cabling&v=${ledKeys[0]}`, undefined, cookie)).ok, "changing back to LED restores existing photos without data loss");
  const replacedLed = await galleryChange("sending_card", ledKeys[2]), replacedLedKey = (await replacedLed.json()).key;
  check(replacedLed.ok && !fs.existsSync(path.join(screenClientDirectory, ledKeys[2] + ".webp")), "LED photo replacement cleans previous files");
  ledKeys[2] = replacedLedKey;
  check((await galleryChange("media_player", ledKeys[3], "remove")).ok && !fs.existsSync(path.join(screenClientDirectory, ledKeys[3] + ".webp")), "LED photo removal deletes its files");
  check((await confirmDeletion(photoOnly.id)).ok && !fs.existsSync(path.join(screenClientDirectory, frontKey + ".webp")) && !fs.existsSync(path.join(screenClientDirectory, issuesKey + ".webp")) && !fs.existsSync(path.join(screenClientDirectory, retainedConnection + ".webp")) && ledKeys.every(photoKey => !fs.existsSync(path.join(screenClientDirectory, photoKey + ".webp"))), "screen deletion removes common, LED, Video Wall and hidden LCD photos");
  const locationUpload = (metadata, count = 1, session = cookie, originHeader = origin, bytes = photoBytes, type = "image/png") => {
    const form = new FormData(); form.set("metadata", JSON.stringify(metadata));
    for (let index = 0; index < count; index++) form.set(`locationPhoto${index}`, new Blob([bytes], { type }), `location-${index}.png`);
    return fetch(origin + "/api/state", { method: "POST", headers: { Cookie: session, Origin: originHeader, "X-Location-Photos": "1" }, body: form });
  };
  const initialGallery = [{ uploadIndex: 0, label: "Building exterior" }, { uploadIndex: 1, label: "Network room" }];
  const photoLocationCreate = { action: "create", type: "store", name: "Photo location", parentId: region.id, locationPhotos: initialGallery, locationPhotoExpected: [] };
  check((await locationUpload(photoLocationCreate, 2, "")).status === 401, "location photo upload requires authentication");
  check((await locationUpload(photoLocationCreate, 2, cookie, "https://attacker.test")).status === 403, "cross-origin location photo upload is blocked");
  check((await locationUpload(photoLocationCreate, 2, cookie, origin, Buffer.from("<svg/>"))).status === 400, "disguised location images are rejected");
  const galleryCreated = await locationUpload(photoLocationCreate, 2), galleryCreatedState = await galleryCreated.json();
  const photoLocation = galleryCreatedState.entities?.find(item => item.name === "Photo location");
  let gallery = galleryCreatedState.locationPhotos?.filter(item => item.locationId === photoLocation?.id);
  check(galleryCreated.ok && photoLocation && gallery.length === 2 && gallery[0].label === "Building exterior", "Add Location saves labelled gallery images in order");
  const locationPhotoUrl = (id, size = "thumbnail", locationId = photoLocation.id) => `/api/location-photo?${new URLSearchParams({ locationId, id, size })}`;
  const firstThumb = await request(locationPhotoUrl(gallery[0].id), undefined, cookie), firstFull = await request(locationPhotoUrl(gallery[0].id, "full"), undefined, cookie);
  check(firstThumb.ok && firstFull.ok && (await sharp(Buffer.from(await firstThumb.arrayBuffer())).metadata()).width <= 320 && firstFull.headers.get("cache-control") === "private, no-store", "location gallery serves private optimized thumbnails and full photos");
  check((await request(locationPhotoUrl(gallery[0].id))).status === 401 && (await request(locationPhotoUrl(gallery[0].id, "full", location.id), undefined, cookie)).status === 404, "location images cannot be read anonymously or through another location");
  let locationEditVersion = photoLocation.editVersion;
  const locationUpdate = (entries, expected = gallery.map(({ id, label }) => ({ id, label }))) => ({ action: "update", type: "store", id: photoLocation.id, name: photoLocation.name, parentId: region.id, locationPhotos: entries, locationPhotoExpected: expected, expectedVersion: locationEditVersion });
  check((await locationUpload(locationUpdate([...gallery.map(({ id, label }) => ({ id, label })), ...[0,1,2].map(index => ({ uploadIndex: index, label: `Extra ${index}` }))]), 3)).ok, "Edit Location adds photos up to the five-image limit");
  const expandedGalleryState = await (await request("/api/state", undefined, cookie)).json();
  locationEditVersion = expandedGalleryState.entities.find(item => item.id === photoLocation.id).editVersion;
  gallery = expandedGalleryState.locationPhotos.filter(item => item.locationId === photoLocation.id);
  check(gallery.length === 5, "location gallery contains exactly five images");
  check((await request("/api/state", locationUpdate([...gallery.map(({ id, label }) => ({ id, label })), { id: gallery[0].id, label: "Sixth" }]), cookie)).status === 400, "server rejects a sixth location photo");
  const beforeRejectedLocationSave = fs.readdirSync(locationClientDirectory).length;
  check((await locationUpload(locationUpdate([{ uploadIndex: 0, label: "New" }], []))).status === 409 && fs.readdirSync(locationClientDirectory).length === beforeRejectedLocationSave, "stale location gallery saves are rejected and staged files removed");
  check((await locationUpload(locationUpdate([{ uploadIndex: 0, label: "Bad" }]), 1, cookie, origin, photoBytes, "image/gif")).status === 415, "unsupported location photo formats are rejected");
  const removedLocationPhoto = gallery[0].id;
  const remainingGallery = gallery.slice(1).reverse().map(({ id, label }) => ({ id, label }));
  const galleryReorder = await request("/api/state", locationUpdate(remainingGallery), cookie);
  gallery = (await galleryReorder.json()).locationPhotos.filter(item => item.locationId === photoLocation.id);
  check(galleryReorder.ok && gallery.length === 4 && gallery[0].id === remainingGallery[0].id && !fs.existsSync(path.join(locationClientDirectory, removedLocationPhoto + ".webp")), "reordering and removing location photos persists and cleans obsolete files");
  check(screen.onsignPlayerId === "player-1", "creating a screen validates and saves its player link");
  const detailsResponse = await request("/api/onsign?screenId=" + screen.id, undefined, cookie), details = await detailsResponse.json();
  check(detailsResponse.ok && details.player.isConnected && details.player.name === "Dubai Player", "screen details resolve the saved player ID");
  check(details.player.network[0].inet === "192.0.2.20", "device endpoint returns available network details");
  check(!JSON.stringify(details).includes("onsign-test-token"), "API credentials never appear in response data");
  const section = (name, extra = "", session = cookie) => request(`/api/onsign?screenId=${screen.id}&section=${name}${extra}`, undefined, session);
  const extra = await (await section("extended")).json();
  check(extra.values.serialNumber === "TEST-SERIAL-123" && extra.values.batteryLevel === 0 && extra.values.isUpdateLocked === false, "extended device fields preserve zero and false values");
  const alerts = await (await section("alerts")).json();
  check(alerts.nodes.length === 1 && alerts.pageInfo.hasNextPage, "related alert records use independent pagination");
  const nextAlerts = await (await section("alerts", "&after=next-alert")).json();
  check(nextAlerts.nodes[0].id === "alert-2", "related list cursors fetch the next page");
  const cachedAlerts = await (await section("alerts")).json();
  check(cachedAlerts.fetchedAt === alerts.fetchedAt, "reopening a section reuses its cached result");
  const refresh = await section("alerts", "&refresh=1"), freshAlerts = await refresh.json();
  check(refresh.ok && freshAlerts.nodes[0].id === "alert-1" && freshAlerts.fetchedAt !== alerts.fetchedAt,
    "refresh section fetches fresh information for the linked player");
  check((await (await section("alerts")).json()).fetchedAt === freshAlerts.fetchedAt, "refresh replaces the cached result for the section");
  const freshNextAlerts = await (await section("alerts", "&after=next-alert")).json();
  check(freshNextAlerts.nodes[0].id === "alert-2" && freshNextAlerts.fetchedAt !== nextAlerts.fetchedAt,
    "refresh expires cached later pages even when the cursor is unchanged");
  check((await section("alerts", "&refresh=0")).status === 400 && (await section("alerts", "&after=next-alert&refresh=1")).status === 400,
    "refresh requires a valid first-page section request");
  check((await section("alerts", "&refresh=1", "")).status === 401, "refresh requires authentication");
  for (const name of ["captures", "groups", "content"]) check((await section(name)).ok, `Admin can read ${name} for the linked player`);
  check((await section("content", "&loop=TRIGGER")).ok, "Admin can read trigger metadata without executing an action");
  check((await section("content", "&groupId=group-1")).ok, "linked group content passes membership validation");
  check((await section("content", "&groupId=foreign-group")).status === 404, "unrelated group content is blocked");
  check((await section("unknown")).status === 400 && (await section("content", "&loop=INVALID")).status === 400, "invalid detail section and loop options fail validation");
  check((await section("extended", "", "")).status === 401, "expanded information requires authentication");
  const update = async extra => {
    const openingState = await request("/api/state", undefined, cookie);
    assert.ok(openingState.ok);
    const { entities } = await openingState.json();
    const openingScreen = entities.find(item => item.id === screen.id);
    return request("/api/state", { action: "update", type: "screen", id: screen.id, name: screen.name, parentId: location.id, liveUrl: screen.liveUrl, expectedVersion: openingScreen.editVersion, ...extra }, cookie);
  };
  const otherBrand = await update({ onsignPlayerId: "other-brand-player" });
  check(otherBrand.status === 404 && (await otherBrand.json()).error.includes("OnSign"), "Admin cannot link a player outside the selected OnSign organization");
  await pool.query("UPDATE entities SET onsign_player_id = 'other-brand-player' WHERE id = $1", [screen.id]);
  check((await request("/api/onsign?screenId=" + screen.id, undefined, cookie)).status === 404, "legacy player links cannot expose details outside Sephora");
  await pool.query("UPDATE entities SET onsign_player_id = 'player-1' WHERE id = $1", [screen.id]);
  check((await update({ onsignPlayerId: "missing-player" })).status === 404, "linking a player outside the account is rejected");
  const afterRejected = (await (await request("/api/state", undefined, cookie)).json()).entities.find(item => item.id === screen.id);
  check(afterRejected.onsignPlayerId === "player-1" && afterRejected.liveUrl === screen.liveUrl, "failed linking preserves the existing player and preview");
  const updated = await update({ onsignPlayerId: "player-2" });
  check(updated.ok && (await updated.json()).entities.find(item => item.id === screen.id).onsignPlayerId === "player-2", "Admin can replace a player link");
  const disconnected = await (await request("/api/onsign?screenId=" + screen.id, undefined, cookie)).json();
  check(disconnected.player.isConnected === false, "disconnected status is not confused with an API error");
  check((await update({ onsignPlayerId: "" })).ok && (await request("/api/onsign?screenId=" + screen.id, undefined, cookie)).status === 409, "unlink removes device access while retaining the screen");
  check((await update({ onsignPlayerId: "player-1" })).ok, "player can be linked again");
  check((await request("/api/state", { action: "update", type: "screen", id: screen.id, name: screen.name, parentId: location.id, onsignPlayerId: "player-1" }, cookie, { Origin: "https://attacker.test" })).status === 403, "cross-origin player link writes are blocked");
  check((await request("/api/state", { action: "update", type: "country", id: country.id, name: country.name, onsignPlayerId: "player-1", expectedVersion: country.editVersion }, cookie)).status === 400, "only screens can be linked to players");
  await update({ onsignPlayerId: "player-1" });
  const unlinked = await create("screen", "Unlinked Screen", location.id);
  check((await request("/api/onsign?screenId=" + unlinked.id, undefined, cookie)).status === 409, "unlinked details have a helpful empty state");
  const shared = await create("screen", "Second display on same player", location.id, { onsignPlayerId: "player-1" });
  check(shared.onsignPlayerId === "player-1", "one player can be associated with multiple physical displays");
  const detailsPage = `/admin/screens/${encodeURIComponent(screen.id)}`;
  const page = await request(detailsPage, undefined, cookie), pageHtml = await page.text();
  check(page.ok && pageHtml.includes("Screen details") && pageHtml.includes("Dubai Screen") && pageHtml.includes("Back to screens"), "Admin can open the dedicated screen details page directly");
  const unlinkedPage = await request(`/admin/screens/${unlinked.id}`, undefined, cookie);
  check(unlinkedPage.ok && (await unlinkedPage.text()).includes("No OnSign player linked"), "unlinked screens have a full-page empty state");
  check((await request("/admin/screens/unknown-screen", undefined, cookie)).status === 404, "unknown screen details URLs return 404");
  check((await request(`/admin/screens/${location.id}`, undefined, cookie)).status === 404, "non-screen records cannot open a details page");
  check((await fetch(origin + detailsPage, { redirect: "manual" })).status === 307, "anonymous users cannot open device details pages");
  const createdController = await request("/api/users", { action: "create", name: "Test controller", email: "onsign-controller@example.test", role: "controller", password }, cookie);
  assert.ok(createdController.ok, "controller fixture can be created");
  const controllerLogin = await request("/api/auth/sign-in/email", { email: "onsign-controller@example.test", password });
  assert.ok(controllerLogin.ok, "controller fixture can sign in");
  const controllerCookie = controllerLogin.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  check((await request("/api/onsign?view=filters",undefined,controllerCookie)).status===403,"controller cannot read OnSign filter snapshots");
  check((await fetch(origin + detailsPage, { headers: { Cookie: controllerCookie }, redirect: "manual" })).status === 307, "Controller accounts cannot open Admin details pages");
  check((await section("extended", "", controllerCookie)).status === 403 && (await section("content", "", controllerCookie)).status === 403, "Controller accounts cannot read expanded information or content");
  check((await request(photoUrl(), undefined, controllerCookie)).status === 403 && (await upload({ ...photoUpdate, photoExpectedKey: key }, photoBytes, "image/png", controllerCookie)).status === 403, "Controller accounts cannot view or upload private screen photos");
  check((await request(locationPhotoUrl(gallery[0].id), undefined, controllerCookie)).status === 403 && (await locationUpload(locationUpdate([{ uploadIndex: 0, label: "Blocked" }]), 1, controllerCookie)).status === 403, "Controller accounts cannot view or upload private location photos");
  check((await request("/api/state", undefined, controllerCookie).then(response => response.json())).locationPhotos.length === 0, "Controller state omits private location photo metadata");
  check((await confirmDeletion(photoLocation.id)).ok && !fs.existsSync(path.join(locationClientDirectory, gallery[0].id + ".webp")), "deleting a location removes its gallery files");
  check((await request("/api/onsign?screenId=" + location.id, undefined, cookie)).status === 404, "locations cannot expose device information");
  await assert.rejects(() => pool.query("UPDATE entities SET onsign_player_id = 'bad id' WHERE id = $1", [screen.id])); checks++;
  check(true, "database enforces player ID constraints");
  await pool.query("ALTER TABLE entities RENAME COLUMN onsign_player_id TO onsign_player_health_fixture");
  try { check((await request("/api/health")).status === 503, "health detects a missing player-link migration"); }
  finally { await pool.query("ALTER TABLE entities RENAME COLUMN onsign_player_health_fixture TO onsign_player_id"); }
  check((await request("/api/health")).ok, "health recovers after the migration column is restored");
  await pool.query("ALTER TABLE entities RENAME COLUMN photo_key TO photo_key_health_fixture");
  try { check((await request("/api/health")).status === 503, "health detects a missing screen-photo migration"); }
  finally { await pool.query("ALTER TABLE entities RENAME COLUMN photo_key_health_fixture TO photo_key"); }
  check((await request("/api/health")).ok, "health recovers after restoring the photo metadata column");
  console.log(`${checks} OnSign server checks passed on an isolated PostgreSQL database.`);
  if (process.argv.includes("--ui")) {
    fs.rmSync(uiFinished, { force: true });
    console.log(`UI test server: ${origin}/login | onsign-admin@example.test | ${password}`);
    console.log(`Photo upload fixture: ${fixturePhoto}`);
    const deadline = Date.now() + 600000;
    while (Date.now() < deadline && !fs.existsSync(uiFinished)) await new Promise(resolve => setTimeout(resolve, 500));
    fs.rmSync(uiFinished, { force: true });
  }
} finally {
  await stopServer();
  await media?.dispose();
  await closeTestPool(pool);
  if (created) await adminPool.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  await closeTestPool(adminPool);
}
