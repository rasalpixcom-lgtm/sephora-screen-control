import assert from "node:assert/strict";
import { createRequire } from "node:module";
import vm from "node:vm";
import { build } from "esbuild";

const bundled = await build({
  stdin: {
    contents: 'export { startClientWorkers } from "./lib/client-workers"; export { startPreviewHealthChecks } from "./lib/preview-health-server"; export { runWithWorkspace } from "./lib/client-workspace"; export { withAlertWorkerSlot } from "./lib/client-worker-scope";',
    resolveDir: process.cwd(),
    loader: "ts",
  },
  platform: "node",
  format: "cjs",
  bundle: true,
  write: false,
  packages: "external",
  plugins: [{
    name: "worker-fixture",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/(database|preview-incidents|preview-probe)$/ }, args => ({
        path: args.path,
        namespace: "worker-fixture",
      }));
      builder.onLoad({ filter: /.*/, namespace: "worker-fixture" }, ({ path }) => {
        const modules = {
          "./database": `
            import { activeClientId } from "./lib/client-workspace";
            export function getPool(clientId = activeClientId(), purpose = "application") {
              return {
                async query(sql) {
                  if (clientId !== "sephora" || purpose !== "worker-discovery") {
                    throw new Error("Worker lookup requires its own shared pool, including for archived roles.");
                  }
                  if (sql.includes("FROM clients WHERE id=")) {
                    workerFixture.lookups++;
                    return { rows: workerFixture.active ? [workerFixture.workspace] : [] };
                  }
                  if (sql.includes("FROM clients WHERE archived_at IS NULL")) {
                    return { rows: workerFixture.active ? [workerFixture.workspace] : [] };
                  }
                  if (sql.includes("FROM pg_roles")) return { rowCount: 1 };
                  throw new Error("Unexpected discovery SQL");
                },
                async connect() {
                  if (clientId !== workerFixture.workspace.id || purpose !== "alert-delivery") {
                    throw new Error("Notification workers require a dedicated pool for their own workspace.");
                  }
                  workerFixture.alertTicks++;
                  return {
                    query: async () => ({ rows: [{ locked: false }] }),
                    release(discard) {
                      if (discard === true) workerFixture.closedAlertConnections++;
                    },
                  };
                },
              };
            }
            export const database = () => ({
              prepare: () => ({
                all: async () => ({ results: [{ id: "one", liveUrl: "https://app.onsign.tv/embed/test-worker" }] }),
              }),
            });
            export class ServerDatabase {}
          `,
          "./preview-incidents": `
            export function reconcilePreviewInventory() {
              workerFixture.reconciliations++;
              return workerFixture.reconciliations === 1 ? workerFixture.blockedHistory : Promise.resolve();
            }
            export async function recordPreviewResult() {}
            export function previewSourceFingerprint(token) { return token; }
          `,
          "./preview-probe": `
            export function probePreview() {
              workerFixture.probes++;
              return { result: Promise.resolve({ received: true, at: Date.now() }), cancel() {} };
            }
          `,
        };
        return { contents: modules[path], loader: "ts", resolveDir: process.cwd() };
      });
    },
  }],
});

let now = 1000, sequence = 0;
const timers = new Map();
const fixture = {
  active: true,
  workspace: { id: "fixture", name: "Fixture" },
  probes: 0,
  lookups: 0,
  alertTicks: 0,
  closedAlertConnections: 0,
  reconciliations: 0,
  blockedHistory: null,
};
let rejectHistory;
fixture.blockedHistory = new Promise((_, reject) => { rejectHistory = reject; });
const bundledModule = { exports: {} };
const context = vm.createContext({
  module: bundledModule,
  exports: bundledModule.exports,
  require: createRequire(import.meta.url),
  process: { env: {} },
  URL,
  console: { error() {} },
  workerFixture: fixture,
  Date: class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  },
  setTimeout(callback, milliseconds) {
    const timer = { order: sequence++, at: now + milliseconds, callback, unref() {} };
    timers.set(timer, timer);
    return timer;
  },
  clearTimeout(timer) { timers.delete(timer); },
});
vm.runInContext(bundled.outputFiles[0].text, context);
const { startClientWorkers, startPreviewHealthChecks, runWithWorkspace, withAlertWorkerSlot } = bundledModule.exports;
const flush = () => new Promise(resolve => setImmediate(resolve));
async function advance(milliseconds) {
  const end = now + milliseconds;
  for (;;) {
    const timer = [...timers.values()]
      .filter(item => item.at <= end)
      .sort((a, b) => a.at - b.at || a.order - b.order)[0];
    if (!timer) break;
    timers.delete(timer);
    now = timer.at;
    timer.callback();
    await flush();
  }
  now = end;
}

startClientWorkers();
await flush();
const preview = runWithWorkspace(fixture.workspace, startPreviewHealthChecks);
assert.equal(preview.checker.snapshot()[0].status, "available");
assert.equal(fixture.alertTicks, 2, "discovery starts both alert workers");
assert.equal(fixture.closedAlertConnections, 2, "automatic alerts do not keep per-workspace connections open between ticks");
assert.equal(fixture.reconciliations, 1);
await advance(185000);
assert.equal(fixture.reconciliations, 1, "a pending history rebuild cannot overlap itself");
assert.ok(fixture.probes >= 4, "preview probes continue even when history remains pending past freshness");
assert.equal(preview.checker.snapshot()[0].status, "available");
rejectHistory(new Error("fixture history failure"));
await flush();
assert.equal(preview.inventoryError, false, "history errors are separate from loading inventory");
assert.equal(preview.persistenceError, true);
await advance(16000);
assert.ok(fixture.reconciliations > 1, "a failed reconciliation can retry");
assert.equal(preview.persistenceError, false);

fixture.active = false;
await advance(16000);
assert.equal(preview.timer, undefined);
assert.equal(preview.checker.snapshot().length, 0);
const archived = { lookups: fixture.lookups, alertTicks: fixture.alertTicks, probes: fixture.probes };
await advance(30000);
assert.equal(fixture.lookups, archived.lookups, "archived workspaces lose all three worker timers");
assert.equal(fixture.alertTicks, archived.alertTicks);
assert.equal(fixture.probes, archived.probes);

fixture.active = true;
await advance(60000);
assert.ok(fixture.alertTicks > archived.alertTicks, "discovery restarts the notification workers after reactivation");
assert.ok(fixture.probes > archived.probes, "discovery restarts preview probes after reactivation");
console.log("PASS preview cadence survives slow reconciliation and all three workers stop and resume with workspace lifecycle");

let releaseAlerts;
const heldAlerts = new Promise(resolve => { releaseAlerts = resolve; });
let activeAlerts = 0;
let maxActiveAlerts = 0;
const jobs = Array.from({ length: 74 }, (_, index) => withAlertWorkerSlot(async () => {
  activeAlerts++;
  maxActiveAlerts = Math.max(maxActiveAlerts, activeAlerts);
  try {
    await heldAlerts;
    if (index === 0) throw new Error("fixture delivery failure");
    return index;
  } finally {
    activeAlerts--;
  }
}));
const finished = Promise.allSettled(jobs);
await flush();
const initialConcurrency = activeAlerts;
releaseAlerts();
const outcomes = await finished;
assert.equal(initialConcurrency, 8, "two providers across 37 workspaces share eight alert worker slots");
assert.equal(maxActiveAlerts, 8);
assert.equal(outcomes[0].status, "rejected");
assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 73, "a delivery failure does not strand queued jobs");
console.log("PASS automatic alert jobs share a connection limit across workspaces");
