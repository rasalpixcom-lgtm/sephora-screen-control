import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";

const mocks = {
  react: "export const useState=hooks.state,useRef=value=>hooks.state(()=>({current:value}))[0],useMemo=compute=>compute(),useCallback=hooks.callback,useEffect=hooks.effect;",
  "react/jsx-runtime": "export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment='fragment';",
  "lucide-react": "export const ArrowLeft='arrow-left',Download='download',Ellipsis='ellipsis',History='history',Plus='plus',RefreshCw='refresh';",
  "@/lib/client-fetch": "export const clientFetch=testFetch;",
  "@/components/ui/dialog": "export const Dialog='dialog',DialogContent='dialog-content',DialogDescription='dialog-description',DialogHeader='dialog-header',DialogTitle='dialog-title';",
  "@/components/ui/dropdown-menu": "export const DropdownMenu='dropdown-menu',DropdownMenuContent='dropdown-menu-content',DropdownMenuItem='dropdown-menu-item',DropdownMenuTrigger='dropdown-menu-trigger';",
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
const detailReadIds = [];
const historyReads = [];
let currentRecord, pendingRefresh, lastEdit, dropEditResponse = false;
let imageReads = 0, imageUnavailable = false;
const imageUploads = [];
let listFixture = false, listPlaybackEnd = "2026-12-20", listPlaybackStatus = "Upcoming", lastListPlaybackStatus = "";
let listLatestPlaybackEnd, listDifferingPlaybackEnds;
const legacyCountryOption = "Imported\nCountry", legacyLocationOption = "Imported\tLocation";
const effectSlots = new Map();
const hooks = {
  state(initial) {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
    return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
  },
  callback(callback, deps) {
    const index = cursor++;
    const prior = slots[index];
    if (prior?.deps && deps?.length === prior.deps.length && deps.every((item, position) => Object.is(item, prior.deps[position]))) return prior.callback;
    slots[index] = { callback, deps };
    return callback;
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
    const multipart = request.body instanceof FormData;
    const body = JSON.parse(multipart ? request.body.get("metadata") : request.body);
    if (multipart) imageUploads.push(request.body.get("image"));
    writes.push(body);
    assert.ok(["create", "update", "finalize"].includes(body.action), "only supported CMS actions may be sent");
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
      id: body.id ?? "50000000-0000-4000-8000-" + String(created.size + 1).padStart(12, "0"), version: "version-" + writes.length, hasImage: multipart, reports: [],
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
  if (url.searchParams.get("image") === "1") {
    imageReads++;
    assert.equal(url.searchParams.get("id"), currentRecord.id);
    assert.ok(url.searchParams.has("version"), "image reuse requires the source record version");
    if (url.searchParams.get("version") !== currentRecord.version) return Response.json({ error: "Source update changed." }, { status: 409 });
    return imageUnavailable ? Response.json({ error: "Image unavailable." }, { status: 404 }) : new Response("fixture WebP bytes", { headers: { "Content-Type": "image/webp" } });
  }
  if (url.searchParams.get("history") === "1") {
    assert.equal(url.searchParams.get("id"), currentRecord.id);
    return new Promise(resolve => {
      historyReads.push({
        before: url.searchParams.get("before"), signal: request.signal,
        finish: page => resolve(Response.json(page)),
        fail: () => resolve(Response.json({ error: "History unavailable." }, { status: 503 })),
      });
    });
  }
  if (url.searchParams.has("id")) {
    if (url.searchParams.get("id") === "11111111-1111-1111-1111-111111111111") {
      return Response.json({ error: "This linked update no longer exists." }, { status: 404 });
    }
    detailReads++;
    detailReadIds.push(url.searchParams.get("id"));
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
  lastListPlaybackStatus = url.searchParams.get("playbackStatus");
  if (url.searchParams.get("page") === "2" || url.searchParams.get("search")) {
    return Response.json({ error: "Content updates fixture outage." }, { status: 503 });
  }
  const row = { id: currentRecord.id, contentName: "Page one fixture", category: "Fixture", playbackStatus: listPlaybackStatus,
    playbackStart: "2026-12-09", playbackEnd: listPlaybackEnd, latestPlaybackEnd: listLatestPlaybackEnd, differingPlaybackEnds: listDifferingPlaybackEnds, screens: 1, scheduled: 0, reports: 0 };
  return Response.json({ updates: [row], total: 26, countries: [legacyCountryOption], locations: [legacyLocationOption] });
}
const ignore = () => {};
const replacedUrls = [];
let allowDiscard = true, discardPrompts = 0;
let fixtureNow = "2026-12-18T08:00:00Z", checkPlaybackDay;
class FixtureDate extends Date {
  constructor(...args) { super(...(args.length ? args : [fixtureNow])); }
}
const context = vm.createContext({
  module: { exports: {} }, hooks, testFetch, AbortController, URLSearchParams, File, FormData, clearTimeout, crypto, Date: FixtureDate,
  window: { location: { pathname: "/admin/cms-support", search: "", hash: "" }, history: { state: { fixture: true }, replaceState: (state, title, value) => {
    assert.equal(state, null, "Next's history integration retains its own state and synchronizes the router");
    replacedUrls.push(value);
    const next = new URL(value, "http://127.0.0.1");
    context.window.location = { pathname: next.pathname, search: next.search, hash: next.hash };
  } }, confirm: () => { discardPrompts++; return allowDiscard; }, addEventListener: (event, handler) => { if (event === "focus") checkPlaybackDay = handler; }, removeEventListener: ignore, setInterval: ignore, clearInterval: ignore, setTimeout: callback => callback(), clearTimeout: ignore },
  document: { addEventListener: ignore, removeEventListener: ignore },
});
vm.runInContext(outputFiles[0].text, context);

let entities = [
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
const input = name => render().find(item => item.type === "input" && item.props["aria-label"] === name)
  ?? children(find("label", item => text(item).trim() === name)).find(node => node.type === "input");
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
assert.equal(input("Playback start").props.required, true, "the playback start remains mandatory");
assert.equal(input("Playback end (optional)").props.required, false, "a standalone update does not require an end date");
assert.equal(input("Playback end (optional)").props.value, "");
assert.equal(text(find("span", item => item.props.id === "cms-open-ended-hint")), "No end date");
input("Screen category").props.onChange({ target: { value: "Fixture" } });
input("Received date and time (GST)").props.onChange({ target: { value: "2026-12-08T09:00" } });
input("Playback start").props.onChange({ target: { value: "2026-12-09" } });
assert.equal(input("Playback end (optional)").props.min, "2026-12-09", "a supplied end date cannot precede the start");
assert.equal(input("Prepared by").props.required, true);
assert.equal(input("Prepared by").props.value, "");
await save();
assert.equal(writes.length, 0, "an empty preparer cannot be saved");
input("Prepared by").props.onChange({ target: { value: "   " } });
await save();
assert.equal(writes.length, 0, "a whitespace-only preparer cannot be saved");
assert.ok(render().some(item => text(item) === "Enter a valid name in Prepared by."));
input("Prepared by").props.onChange({ target: { value: "Fixture preparer" } });
await save();
assert.equal(writes.length, 1);
assert.equal(writes[0].payload.resizedBy, "Fixture preparer");
assert.equal(writes[0].payload.playbackStart, "2026-12-09");
assert.equal(writes[0].payload.playbackEnd, "", "new open-ended updates send a blank end date");
assert.match(writes[0].createKey, /^[a-f0-9]{32}$/);
assert.ok(render().some(item => item.type === "form"), "the user can retry after a response is lost");
assert.equal(context.window.location.search, "", "a failed add does not set the URL to an unconfirmed record");
await save();
const savedView = render();
assert.equal(writes.length, 2);
assert.equal(writes[0].createKey, writes[1].createKey);
assert.equal(created.size, 1);
assert.equal(savedView.some(item => item.type === "form"), false, "a successful retry leaves the form");
assert.ok(savedView.some(item => item.type === "strong" && text(item) === "No end date"), "the saved details retain and display the open-ended period");
assert.ok(savedView.some(item => item.type === "span" && text(item) === "Prepared by"));
assert.ok(savedView.some(item => item.type === "strong" && text(item) === "Fixture preparer"));
assert.equal(button("Finalize report").props.disabled, false, "an optional end date does not block reports");
assert.equal(detailReads, 0, "save opens the returned record without another network request");
assert.equal(new URLSearchParams(context.window.location.search).get("id"), currentRecord.id, "successful creation synchronizes the detail URL");

find("button", item => item.props["aria-label"] === "Refresh content update").props.onClick();
assert.equal(detailReads, 1);
button("Edit").props.onClick();
assert.equal(pendingRefresh.signal.aborted, true, "beginning an edit cancels the earlier refresh");
setName("Revised fixture update");
input("Playback end (optional)").props.onChange({ target: { value: "2026-12-20" } });
assert.equal(render().some(item => item.props.id === "cms-open-ended-hint"), false, "a specified date removes the open-ended hint");
await save();
assert.equal(writes.length, 3);
assert.equal(writes[2].action, "update");
assert.equal(writes[2].id, "50000000-0000-4000-8000-000000000001");
assert.equal(writes[2].version, "version-1");
assert.equal(writes[2].payload.playbackEnd, "2026-12-20", "editing an open-ended update can add an end date");
pendingRefresh.finish();
await settle();
assert.ok(render().some(item => item.type === "h2" && text(item).includes("Revised fixture update")));
assert.ok(render().some(item => item.type === "strong" && text(item) === "2026-12-20"));
assert.equal(render().some(item => item.type === "form"), false);
assert.equal(detailReads, 1);
assert.equal(new URLSearchParams(context.window.location.search).get("id"), currentRecord.id, "editing preserves the open record URL");

button("Content updates").props.onClick();
assert.equal(context.window.location.search, "", "leaving a saved detail removes its URL reference");
button("Add update").props.onClick();
setName("Separate fixture update");
button("Add matching screens (1)").props.onClick();
assert.equal(input("Playback start").props.readOnly, false, "standalone CMS dates remain editable");
assert.equal(input("Playback end (optional)").props.required, false);
input("Prepared by").props.onChange({ target: { value: "Second preparer" } });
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
assert.equal(input("Playback end").props.required, true, "linked client request end dates remain required and locked");
assert.equal(render().some(item => item.props.id === "cms-open-ended-hint"), false);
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
context.window.location.search = "";
async function commitListEffects() {
  render();
  for (const effect of mountEffects.splice(0)) effect();
  await settle();
}
const shows = (value) => render().some(item => text(item) === value);
await commitListEffects();
assert.equal(shows("Page one fixture"), true);
assert.equal(find("option", item => text(item) === legacyCountryOption).props.value, legacyCountryOption, "historical country options preserve the exact value across whitespace normalization");
assert.equal(find("option", item => text(item) === legacyLocationOption).props.value, legacyLocationOption, "historical location options preserve the exact value across whitespace normalization");
assert.equal(shows("2026-12-09 to 2026-12-20"), true, "a period with an end date displays both dates");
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
assert.equal(context.window.location.search, "?id=11111111-1111-1111-1111-111111111111", "failed initial deep link leaves its URL retryable");
await timers.get(250)();
await settle();
assert.equal(shows("Page one fixture"), true);
assert.equal(shows("This linked update no longer exists."), true);
button("Add update").props.onClick();
assert.equal(context.window.location.search, "", "opening a new draft after a failed link clears the stale ID");
console.log("CMS retains the unavailable linked update error after the background list refresh.");

slots.length = mountEffects.length = 0;
effectSlots.clear();
context.window.location.search = "";
context.window.setTimeout = callback => callback();
const sourceRecord = currentRecord = {
  ...currentRecord, id: "22222222-2222-2222-2222-222222222222", hasImage: true,
  linkedPlaybackPeriod: { playbackStart: "2026-12-09", playbackEnd: "2026-12-20" },
  linkedScreenIds: ["screen"], reports: [{ id: "original-report", revision: 1 }],
  payload: {
    ...currentRecord.payload, contentName: "Original campaign", campaignName: "Campaign", category: "Animation table",
    receivedAt: "2026-12-08T08:00:00Z", missingReceivedAt: "2026-12-08T09:00:00Z", scheduledAt: "2026-12-08T10:00:00Z",
    playbackStart: "2026-12-09", playbackEnd: "2026-12-20", approvedBy: "Original approver", resizedBy: "Original designer",
    remarks: "Original remarks", internalNotes: "Original notes", videoUrl: "https://media.example.test/campaign.mp4",
    contentAssetId: "11111111-1111-1111-1111-111111111111", requestNotes: "Original request", withdrawn: true,
    screens: [
      { ...currentRecord.payload.screens[0], network: "Online", scheduling: "Scheduled", playback: "Verified", checkedAt: "2026-12-09T10:00:00Z", remarks: "Original result" },
      { screenId: "removed-screen", screenName: "Old screen", location: "Fixture store", region: "Fixture region", country: "Fixture country", network: "Offline", scheduling: "Failed", playback: "Issue", checkedAt: "", remarks: "Old result" },
      { screenId: "invalid-screen", screenName: "Historical invalid screen", location: "Fixture store", region: "Fixture region", country: "Fixture country", network: "Online", scheduling: "Scheduled", playback: "Verified", checkedAt: "2026-12-09T10:00:00Z", remarks: "Old result" },
    ],
  },
};
entities = [
  ...entities.map(entity => entity.id === "screen" ? { ...entity, name: "Renamed screen", parentId: "moved-store" } : entity),
  { id: "moved-country", type: "country", name: "Moved country", parentId: null },
  { id: "moved-region", type: "region", name: "Moved region", parentId: "moved-country" },
  { id: "moved-store", type: "store", name: "Moved store", parentId: "moved-region" },
  { id: "invalid-screen", type: "screen", name: "Invalid inventory screen", parentId: "region" },
];
const original = structuredClone(sourceRecord);
const beforeDuplicate = writes.length;
const hasDuplicateButton = () => render().some(item => item.type === "button" && (text(item) === "Duplicate" || item.props["aria-label"]?.startsWith("Duplicate ")));
await commitListEffects();
assert.equal(shows("Page one fixture"), true);
assert.equal(hasDuplicateButton(), false, "the content updates list has no Duplicate action");
button("View").props.onClick();
pendingRefresh.finish();
await settle();
assert.equal(button("Duplicate").props.disabled, false, "Duplicate is available inside a viewed update");
assert.equal(render().some(item => item.type === "button" && text(item) === "Cancel campaign"), false, "withdrawn records cannot be cancelled separately");
const readsBeforeDuplicate = detailReads;
button("Duplicate").props.onClick();
assert.equal(detailReads, readsBeforeDuplicate, "duplication uses the loaded source update");
assert.equal(shows("Duplicate content update"), true);
assert.equal(writes.length, beforeDuplicate, "opening a duplicate does not create a record");
assert.equal(button("Save update").props.disabled, true, "an unavailable copied screen must be reviewed");
currentRecord = { ...sourceRecord, version: "updated-original-version" };
button("Reuse original image").props.onClick();
await settle();
assert.ok(shows("The original update changed. Reopen it to reuse its current image, or choose a file."));
assert.equal(shows("Remove image"), false, "a stale source image is never silently reused");
assert.equal(input("Content name").props.value, "Original campaign");
button("Reuse original image").props.onClick();
await settle();
assert.equal(shows("Remove image"), false, "retrying an outdated image does not fetch another version");
button("Cancel").props.onClick();
await commitListEffects();
assert.equal(writes.length, beforeDuplicate, "canceling a duplicate does not write anything");
assert.equal(shows("Page one fixture"), true, "canceling returns to the content updates list");
assert.equal(hasDuplicateButton(), false, "the list remains free of Duplicate actions after cancellation");
assert.equal(button("View").props.disabled, false);
slots.length = mountEffects.length = 0;
effectSlots.clear();
context.window.location.search = `?id=${sourceRecord.id}&section=fixture`;
context.window.location.hash = "#screen-results";
await commitListEffects();
pendingRefresh.finish();
await settle();
button("Duplicate").props.onClick();
assert.equal(replacedUrls.at(-1), "/admin/cms-support?section=fixture#screen-results", "duplication clears the original deep-link ID and preserves other URL details");
assert.equal(shows("Duplicate content update"), true);
assert.equal(input("Content name").props.value, "Original campaign");
assert.equal(input("Campaign name (optional)").props.value, "Campaign");
assert.equal(input("Screen category").props.value, "Animation table");
for (const label of ["Received date and time (GST)", "Missing files received (GST, optional)", "Scheduling recorded (GST, optional)", "Playback start", "Playback end (optional)", "Approved by (optional)", "Prepared by", "Client remarks (optional)", "Internal notes (excluded from PDF)", "Content video URL (optional)"]) {
  assert.equal(input(label).props.value, "", `${label} starts empty`);
}
assert.equal(input("Prepared by").props.required, true, "a duplicate requires its own preparer");
assert.equal(input("Playback start").props.readOnly, false);
assert.equal(input("Playback end (optional)").props.readOnly, false);
assert.equal(input("Playback end (optional)").props.required, false, "a standalone duplicate has an optional end date");
const resultField = (type, label) => find(type, item => item.props["aria-label"] === label);
const openRemarks = (screen, editing = false) => resultField("button", `${editing ? "Edit" : "Add"} remarks for ${screen}`).props.onClick({ currentTarget: { focus: ignore } });
const remarksInput = () => resultField("textarea", "Screen client remarks");
function commitRemarks() {
  find("form", item => item.props.className === "cms-remarks-form").props.onSubmit({ preventDefault: ignore });
}
const pickerCheckbox = name => children(find("label", item => text(item).startsWith(name))).find(item => item.type === "input" && item.props.type === "checkbox");
assert.equal(resultField("select", "network for Renamed screen").props.value, "Not checked");
assert.equal(resultField("select", "scheduling for Renamed screen").props.value, "Pending");
assert.equal(resultField("select", "playback for Renamed screen").props.value, "Not verified");
assert.equal(resultField("input", "Playback checked for Renamed screen").props.value, "");
assert.equal(text(resultField("button", "Add remarks for Renamed screen")), "Add");
assert.ok(render().some(item => item.type === "small" && text(item) === "Moved store · Moved region · Moved country"), "result rows show the current screen hierarchy");
assert.equal(shows("Screen results (3)"), true);
assert.equal(shows("0 screens selected"), true);
assert.equal(shows("Old screen"), true, "missing screens keep their historical labels for review");
assert.equal(shows("Historical invalid screen"), true);
assert.equal(render().some(item => item.type === "label" && text(item).startsWith("Invalid inventory screen")), false, "the picker excludes invalid inventory chains");
resultField("input", "Select Renamed screen").props.onChange({ target: { checked: true } });
resultField("input", "Select Historical invalid screen").props.onChange({ target: { checked: true } });
assert.equal(shows("2 screens selected"), true);
button("Remove unavailable screens (2)").props.onClick();
assert.equal(shows("Screen results (1)"), true);
assert.equal(shows("1 screen selected"), true);
assert.equal(button("Apply to 1 row").props.disabled, false, "removing unavailable rows keeps the valid bulk selection");
entities = entities.map(entity => entity.id === "invalid-screen" ? { ...entity, parentId: "moved-store" } : entity);
pickerCheckbox("Invalid inventory screen").props.onChange({ target: { checked: true } });
assert.equal(resultField("input", "Select Invalid inventory screen").props.checked, false, "a re-added screen does not inherit a removed bulk selection");
pickerCheckbox("Invalid inventory screen").props.onChange({ target: { checked: false } });
resultField("select", "network for Renamed screen").props.onChange({ target: { value: "Online" } });
openRemarks("Renamed screen");
assert.equal(remarksInput().props.value, "");
remarksInput().props.onChange({ target: { value: "New result" } });
commitRemarks();
entities = entities.map(entity => entity.id === "screen" ? { ...entity, name: "Latest screen" } : entity);
assert.equal(resultField("select", "network for Latest screen").props.value, "Online", "an inventory rename preserves new verification fields");
assert.equal(text(resultField("button", "Edit remarks for Latest screen")), "Edit");
openRemarks("Latest screen", true);
assert.equal(remarksInput().props.value, "New result");
button("Cancel remarks").props.onClick();
input("Search results").props.onChange({ target: { value: "Latest screen" } });
assert.ok(shows("Showing 1 of 1 screens"), "result search follows current inventory labels");
input("Search results").props.onChange({ target: { value: "" } });
resultField("input", "Select Latest screen").props.onChange({ target: { checked: true } });
pickerCheckbox("Latest screen").props.onChange({ target: { checked: false } });
pickerCheckbox("Latest screen").props.onChange({ target: { checked: true } });
assert.equal(resultField("input", "Select Latest screen").props.checked, false, "re-addition clears bulk selection after a single removal");
assert.equal(resultField("select", "network for Latest screen").props.value, "Not checked", "re-addition starts with new default status");
assert.equal(text(resultField("button", "Add remarks for Latest screen")), "Add");
assert.equal(button("Remove").props.disabled, false, "a previously linked screen can be removed from the duplicate");
button("Reuse original video link").props.onClick();
assert.equal(input("Content video URL (optional)").props.value, original.payload.videoUrl);
imageUnavailable = true;
button("Reuse original image").props.onClick();
await settle();
assert.ok(shows("Could not reuse the original image. Try again or choose a file."));
assert.equal(button("Reuse original image").props.disabled, false);
imageUnavailable = false;
button("Reuse original image").props.onClick();
await settle();
assert.equal(imageReads, 4);
assert.equal(shows("Remove image"), true);
setName("New campaign");
input("Received date and time (GST)").props.onChange({ target: { value: "2026-12-18T09:00" } });
input("Playback start").props.onChange({ target: { value: "2026-12-20" } });
await save();
assert.equal(writes.length, beforeDuplicate, "duplicates cannot retain a blank preparer");
input("Prepared by").props.onChange({ target: { value: "Duplicate preparer" } });
await save();
assert.equal(writes.length, beforeDuplicate + 1);
const duplicated = writes.at(-1);
assert.equal(duplicated.action, "create");
assert.equal(duplicated.payload.resizedBy, "Duplicate preparer");
assert.equal(duplicated.payload.playbackEnd, "", "a duplicate can be saved with no end date");
assert.match(duplicated.createKey, /^[a-f0-9]{32}$/);
assert.ok(!Object.hasOwn(duplicated, "id") && !Object.hasOwn(duplicated, "version"));
assert.ok(!Object.hasOwn(duplicated.payload, "contentAssetId") && !Object.hasOwn(duplicated.payload, "requestNotes") && !Object.hasOwn(duplicated.payload, "withdrawn"));
assert.equal(duplicated.imageAction, "replace");
assert.equal(imageUploads.at(-1).type, "image/webp");
assert.equal(await imageUploads.at(-1).text(), "fixture WebP bytes");
assert.deepEqual(duplicated.payload.screens, [{ screenId: "screen", network: "Not checked", scheduling: "Pending", playback: "Not verified", checkedAt: "", remarks: "" }]);
assert.notEqual(currentRecord.id, original.id);
assert.equal(new URLSearchParams(context.window.location.search).get("id"), currentRecord.id, "saved duplication deep links to the new record");
assert.equal(new URLSearchParams(context.window.location.search).get("section"), "fixture");
assert.equal(context.window.location.hash, "#screen-results");
assert.deepEqual(currentRecord.reports, []);
assert.deepEqual(sourceRecord, original, "duplicate leaves the source details and report history intact");
assert.equal(shows("No report finalized yet."), true);
assert.ok(render().some(item => item.type === "strong" && text(item) === "No end date"));
button("Edit").props.onClick();
input("Playback end (optional)").props.onChange({ target: { value: "2026-12-31" } });
await save();
assert.equal(writes.at(-1).payload.playbackEnd, "2026-12-31");
button("Edit").props.onClick();
input("Playback end (optional)").props.onChange({ target: { value: "" } });
assert.equal(button("Save update").props.disabled, false, "clearing an existing end date can be saved independently");
await save();
assert.equal(writes.at(-1).payload.playbackEnd, "", "clearing the end date persists the open-ended period");
assert.ok(render().some(item => item.type === "strong" && text(item) === "No end date"));
assert.equal(button("Finalize report").props.disabled, false);
assert.match(find("a", item => text(item) === "Preview PDF").props.href, /\/api\/cms-support\/pdf\?id=/);
listPlaybackEnd = "";
button("Content updates").props.onClick();
await commitListEffects();
assert.equal(shows("2026-12-09 to No end date"), true, "list rows display the open-ended period");
assert.equal(hasDuplicateButton(), false, "the saved duplicate can be viewed from a compact list without a Duplicate action");
assert.equal(button("View").props.disabled, false);
console.log("CMS duplication is available inside viewed updates, resets all verification and request data, handles unavailable screens and opt-in media, and saves independently.");

const hasCancelCampaign = () => render().some(item => item.type === "button" && text(item) === "Cancel campaign");
assert.equal(hasCancelCampaign(), false, "the list does not offer campaign cancellation");
const playbackFilter = children(find("label", item => text(item).startsWith("Playback status"))).find(item => item.type === "select");
assert.deepEqual(Array.from(children(playbackFilter).filter(item => item.type === "option"), text), ["All statuses", "Upcoming", "Active", "Expired", "Withdrawn"]);
listPlaybackStatus = "Expired";
playbackFilter.props.onChange({ target: { value: "Expired" } });
await commitListEffects();
assert.equal(lastListPlaybackStatus, "Expired");
assert.ok(render().some(item => item.type === "span" && item.props["data-status"] === "Expired"));
button("View").props.onClick();
pendingRefresh.finish();
await settle();
assert.equal(hasCancelCampaign(), false, "a normal update does not offer campaign cancellation");
assert.equal(button("Edit").props.disabled, false);
assert.equal(button("Finalize report").props.disabled, false);

// Historical updates missing a preparer can still be viewed and their fixed reports downloaded.
currentRecord = { ...currentRecord, reports: [{ id: "legacy-preparer-report", revision: 1, createdAt: "2026-12-18T09:00:00Z" }],
  payload: { ...currentRecord.payload, resizedBy: "   " } };
find("button", item => item.props["aria-label"] === "Refresh content update").props.onClick();
pendingRefresh.finish();
await settle();
assert.equal(button("Edit").props.disabled, false);
assert.equal(button("Preview PDF").props.disabled, true);
assert.equal(button("Finalize report").props.disabled, true);
assert.equal(button("Export filtered PDF").props.disabled, true);
assert.match(find("a", item => text(item) === "Download PDF").props.href, /reportId=legacy-preparer-report/);
assert.ok(shows("Enter Prepared by and save this update before creating a report."));
assert.ok(shows("Prepared byNot recorded"), "a whitespace-only legacy preparer is displayed as not recorded");
button("Edit").props.onClick();
assert.equal(input("Prepared by").props.required, true);
assert.equal(input("Prepared by").props.value, "   ");
input("Prepared by").props.onChange({ target: { value: "Recorded preparer" } });
await save();
assert.equal(writes.at(-1).payload.resizedBy, "Recorded preparer");
assert.equal(button("Finalize report").props.disabled, false);
assert.match(find("a", item => text(item) === "Preview PDF").props.href, /\/api\/cms-support\/pdf\?id=/);
assert.match(find("a", item => text(item) === "Export filtered PDF").props.href, /filtered=1/);

// Historical records are read-only, with their existing finalized downloads retained.
currentRecord = { ...currentRecord, reports: [{ id: "historical-report", revision: 1, createdAt: "2026-12-18T09:00:00Z" }],
  payload: { ...currentRecord.payload, cancellation: { reason: "Original historical reason", cancelledAt: "2026-12-18T10:00:00Z", cancelledBy: "historical@example.test" } } };
find("button", item => item.props["aria-label"] === "Refresh content update").props.onClick();
pendingRefresh.finish();
await settle();
assert.equal(button("Edit").props.disabled, true);
assert.equal(button("Duplicate").props.disabled, false);
assert.equal(button("Preview PDF").props.disabled, true);
assert.equal(button("Finalize report").props.disabled, true);
assert.equal(button("Export filtered PDF").props.disabled, true);
assert.match(find("a", item => text(item) === "Download PDF").props.href, /reportId=historical-report/);
assert.equal(hasCancelCampaign(), false);
assert.equal(shows("Original historical reason"), false);
assert.equal(render().some(item => item.props.className === "cms-screen-period-status"), false, "historical withdrawn updates do not display a live period status");
button("Duplicate").props.onClick();
assert.equal(shows("Duplicate content update"), true);
assert.equal(shows("Original historical reason"), false);
button("Cancel").props.onClick();
await commitListEffects();
console.log("CMS campaign cancellation action and filter are removed, with historical finalized downloads retained.");

// A linked request can open one update, return to the list and view another.
// Reloading the page must then deep link into the currently displayed update.
const firstId = "33333333-3333-4333-8333-333333333333";
const secondId = "44444444-4444-4444-8444-444444444444";
currentRecord = {
  ...currentRecord, id: firstId, linkedPlaybackPeriod: undefined, linkedScreenIds: undefined,
  payload: { ...currentRecord.payload, cancellation: undefined, withdrawn: undefined, contentName: "First deep-linked campaign" },
};
slots.length = mountEffects.length = 0;
effectSlots.clear();
context.window.location.search = `?id=${firstId}&section=fixture&tag=a&tag=b`;
context.window.location.hash = "#screen-results";
await commitListEffects();
assert.equal(detailReadIds.at(-1), firstId);
pendingRefresh.finish();
await settle();
assert.equal(shows("First deep-linked campaign"), true);
button("Edit").props.onClick();
setName("Unsaved campaign rename");
allowDiscard = false;
const promptsBeforeLeave = discardPrompts, urlsBeforeLeave = replacedUrls.length;
button("Cancel").props.onClick();
assert.equal(discardPrompts, promptsBeforeLeave + 1);
assert.equal(replacedUrls.length, urlsBeforeLeave, "a refused discard leaves the URL untouched");
assert.equal(input("Content name").props.value, "Unsaved campaign rename");
assert.equal(new URLSearchParams(context.window.location.search).get("id"), firstId);
allowDiscard = true;
button("Content updates").props.onClick();
await commitListEffects();
assert.equal(replacedUrls.at(-1), "/admin/cms-support?section=fixture&tag=a&tag=b#screen-results", "confirmed leave clears only the ID");
assert.equal(shows("Page one fixture"), true);

currentRecord = { ...currentRecord, id: secondId, payload: { ...currentRecord.payload, contentName: "Second viewed campaign" } };
// Refresh the list fixture to reflect the second campaign.
button("Next").props.onClick();
await commitListEffects();
button("Previous").props.onClick();
await commitListEffects();
button("View").props.onClick();
assert.equal(detailReadIds.at(-1), secondId);
pendingRefresh.finish();
await settle();
assert.equal(replacedUrls.at(-1), `/admin/cms-support?section=fixture&tag=a&tag=b&id=${secondId}#screen-results`);
assert.equal(shows("Second viewed campaign"), true);
const urlsBeforeReload = replacedUrls.length;
slots.length = mountEffects.length = 0;
effectSlots.clear();
await commitListEffects();
assert.equal(detailReadIds.at(-1), secondId, "reload opens the second record instead of the original deep link");
pendingRefresh.finish();
await settle();
assert.equal(shows("Second viewed campaign"), true);
assert.equal(replacedUrls.length, urlsBeforeReload, "opening the current URL does not add a redundant history replacement");
assert.equal(context.window.history.state.fixture, true);
console.log("CMS deep-link navigation stays synchronized across viewing, leaving, refused discard, and reload.");

const baseRow = currentRecord.payload.screens[0];
const endFixture = (id, name, extra = {}) => ({ ...baseRow, screenId: id, screenName: name,
  network: "Not checked", scheduling: "Pending", playback: "Not verified", checkedAt: "", remarks: "", ...extra });
currentRecord = { ...currentRecord, payload: { ...currentRecord.payload, playbackStart: "2026-12-09", playbackEnd: "2026-12-20",
  screens: [endFixture("screen-a", "Fixture A"), endFixture("screen-b", "Fixture B", { playbackEndOverride: "2026-12-17", network: "Offline" }), endFixture("screen-c", "Fixture C", { playbackEndOverride: "" })],
} };
find("button", item => item.props["aria-label"] === "Refresh content update").props.onClick();
pendingRefresh.finish();
await settle();
assert.equal(shows("Campaign playback end"), true);
assert.equal(shows("Latest screen end"), true);
assert.equal(shows("Search & Filters"), true);
assert.equal(shows("Bulk Update"), false);
const viewRow = name => find("tr", item => text(item).includes(name));
const periodStatus = name => children(viewRow(name)).find(item => item.props.className === "cms-screen-period-status")?.props["data-status"];
assert.ok(text(viewRow("Fixture A")).includes("2026-12-20ActiveCampaign end"));
assert.ok(text(viewRow("Fixture B")).includes("2026-12-17ExpiredCustom end"));
assert.ok(text(viewRow("Fixture C")).includes("No end dateActiveExtended"));
assert.equal(periodStatus("Fixture A"), "Active");
assert.equal(periodStatus("Fixture B"), "Expired");
assert.equal(periodStatus("Fixture C"), "Active");
assert.ok(text(viewRow("Fixture B")).includes("OfflinePendingNot verified"), "the date status preserves the recorded network and verification results");

button("Edit").props.onClick();
assert.equal(shows("Search & Filters"), true);
assert.equal(shows("Bulk Update"), true);
assert.equal(shows("0 screens selected"), true);
assert.ok(render().some(item => item.type === "th" && text(item) === "Remarks"));
assert.ok(render().some(item => item.type === "td" && item.props["data-label"] === "Remarks"));
const rowEnd = name => resultField("input", `Playback end for ${name}`);
const changeEnd = (name, value) => rowEnd(name).props.onChange({ target: { value } });
const bulkMode = value => resultField("select", "Bulk playback end").props.onChange({ target: { value } });
const bulkDate = value => resultField("input", "Bulk playback end date").props.onChange({ target: { value } });
assert.equal(text(find("option", item => item.props.value === "open")), "No end date");
assert.equal(rowEnd("Fixture A").props.value, "2026-12-20");
assert.equal(rowEnd("Fixture B").props.value, "2026-12-17");
assert.equal(rowEnd("Fixture C").props.value, "");
assert.equal(periodStatus("Fixture B"), "Expired");
changeEnd("Fixture B", "2026-12-18");
assert.equal(periodStatus("Fixture B"), "Active", "playback remains active through its end date");
input("Playback start").props.onChange({ target: { value: "2026-12-19" } });
assert.equal(periodStatus("Fixture A"), "Upcoming");
assert.equal(periodStatus("Fixture B"), undefined, "invalid screen dates have no period label");
assert.equal(periodStatus("Fixture C"), "Upcoming", "an open-ended future period is still upcoming");
fixtureNow = "2026-12-18T20:00:00Z";
checkPlaybackDay();
assert.equal(periodStatus("Fixture A"), "Active", "the open editor refreshes date status at the GST day boundary");
assert.equal(periodStatus("Fixture C"), "Active");
fixtureNow = "2026-12-18T08:00:00Z";
checkPlaybackDay();
input("Playback start").props.onChange({ target: { value: "2026-12-09" } });
changeEnd("Fixture B", "2026-12-26");
input("Playback end (optional)").props.onChange({ target: { value: "2026-12-22" } });
assert.equal(rowEnd("Fixture A").props.value, "2026-12-22", "inherited dates follow the campaign default");
assert.equal(rowEnd("Fixture B").props.value, "2026-12-26");
assert.equal(rowEnd("Fixture C").props.value, "");
changeEnd("Fixture A", "2026-12-23");
assert.equal(resultField("button", "Playback end options for Fixture A").props.disabled, false);
resultField("dropdown-menu-item", "Use campaign end for Fixture A").props.onSelect();
assert.equal(rowEnd("Fixture A").props.value, "2026-12-22");
assert.equal(resultField("dropdown-menu-item", "Use campaign end for Fixture A").props.disabled, true);
resultField("dropdown-menu-item", "No end date for Fixture A").props.onSelect();
assert.equal(rowEnd("Fixture A").props.value, "", "the date menu can set an explicit open end");
assert.equal(resultField("dropdown-menu-item", "No end date for Fixture A").props.disabled, true);
resultField("dropdown-menu-item", "Use campaign end for Fixture A").props.onSelect();
assert.equal(rowEnd("Fixture A").props.value, "2026-12-22");
changeEnd("Fixture B", "2026-12-01");
assert.equal(rowEnd("Fixture B").props["aria-invalid"], true);
assert.equal(periodStatus("Fixture B"), undefined);
assert.equal(button("Save update").props.disabled, true, "screen ends before playback start block saving");
const writesBeforeInvalidEnd = writes.length;
await save();
assert.equal(writes.length, writesBeforeInvalidEnd, "a direct form submit cannot send an invalid screen date");
changeEnd("Fixture B", "2026-12-30");
assert.equal(rowEnd("Fixture B").props["aria-invalid"], false);

const searchResults = value => input("Search results").props.onChange({ target: { value } });
resultField("input", "Select all matching result rows").props.onChange({ target: { checked: true } });
assert.equal(shows("3 screens selected"), true);
searchResults("No matching screen");
assert.equal(shows("0 screens selected"), true);
assert.equal(button("Apply to 0 rows").props.disabled, true);
searchResults("Fixture A");
resultField("input", "Select all matching result rows").props.onChange({ target: { checked: true } });
assert.equal(shows("1 screen selected"), true);
bulkMode("date");
bulkDate("2026-12-03");
assert.equal(button("Apply to 1 row").props.disabled, true);
bulkDate("2026-12-25");
button("Apply to 1 row").props.onClick();
searchResults("");
assert.equal(shows("0 screens selected"), true);
assert.equal(rowEnd("Fixture A").props.value, "2026-12-25");
assert.equal(rowEnd("Fixture B").props.value, "2026-12-30");
assert.equal(rowEnd("Fixture C").props.value, "");
searchResults("Fixture B");
resultField("input", "Select all matching result rows").props.onChange({ target: { checked: true } });
bulkMode("open");
button("Apply to 1 row").props.onClick();
assert.equal(rowEnd("Fixture B").props.value, "");
bulkMode("campaign");
button("Apply to 1 row").props.onClick();
assert.equal(rowEnd("Fixture B").props.value, "2026-12-22");
bulkMode("");
resultField("select", "Bulk network").props.onChange({ target: { value: "Online" } });
button("Apply to 1 row").props.onClick();
searchResults("");
assert.equal(rowEnd("Fixture A").props.value, "2026-12-25");
assert.equal(rowEnd("Fixture B").props.value, "2026-12-22");
assert.equal(rowEnd("Fixture C").props.value, "");

const writesBeforeRemarks = writes.length;
openRemarks("Fixture A");
assert.equal(remarksInput().props.value, "");
remarksInput().props.onChange({ target: { value: "Unsaved remark" } });
assert.equal(button("Save update").props.disabled, true);
assert.equal(button("Content updates").props.disabled, true);
await save();
assert.equal(writes.length, writesBeforeRemarks, "main form cannot submit while remarks are being edited");
button("Cancel remarks").props.onClick();
openRemarks("Fixture A");
assert.equal(remarksInput().props.value, "", "cancel discards the modal draft");
remarksInput().props.onChange({ target: { value: "Invalid\nremark" } });
assert.equal(button("Save remarks").props.disabled, true);
remarksInput().props.onChange({ target: { value: "Screen A continues through December 25." } });
remarksInput().props.onKeyDown({ key: "Enter", nativeEvent: { isComposing: false }, preventDefault: ignore, currentTarget: { form: { requestSubmit: commitRemarks } } });
assert.equal(writes.length, writesBeforeRemarks, "modal Enter only saves locally");
assert.equal(text(resultField("button", "Edit remarks for Fixture A")), "Edit");
openRemarks("Fixture A", true);
assert.equal(remarksInput().props.value, "Screen A continues through December 25.");
button("Cancel remarks").props.onClick();
await save();
assert.equal(writes.length, writesBeforeRemarks + 1);
const savedEnds = writes.at(-1).payload.screens;
assert.equal(savedEnds[0].playbackEndOverride, "2026-12-25");
assert.equal(savedEnds[0].remarks, "Screen A continues through December 25.");
assert.equal(Object.hasOwn(savedEnds[1], "playbackEndOverride"), false, "reset removes the override from the saved row");
assert.equal(savedEnds[1].network, "Online");
assert.equal(savedEnds[2].playbackEndOverride, "", "explicit open-ended overrides remain distinct from inheritance");
assert.equal(shows("Latest screen end"), true);

const writesBeforeHistory = writes.length;
const firstHistoryId = "a1000000-0000-4000-8000-000000000001";
const secondHistoryId = "a1000000-0000-4000-8000-000000000002";
const historyEntry = (id, changes) => ({ id, changedAt: "2026-12-18T13:47:00Z", changedBy: "editor@example.test", changes });
const closeHistory = () => find("dialog", item => children(item).some(node => node.type === "dialog-title" && text(node) === "Change history")).props.onOpenChange(false);
button("Change history").props.onClick();
assert.equal(shows("Loading change history…"), true);
assert.equal(historyReads.at(-1).before, null);
historyReads.at(-1).finish({ entries: [historyEntry(firstHistoryId, [
  { field: "receivedAt", previous: "2026-12-08T09:00:00Z", revised: "2026-12-09T09:00:00Z" },
  { field: "playbackEnd", previous: "2026-12-20", revised: "" },
  { field: "remarks", previous: "", revised: "Updated client remark" },
  { field: "resizedBy", previous: "Original preparer", revised: "Revised preparer" },
])], nextCursor: firstHistoryId });
await settle();
assert.equal(shows("Revised 18 Dec 2026, 17:47 GST"), true);
assert.equal(shows("By editor@example.test"), true);
assert.equal(shows("Previous value"), true);
assert.equal(shows("Revised value"), true);
assert.equal(shows("8 Dec 2026, 13:00 GST"), true);
assert.equal(shows("9 Dec 2026, 13:00 GST"), true);
assert.equal(shows("No end date"), true);
assert.equal(shows("Not recorded"), true);
assert.equal(shows("Updated client remark"), true);
assert.equal(shows("Prepared by"), true);
assert.equal(shows("Resized by"), false);
assert.equal(shows("Original preparer"), true);
assert.equal(shows("Revised preparer"), true);
button("Load more").props.onClick();
assert.equal(historyReads.at(-1).before, firstHistoryId);
historyReads.at(-1).fail();
await settle();
assert.equal(shows("History unavailable."), true);
assert.equal(shows("Updated client remark"), true, "paging failure keeps already loaded entries");
button("Retry").props.onClick();
assert.equal(historyReads.at(-1).before, firstHistoryId);
historyReads.at(-1).finish({ entries: [historyEntry(secondHistoryId, [
  { field: "image", previous: "Previous image", revised: "Image replaced" },
])], nextCursor: null });
await settle();
assert.equal(shows("Image replaced"), true);
assert.equal(shows("Updated client remark"), true);
assert.equal(render().some(item => item.type === "button" && text(item) === "Load more"), false);
closeHistory();
button("Change history").props.onClick();
const staleHistoryRead = historyReads.at(-1);
closeHistory();
assert.ok(staleHistoryRead.signal.aborted, "closing history cancels its pending read");
button("Change history").props.onClick();
historyReads.at(-1).finish({ entries: [], nextCursor: null });
staleHistoryRead.finish({ entries: [historyEntry(firstHistoryId, [{ field: "contentName", previous: "Old content", revised: "Stale response" }])], nextCursor: null });
await settle();
assert.equal(shows("No campaign detail changes recorded yet."), true);
assert.equal(shows("Stale response"), false);
closeHistory();
assert.equal(writes.length, writesBeforeHistory, "viewing history does not mutate campaign details or report revisions");

button("Duplicate").props.onClick();
assert.ok(render().filter(item => item.type === "input" && item.props["aria-label"]?.startsWith("Playback end for ")).every(item => item.props.value === ""));
assert.ok(render().filter(item => item.type === "dropdown-menu-item" && item.props["aria-label"]?.startsWith("Use campaign end for ")).every(item => item.props.disabled), "duplicates inherit their new campaign default");
assert.equal(shows("Screen A continues through December 25."), false, "duplicates clear screen remarks");
button("Cancel").props.onClick();
listPlaybackEnd = "2026-12-22";
listLatestPlaybackEnd = "";
listDifferingPlaybackEnds = 2;
await commitListEffects();
assert.ok(text(viewRow("Page one fixture")).includes("2026-12-09 to No end date"));
assert.ok(text(viewRow("Page one fixture")).includes("Default end 2026-12-22 · 2 screens with different ends"));
console.log("Per-screen end dates, inherited defaults, selected-row bulk changes, distinct open-ended overrides and remark modal persistence passed.");
