import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";
import { contentAssignmentsChanged, contentScreenSize, matchContentVideo } from "../lib/content-requests.ts";

for (const separator of ["x", "X", "×", "*"]) {
  assert.deepEqual(contentScreenSize(`Animation Table 1920 ${separator} 1080`, null), { width: 1920, height: 1080 });
}
assert.deepEqual(contentScreenSize("Animation Table", "1920*1080"), { width: 1920, height: 1080 });
assert.deepEqual(contentScreenSize("Animation Table 1920 × 1080", "1920*1080"), { width: 1920, height: 1080 });
assert.deepEqual(contentScreenSize("Animation Table 2300 x 800", "1920*1080"), { width: null, height: null });
assert.deepEqual(contentScreenSize("Animation Table 1920", "x1080"), { width: null, height: null });
assert.deepEqual(contentScreenSize("LCD portrait 1080×1920", " ", "LCD"), { width: 1080, height: 1920 });
assert.deepEqual(contentScreenSize("LCD without a size in its name", "1080x1920", "LCD"), { width: 1080, height: 1920, hasSavedPlaybackResolution: true });
assert.deepEqual(contentScreenSize("LCD portrait 1080×1920", "1080*1920", "LCD"), { width: 1080, height: 1920, hasSavedPlaybackResolution: true });
const lcdConflict = contentScreenSize("LCD portrait 1080×1920", "1920 × 1080", "LCD");
assert.deepEqual([lcdConflict.width, lcdConflict.height], [1920, 1080]);
assert.match(lcdConflict.resolutionWarning, /1080 × 1920.*saved playback resolution of 1920 × 1080/);
assert.deepEqual(contentScreenSize("LCD 1920×1080", "1080×1920x2", "LCD"), { width: null, height: null });
assert.deepEqual(contentScreenSize("Video Wall 4098 × 1536", null, "Video Wall"), { width: 4098, height: 1536 });
assert.deepEqual(contentScreenSize("Video Wall", "1366x768", "Video Wall"), { width: 1366, height: 768, hasSavedPlaybackResolution: true });
const wallConflict = contentScreenSize("Video Wall 4098 × 1536", "1366 × 768", "Video Wall");
assert.match(wallConflict.resolutionWarning, /4098 × 1536.*saved playback resolution of 1366 × 768/);
assert.equal(matchContentVideo(wallConflict, { width: 1366, height: 768, status: "ready" }), "ready");
assert.equal(matchContentVideo(wallConflict, { width: 4098, height: 1536, status: "ready" }), "mismatch");
for (const measurements of ["2.5 x 1.5", "2.5 x 1", "2 x 1.5", "2,5 × 1,5", ".5 x 2"]) {
  const wallName = `Front Video Wall ${measurements} m`;
  assert.deepEqual(contentScreenSize(wallName, null, "Video Wall"), { width: null, height: null }, wallName);
  assert.deepEqual(contentScreenSize(wallName, "1920 × 1080", "Video Wall"), { width: 1920, height: 1080, hasSavedPlaybackResolution: true }, wallName);
}
assert.deepEqual(contentScreenSize("Wall 2.5 x 1.5 m,1920x1080.", null, "Video Wall"), { width: 1920, height: 1080 });
for (const measurement of ["3 × 2 m", "300x200cm", "3000 X 2000 mm", "3 x 2 (metres)", "6 x 4 feet", "36 x 24 in", "36x24in", "3 × 2′", "36 × 24 ″", "3 × 2'", '36 × 24"', '36 × 24 "']) {
  assert.deepEqual(contentScreenSize(`Video Wall ${measurement}`, null, "Video Wall"), { width: null, height: null }, measurement);
}
for (const measurement of ["3 × 2 m", "3 × 2′", "36 × 24″", "36 × 24 in.", "3 × 2'", '36 × 24"', '36 × 24 "']) {
  const wallWithMeasurements = `Front Video Wall ${measurement}, 1920 × 1080 px`;
  assert.deepEqual(contentScreenSize(wallWithMeasurements, null, "Video Wall"), { width: 1920, height: 1080 }, measurement);
  assert.deepEqual(contentScreenSize(wallWithMeasurements, "1920 × 1080", "Video Wall"), { width: 1920, height: 1080, hasSavedPlaybackResolution: true }, measurement);
}
for (const name of [
  "1920x1080 in the lobby", "1920x1080 Main Wall", "1920x1080 München",
  "1920x1080 in-store entrance", "1920x1080 in‑store entrance", "1920x1080in-store entrance",
  'Monitor "1920x1080"', "Monitor ' 1920x1080 '", 'Monitor "Lobby 1920x1080"', "Monitor “1920x1080”",
  'Monitor 1920x1080 "Lobby"', 'Wall 36 × 24", 1920x1080', 'Wall 36 × 24 ", 1920x1080', "36 x 24 in - 1920x1080 px",
]) {
  assert.deepEqual(contentScreenSize(name, null, "Video Wall"), { width: 1920, height: 1080 }, name);
}
const ledPlayback = contentScreenSize("LED 2300×800", "2300 × 800", "LED", "1920x720");
assert.deepEqual(ledPlayback, { width: 1920, height: 720, hasSavedPlaybackResolution: true });
assert.equal(matchContentVideo(ledPlayback, { width: 1920, height: 720, status: "ready" }), "ready");
assert.equal(matchContentVideo(ledPlayback, { width: 2300, height: 800, status: "ready" }), "mismatch");
assert.deepEqual(contentScreenSize("LED 2300×800", "2300 × 800", "LED", ""), { width: 2300, height: 800 });
assert.deepEqual(contentScreenSize("LED 2300×800", "1920 × 720", "LED"), { width: null, height: null });

const mocks = {
  react: "export const useState=hooks.state,useRef=value=>hooks.state(()=>({current:value}))[0],useMemo=compute=>compute(),useCallback=hooks.callback,useEffect=hooks.effect;",
  "react/jsx-runtime": "export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment='fragment';",
  "lucide-react": "export const ArrowLeft='arrow-left',Check='check',Download='download',FileText='file-text',Film='film',Plus='plus',RefreshCw='refresh',Search='search',Trash2='trash';",
  "@/lib/client-fetch": "export const clientFetch=testFetch;",
  "@/lib/content-request-review-drafts": "export const pendingReviewNotes=reviewDrafts;",
  "./content-requests-media": "export default 'media-library'; export const videoSize=(width,height)=>width&&height?width+' × '+height:'Size unknown';",
};
const { outputFiles } = await build({
  entryPoints: ["components/content-requests-panel.tsx"], bundle: true, format: "cjs", platform: "node",
  write: false, loader: { ".css": "empty" },
  plugins: [{ name: "content-requests-test", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "fixture" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }],
});

const children = item => Array.isArray(item) ? item.flatMap(children) : item?.props ? [item, ...children(item.props.children)] : [];
const text = item => Array.isArray(item) ? item.map(text).join("") : item?.props ? text(item.props.children) : typeof item === "string" || typeof item === "number" ? String(item) : "";
const settle = () => new Promise(resolve => setImmediate(resolve));
const ignore = () => {};
const fixtures = ["First request", "Second request"].map((campaignName, index) => ({
  id: `request-${index}`, version: "version-1", campaignName, playbackStart: "2026-12-09", playbackEnd: "2026-12-20",
  mode: "replace", notes: "", reviewNote: "Saved review note", createdAt: "2026-12-01T08:00:00Z", updatedAt: "2026-12-01T08:00:00Z",
  targets: [], status: "changes_requested", editable: true,
}));

async function panel(admin = false, requestFixtures = fixtures, options = {}) {
  const slots = [], effects = [], refreshes = [], writes = [], mediaQueries = [];
  let view = "requests";
  let cursor;
  const sameDependencies = (previous, current) => previous?.length === current.length && current.every((value, index) => value === previous[index]);
  const hooks = {
    state(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    callback(fn, dependencies) {
      const index = cursor++;
      if (!sameDependencies(slots[index]?.dependencies, dependencies)) slots[index] = { fn, dependencies };
      return slots[index].fn;
    },
    effect(callback, dependencies) {
      const index = cursor++;
      const previous = slots[index];
      if (sameDependencies(previous?.dependencies, dependencies)) return;
      const current = { dependencies };
      slots[index] = current;
      effects.push(() => { previous?.cleanup?.(); current.cleanup = callback(); });
    },
  };
  function testFetch(path, fetchOptions) {
    const url = new URL(path, "http://127.0.0.1");
    if (fetchOptions?.method === "POST") {
      const body = JSON.parse(fetchOptions.body);
      writes.push(body);
      if (writeResponse) return writeResponse(body, writes.length);
      const request = requestFixtures.find(item => item.id === body.id) ?? fixtures[0];
      return Response.json({ request: { ...request, id: body.id, status: body.action === "save" ? "draft" : "changes_requested" } });
    }
    if (url.pathname === "/api/content-media") {
      const folder = url.searchParams.get("folder") ?? "";
      mediaQueries.push(folder);
      const result = options.mediaResponse?.(folder) ?? { assets: [], folders: [], maxBytes: 0, chunkBytes: 0 };
      return Promise.resolve(result).then(data => data instanceof Response ? data : Response.json(data));
    }
    if (url.searchParams.has("page")) {
      if (optionsForList && url.searchParams.get("page") === "2") return optionsForList();
      const data = { requests: requestFixtures, screens: options.screens ?? [], groups: [], hasMore };
      return options.listResponse?.(data, fetchOptions.signal) ?? Response.json(data);
    }
    if (options.reportsResponse && url.searchParams.has("reports")) {
      return options.reportsResponse(url.searchParams.get("reports"), fetchOptions.signal);
    }
    if (url.searchParams.has("id")) {
      if (detailResponse) return detailResponse(url.searchParams.get("id"));
      return new Promise(resolve => { refreshes.push({ resolve, signal: fetchOptions.signal }); });
    }
    throw new Error(`Unexpected fixture URL ${path}`);
  }
  const { writeResponse, detailResponse, hasMore = false, pageTwoResponse: optionsForList } = options;
  const { adminAccountId = "review-admin", clientId = "review-client", reviewDrafts = new Map() } = options;
  const windowListeners = new Map();
  const location = new URL("http://127.0.0.1/admin/content-requests");
  const context = vm.createContext({
    module: { exports: {} }, hooks, testFetch, reviewDrafts, AbortController, TextEncoder, URL, URLSearchParams,
    crypto: { getRandomValues: crypto.getRandomValues.bind(crypto) },
    window: {
      location, confirm: options.confirm ?? (() => true), setTimeout: setImmediate, clearTimeout: clearImmediate,
      addEventListener: (name, listener) => windowListeners.set(name, listener),
      removeEventListener: (name, listener) => { if (windowListeners.get(name) === listener) windowListeners.delete(name); },
    },
  });
  vm.runInContext(outputFiles[0].text, context);
  function render() {
    cursor = 0;
    const tree = children(context.module.exports.default({ admin, adminAccountId, clientId, view }));
    for (const effect of effects.splice(0)) effect();
    return tree;
  }
  function find(type, condition) {
    const item = render().find(node => node.type === type && condition(node));
    assert.ok(item, `Expected to find ${type}`);
    return item;
  }
  render();
  await settle();
  const button = label => find("button", item => text(item).trim() === label);
  function wouldWarnOnUnload() {
    render();
    const event = {
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    };
    windowListeners.get("beforeunload")?.(event);
    return event.defaultPrevented;
  }
  function unmount() { for (const slot of slots) slot?.cleanup?.(); }
  return { render, find, button, wouldWarnOnUnload, unmount, refreshes, writes, mediaQueries,
    setView(nextView) { view = nextView; render(); },
    open: label => find("button", item => text(item).startsWith(label)).props.onClick(),
  };
}

const failedPage = await panel(false, fixtures, { hasMore: true,
  pageTwoResponse: () => Response.json({ error: "Requests unavailable." }, { status: 503 }),
});
failedPage.button("Next").props.onClick();
// The lightweight fixture manually invokes the reload that the React effect schedules.
await failedPage.button("Refresh").props.onClick();
await settle();
assert.equal(failedPage.button("Next").props.disabled, true);
assert.ok(failedPage.render().every(item => !item.props.className?.includes("cr-request-card")));
assert.ok(failedPage.render().some(item => text(item).includes("Requests unavailable.")));

const lanUploader = await panel();
lanUploader.button("New request").props.onClick();
lanUploader.button("Save draft").props.onClick();
await settle();
assert.equal(lanUploader.writes[0].action, "save");
assert.match(lanUploader.writes[0].id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);

const user = await panel();
user.open("First request");
user.button("Refresh status").props.onClick();
assert.equal(user.button("Refreshing…").props.disabled, true);
user.button("Edit request").props.onClick();
assert.equal(user.refreshes[0].signal.aborted, true);
user.find("textarea", () => true).props.onChange({ target: { value: "Unsaved draft notes" } });
user.refreshes[0].resolve(Response.json({ request: { ...fixtures[0], status: "complete" } }));
await settle();
assert.equal(user.find("textarea", () => true).props.value, "Unsaved draft notes");

user.button("All requests").props.onClick();
user.open("First request");
user.button("Refresh status").props.onClick();
user.button("All requests").props.onClick();
assert.equal(user.refreshes[1].signal.aborted, true);
user.open("Second request");
user.button("Refresh status").props.onClick();
user.refreshes[1].resolve(Response.json({ request: { ...fixtures[0], campaignName: "Stale first request" } }));
await settle();
assert.ok(user.find("h2", item => text(item) === "Second request"));
assert.equal(user.button("Refreshing…").props.disabled, true);
user.refreshes[2].resolve(Response.json({ request: { ...fixtures[1], campaignName: "Updated second request" } }));
await settle();
assert.ok(user.find("h2", item => text(item) === "Updated second request"));
assert.equal(user.button("Refresh status").props.disabled, false);

const reportReads = [];
const reportViewer = await panel(false, fixtures, { reportsResponse: (id, signal) => new Promise(resolve => {
  reportReads.push({ id, signal, resolve });
}) });
reportViewer.open("First request");
const finalPdfs = reportViewer.find("details", item => text(item).includes("Final PDFs"));
const finalPdfSection = { open: true };
finalPdfs.props.ref.current = finalPdfSection;
finalPdfs.props.onToggle({ currentTarget: finalPdfSection });
assert.equal(reportReads[0].id, fixtures[0].id);
reportViewer.button("Refresh status").props.onClick();
reportViewer.refreshes[0].resolve(Response.json({ request: { ...fixtures[0], version: "after-share" } }));
await settle();
assert.equal(reportReads.length, 2, "Refreshing an open request also reloads the visible Final PDFs");
assert.equal(reportReads[0].signal.aborted, true);
const sharedReport = { id: "final-report", name: "Campaign PDF", revision: 1, shared: true };
reportReads[1].resolve(Response.json({ reports: [sharedReport] }));
await settle();
reportReads[0].resolve(Response.json({ reports: [] }));
await settle();
assert.ok(reportViewer.find("a", item => text(item).includes("Campaign PDF")), "An older response cannot overwrite the refreshed PDF list");
reportViewer.button("Refresh status").props.onClick();
reportViewer.refreshes[1].resolve(Response.json({ request: { ...fixtures[0], version: "after-revoke" } }));
await settle();
reportReads[2].resolve(Response.json({ reports: [] }));
await settle();
assert.ok(reportViewer.find("p", item => text(item) === "No reports have been shared yet."), "Refreshing shows a revoked PDF has been removed");
finalPdfSection.open = false;
finalPdfs.props.onToggle({ currentTarget: finalPdfSection });
reportViewer.button("Refresh status").props.onClick();
reportViewer.refreshes[2].resolve(Response.json({ request: fixtures[0] }));
await settle();
assert.equal(reportReads.length, 3, "A collapsed PDF list still loads only when opened");

const admin = await panel(true);
admin.button("Media library").props.onClick();
await settle();
const media = admin.find("media-library", () => true);
assert.equal(media.props.manage, true);
media.props.onBusyChange(true);
assert.equal(admin.button("All requests").props.disabled, true);
media.props.onBusyChange(false);
admin.button("All requests").props.onClick();
admin.open("First request");
admin.button("Refresh status").props.onClick();
admin.find("textarea", () => true).props.onChange({ target: { value: "Unsaved review note" } });
admin.refreshes[0].resolve(Response.json({ request: { ...fixtures[0], reviewNote: "Updated saved review note" } }));
await settle();
assert.equal(admin.find("textarea", () => true).props.value, "Unsaved review note");

const archiveTarget = {
  screen: { id: "old-screen", name: "Old screen", width: 1920, height: 1080 },
  assetId: "archive-fixture", assetName: "Original.mp4", match: "ready", progress: "pending", cmsId: null,
};

const reviewFixtures = [
  { ...fixtures[0], status: "submitted", editable: false, targets: [archiveTarget] },
  { ...fixtures[1], status: "submitted", editable: false },
];
const reviewDrafts = new Map();
const discardPrompts = [];
let confirmDiscard = false;
const openReviewPanel = options => panel(true, reviewFixtures, {
  reviewDrafts,
  confirm(message) { discardPrompts.push(message); return confirmDiscard; },
  writeResponse(body) {
    const previous = reviewFixtures[0];
    const request = body.action === "cms"
      ? { ...previous, version: "cms-created", status: "in_review", targets: [{ ...archiveTarget, cmsId: "cms-fixture" }] }
      : { ...previous, version: "review-saved", status: body.status, reviewNote: body.reviewNote };
    reviewFixtures[0] = request;
    return Response.json({ request });
  },
  ...options,
});
let reviewPanel = await openReviewPanel();
const reviewNote = () => reviewPanel.find("textarea", () => true).props;
reviewPanel.open("First request");
reviewNote().onChange({ target: { value: "Please verify the display before rollout." } });
reviewPanel.button("Create CMS drafts").props.onClick();
await settle();
assert.deepEqual(reviewPanel.writes, [{ action: "cms", id: fixtures[0].id, version: fixtures[0].version }], "Creating CMS drafts does not publish the review note");
assert.equal(reviewNote().value, "Please verify the display before rollout.", "Creating CMS drafts preserves the pending note");

// Remounting within the same document preserves an active review note.
reviewPanel.unmount();
reviewPanel = await openReviewPanel();
reviewPanel.open("Second request");
assert.equal(reviewNote().value, fixtures[1].reviewNote, "Another request does not inherit a pending note");
reviewPanel.button("All requests").props.onClick();
await settle();
reviewPanel.open("First request");
assert.equal(reviewNote().value, "Please verify the display before rollout.", "Opening the request after a remount restores the pending note");
for (const otherScope of [{ clientId: "other-client" }, { adminAccountId: "other-admin" }]) {
  const otherPanel = await openReviewPanel(otherScope);
  otherPanel.open("First request");
  assert.equal(otherPanel.find("textarea", () => true).props.value, fixtures[0].reviewNote, "Pending notes are scoped to the original client and account");
  otherPanel.unmount();
}

reviewPanel.button("All requests").props.onClick();
assert.equal(discardPrompts.length, 1, "Leaving a pending review note asks before discarding it");
assert.equal(reviewNote().value, "Please verify the display before rollout.", "Canceling navigation keeps the note");
confirmDiscard = true;
reviewPanel.button("All requests").props.onClick();
await settle();
assert.equal(discardPrompts.length, 2);
reviewPanel.unmount();
reviewPanel = await openReviewPanel();
reviewPanel.open("First request");
assert.equal(reviewNote().value, fixtures[0].reviewNote, "Reopening after an explicit discard restores the saved note");

reviewNote().onChange({ target: { value: "Keep this note before opening CMS." } });
assert.equal(reviewPanel.find("a", item => text(item).trim() === "CMS update").props.href, "/admin/cms-support?id=cms-fixture");
assert.equal(reviewPanel.wouldWarnOnUnload(), true, "Browser navigation asks before leaving a pending note");
assert.equal(discardPrompts.length, 2, "Document navigation relies on a single browser prompt");
assert.equal(reviewNote().value, "Keep this note before opening CMS.", "Canceling the browser prompt keeps the note");

reviewNote().onChange({ target: { value: "Please provide a matching video." } });
reviewPanel.button("Request changes").props.onClick();
await settle();
assert.deepEqual(reviewPanel.writes.at(-1), {
  action: "review", status: "changes_requested", id: fixtures[0].id, version: "cms-created", reviewNote: "Please provide a matching video.",
});
reviewPanel.button("All requests").props.onClick();
await settle();
assert.equal(discardPrompts.length, 2, "Saving the review note clears the in-page navigation warning");
assert.equal(reviewPanel.wouldWarnOnUnload(), false, "Saving the review note clears the browser navigation warning");
reviewFixtures[0] = { ...reviewFixtures[0], reviewNote: "Newer published feedback" };
reviewPanel.unmount();
reviewPanel = await openReviewPanel();
reviewPanel.open("First request");
assert.equal(reviewNote().value, "Newer published feedback", "After a successful publish, reopening reads the current server note");

reviewNote().onChange({ target: { value: "Drafted before completion" } });
assert.equal(reviewNote().value, "Drafted before completion");
reviewPanel.unmount();
reviewFixtures[0] = {
  ...reviewFixtures[0], status: "complete", reviewNote: "Playback was verified.",
  targets: [{ ...reviewFixtures[0].targets[0], progress: "verified", playbackVerified: true }],
};
reviewPanel = await openReviewPanel();
reviewPanel.open("First request");
assert.equal(reviewPanel.render().some(node => node.type === "textarea"), false, "Completed requests offer no editor for unsendable notes");
assert.ok(reviewPanel.find("p", node => text(node) === "Playback was verified."));
reviewPanel.button("All requests").props.onClick();
await settle();
assert.equal(discardPrompts.length, 2, "A completed request does not restore a dirty draft or prompt when closing");
reviewPanel.unmount();
console.log("Admin notes survive a remount, are isolated by request, client, and account, and clear after discard or publish. Completed requests show published feedback.");

const historicalPanel = await panel(true, [{ ...fixtures[0], campaignName: "Historical campaign", status: "in_review",
  editable: false, historicalCmsOnly: true, targets: [{ ...archiveTarget, progress: "failed", playbackVerified: false, cmsId: "historical-cms" }] }]);
assert.equal(historicalPanel.render().some(node => node.type === "option" && node.props.value === "cancelled"), false);
historicalPanel.open("Historical campaign");
assert.ok(historicalPanel.find("span", node => node.props["data-status"] === "in_review" && text(node) === "In review"));
assert.ok(historicalPanel.find("span", node => node.props["data-status"] === "failed" && text(node) === "Needs attention"));
assert.equal(historicalPanel.button("Start review").props.disabled, true);
assert.equal(historicalPanel.button("Request changes").props.disabled, true);
assert.equal(historicalPanel.button("Create CMS drafts").props.disabled, true);
assert.ok(historicalPanel.render().some(node => node.type === "a" && node.props.href === "/admin/cms-support?id=historical-cms"));
assert.equal(historicalPanel.render().some(node => node.type === "textarea"), false);
historicalPanel.unmount();

const dateTargets = [
  ["inherited", "2026-12-20", false, "pending"],
  ["extended", "2026-12-31", true, "verified"],
  ["open-ended", "", true, "scheduled"],
  ["custom", "2026-12-18", true, "failed"],
].map(([name, cmsPlaybackEnd, cmsPlaybackEndOverridden, progress]) => ({
  ...archiveTarget, screen: { ...archiveTarget.screen, id: name, name }, cmsId: `cms-${name}`,
  progress, cmsPlaybackEnd, cmsPlaybackEndOverridden,
}));
for (const staff of [true, false]) {
  const adjustedDates = await panel(staff, [{ ...fixtures[0], campaignName: "Screen dates", status: "in_review", editable: false,
    targets: [...dateTargets, archiveTarget] }]);
  adjustedDates.open("Screen dates");
  assert.ok(adjustedDates.find("dd", node => text(node) === "2026-12-09 to 2026-12-20"), "original requested period stays fixed");
  const endLabels = adjustedDates.render().filter(node => node.type === "small" && text(node).startsWith("CMS playback end")).map(text);
  assert.deepEqual(endLabels, ["CMS playback end · 2026-12-20", "CMS playback end · 2026-12-31 · Extended",
    "CMS playback end · No end date · Extended", "CMS playback end · 2026-12-18 · Custom screen date"]);
  assert.ok(adjustedDates.find("span", node => node.props["data-status"] === "verified" && text(node) === "Verified"));
  assert.ok(adjustedDates.find("span", node => node.props["data-status"] === "failed" && text(node) === "Needs attention"));
  adjustedDates.unmount();
}

const independentlyVerified = await panel(false, [{
  ...fixtures[0], status: "in_review", targets: [{ ...archiveTarget, playbackVerified: true, cmsId: "cms-fixture" }],
}], { hasMore: true });
assert.ok(independentlyVerified.find("small", item => text(item).includes("1 playback verified")));
assert.ok(independentlyVerified.find("span", item => text(item) === "Page 1"));
independentlyVerified.open("First request");
assert.ok(independentlyVerified.find("dd", item => text(item) === "1 of 1"));
assert.ok(independentlyVerified.find("span", item => text(item) === "Pending"));
assert.ok(independentlyVerified.find("span", item => text(item) === "Playback verified"));

const archivePanel = await panel(true, [
  { ...fixtures[0], campaignName: "Archive candidate", status: "submitted", editable: false, targets: [archiveTarget] },
  { ...fixtures[1], campaignName: "Moved screen", status: "complete", editable: false,
    targets: [{ ...archiveTarget, match: "unavailable", archived: true, videoAvailable: true }] },
]);
archivePanel.open("Archive candidate");
assert.equal(archivePanel.button("Create CMS drafts").props.disabled, false);
archivePanel.button("All requests").props.onClick();
archivePanel.button("Media library").props.onClick();
await settle();
archivePanel.find("media-library", () => true).props.onAsset({ id: archiveTarget.assetId, archiveState: "archived", status: "ready" });
archivePanel.button("All requests").props.onClick();
archivePanel.open("Archive candidate");
assert.equal(archivePanel.button("Create CMS drafts").props.disabled, true);
archivePanel.button("All requests").props.onClick();
archivePanel.open("Moved screen");
assert.equal(archivePanel.find("a", item => item.props.download).props.href, "/api/content-media/archive-fixture?download=1");

const releasePanel = await panel(true, [{
  ...fixtures[0], releasableCmsScreenIds: ["screen-one"],
  targets: [
    { ...archiveTarget, cmsId: "cms-fixture", screen: { ...archiveTarget.screen, id: "screen-one", name: "First screen" } },
    { ...archiveTarget, cmsId: "cms-fixture", screen: { ...archiveTarget.screen, id: "screen-two", name: "Second screen" } },
  ],
}]);
releasePanel.open("First request");
assert.ok(text(releasePanel.find("article", item => text(item).startsWith("First screen"))).includes("Can be released for correction"));
assert.ok(!text(releasePanel.find("article", item => text(item).startsWith("Second screen"))).includes("Can be released for correction"));
releasePanel.button("Release 1 pending screen for correction").props.onClick();
await settle();
assert.equal(releasePanel.writes[0].action, "releaseCms");
assert.deepEqual(releasePanel.writes[0].expectedScreenIds, ["screen-one"]);

const ownerWithCorrection = await panel(false, [{
  ...fixtures[0], notes: "Submitted instructions",
  correctionDraft: { campaignName: "Private campaign name", playbackStart: "2026-12-11", playbackEnd: "2026-12-21", mode: "rotation", notes: "Private instructions", targets: [] },
}]);
ownerWithCorrection.open("First request");
assert.equal(text(ownerWithCorrection.find("p", item => text(item) === "Submitted instructions")), "Submitted instructions");
assert.ok(text(ownerWithCorrection.find("p", item => text(item).includes("private correction draft"))));
ownerWithCorrection.button("Edit request").props.onClick();
assert.equal(ownerWithCorrection.find("textarea", () => true).props.value, "Private instructions");
ownerWithCorrection.button("Save draft").props.onClick();
await settle();
assert.equal(ownerWithCorrection.writes[0].campaignName, "Private campaign name");
assert.equal(ownerWithCorrection.writes[0].playbackStart, "2026-12-11");

let persistedCorrection;
const lostDraft = await panel(false, [fixtures[0]], {
  writeResponse(body) {
    const { campaignName, notes, playbackStart, playbackEnd, mode, targets } = body;
    persistedCorrection = { ...fixtures[0], version: "saved-correction", correctionDraft: { campaignName, notes: notes.trim(), playbackStart, playbackEnd, mode, targets } };
    throw new TypeError("The save response was lost");
  },
  detailResponse() { return Response.json({ request: persistedCorrection }); },
});
lostDraft.open("First request");
lostDraft.button("Edit request").props.onClick();
lostDraft.find("textarea", () => true).props.onChange({ target: { value: "  New private instructions  " } });
lostDraft.button("Save draft").props.onClick();
await settle();
assert.equal(lostDraft.writes.length, 1, "recovering a committed write only reads the result");
assert.ok(lostDraft.find("div", item => item.props.role === "status" && text(item) === "Draft saved."));
assert.ok(lostDraft.find("p", item => text(item).includes("private correction draft")));

const submittedFixture = { ...fixtures[0], targets: [{ ...archiveTarget, archived: false, cmsId: "cms-fixture" }] };
let receiptChecks = 0;
let committedFingerprint;
const lostSubmission = await panel(false, [submittedFixture], {
  writeResponse(body, count) {
    if (count === 1) {
      committedFingerprint = body.assignmentFingerprint;
      throw new TypeError("The submit response was lost");
    }
    return Response.json({ error: "This request changed elsewhere." }, { status: 409 });
  },
  detailResponse() {
    if (++receiptChecks === 1) return Response.json({ error: "Unavailable" }, { status: 503 });
    return Response.json({ request: { ...submittedFixture, assignmentFingerprint: committedFingerprint, version: "saved-submission", status: "submitted", editable: false } });
  },
});
lostSubmission.open("First request");
lostSubmission.button("Edit request").props.onClick();
function submitForm(panel) {
  const form = panel.find("form", () => true);
  form.props.ref.current = { reportValidity: () => true };
  form.props.onSubmit({ preventDefault: ignore });
}
lostSubmission.render();
await settle();
submitForm(lostSubmission);
await settle();
assert.ok(lostSubmission.find("div", item => item.props.role === "alert" && text(item).includes("Could not confirm the submission")));
submitForm(lostSubmission);
await settle();
assert.deepEqual(lostSubmission.writes[0], lostSubmission.writes[1], "trying again keeps the original ID and version");
assert.ok(lostSubmission.find("div", item => item.props.role === "status" && text(item) === "Request submitted for review."));

const differentlyReviewedSubmission = await panel(false, [submittedFixture], {
  writeResponse() { return Response.json({ error: "This request changed elsewhere." }, { status: 409 }); },
  detailResponse() {
    return Response.json({ request: {
      ...submittedFixture, assignmentFingerprint: "0".repeat(64), version: "another-submission", status: "submitted", editable: false,
    } });
  },
});
differentlyReviewedSubmission.open("First request");
differentlyReviewedSubmission.button("Edit request").props.onClick();
differentlyReviewedSubmission.render();
await settle();
submitForm(differentlyReviewedSubmission);
await settle();
assert.ok(differentlyReviewedSubmission.find("div", item => item.props.role === "alert" && text(item).includes("This request changed elsewhere.")));
assert.ok(differentlyReviewedSubmission.find("form", () => true), "a conflict cannot confirm a submission from a different assignment review");

const changedElsewhere = await panel(false, [fixtures[0]], {
  writeResponse() { return Response.json({ error: "This request changed elsewhere." }, { status: 409 }); },
  detailResponse() { return Response.json({ request: { ...fixtures[0], status: "draft", notes: "Changes from another tab", version: "other-version" } }); },
});
changedElsewhere.open("First request");
changedElsewhere.button("Edit request").props.onClick();
changedElsewhere.find("textarea", () => true).props.onChange({ target: { value: "Keep my unsaved notes" } });
changedElsewhere.button("Save draft").props.onClick();
await settle();
assert.ok(changedElsewhere.find("div", item => item.props.role === "alert" && text(item).includes("This request changed elsewhere.")));
assert.equal(changedElsewhere.find("textarea", () => true).props.value, "Keep my unsaved notes");

const folderId = "benefit-folder", otherFolderId = "other-folder";
const screens = [
  ...Array.from({ length: 47 }, (_, index) => ({ id: `animation-${index}`, name: `Animation Table ${index}`, width: 1920, height: 1080, hasSavedPlaybackResolution: true })),
  { id: "portrait", name: "Portrait", width: 420, height: 1008, hasSavedPlaybackResolution: true },
  { id: "shared", name: "Shared landscape", width: 1920, height: 1080, hasSavedPlaybackResolution: true },
];
const landscape = { id: "benefit-video", name: "BENEFIT.mp4", status: "ready", width: 1920, height: 1080 };
const portrait = { id: "benefit-portrait", name: "BENEFIT portrait.mp4", status: "ready", width: 420, height: 1008 };
const replacement = { ...landscape, id: "other-video", name: "Other.mp4" };
const shared = { ...landscape, id: "shared-video", name: "Shared.mp4" };
const folderPanel = await panel(false, [], {
  screens,
  mediaResponse(folder) {
    const assets = folder === folderId ? [landscape, portrait, shared] : folder === otherFolderId ? [replacement, shared] : [];
    return { assets, folders: [{ id: folderId, name: "BENEFIT" }, { id: otherFolderId, name: "Other" }], maxBytes: 1024, chunkBytes: 256 };
  },
});
assert.deepEqual(folderPanel.mediaQueries, ["metadata"]);
folderPanel.button("New request").props.onClick();
const folderPicker = () => folderPanel.find("label", item => text(item).startsWith("Video folder")).props.children[1];
folderPicker().props.onChange({ target: { value: folderId } });
folderPanel.render();
await settle();
assert.equal(folderPanel.mediaQueries.at(-1), folderId);
assert.equal(folderPanel.find("media-library", () => true).props.folder, folderId, "the request's upload uses the same folder");
const addMatches = folderPanel.find("button", item => text(item).startsWith("Add matching"));
assert.equal(text(addMatches), "Add matching (49)");
addMatches.props.onClick();
const videoSelect = screen => folderPanel.find("label", item => text(item).startsWith(`Video for ${screen}Choose`)).props.children[2];
assert.deepEqual(children(videoSelect("Animation Table 0")).filter(item => item.type === "option").map(item => item.props.value), ["", landscape.id, shared.id]);
assert.deepEqual(children(videoSelect("Portrait")).filter(item => item.type === "option").map(item => item.props.value), ["", portrait.id]);
assert.equal(videoSelect("Animation Table 0").props.value, "", "two videos with the same dimensions require a choice");
assert.equal(videoSelect("Portrait").props.value, portrait.id, "one exact folder match is assigned when the screen is selected");
videoSelect("Shared landscape").props.onChange({ target: { value: shared.id } });
videoSelect("Animation Table 46").props.onChange({ target: { value: shared.id } });
videoSelect("Animation Table 46").props.onChange({ target: { value: "" } });
const bulkPicker = (instance = folderPanel) => children(instance.find("label", item => text(item).startsWith("Video for matching screens")))
  .find(item => item.type === "select");
bulkPicker().props.onChange({ target: { value: portrait.id } });
assert.equal(folderPanel.button("Apply to matching screens").props.disabled, true, "bulk apply leaves an existing automatic assignment in place");
bulkPicker().props.onChange({ target: { value: landscape.id } });
folderPanel.button("Apply to 46 screens").props.onClick();
assert.equal(videoSelect("Animation Table 0").props.value, landscape.id);
assert.equal(videoSelect("Animation Table 45").props.value, landscape.id);
assert.equal(videoSelect("Animation Table 46").props.value, "", "bulk apply preserves a deliberately cleared screen of the same size");
assert.equal(videoSelect("Shared landscape").props.value, shared.id, "bulk apply preserves a manual video of the same size");
assert.equal(videoSelect("Portrait").props.value, portrait.id, "bulk apply does not touch a different resolution");
assert.equal(folderPanel.button("Apply to matching screens").props.disabled, true);
assert.equal(folderPanel.writes.length, 0, "bulk apply updates the draft without saving it");
console.log("PASS one choice fills 46 matching screens and preserves manual choices, cleared screens and other sizes");
folderPicker().props.onChange({ target: { value: otherFolderId } });
folderPanel.render();
await settle();
assert.equal(folderPanel.mediaQueries.at(-1), otherFolderId);
assert.ok(folderPanel.find("p", item => text(item).includes("46 assignments outside this folder")));
folderPanel.button("Save draft").props.onClick();
assert.equal(folderPanel.writes.length, 0);
bulkPicker().props.onChange({ target: { value: replacement.id } });
assert.equal(folderPanel.button("Apply to matching screens").props.disabled, true, "the fill action cannot replace outside-folder assignments");
folderPanel.button("Replace 46 outside-folder assignments").props.onClick();
assert.ok(!folderPanel.render().some(item => text(item).includes("assignments outside this folder")));
folderPanel.button("Save draft").props.onClick();
await settle();
assert.equal(folderPanel.writes[0].folderId, otherFolderId);
assert.equal(folderPanel.writes[0].targets.filter(target => target.assetId === replacement.id && target.autoMatch === undefined).length, 46);
assert.equal(folderPanel.writes[0].targets.find(target => target.screenId === "shared").assetId, shared.id);
assert.equal(folderPanel.writes[0].targets.find(target => target.screenId === "portrait").assetId, null);
console.log("PASS explicit folder repair replaces 46 outside-folder assignments and preserves a video shared across folders");

const autoFolder = Promise.withResolvers();
const exactPortrait = { ...portrait, id: "upright-video", width: 1080, height: 1920 };
const uprightScreen = { id: "upright", name: "Upright", ...contentScreenSize("Upright", "1080x1920", "LCD") };
const namedWall = { id: "named-wall", name: "Video Wall 1920 × 1080", ...contentScreenSize("Video Wall 1920 × 1080", null, "Video Wall") };
const autoAssets = { assets: [
  landscape, exactPortrait,
  { ...landscape, id: "archived-match", archiveState: "archived" },
  { ...landscape, id: "uploading-match", status: "uploading" },
], folders: [{ id: folderId, name: "BENEFIT" }], maxBytes: 1024, chunkBytes: 256 };
const autoPanel = await panel(false, [], {
  screens: [
    screens[0], screens[1], screens[2],
    uprightScreen, namedWall,
    { id: "unknown", name: "Unknown", width: null, height: null },
    { id: "unmatched", name: "Unmatched", width: 2560, height: 1440 },
  ],
  mediaResponse: folder => folder === folderId ? autoFolder.promise : autoAssets,
});
autoPanel.button("New request").props.onClick();
autoPanel.render();
await settle();
const screenCheckbox = name => children(autoPanel.find("label", item => item.props.className === "cr-screen-choice" && text(item).startsWith(name)))[1];
for (const name of ["Animation Table 0", "Upright", namedWall.name, "Unknown", "Unmatched"]) {
  screenCheckbox(name).props.onChange({ target: { checked: true } });
}
const autoVideo = name => children(autoPanel.find("label", item => text(item).startsWith(`Video for ${name}`))).find(item => item.type === "select");
assert.equal(autoVideo("Animation Table 0").props.value, "", "All folders leaves the matching video for the uploader to choose");
autoPanel.find("label", item => text(item).startsWith("Video folder")).props.children[1]
  .props.onChange({ target: { value: folderId } });
assert.equal(autoVideo("Animation Table 0").props.disabled, true);
screenCheckbox("Animation Table 2").props.onChange({ target: { checked: true } });
autoFolder.resolve(autoAssets);
await settle();
autoPanel.render();
await settle();
assert.equal(autoVideo("Animation Table 0").props.value, landscape.id);
assert.equal(autoVideo("Animation Table 2").props.value, landscape.id, "screens added while the folder loads get the same exact match");
assert.equal(autoVideo("Upright").props.value, exactPortrait.id);
assert.equal(autoVideo(namedWall.name).props.value, "", "dimensions inferred from a screen name must not auto-assign a video");
assert.ok(autoPanel.find("small", item => text(item).startsWith("Playback resolution is estimated")));
autoPanel.button("Use video").props.onClick();
assert.equal(autoVideo(namedWall.name).props.value, landscape.id, "the inferred size is still available as a manual suggestion");
assert.equal(autoVideo("Unknown").props.value, "");
assert.equal(autoVideo("Unmatched").props.value, "");
assert.ok(autoPanel.find("span", item => text(item) === "No matching video"));
assert.equal(autoPanel.writes.length, 0, "proposed folder assignments remain in the draft until a save or submission");
autoVideo("Animation Table 0").props.onChange({ target: { value: "" } });
screenCheckbox("Animation Table 1").props.onChange({ target: { checked: true } });
assert.equal(autoVideo("Animation Table 1").props.value, landscape.id);
assert.equal(autoVideo("Animation Table 0").props.value, "", "adding another screen preserves a manual clear");
console.log("PASS automatic folder assignments wait for current videos and preserve manual choices");

const delayedFolder = Promise.withResolvers();
const retriedFolder = Promise.withResolvers();
const singleScreen = [{ id: "matching-screen", name: "Matching Screen", width: 1920, height: 1080, hasSavedPlaybackResolution: true }];
const commonAssets = { assets: [shared], folders: [{ id: folderId, name: "BENEFIT" }, { id: otherFolderId, name: "Other" }], maxBytes: 1024, chunkBytes: 256 };
const requestFolderSelect = viewer => viewer.find("label", item => text(item).startsWith("Video folder")).props.children[1];
const assignedVideo = (viewer, name) => viewer.find("label", item => text(item).startsWith(`Video for ${name}`)).props.children[2].props.value;

const viewFolder = Promise.withResolvers();
const switchView = await panel(false, [], {
  screens: singleScreen,
  mediaResponse: folder => folder === folderId ? viewFolder.promise : { ...commonAssets, assets: [replacement] },
});
switchView.button("New request").props.onClick();
switchView.render();
await settle();
requestFolderSelect(switchView).props.onChange({ target: { value: folderId } });
switchView.find("button", item => text(item).startsWith("Add matching")).props.onClick();
assert.equal(assignedVideo(switchView, "Matching Screen"), "");
switchView.setView("media");
await settle();
assert.equal(switchView.find("media-library", () => true).props.data.assets[0].id, replacement.id);
await settle();
switchView.setView("requests");
assert.equal(assignedVideo(switchView, "Matching Screen"), "", "the draft must ignore Media Library results");
viewFolder.resolve(commonAssets);
await settle();
switchView.render();
await settle();
assert.equal(assignedVideo(switchView, "Matching Screen"), shared.id);
switchView.button("Save draft").props.onClick();
await settle();
assert.equal(switchView.writes[0].targets[0].assetId, shared.id);
console.log("PASS pending assignments wait for the draft folder across Media Library navigation");

const uploadMatch = await panel(false, [], {
  screens: [screens[0], screens[1], screens[47], uprightScreen],
  mediaResponse: () => ({ ...commonAssets, assets: [landscape] }),
});
uploadMatch.button("New request").props.onClick();
requestFolderSelect(uploadMatch).props.onChange({ target: { value: folderId } });
uploadMatch.render();
await settle();
uploadMatch.find("button", item => text(item).startsWith("Add matching")).props.onClick();
const cleared = uploadMatch.find("label", item => text(item).startsWith("Video for Animation Table 0")).props.children[2];
assert.equal(cleared.props.value, landscape.id);
cleared.props.onChange({ target: { value: "" } });
const draftUpload = uploadMatch.find("media-library", () => true).props;
draftUpload.onBusyChange(true);
draftUpload.onAsset(landscape);
draftUpload.onAsset(portrait);
draftUpload.onAsset(exactPortrait);
assert.equal(assignedVideo(uploadMatch, "Portrait"), "", "auto-matching waits until the entire upload batch finishes");
await settle();
draftUpload.onAsset({ ...exactPortrait, id: "second-upright-video" });
draftUpload.onBusyChange(false);
uploadMatch.render();
await settle();
assert.equal(assignedVideo(uploadMatch, "Portrait"), portrait.id);
assert.equal(assignedVideo(uploadMatch, "Upright"), "", "two same-size uploads leave the decision to the uploader");
assert.equal(assignedVideo(uploadMatch, "Animation Table 0"), "", "reusing a ready video must respect a manual clear");
assert.equal(assignedVideo(uploadMatch, "Animation Table 1"), landscape.id, "uploads leave an existing assignment in place");
console.log("PASS inline uploads match blank screens after the batch and preserve manual choices");

let otherFolderReads = 0;
const pendingMedia = await panel(false, [], {
  screens: singleScreen,
  mediaResponse(folder) {
    if (folder !== otherFolderId) return commonAssets;
    return ++otherFolderReads === 1 ? delayedFolder.promise : retriedFolder.promise;
  },
});
pendingMedia.button("New request").props.onClick();
const chooseFolder = folder => pendingMedia.find("label", item => text(item).startsWith("Video folder"))
  .props.children[1].props.onChange({ target: { value: folder } });
chooseFolder(folderId);
pendingMedia.render();
await settle();
pendingMedia.find("button", item => text(item).startsWith("Add matching")).props.onClick();
assert.ok(pendingMedia.find("span", item => text(item) === "1 of 1 ready"));

chooseFolder(otherFolderId);
assert.ok(pendingMedia.find("span", item => item.props.role === "status" && text(item) === "Loading videos…"));
assert.equal(pendingMedia.button("Submit request").props.disabled, true);
assert.equal(pendingMedia.button("Save draft").props.disabled, false);
submitForm(pendingMedia);
assert.equal(pendingMedia.writes.length, 0);
assert.equal(pendingMedia.render().some(item => item.props.role === "alert"), false);

delayedFolder.resolve(Response.json({ error: "Could not load the selected folder." }, { status: 503 }));
await settle();
assert.ok(pendingMedia.find("span", item => item.props.role === "status" && text(item) === "Videos unavailable"));
assert.ok(pendingMedia.find("div", item => item.props.role === "alert" && text(item).includes("Could not load the selected folder.")));
assert.equal(pendingMedia.button("Submit request").props.disabled, true);
submitForm(pendingMedia);
assert.equal(pendingMedia.writes.length, 0);
pendingMedia.button("Retry loading videos").props.onClick();
assert.equal(pendingMedia.button("Submit request").props.disabled, true);
retriedFolder.resolve({ ...commonAssets, assets: [replacement] });
await settle();
assert.ok(pendingMedia.find("span", item => text(item) === "1 of 1 ready"));
assert.equal(pendingMedia.render().some(item => item.props.role === "alert"), false);
assert.equal(pendingMedia.button("Submit request").props.disabled, false);
submitForm(pendingMedia);
assert.equal(pendingMedia.writes[0].action, "submit");
assert.equal(pendingMedia.writes[0].folderId, otherFolderId);
assert.equal(pendingMedia.writes[0].targets[0].assetId, replacement.id, "a new folder replaces a provisional match with its unique video");
assert.equal(pendingMedia.writes[0].targets[0].autoMatch, true);
assert.match(pendingMedia.writes[0].assignmentFingerprint, /^[a-f0-9]{64}$/);
assert.equal(pendingMedia.writes[0].incompleteAcknowledgement, undefined);
await settle();

const laterDuplicate = await panel(false, [], { screens: [screens[0], screens[1]], mediaResponse: () => commonAssets });
laterDuplicate.button("New request").props.onClick();
requestFolderSelect(laterDuplicate).props.onChange({ target: { value: folderId } });
laterDuplicate.render();
await settle();
laterDuplicate.find("button", item => text(item).startsWith("Add matching")).props.onClick();
assert.equal(assignedVideo(laterDuplicate, "Animation Table 0"), shared.id);
laterDuplicate.find("button", item => item.props["aria-label"] === "Keep video for Animation Table 1").props.onClick();
const lateUpload = laterDuplicate.find("media-library", () => true).props;
lateUpload.onBusyChange(true);
lateUpload.onAsset(replacement);
lateUpload.onBusyChange(false);
assert.equal(assignedVideo(laterDuplicate, "Animation Table 0"), "");
assert.equal(assignedVideo(laterDuplicate, "Animation Table 1"), shared.id);
assert.ok(laterDuplicate.find("small", item => text(item) === "2 videos match this screen size."));
submitForm(laterDuplicate);
assert.equal(laterDuplicate.writes.length, 0, "a newly ambiguous automatic match requires a choice or acknowledgement");
bulkPicker(laterDuplicate).props.onChange({ target: { value: replacement.id } });
laterDuplicate.button("Apply to 1 screen").props.onClick();
assert.equal(assignedVideo(laterDuplicate, "Animation Table 0"), replacement.id);
assert.equal(assignedVideo(laterDuplicate, "Animation Table 1"), shared.id);
submitForm(laterDuplicate);
assert.deepEqual(laterDuplicate.writes[0].targets.map(({ assetId, autoMatch }) => [assetId, autoMatch]), [
  [replacement.id, undefined], [shared.id, undefined],
]);
await settle();
console.log("PASS a later upload clears ambiguous automatic matches and submitting a bulk choice preserves confirmed videos");

const draftFolderLoad = Promise.withResolvers();
const resumableDraft = await panel(false, [], {
  screens: [screens[0], screens[1]],
  mediaResponse: folder => folder === folderId ? draftFolderLoad.promise : commonAssets,
  writeResponse(body, count) {
    return Response.json({ request: { ...fixtures[0], ...body, version: `draft-save-${count}`, status: "draft",
      targets: body.targets.map(({ screenId, assetId, autoMatch }) => ({
        screen: screens.find(screen => screen.id === screenId), assetId, autoMatch, cmsId: null,
        match: assetId ? "ready" : "missing", progress: "pending",
      })),
    } });
  },
});
resumableDraft.button("New request").props.onClick();
resumableDraft.render();
await settle();
requestFolderSelect(resumableDraft).props.onChange({ target: { value: folderId } });
resumableDraft.find("button", item => text(item).startsWith("Add matching")).props.onClick();
resumableDraft.button("Save draft").props.onClick();
await settle();
assert.ok(resumableDraft.writes[0].targets.every(target => target.autoMatch === true && target.assetId === null));
draftFolderLoad.resolve(commonAssets);
resumableDraft.button("Edit request").props.onClick();
resumableDraft.render();
await settle();
assert.equal(assignedVideo(resumableDraft, "Animation Table 0"), shared.id);
resumableDraft.find("label", item => text(item).startsWith("Video for Animation Table 0")).props.children[2]
  .props.onChange({ target: { value: "" } });
resumableDraft.button("Save draft").props.onClick();
await settle();
assert.equal(resumableDraft.writes[1].targets[0].autoMatch, false);
resumableDraft.button("Edit request").props.onClick();
resumableDraft.render();
await settle();
assert.equal(assignedVideo(resumableDraft, "Animation Table 0"), "");
assert.equal(assignedVideo(resumableDraft, "Animation Table 1"), shared.id);
console.log("PASS a saved draft resumes pending matches and preserves an explicitly cleared assignment");

const linkedCorrectionRequest = { ...fixtures[0], folderId, targets: [
  { screen: screens[0], cmsId: "linked-cms", assetId: shared.id, assetName: shared.name, match: "ready", progress: "scheduled" },
  { screen: screens[1], cmsId: null, assetId: null, assetName: null, match: "missing", progress: "pending", autoMatch: true },
  { screen: screens[47], cmsId: null, assetId: null, assetName: null, match: "missing", progress: "pending", autoMatch: true },
  { screen: { ...screens[47], id: "cleared-portrait", name: "Cleared portrait" }, cmsId: null, assetId: null, assetName: null,
    match: "missing", progress: "pending", autoMatch: false },
] };
const linkedCorrection = await panel(false, [linkedCorrectionRequest], {
  screens: linkedCorrectionRequest.targets.map(target => target.screen),
  mediaResponse: () => ({ ...commonAssets, assets: [shared, replacement] }),
});
linkedCorrection.open(linkedCorrectionRequest.campaignName);
linkedCorrection.button("Edit request").props.onClick();
linkedCorrection.render();
await settle();
assert.equal(requestFolderSelect(linkedCorrection).props.disabled, true, "a linked screen keeps the folder locked during corrections");
bulkPicker(linkedCorrection).props.onChange({ target: { value: replacement.id } });
linkedCorrection.button("Apply to 1 screen").props.onClick();
assert.equal(assignedVideo(linkedCorrection, "Animation Table 0"), shared.id, "bulk apply preserves a CMS-linked assignment of the same size");
assert.equal(assignedVideo(linkedCorrection, "Animation Table 1"), replacement.id);
assert.equal(assignedVideo(linkedCorrection, "Portrait"), "");
const correctionUpload = linkedCorrection.find("media-library", () => true).props;
correctionUpload.onBusyChange(true);
correctionUpload.onAsset(portrait);
correctionUpload.onBusyChange(false);
assert.equal(assignedVideo(linkedCorrection, "Portrait"), portrait.id);
assert.equal(assignedVideo(linkedCorrection, "Cleared portrait"), "");
assert.equal(assignedVideo(linkedCorrection, "Animation Table 0"), shared.id);
console.log("PASS a matching correction upload fills only the unresolved automatic screen in a locked folder");

const movedInventory = [{ ...singleScreen[0], location: "Original destination" }];
const movedAssignment = await panel(false, [], {
  screens: movedInventory,
  mediaResponse: () => commonAssets,
  writeResponse(body, count) {
    if (count === 1) {
      movedInventory[0] = { ...movedInventory[0], locationId: "new-location", location: "New destination", region: "New region" };
      return Response.json({ error: "Screen assignments changed. Review the updated locations, videos and warnings before submitting again.", code: contentAssignmentsChanged }, { status: 409 });
    }
    return Response.json({ request: { ...fixtures[0], id: body.id, status: "submitted", editable: false } });
  },
});
movedAssignment.button("New request").props.onClick();
movedAssignment.render();
await settle();
movedAssignment.find("button", item => text(item).startsWith("Add matching")).props.onClick();
movedAssignment.button("Use video").props.onClick();
assert.ok(movedAssignment.find("small", item => text(item).startsWith("Original destination")));
submitForm(movedAssignment);
await settle();
movedAssignment.render();
await settle();
assert.equal(movedAssignment.writes.length, 1, "a refreshed move never submits automatically");
assert.ok(movedAssignment.find("small", item => text(item).startsWith("New destination · New region")));
assert.ok(movedAssignment.find("div", item => item.props.role === "alert" && text(item).includes("updated locations")));
submitForm(movedAssignment);
await settle();
assert.notEqual(movedAssignment.writes[1].assignmentFingerprint, movedAssignment.writes[0].assignmentFingerprint);
assert.equal(movedAssignment.writes[1].incompleteAcknowledgement, undefined);
assert.ok(movedAssignment.find("div", item => text(item) === "Request submitted for review."));
console.log("PASS a ready assignment refreshes the visible destination and waits for the uploader to submit again");

const mismatchInventory = [...singleScreen];
const mismatched = await panel(false, [], {
  screens: mismatchInventory,
  mediaResponse: () => ({ ...commonAssets, assets: [portrait] }),
  writeResponse(body, count) {
    if (count === 1) {
      mismatchInventory[0] = { ...mismatchInventory[0], width: 2560 };
      return Response.json({ error: "Screen assignments changed. Review the current videos and warnings before submitting again.", code: contentAssignmentsChanged }, { status: 409 });
    }
    return Response.json({ request: { ...fixtures[0], id: body.id, status: "submitted", editable: false } });
  },
});
mismatched.button("New request").props.onClick();
mismatched.render();
await settle();
mismatched.find("button", item => text(item).startsWith("Add matching")).props.onClick();
mismatched.find("label", item => text(item).startsWith("Video for Matching Screen")).props.children[2]
  .props.onChange({ target: { value: portrait.id } });
assert.ok(mismatched.find("span", item => text(item) === "Size does not match"));
submitForm(mismatched);
assert.equal(mismatched.writes.length, 0);
assert.ok(mismatched.find("section", item => item.props.role === "alert" && text(item).includes("screens need attention")));
const acknowledgement = () => children(mismatched.find("section", item => item.props.role === "alert" && text(item).includes("screens need attention")))
  .find(item => item.type === "input" && item.props.type === "checkbox").props;
acknowledgement().onChange({ target: { checked: true } });
submitForm(mismatched);
await settle();
mismatched.render();
await settle();
assert.match(mismatched.writes[0].incompleteAcknowledgement, /^[a-f0-9]{64}$/);
assert.equal(mismatched.writes[0].assignmentFingerprint, mismatched.writes[0].incompleteAcknowledgement);
assert.ok(mismatched.find("span", item => text(item) === "2560 × 1080"));
assert.ok(mismatched.find("div", item => item.props.role === "alert" && text(item).includes("Screen assignments changed")));
assert.equal(acknowledgement().checked, false);
submitForm(mismatched);
assert.equal(mismatched.writes.length, 1);
acknowledgement().onChange({ target: { checked: true } });
submitForm(mismatched);
await settle();
assert.match(mismatched.writes[1].incompleteAcknowledgement, /^[a-f0-9]{64}$/);
assert.notEqual(mismatched.writes[1].incompleteAcknowledgement, mismatched.writes[0].incompleteAcknowledgement);
assert.ok(mismatched.find("div", item => text(item) === "Request submitted for review."));
console.log("PASS submission waits for current folder data and requires a fresh confirmation after a screen size changes");

const resolutionWarning = "The screen name says 1280 × 720. LCD hardware records 1920 × 1080. Using 1920 × 1080 for video matching.";
const lcdScreen = { ...singleScreen[0], id: "lcd-screen", name: "LCD 1280 x 720", resolutionWarning };
const lcdAssignment = await panel(false, [], { screens: [lcdScreen], mediaResponse: () => commonAssets });
lcdAssignment.button("New request").props.onClick();
lcdAssignment.render();
await settle();
lcdAssignment.find("button", item => text(item).startsWith("Add matching")).props.onClick();
const assignmentWarning = lcdAssignment.find("small", item => text(item) === resolutionWarning);
const lcdSelect = children(lcdAssignment.find("label", item => text(item).startsWith("Video for LCD")))
  .find(item => item.type === "select");
assert.ok(assignmentWarning.props.id);
assert.equal(lcdSelect.props["aria-describedby"], assignmentWarning.props.id, "The video selector announces the resolution warning");
assert.equal(lcdAssignment.render().filter(item => item.type === "small" && text(item) === resolutionWarning).length, 1);
lcdAssignment.button("Use video").props.onClick();
assert.ok(lcdAssignment.find("span", item => text(item) === "1 of 1 ready"));
submitForm(lcdAssignment);
await settle();
assert.equal(lcdAssignment.writes[0].action, "submit");
assert.equal(lcdAssignment.writes[0].incompleteAcknowledgement, undefined, "The resolution note does not turn a matching video into an incomplete assignment");

const lcdReview = await panel(true, [{
  ...fixtures[0], status: "submitted", editable: false,
  targets: [{ ...archiveTarget, screen: lcdScreen, assetId: shared.id, assetName: shared.name }],
}]);
lcdReview.open("First request");
assert.ok(lcdReview.find("small", item => text(item) === resolutionWarning));
assert.equal(lcdReview.button("Create CMS drafts").props.disabled, false);
console.log("PASS LCD disagreement appears for uploaders and admins without blocking a matching video");

const newRequestInventory = Promise.withResolvers();
const currentLcdVideo = { ...shared, id: "current-lcd-video", name: "Current LCD.mp4", width: 1280, height: 720 };
let newRequestInventoryReads = 0;
const lcdCreator = await panel(false, [], {
  screens: [lcdScreen],
  mediaResponse: () => ({ ...commonAssets, assets: [shared, currentLcdVideo] }),
  listResponse: data => ++newRequestInventoryReads === 1 ? Response.json(data) : newRequestInventory.promise,
});
lcdCreator.button("New request").props.onClick();
const addToNewRequest = () => lcdCreator.find("button", item => text(item).startsWith("Add matching"));
assert.ok(lcdCreator.find("span", item => text(item) === "Refreshing screens…"));
assert.equal(addToNewRequest().props.disabled, true);
assert.equal(lcdCreator.button("Submit request").props.disabled, true);
newRequestInventory.resolve(Response.json({ requests: [], groups: [], screens: [{ ...lcdScreen, width: 1280, height: 720, resolutionWarning: undefined }] }));
await settle();
assert.equal(newRequestInventoryReads, 2);
assert.equal(addToNewRequest().props.disabled, false);
addToNewRequest().props.onClick();
lcdCreator.button("Use video").props.onClick();
assert.ok(lcdCreator.find("span", item => text(item) === "1 of 1 ready"));
submitForm(lcdCreator);
await settle();
assert.equal(lcdCreator.writes[0].targets[0].assetId, currentLcdVideo.id);
assert.equal(lcdCreator.writes[0].incompleteAcknowledgement, undefined);
console.log("PASS a new request waits for updated screen inventory and suggests the video for the new size");

const formerLcdSize = { ...lcdScreen, width: 1280, height: 720, resolutionWarning: undefined };
const formerLcdTarget = { ...archiveTarget, screen: formerLcdSize, assetId: shared.id, assetName: shared.name, match: "mismatch" };
const lcdCorrection = { ...fixtures[0], folderId, targets: [formerLcdTarget] };
const currentLcdCorrection = { ...lcdCorrection, targets: [{ ...formerLcdTarget, screen: lcdScreen, match: "ready" }] };
const editInventory = Promise.withResolvers(), retryInventory = Promise.withResolvers();
let lcdInventoryReads = 0, listWithCurrentInventory;
const lcdEditor = await panel(false, [lcdCorrection], {
  screens: [formerLcdSize], mediaResponse: () => commonAssets,
  detailResponse: () => Response.json({ request: currentLcdCorrection }),
  listResponse(data) {
    lcdInventoryReads++;
    if (lcdInventoryReads === 2) return editInventory.promise;
    if (lcdInventoryReads === 3) {
      listWithCurrentInventory = { ...data, requests: [currentLcdCorrection], screens: [lcdScreen] };
      return retryInventory.promise;
    }
    return Response.json(data);
  },
});
lcdEditor.open("First request");
lcdEditor.button("Refresh status").props.onClick();
await settle();
assert.ok(lcdEditor.find("small", item => text(item) === resolutionWarning));
lcdEditor.button("Edit request").props.onClick();
lcdEditor.render();
await settle();
const editingLcdSelect = () => children(lcdEditor.find("label", item => text(item).startsWith("Video for LCD")))
  .find(item => item.type === "select");
assert.ok(lcdEditor.find("span", item => text(item) === "Refreshing screens…"));
assert.equal(editingLcdSelect().props.disabled, true);
assert.equal(lcdEditor.button("Submit request").props.disabled, true);
lcdEditor.find("textarea", () => true).props.onChange({ target: { value: "Keep these correction notes." } });
submitForm(lcdEditor);
assert.equal(lcdEditor.writes.length, 0);

editInventory.resolve(Response.json({ error: "Could not load screen inventory." }, { status: 503 }));
await settle();
assert.ok(lcdEditor.find("div", item => item.props.role === "alert" && text(item).includes("Could not load screen inventory.")));
assert.equal(lcdEditor.button("Submit request").props.disabled, true);
lcdEditor.button("Retry loading screens").props.onClick();
assert.equal(editingLcdSelect().props.disabled, true);
retryInventory.resolve(Response.json(listWithCurrentInventory));
await settle();
assert.ok(lcdEditor.find("small", item => text(item) === resolutionWarning));
assert.ok(lcdEditor.find("span", item => text(item) === "1 of 1 ready"));
assert.ok(lcdEditor.render().every(item => item.props.role !== "alert"));
assert.equal(editingLcdSelect().props.disabled, false);
assert.ok(children(editingLcdSelect()).some(item => item.type === "option" && item.props.value === shared.id && !item.props.disabled));
assert.equal(lcdEditor.button("Submit request").props.disabled, false);
submitForm(lcdEditor);
await settle();
assert.equal(lcdEditor.writes[0].notes, "Keep these correction notes.");
assert.equal(lcdEditor.writes[0].incompleteAcknowledgement, undefined);
console.log("PASS editing a refreshed LCD request waits for inventory and preserves the correction on retry");

for (const { action, failBeforeSave = false } of [
  { action: "Cancel" },
  { action: "Save draft" },
  { action: "Save draft", failBeforeSave: true },
]) {
  const inventory = Promise.withResolvers(), saveResponse = Promise.withResolvers();
  const original = { ...fixtures[0], status: "draft" };
  let inventorySignal, reads = 0;
  const editor = await panel(false, [original], {
    listResponse(data, signal) {
      if (++reads !== 2) return Response.json(data);
      inventorySignal = signal;
      return inventory.promise;
    },
    writeResponse: body => saveResponse.promise.then(() => Response.json({
      request: { ...original, version: "version-2", notes: body.notes },
    })),
  });
  editor.open(original.campaignName);
  editor.button("Edit request").props.onClick();
  assert.equal(inventorySignal?.aborted, false);
  editor.find("textarea", () => true).props.onChange({ target: { value: "Draft notes before inventory loads." } });
  assert.equal(editor.button(action).props.disabled, false);
  editor.button(action).props.onClick();

  const failInventory = () => inventory.resolve(Response.json({ error: "Screen refresh failed." }, { status: 503 }));
  if (failBeforeSave) {
    failInventory();
    await settle();
  }
  if (action === "Save draft") {
    assert.equal(editor.writes.at(0)?.notes, "Draft notes before inventory loads.");
    saveResponse.resolve();
    await settle();
  } else assert.equal(editor.writes.length, 0);

  assert.equal(editor.button("Refresh status").props.disabled, false);
  if (!failBeforeSave) {
    assert.equal(inventorySignal.aborted, true);
    failInventory();
    await settle();
  }
  assert.ok(editor.render().every(item => item.props.role !== "alert"));
  if (action === "Save draft") assert.ok(editor.find("div", item => item.props.role === "status" && text(item) === "Draft saved."));
}
console.log("PASS canceling or saving a draft cancels its inventory refresh and clears edit errors");

const failedEditInventory = Promise.withResolvers();
const draftSaveError = "Choose a valid playback period.";
const retainedDraftNotes = "Keep the notes after both failures.";
let failedEditReads = 0;
const failedEdit = await panel(false, [{ ...fixtures[0], status: "draft" }], {
  listResponse: data => ++failedEditReads === 2 ? failedEditInventory.promise : Response.json(data),
  writeResponse: () => Response.json({ error: draftSaveError }, { status: 400 }),
});
failedEdit.open("First request");
failedEdit.button("Edit request").props.onClick();
failedEdit.find("textarea", () => true).props.onChange({ target: { value: retainedDraftNotes } });
failedEdit.button("Save draft").props.onClick();
await settle();
const visibleSaveError = () => failedEdit.find("div", item => item.props.role === "alert" && text(item).includes(draftSaveError));
assert.ok(visibleSaveError());
failedEditInventory.resolve(Response.json({ error: "Screen refresh failed." }, { status: 503 }));
await settle();
assert.ok(visibleSaveError());
assert.equal(failedEdit.find("textarea", () => true).props.value, retainedDraftNotes);
assert.equal(failedEdit.button("Retry loading screens").props.disabled, false);
console.log("PASS a failed inventory refresh preserves the save error and draft notes");

console.log("Content request resolution, recovery after lost writes, refresh cancellation, LAN creation, release selection, and staff media navigation checks passed.");
