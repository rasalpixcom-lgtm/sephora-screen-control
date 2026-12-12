import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";
import { contentAssignmentsChanged, contentScreenSize } from "../lib/content-requests.ts";

for (const separator of ["x", "X", "×", "*"]) {
  assert.deepEqual(contentScreenSize(`Animation Table 1920 ${separator} 1080`, null), { width: 1920, height: 1080 });
}
assert.deepEqual(contentScreenSize("Animation Table", "1920*1080"), { width: 1920, height: 1080 });
assert.deepEqual(contentScreenSize("Animation Table 1920 × 1080", "1920*1080"), { width: 1920, height: 1080 });
assert.deepEqual(contentScreenSize("Animation Table 2300 x 800", "1920*1080"), { width: null, height: null });
assert.deepEqual(contentScreenSize("Animation Table 1920", "x1080"), { width: null, height: null });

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
      return Response.json({ requests: requestFixtures, screens: options.screens ?? [], groups: [], hasMore });
    }
    if (url.searchParams.has("id")) {
      if (detailResponse) return detailResponse(url.searchParams.get("id"));
      return new Promise(resolve => { refreshes.push({ resolve, signal: fetchOptions.signal }); });
    }
    throw new Error(`Unexpected fixture URL ${path}`);
  }
  const { writeResponse, detailResponse, hasMore = false, pageTwoResponse: optionsForList } = options;
  const { adminAccountId = "review-admin", clientId = "review-client", reviewDrafts = new Map() } = options;
  const documentListeners = new Map();
  const location = new URL("http://127.0.0.1/admin/content-requests");
  class LinkElement {
    constructor(props) {
      this.props = props;
      this.href = new URL(props.href, location).href;
    }
    closest(selector) { return selector === "a[href]" ? this : null; }
    getAttribute(name) { return this.props[name] ?? null; }
    hasAttribute(name) { return Object.hasOwn(this.props, name); }
  }
  const context = vm.createContext({
    module: { exports: {} }, hooks, testFetch, reviewDrafts, AbortController, TextEncoder, URL, URLSearchParams, Element: LinkElement,
    crypto: { getRandomValues: crypto.getRandomValues.bind(crypto) },
    window: { location, addEventListener: ignore, removeEventListener: ignore, confirm: options.confirm ?? (() => true), setTimeout: setImmediate, clearTimeout: clearImmediate },
    document: {
      addEventListener: (name, listener) => documentListeners.set(name, listener),
      removeEventListener: name => documentListeners.delete(name),
    },
  });
  vm.runInContext(outputFiles[0].text, context);
  function render() {
    cursor = 0;
    const tree = children(context.module.exports.default({ admin, adminAccountId, clientId }));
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
  function clickLink(label) {
    const { props } = find("a", item => text(item).trim() === label);
    const event = {
      target: new LinkElement(props), button: 0, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation: ignore,
    };
    documentListeners.get("click")?.(event);
    return !event.defaultPrevented;
  }
  function unmount() { for (const slot of slots) slot?.cleanup?.(); }
  return { render, find, button, clickLink, unmount, refreshes, writes, mediaQueries, open: label => find("button", item => text(item).startsWith(label)).props.onClick() };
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

// Browser Back/Forward can remount the panel in the same document without a link click.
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
confirmDiscard = false;
assert.equal(reviewPanel.clickLink("CMS update"), false, "Canceling the CMS link leaves the request open");
assert.equal(reviewNote().value, "Keep this note before opening CMS.");
confirmDiscard = true;
assert.equal(reviewPanel.clickLink("CMS update"), true, "Confirming discard allows the CMS link");
reviewPanel.unmount();
reviewPanel = await openReviewPanel();
reviewPanel.open("First request");
assert.equal(reviewNote().value, fixtures[0].reviewNote, "Confirming discard from an app link clears the pending note");

reviewNote().onChange({ target: { value: "Please provide a matching video." } });
reviewPanel.button("Request changes").props.onClick();
await settle();
assert.deepEqual(reviewPanel.writes.at(-1), {
  action: "review", status: "changes_requested", id: fixtures[0].id, version: "cms-created", reviewNote: "Please provide a matching video.",
});
reviewPanel.button("All requests").props.onClick();
await settle();
assert.equal(discardPrompts.length, 4, "Saving the review note clears the navigation warning");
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
assert.equal(discardPrompts.length, 4, "A completed request does not restore a dirty draft or prompt when closing");
reviewPanel.unmount();
console.log("Admin notes survive a remount, are isolated by request, client, and account, and clear after discard or publish. Completed requests show published feedback.");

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
const lostSubmission = await panel(false, [submittedFixture], {
  writeResponse(_body, count) {
    if (count === 1) throw new TypeError("The submit response was lost");
    return Response.json({ error: "This request changed elsewhere." }, { status: 409 });
  },
  detailResponse() {
    if (++receiptChecks === 1) return Response.json({ error: "Unavailable" }, { status: 503 });
    return Response.json({ request: { ...submittedFixture, version: "saved-submission", status: "submitted", editable: false } });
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
  ...Array.from({ length: 47 }, (_, index) => ({ id: `animation-${index}`, name: `Animation Table ${index}`, width: 1920, height: 1080 })),
  { id: "portrait", name: "Portrait", width: 420, height: 1008 },
  { id: "shared", name: "Shared landscape", width: 1920, height: 1080 },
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
videoSelect("Shared landscape").props.onChange({ target: { value: shared.id } });
const bulkPicker = () => children(folderPanel.find("label", item => text(item).startsWith("Video for matching screens")))
  .find(item => item.type === "select");
bulkPicker().props.onChange({ target: { value: landscape.id } });
folderPanel.button("Assign to matching screens").props.onClick();
folderPicker().props.onChange({ target: { value: otherFolderId } });
folderPanel.render();
await settle();
assert.equal(folderPanel.mediaQueries.at(-1), otherFolderId);
assert.ok(folderPanel.find("p", item => text(item).includes("47 assignments outside this folder")));
folderPanel.button("Save draft").props.onClick();
assert.equal(folderPanel.writes.length, 0);
bulkPicker().props.onChange({ target: { value: replacement.id } });
assert.equal(folderPanel.button("Assign to matching screens").props.disabled, false);
folderPanel.button("Assign to matching screens").props.onClick();
assert.equal(folderPanel.button("Assign to matching screens").props.disabled, true);
folderPanel.button("Save draft").props.onClick();
await settle();
assert.equal(folderPanel.writes[0].folderId, otherFolderId);
assert.equal(folderPanel.writes[0].targets.filter(target => target.assetId === replacement.id).length, 47);
assert.equal(folderPanel.writes[0].targets.find(target => target.screenId === "shared").assetId, shared.id);
assert.equal(folderPanel.writes[0].targets.find(target => target.screenId === "portrait").assetId, null);
console.log("PASS folder change replaces 47 assignments in bulk and preserves an existing matching video shared across folders");

const delayedFolder = Promise.withResolvers();
const retriedFolder = Promise.withResolvers();
const singleScreen = [{ id: "matching-screen", name: "Matching Screen", width: 1920, height: 1080 }];
const commonAssets = { assets: [shared], folders: [{ id: folderId, name: "BENEFIT" }, { id: otherFolderId, name: "Other" }], maxBytes: 1024, chunkBytes: 256 };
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
pendingMedia.button("Use video").props.onClick();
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
retriedFolder.resolve(commonAssets);
await settle();
assert.ok(pendingMedia.find("span", item => text(item) === "1 of 1 ready"));
assert.equal(pendingMedia.render().some(item => item.props.role === "alert"), false);
assert.equal(pendingMedia.button("Submit request").props.disabled, false);
submitForm(pendingMedia);
assert.equal(pendingMedia.writes[0].action, "submit");
assert.equal(pendingMedia.writes[0].folderId, otherFolderId);
assert.equal(pendingMedia.writes[0].targets[0].assetId, shared.id);
assert.equal(pendingMedia.writes[0].incompleteAcknowledgement, undefined);
await settle();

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

console.log("Content request resolution, recovery after lost writes, refresh cancellation, LAN creation, release selection, and staff media navigation checks passed.");
