import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import sharp from "sharp";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const output = new URL("../.server-runtime/preview-health-test.cjs", import.meta.url);
await fs.mkdir(new URL("../.server-runtime/", import.meta.url), { recursive: true });
await build({ stdin: { contents: 'export * from "./lib/preview-health"; export * from "./lib/preview-probe"; export * from "./lib/preview-health-server"; export { FRAME_TIMEOUT_MS } from "./lib/onsign-stream"; export { previewFingerprintForLink } from "./lib/preview-source"; export { default as PreviewIssues, previewChecksForInventory } from "./components/preview-issues";', resolveDir: process.cwd(), loader: "ts" }, outfile: fileURLToPath(output), platform: "node", format: "cjs", jsx: "automatic", bundle: true, external: ["sharp", "pg", "react", "lucide-react"] });
const { PreviewHealthChecker, CHECK_INTERVAL_MS, CHECK_TICK_MS, MAX_CHECK_CONCURRENCY, FRAME_TIMEOUT_MS, RESULT_MAX_AGE_MS, startPreviewHealthChecks, previewHealthSnapshot, probePreview, validatePreviewImage, previewFingerprintForLink, PreviewIssues, previewChecksForInventory } = createRequire(import.meta.url)(fileURLToPath(output));
let checks = 0;
const check = (condition, description) => { assert.ok(condition, description); checks++; };
const flush = () => new Promise(resolve => setImmediate(resolve));
const screens = Array.from({ length: 5 }, (_, index) => ({ id: String(index), liveUrl: `https://app.onsign.tv/embed/token-${index}` }));
let now = 1000;
const probes = [];
const observations = [];
const checker = new PreviewHealthChecker(token => {
  let resolve;
  const result = new Promise(done => { resolve = done; });
  const task = { token, resolve, cancelled: false }; probes.push(task);
  return { result, cancel: () => { task.cancelled = true; resolve({ received: false, at: now }); } };
}, () => now, result => observations.push(result));

async function verifyOutageCapacity(screenCount, socketCap, keepFresh) {
  let simulatedAt = 0;
  let peak = 0;
  const running = new Set();
  const visits = new Map();
  const outage = new PreviewHealthChecker(() => {
    let resolve;
    const result = new Promise(done => { resolve = done; });
    const task = { resolve, deadline: simulatedAt + FRAME_TIMEOUT_MS };
    running.add(task);
    peak = Math.max(peak, running.size);
    return { result, cancel: () => running.delete(task) };
  }, () => simulatedAt, ({ screenId }) => visits.set(screenId, (visits.get(screenId) ?? 0) + 1));
  const inventory = Array.from({ length: screenCount }, (_, index) => ({ id: String(index), liveUrl: `https://app.onsign.tv/embed/outage-${index}` }));
  outage.sync(inventory);
  try {
    // Tick before settling timed-out tasks to include the potential extra wait per wave.
    const firstSweep = Math.ceil(screenCount / socketCap) * (FRAME_TIMEOUT_MS + CHECK_TICK_MS);
    for (; simulatedAt <= RESULT_MAX_AGE_MS * 4; simulatedAt += CHECK_TICK_MS) {
      outage.pump();
      for (const task of running) {
        if (task.deadline > simulatedAt) continue;
        running.delete(task);
        task.resolve({ received: false, at: simulatedAt });
      }
      await flush();
      if (keepFresh && simulatedAt >= firstSweep) {
        assert.ok(outage.snapshot().every(check => check.status === "unavailable"), `all ${screenCount} outage observations stay current at ${simulatedAt}ms`);
      }
    }
    check(peak === socketCap && peak <= MAX_CHECK_CONCURRENCY, `${screenCount} timeout-length probes respect the per-client socket limit`);
    check(visits.size === screenCount && [...visits.values()].every(count => count >= 2), `all ${screenCount} feeds are checked repeatedly despite a saturated queue`);
    if (!keepFresh) check(outage.snapshot().some(check => check.status === "unknown"), "over-capacity observations expire instead of claiming to be current");
  } finally { outage.stop(); }
}

async function verifyQueueExpansion() {
  let simulatedAt = 0;
  const started = [];
  const queue = new PreviewHealthChecker(token => {
    started.push(token);
    return { result: Promise.resolve({ received: true, at: simulatedAt }), cancel() {} };
  }, () => simulatedAt);
  const existing = { id: "existing", liveUrl: "https://app.onsign.tv/embed/existing" };
  try {
    queue.sync([existing]);
    queue.pump();
    await flush();
    simulatedAt = 30_000;
    const additions = Array.from({ length: 199 }, (_, index) => ({ id: String(index), liveUrl: `https://app.onsign.tv/embed/new-${index}` }));
    queue.sync([existing, ...additions]);
    queue.pump();
    check(started[1] === "existing", "a larger inventory advances overdue checks ahead of newly added feeds");
  } finally { queue.stop(); }
}

function verifyDisabledWorkers() {
  const flags = ["PREVIEW_WORKER_DISABLED", "PREVIEW_HEALTH_DISABLED"];
  const previous = new Map([...flags, "DATABASE_URL"].map(key => [key, process.env[key]]));
  try {
    delete process.env.DATABASE_URL;
    for (const flag of flags) {
      for (const key of flags) delete process.env[key];
      process.env[flag] = "true";
      const service = startPreviewHealthChecks();
      check(!service.timer && !previewHealthSnapshot().inventoryError, `${flag} prevents worker startup and snapshot-triggered reads`);
      check(service.checker.snapshotFor(screens).every(screen => screen.status === "unknown"), `${flag} preserves an honest unknown result for unprobed screens`);
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
async function verifyControllerSources() {
  const checkedAt = new Date(now).toISOString();
  const buildScreen = liveUrl => ({ id: "controller-screen", name: "Controller screen", type: "screen", parentId: null, liveUrl,
    previewSourceFingerprint: previewFingerprintForLink(liveUrl), isDemo: 0, createdAt: checkedAt });
  const oldScreen = buildScreen("https://app.onsign.tv/embed/original-controller-preview");
  const changedScreen = buildScreen("https://app.onsign.tv/embed/replacement-controller-preview");
  const checker = new PreviewHealthChecker(() => ({ result: Promise.resolve({ received: false, at: now }), cancel() {} }), () => now);
  const observed = async screen => {
    checker.sync([screen]);
    checker.pump();
    await flush();
    return { clientId: "sephora", checks: checker.snapshot(), checkedAt, inventoryAt: checkedAt, inventoryError: false, persistenceError: false };
  };
  const render = (screen, health) => renderToStaticMarkup(createElement(PreviewIssues, {
    clientId: "sephora", health, entities: [screen], busy: false, error: "", onDisplayChange() {},
  }));
  const wallDisabled = html => /<button class="ctrl-open-wall" disabled/.test(html);
  try {
    const oldResult = await observed(oldScreen);
    const newResult = await observed(changedScreen);
    const checksFor = (screen, health) => previewChecksForInventory([screen], health, "sephora")?.checks;
    check(checksFor(changedScreen, oldResult)?.size === 0, "the Controller badge excludes outages from a replaced link");
    check(checksFor(changedScreen, newResult)?.get(changedScreen.id)?.status === "unavailable", "the Controller badge includes an outage for the current link");
    check(checksFor(buildScreen(null), oldResult)?.size === 0, "the Controller badge excludes outages after a preview link is removed");
    check(checksFor(changedScreen, { ...newResult, clientId: "other-client" }) === undefined, "the Controller badge waits for current workspace results");
    check(wallDisabled(render(changedScreen, oldResult)), "new Controller inventory cannot inherit an older unavailable result for the same screen");
    check(wallDisabled(render(oldScreen, newResult)), "new Controller health cannot be attached to older inventory while that poll catches up");
    check(!wallDisabled(render(changedScreen, newResult)), "a matching unavailable preview in the same workspace enables Show issues on wall");
    check(wallDisabled(render(changedScreen, { ...newResult, clientId: "other-client" })), "Controller ignores checks from a different workspace");
    check(wallDisabled(render(buildScreen(null), oldResult)) && wallDisabled(render(buildScreen("https://example.test/preview"), oldResult)),
      "removing a preview link or using an unsupported provider cannot retain an old outage on the Controller");
    check(oldResult.checks[0].sourceFingerprint === oldScreen.previewSourceFingerprint && !JSON.stringify(oldResult).includes("original-controller-preview"),
      "the Controller health result exposes a fingerprint without the token or URL");
  } finally { checker.stop(); }
}

try {
  checker.sync([...screens, { id: "missing", liveUrl: null }, { id: "other", liveUrl: "https://example.test/embed/url" }]);
  const status = id => checker.snapshot().find(item => item.screenId === id);
  check(status("missing").status === "no_link", "missing URLs are distinguished from unavailable images");
  check(status("other").status === "unsupported", "non-OnSign URLs are not contacted");
  check(status("0").status === "unknown", "unchecked previews never appear healthy");
  checker.pump(); check(probes.length === 3, "queue caps concurrent sockets at three");
  checker.pump(); check(probes.length === 3, "repeated ticks cannot duplicate active checks");
  check(status("0").status === "checking" && status("4").status === "unknown", "queued and active checks remain distinct");
  probes[0].resolve({ received: true, at: now }); await flush();
  check(status("0").status === "available" && !!status("0").lastImageAt, "decoded image records receipt time and availability");
  check(checker.snapshotFor([screens[0]]).length === 1 && checker.snapshotFor([screens[0]])[0].status === "available", "scoped monitor checks include only requested screens");
  check(checker.snapshotFor([{...screens[0],liveUrl:"https://app.onsign.tv/embed/replaced-source"}])[0].status === "unknown", "monitor counts cannot reuse a healthy result from a replaced preview source");
  check(checker.snapshotFor([{...screens[0],liveUrl:null}])[0].status === "no_link" && checker.snapshotFor([{...screens[0],liveUrl:"https://example.test/preview"}])[0].status === "unsupported", "monitor counts classify current link configuration before inventory refresh");
  check(checker.snapshot().length === 7 && status("0").status === "available", "scoped monitor reads cannot reset the global checker inventory");
  checker.pump(); check(probes.length === 4 && probes[3].token === "token-3", "queue fills freed capacity fairly");
  probes[1].resolve({ received: false, at: now }); await flush();
  check(status("1").status === "unavailable" && status("1").lastImageAt === null, "failed check does not invent an image");
  check(observations.some(result => result.screenId === "0" && result.received) && observations.some(result => result.screenId === "1" && !result.received), "completed checks publish persistence observations without preview URLs");
  checker.pump(); check(probes.length === 5, "all inventory screens eventually enter the queue");
  for (const task of probes.slice(2)) task.resolve({ received: true, at: now }); await flush();
  checker.pump(); check(probes.length === 5, "completed previews are not hammered between scheduled checks");
  now += CHECK_INTERVAL_MS; checker.pump();
  check(probes.length === 8, "checks resume after the recheck interval");
  check(status("1").status === "unavailable", "known warning remains while rechecking");
  probes[6].resolve({ received: true, at: now }); await flush();
  check(status("1").status === "available", "successful subsequent check removes the warning");
  probes[5].resolve({ received: false, at: now }); await flush();
  check(status("0").status === "unavailable" && !!status("0").lastImageAt, "failure retains historical image timestamp");
  now += RESULT_MAX_AGE_MS + 1;
  check(status("0").status === "unknown", "outdated observations are no longer presented as current failures");
  check(checker.snapshotFor([screens[0]])[0].status === "unknown", "stale preview observations become checking in scoped monitor data");
  const old = probes[7];
  checker.sync([{ ...screens[2], liveUrl: "https://app.onsign.tv/embed/new-token" }]); await flush();
  check(old.cancelled, "changed links cancel obsolete connections");
  check(checker.snapshot().length === 1 && status("2").status === "unknown" && !status("2").lastImageAt, "changed URLs and deleted screens cannot retain old results");
  checker.pump(); check(probes.at(-1).token === "new-token", "changed link is checked without waiting for old deadline");
  checker.stop(); await flush();
  check(probes.at(-1).cancelled && checker.snapshot().length === 0, "shutdown closes pending checks and ignores their results");
  await verifyOutageCapacity(47, 16, true);
  await verifyOutageCapacity(120, 40, true);
  await verifyOutageCapacity(200, MAX_CHECK_CONCURRENCY, true);
  await verifyOutageCapacity(320, MAX_CHECK_CONCURRENCY, false);
  await verifyQueueExpansion();
  verifyDisabledWorkers();
  await verifyControllerSources();

  const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "black" } }).jpeg().toBuffer();
  const bytes = jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength);
  await validatePreviewImage(bytes); checks++;
  await assert.rejects(validatePreviewImage(new Uint8Array([255, 216, 255, 217]).buffer)); checks++;
  await assert.rejects(validatePreviewImage(new Uint8Array([1, 2, 3]).buffer)); checks++;
  let socket;
  const factory = url => (socket = { url, binaryType: "blob", readyState: 1, sent: [], closed: false, send(message) { this.sent.push(JSON.parse(message)); }, close() { this.closed = true; this.readyState = 3; } });
  const live = probePreview("test-token", { createSocket: factory, timeoutMs: 1000 });
  socket.onopen(); check(socket.url === "wss://app.onsign.tv/livews", "probe only connects to fixed provider endpoint");
  check(socket.sent[0].data.originalRes === false, "probe requests reduced-resolution preview");
  await socket.onmessage({ data: JSON.stringify({ t: "live-view:image", binaryField: "buffer", id: 2, data: {} }) });
  await socket.onmessage({ data: bytes });
  check((await live.result).received && socket.closed, "valid black image counts and the probe socket is immediately released");
  const cancelled = probePreview("test-token", { createSocket: factory }); cancelled.cancel();
  check(!(await cancelled.result).received && socket.closed, "probe cancellation closes socket and settles once");
  const timeout = probePreview("test-token", { createSocket: factory, timeoutMs: 20 });
  // Keep this test process alive while production timers are deliberately unreferenced.
  const hold = setTimeout(() => {}, 100);
  check(!(await timeout.result).received && socket.closed, "missing image deadline frees connection"); clearTimeout(hold);
  console.log(`${checks} server preview health checks passed.`);
} finally { checker.stop(); await fs.unlink(output).catch(() => {}); }
