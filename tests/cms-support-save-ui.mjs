import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";

const mocks = {
  react: "export const useState=hooks.state,useRef=value=>hooks.state(()=>({current:value}))[0],useMemo=compute=>compute(),useCallback=callback=>callback,useEffect=hooks.effect;",
  "react/jsx-runtime": "export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment='fragment';",
  "lucide-react": "export const ArrowLeft='arrow-left',Download='download',Plus='plus',RefreshCw='refresh';",
  "@/lib/client-fetch": "export const clientFetch=testFetch;",
};
const { outputFiles } = await build({
  entryPoints: ["components/cms-support-panel.tsx"], bundle: true, format: "cjs", platform: "node",
  write: false, loader: { ".css": "empty" },
  plugins: [{ name: "cms-save-test", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "fixture" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }],
});
const children = item => Array.isArray(item) ? item.flatMap(children) : item?.props ? [item, ...children(item.props.children)] : [];
const text = item => Array.isArray(item) ? item.map(text).join("") : item?.props ? text(item.props.children) : typeof item === "string" || typeof item === "number" ? String(item) : "";

const slots = [], mountEffects = [], writes = [];
const created = new Map();
let cursor, mounted = false, detailReads = 0;
let currentRecord, pendingRefresh, lastEdit, dropEditResponse = false;
let listFixture = false;
const effectSlots = new Map();
const hooks = {
  state(initial) {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
    return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
  },
  effect(callback, deps) {
    if (!listFixture) {
      if (!mounted) mountEffects.push(callback);
      return;
    }
    const index = cursor++;
    const previous = effectSlots.get(index);
    if (previous?.deps && deps?.every((item, position) => Object.is(item, previous.deps[position]))) return;
    mountEffects.push(() => {
      previous?.cleanup?.();
      effectSlots.set(index, { deps, cleanup: callback() });
    });
  },
};
async function testFetch(path, request = {}) {
  const url = new URL(path, "http://127.0.0.1");
  assert.equal(url.pathname, "/api/cms-support");
  if (request.method === "POST") {
    const body = JSON.parse(request.body);
    writes.push(body);
    if (body.action === "finalize") {
      if (body.id !== currentRecord.id || body.version !== currentRecord.version) {
        return Response.json({ error: "This update changed elsewhere. Reopen it before editing." }, { status: 409 });
      }
      const report = { id: "report-1", revision: 1, createdAt: "2026-11-26T08:00:00Z" };
      currentRecord = { ...currentRecord, reports: [report] };
      return Response.json({ reportId: report.id });
    }
    const existing = body.action === "create" ? created.get(body.createKey) : undefined;
    if (existing) return Response.json({ id: existing.id, version: existing.version, record: existing });
    if (body.action === "update" && body.version !== currentRecord.version) {
      if (body.updateKey && JSON.stringify(body) === JSON.stringify(lastEdit)) return Response.json({ record: currentRecord });
      return Response.json({ error: "This update changed elsewhere. Reopen it before editing." }, { status: 409 });
    }
    const linkedDetails = body.action === "update" && currentRecord?.linkedPlaybackPeriod
      ? { linkedPlaybackPeriod: currentRecord.linkedPlaybackPeriod, linkedScreenIds: currentRecord.linkedScreenIds }
      : {};
    currentRecord = {
      id: body.id ?? "saved-update-" + (created.size + 1), version: "version-" + writes.length, hasImage: false, reports: [],
      createdAt: "2026-11-26T08:00:00Z", updatedAt: "2026-11-26T08:00:00Z", updatedBy: "fixture@example.test",
      payload: { ...body.payload, screens: body.payload.screens.map(row => ({ ...row, screenName: "Fixture screen", location: "Fixture store", region: "Fixture region", country: "Fixture country" })) },
      ...linkedDetails,
    };
    if (body.action === "create") created.set(body.createKey, currentRecord);
    else if (body.action === "update") lastEdit = body;
    if (writes.length === 1) throw new Error("Connection closed after saving the record.");
    if (body.action === "update" && dropEditResponse) {
      dropEditResponse = false;
      throw new Error("Connection closed after editing the record.");
    }
    return Response.json({ id: currentRecord.id, version: currentRecord.version, record: currentRecord });
  }
  if (url.searchParams.has("id")) {
    if (url.searchParams.get("id") === "11111111-1111-1111-1111-111111111111") {
      return Response.json({ error: "This linked update no longer exists." }, { status: 404 });
    }
    detailReads++;
    const snapshot = currentRecord;
    return new Promise(resolve => {
      pendingRefresh = {
        signal: request.signal,
        finish: () => resolve(Response.json({ record: snapshot })),
        fail: () => resolve(Response.json({ error: "Detail refresh failed." }, { status: 503 })),
      };
    });
  }
  if (!listFixture) return Response.json({ updates: [], total: 0, countries: [], locations: [] });
  if (url.searchParams.get("page") === "2" || url.searchParams.get("search")) {
    return Response.json({ error: "Content updates fixture outage." }, { status: 503 });
  }
  const row = { id: "page-one", contentName: "Page one fixture", category: "Fixture", playbackStatus: "Upcoming",
    playbackStart: "2026-12-09", playbackEnd: "2026-12-20", screens: 1, scheduled: 0, reports: 0 };
  return Response.json({ updates: [row], total: 26, countries: [], locations: [] });
}
const ignore = () => {};
const context = vm.createContext({
  module: { exports: {} }, hooks, testFetch, AbortController, URLSearchParams, clearTimeout, crypto,
  window: { location: { search: "" }, addEventListener: ignore, removeEventListener: ignore, setInterval: ignore, clearInterval: ignore, setTimeout: callback => callback() },
  document: { addEventListener: ignore, removeEventListener: ignore },
});
vm.runInContext(outputFiles[0].text, context);

const entities = [
  { id: "country", type: "country", name: "Fixture country", parentId: null },
  { id: "region", type: "region", name: "Fixture region", parentId: "country" },
  { id: "store", type: "store", name: "Fixture store", parentId: "region" },
  { id: "screen", type: "screen", name: "Fixture screen", parentId: "store" },
];
function render() {
  cursor = 0;
  return children(context.module.exports.default({ entities, members: [], refreshKey: 0 }));
}
function find(type, match) {
  const node = render().find(item => item.type === type && match(item));
  assert.ok(node, "Expected to find " + type);
  return node;
}
const button = name => find("button", item => text(item) === name);
const input = name => children(find("label", item => text(item).trim() === name)).find(node => node.type === "input");
const setName = value => input("Content name").props.onChange({ target: { value } });
const settle = () => new Promise(resolve => setImmediate(resolve));
async function save() {
  find("form", item => typeof item.props.onSubmit === "function").props.onSubmit({ preventDefault: ignore });
  await settle();
}

render();
mounted = true;
for (const effect of mountEffects) effect();
await settle();

assert.equal(button("Add update").props.disabled, false);
button("Add update").props.onClick();
setName("First fixture update");
button("Add matching screens (1)").props.onClick();
await save();
assert.equal(writes.length, 1);
assert.match(writes[0].createKey, /^[a-f0-9]{32}$/);
assert.ok(render().some(item => item.type === "form"), "the user can retry after a response is lost");
await save();
const savedView = render();
assert.equal(writes.length, 2);
assert.equal(writes[0].createKey, writes[1].createKey);
assert.equal(created.size, 1);
assert.equal(savedView.some(item => item.type === "form"), false, "a successful retry leaves the form");
assert.equal(detailReads, 0, "save opens the returned record without another network request");

find("button", item => item.props["aria-label"] === "Refresh content update").props.onClick();
assert.equal(detailReads, 1);
button("Edit").props.onClick();
assert.equal(pendingRefresh.signal.aborted, true, "beginning an edit cancels the earlier refresh");
setName("Revised fixture update");
await save();
assert.equal(writes.length, 3);
assert.equal(writes[2].action, "update");
assert.equal(writes[2].id, "saved-update-1");
assert.equal(writes[2].version, "version-1");
pendingRefresh.finish();
await settle();
assert.ok(render().some(item => item.type === "h2" && text(item).includes("Revised fixture update")));
assert.equal(render().some(item => item.type === "form"), false);
assert.equal(detailReads, 1);

button("Content updates").props.onClick();
button("Add update").props.onClick();
setName("Separate fixture update");
button("Add matching screens (1)").props.onClick();
assert.equal(input("Playback start").props.readOnly, false, "standalone CMS dates remain editable");
await save();
assert.equal(writes.length, 4);
assert.notEqual(writes[3].createKey, writes[0].createKey);
assert.equal(created.size, 2);

currentRecord = {
  ...currentRecord,
  linkedPlaybackPeriod: { playbackStart: "2026-12-09", playbackEnd: "2026-12-20" },
  linkedScreenIds: ["screen"],
  payload: {
    ...currentRecord.payload,
    contentAssetId: "11111111-1111-1111-1111-111111111111",
    videoUrl: "https://media.example.test/for-the-client.mp4",
    playbackStart: "2026-12-10", playbackEnd: "2026-12-21", scheduledAt: "2026-12-10T08:00:00Z",
    requestNotes: "Use the evening rotation.",
    screens: currentRecord.payload.screens.map(row => ({ ...row, scheduling: "Scheduled", playback: "Verified", checkedAt: "2026-12-10T09:00:00Z", remarks: "Staff remarks" })),
  },
};
find("button", item => item.props["aria-label"] === "Refresh content update").props.onClick();
pendingRefresh.finish();
await settle();
assert.equal(button("Finalize report").props.disabled, true);
assert.equal(button("Preview PDF").props.disabled, true);
assert.equal(button("Export filtered PDF").props.disabled, true);
const submittedVideo = render().find(item => item.props.label === "Submitted video");
assert.equal(submittedVideo?.props.url, "/api/content-media/11111111-1111-1111-1111-111111111111");
assert.equal(find("a", item => text(item) === "Download submitted video").props.href, submittedVideo.props.url + "?download=1");
assert.equal(find("a", item => text(item) === "Open video linked in new PDFs").props.href, currentRecord.payload.videoUrl);
assert.ok(render().some(item => item.type === "p" && text(item).includes("Use the evening rotation.")));
assert.ok(render().some(item => item.type === "span" && text(item) === "Scheduling completed (GST)"));
button("Edit").props.onClick();
assert.equal(input("Playback start").props.readOnly, true);
assert.equal(input("Playback end").props.readOnly, true);
assert.equal(button("Save update").props.disabled, true);
button("Restore request dates").props.onClick();
assert.equal(input("Playback start").props.value, "2026-12-09");
assert.equal(input("Playback end").props.value, "2026-12-20");
assert.equal(button("Save update").props.disabled, false);
await save();
assert.equal(writes.length, 5);
assert.equal(writes[4].payload.scheduledAt, "");
assert.deepEqual(JSON.parse(JSON.stringify(writes[4].payload.screens[0])), {
  screenId: "screen", network: "Not checked", scheduling: "Pending", playback: "Not verified", checkedAt: "", remarks: "Staff remarks",
});
assert.equal(button("Finalize report").props.disabled, false);
assert.match(find("a", item => text(item) === "Preview PDF").props.href, /\/api\/cms-support\/pdf\?id=/);
assert.match(find("a", item => text(item) === "Export filtered PDF").props.href, /filtered=1/);
assert.ok(render().some(item => item.type === "span" && text(item) === "Scheduling recorded (GST)"));
button("Edit").props.onClick();
assert.equal(input("Playback start").props.readOnly, true, "synchronized client request dates stay locked");
assert.equal(find("select", item => item.props["aria-label"] === "scheduling for Fixture screen").props.disabled, false);

dropEditResponse = true;
setName("CMS edit whose response is lost");
const writesBeforeLoss = writes.length;
await save();
assert.equal(writes.length, writesBeforeLoss + 2, "the panel retries the edit after a lost response");
assert.match(writes.at(-1).updateKey, /^[a-f0-9]{32}$/);
assert.deepEqual(writes.at(-1), writes.at(-2), "the retry carries the exact original edit and version");
assert.equal(render().some(item => item.type === "form"), false);
assert.ok(render().some(item => item.type === "h2" && text(item) === "CMS edit whose response is lost"));

const confirmationPanel = () => render().find(item => item.props["aria-label"] === "Confirm report");
button("Finalize report").props.onClick();
assert.ok(confirmationPanel());
const writesBeforeEdit = writes.length;
button("Edit").props.onClick();
assert.equal(confirmationPanel(), undefined, "editing closes the report confirmation");
assert.equal(render().some(item => item.type === "button" && text(item) === "Finalize report"), false);
setName("Revision after leaving confirmation");
assert.equal(input("Content name").props.value, "Revision after leaving confirmation");
assert.equal(writes.length, writesBeforeEdit, "editing with a prior confirmation creates no finalized report");
await save();
assert.equal(currentRecord.payload.contentName, "Revision after leaving confirmation");

button("Finalize report").props.onClick();
assert.ok(confirmationPanel());
currentRecord = { ...currentRecord, version: "refreshed-for-finalization" };
find("button", item => item.props["aria-label"] === "Refresh content update").props.onClick();
assert.equal(confirmationPanel(), undefined, "refresh closes the confirmation before its response arrives");
assert.equal(button("Finalize report").props.disabled, true, "a new confirmation waits for refresh to finish");
pendingRefresh.finish();
await settle();
assert.equal(confirmationPanel(), undefined, "a refreshed record requires a fresh confirmation");
assert.equal(button("Finalize report").props.disabled, false);

button("Finalize report").props.onClick();
const confirm = children(confirmationPanel()).find(item => item.type === "button" && text(item) === "Finalize report");
confirm.props.onClick();
await settle();
assert.deepEqual(writes.at(-1), { action: "finalize", id: currentRecord.id, version: "refreshed-for-finalization" });
pendingRefresh.fail();
await settle();
assert.equal(confirmationPanel(), undefined);
assert.ok(render().some(item => item.props.role === "alert" && text(item) === "Detail refresh failed."));
assert.ok(render().some(item => item.props.role === "status" && text(item) === "Report finalized."));
assert.ok(!render().some(item => text(item) === "No report finalized yet."));
assert.match(find("a", item => text(item) === "Download PDF").props.href, /reportId=report-1/);

find("button", item => item.props["aria-label"] === "Refresh content update").props.onClick();
pendingRefresh.finish();
await settle();
assert.ok(!render().some(item => text(item) === "Report finalized."));
assert.equal(render().filter(item => item.type === "a" && text(item) === "Download PDF").length, 1);
assert.match(find("a", item => text(item) === "Download PDF").props.href, /reportId=report-1/);
console.log("CMS closes stale confirmations and keeps a saved report downloadable through a failed detail refresh.");

button("Edit").props.onClick();
currentRecord = { ...currentRecord, version: "edited-by-another-staff-member" };
setName("Keep these local changes");
const writesBeforeConflict = writes.length;
await save();
assert.equal(writes.length, writesBeforeConflict + 1, "a version conflict is not automatically retried");
assert.equal(input("Content name").props.value, "Keep these local changes");
assert.ok(render().some(item => item.props.role === "alert" && text(item).includes("This update changed elsewhere")));
console.log("CMS create and edit retries, conflict preservation, locked playback dates, and restoring PDF actions after date repair passed.");

listFixture = true;
slots.length = mountEffects.length = 0;
async function commitListEffects() {
  render();
  for (const effect of mountEffects.splice(0)) effect();
  await settle();
}
const shows = (value) => render().some(item => text(item) === value);
await commitListEffects();
assert.equal(shows("Page one fixture"), true);
button("Next").props.onClick();
assert.equal(shows("Page one fixture"), false, "changing the page hides mismatched rows before the request starts");
await commitListEffects();
assert.equal(shows("Page 2"), true);
assert.equal(shows("Content updates fixture outage."), true);
assert.equal(shows("Page one fixture"), false, "the failed page has no stale rows");
assert.equal(shows("26 updates"), false);
assert.equal(shows("View"), false);
assert.equal(button("Next").props.disabled, true);
button("Previous").props.onClick();
await commitListEffects();
assert.equal(shows("Page one fixture"), true, "the prior page remains available when loaded again");
input("Search").props.onChange({ target: { value: "failed filter" } });
assert.equal(shows("Page one fixture"), false);
await commitListEffects();
assert.equal(shows("Content updates fixture outage."), true);
assert.equal(shows("View"), false);
button("Clear filters").props.onClick();
await commitListEffects();
assert.equal(shows("Page one fixture"), true);
assert.equal(shows("Content updates fixture outage."), false);
console.log("CMS failed pagination and filters keep stale rows and totals out of the current list.");

button("View").props.onClick();
pendingRefresh.finish();
await settle();
await commitListEffects();
find("button", item => item.props["aria-label"] === "Refresh content update").props.onClick();
const abandonedDetail = pendingRefresh;
button("Content updates").props.onClick();
assert.equal(abandonedDetail.signal.aborted, true);
await commitListEffects();
abandonedDetail.finish();
await settle();
assert.equal(shows("Page one fixture"), true);
assert.equal(button("View").props.disabled, false);
assert.equal(button("Add update").props.disabled, false);
assert.equal(button("Next").props.disabled, false);
console.log("CMS list actions remain available after leaving an in-flight detail refresh.");

slots.length = mountEffects.length = 0;
effectSlots.clear();
context.window.location.search = "?id=11111111-1111-1111-1111-111111111111";
const timers = new Map();
context.window.setTimeout = (callback, delay) => { timers.set(delay, callback); return delay; };
await commitListEffects();
await timers.get(0)();
await settle();
assert.equal(shows("This linked update no longer exists."), true);
await timers.get(250)();
await settle();
assert.equal(shows("Page one fixture"), true);
assert.equal(shows("This linked update no longer exists."), true);
console.log("CMS retains the unavailable linked update error after the background list refresh.");
