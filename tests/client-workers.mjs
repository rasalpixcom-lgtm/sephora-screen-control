import assert from "node:assert/strict";
import { createRequire } from "node:module";
import vm from "node:vm";
import { build } from "esbuild";

const bundled = await build({
  stdin: {
    contents: 'export { startClientWorkers } from "./lib/client-workers"; export { withAlertWorkerSlot } from "./lib/client-worker-scope";',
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
      builder.onResolve({ filter: /^\.\/(database)$/ }, args => ({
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
            export class ServerDatabase {}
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
  lookups: 0,
  alertTicks: 0,
  closedAlertConnections: 0,
};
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
const { startClientWorkers, withAlertWorkerSlot } = bundledModule.exports;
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
assert.equal(fixture.alertTicks, 1, "only the WhatsApp manual delivery worker starts");
assert.equal(fixture.closedAlertConnections, 1, "the manual delivery worker releases its connection");
fixture.active = false;
await advance(16000);
const archived = { lookups: fixture.lookups, alertTicks: fixture.alertTicks };
await advance(30000);
assert.equal(fixture.lookups, archived.lookups);
assert.equal(fixture.alertTicks, archived.alertTicks);
fixture.active = true;
await advance(60000);
assert.ok(fixture.alertTicks > archived.alertTicks, "discovery restarts the manual delivery worker after reactivation");
console.log("PASS manual delivery worker stops and resumes with workspace lifecycle");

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
