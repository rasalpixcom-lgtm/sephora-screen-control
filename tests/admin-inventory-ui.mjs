import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { transform } from "esbuild";

const entities = [
  { id: "country", type: "country", name: "Country", deletePreview: { version: "country-delete", descendants: 5 } },
  { id: "region", type: "region", name: "Region", parentId: "country", deletePreview: { version: "region-delete", descendants: 3 } },
  { id: "store", type: "store", name: "Store", parentId: "region", deletePreview: { version: "store-delete", descendants: 2 } },
  { id: "screen", type: "screen", name: "Screen", parentId: "store", liveUrl: "https://example.test/screen", hasSavedPlaybackResolution: false, onsignPlayerId: "fixture-player" },
  { id: "ready-screen", type: "screen", name: "Ready Screen", parentId: "store", hasSavedPlaybackResolution: true },
  { id: "empty-store", type: "store", name: "Empty Store", parentId: "region", deletePreview: { version: "empty-delete", descendants: 0 } },
];
const inventory = { entities, display: { selection: {} }, locationDetails: { store: { fields: { address: "Existing address" }, version: "details-version" } }, locationPhotos: [{ id: "existing-photo", locationId: "store", position: 0, label: "Entrance" }], members: [] };
const sharedPlaces = [
  { id: "shared-country", type: "country", name: "Shared country", parentId: null },
  { id: "shared-region", type: "region", name: "Shared region", parentId: "shared-country" },
  { id: "shared-store", type: "store", name: "Shared store", parentId: "shared-region" },
];

const posts = [];
let respond;
function clientFetch(path, options) {
  if (path === "/api/state?activity=none" || path === "/api/state?activity=none&includePlaybackResolution=1") return Promise.resolve(Response.json(inventory));
  if (path === "/api/geography") return Promise.resolve(Response.json({ places: sharedPlaces }));
  assert.ok(path === "/api/state" || path === "/api/state?includePlaybackResolution=1");
  assert.equal(options.method, "POST");
  posts.push(JSON.parse(options.body));
  return new Promise(resolve => { respond = resolve; });
}

const jsx = (type, props) => ({ type, props });
const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const component = (tree, type) => tree.find(node => node.type === type)?.props ?? assert.fail(`Missing ${type}`);
const settle = () => new Promise(setImmediate);

const loadModule = async file => (await transform(await fs.readFile(new URL(`../${file}`, import.meta.url), "utf8"), { format: "cjs", loader: file.endsWith(".tsx") ? "tsx" : "ts", jsx: "automatic" })).code;
const filterCode = await loadModule("lib/onsign-screen-filters.ts");
const filterComponentCode = await loadModule("components/onsign-screen-filters.tsx");
const inventoryCode = await loadModule("lib/screen-inventory-report.ts");
const navigationCode = await loadModule("components/screen-list-navigation.ts");

async function mount(file, props, browser = {}) {
  const slots = [];
  const effects = [];
  let cursor = 0;
  function memo(callback, deps) {
    const index = cursor++;
    const previous = slots[index];
    if (previous && previous.deps.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return previous.value;
    const value = callback();
    slots[index] = { deps, value };
    return value;
  }
  const mocks = {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
        return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
      },
      useMemo: memo,
      useCallback: (callback, deps) => memo(() => callback, deps),
      useRef: initial => memo(() => ({ current: initial }), []),
      useId: () => "screen-details",
      useSyncExternalStore: (_subscribe, snapshot, serverSnapshot) => browser.window ? snapshot() : serverSnapshot(),
      useEffect(callback, deps) {
        const index = cursor++;
        const previous = slots[index];
        if (previous && previous.deps.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
        effects.push(() => {
          previous?.cleanup?.();
          slots[index] = { deps, cleanup: callback() };
        });
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "@/lib/client-fetch": { clientFetch: (path, options) =>
      path === "/api/onsign?view=filters" && browser.onSignFetch ? browser.onSignFetch(options) : clientFetch(path, options) },
    "@/lib/screen-type": { screenTypes: ["LED", "LCD", "Video Wall"] },
    "@/lib/location-filters": { locationCountsByCountry: () => new Map(), locationCountsByRegion: () => new Map() },
    "@/components/onsign-screen-filters": {
      __esModule: true, default: "screen-filters",
      useOnSignScreenFilters: (_screens, _revision, _enabled, filters, setFilters) => ({ filters, setFilters, players: new Map(), ready: browser.onSignReady ?? false }),
    },
  };
  function evaluate(code) {
    const fixtureModule = { exports: {} };
    vm.runInNewContext(code, {
      module: fixtureModule, URLSearchParams, Event, AbortController, window: browser.window, document: browser.document,
      require: path => mocks[path] ?? new Proxy({ __esModule: true, default: path }, { get: (value, key) => Reflect.get(value, key) ?? key }),
    });
    return fixtureModule.exports;
  }
  mocks["@/lib/onsign-screen-filters"] = evaluate(filterCode);
  if (browser.onSignFetch) mocks["@/components/onsign-screen-filters"] = evaluate(filterComponentCode);
  mocks["@/lib/screen-inventory-report"] = evaluate(inventoryCode);
  mocks["@/components/screen-list-navigation"] = evaluate(navigationCode);
  const { default: view } = evaluate(await loadModule(`components/${file}.tsx`));
  return () => {
    cursor = 0;
    const tree = nodes(view(props));
    const screenTable = tree.find(node => node.props.className === "adm-table-wrap")?.props.ref;
    if (screenTable && browser.table) screenTable.current = browser.table;
    for (const effect of effects.splice(0)) effect();
    return tree;
  };
}

const screen = entities[3];
const renderDetails = await mount("admin-dashboard", { section: "screens", screenDetails: { screen } });
const dashboard = renderDetails();
const detailProps = component(dashboard, "@/components/onsign-screen-details");
const renderHeader = await mount("onsign-screen-details", detailProps);
const expandedProps = component(renderHeader(), "./onsign-expanded-details");
const renderTabs = await mount("onsign-expanded-details", expandedProps);
const links = [...dashboard, ...nodes(detailProps.header(null))].filter(node => node.type === "a" || node.type === "next/link");
assert.ok(links.some(link => link.props.className === "onsign-back-link" && link.props.href === "/admin/screens"));
assert.ok(links.some(link => link.props.href === "/workspaces"));
assert.ok(links.some(link => link.props.href === "/admin/settings"));
assert.ok(links.every(link => link.type === "a"), "Screen Details exits honor native browser history and the editors' beforeunload guards");

const renderDashboard = await mount("admin-dashboard", { section: "dashboard" });
const dashboardLinks = renderDashboard();
for (const section of ["cms-support", "content-requests"]) {
  assert.ok(dashboardLinks.some(node => node.type === "a" && node.props.href === `/admin/${section}`),
    `Entering ${section} creates a separate browser document`);
  const renderEditing = await mount("admin-dashboard", { section });
  const editingLinks = renderEditing().filter(node => node.type === "a" || node.type === "next/link");
  assert.ok(editingLinks.some(link => link.props.href === "/admin"));
  assert.ok(editingLinks.some(link => link.props.href === "/workspaces"));
  assert.ok(editingLinks.every(link => link.type === "a"), `Leaving ${section} uses native navigation`);
}

const renderPortal = await mount("content-requests-workspace", {
  clientId: "sephora", clientName: "Sephora", accountEmail: "uploader@example.test", canSwitchClient: true,
});
const portalLinks = renderPortal().filter(node => node.type === "a" || node.type === "next/link");
assert.deepEqual(portalLinks.map(node => [node.type, node.props.href]).sort(), [
  ["a", "/account"], ["a", "/content-requests"], ["a", "/workspaces"],
]);

for (const [tab, path] of [["hardware", "screen-hardware-inventory"], ["ppm", "screen-ppm-inspection"], ["photos", "screen-gallery"], ["notes", "screen-notes"], ["remote", "screen-remote-access"]]) {
  const select = id => renderTabs().find(node => node.props.id === `screen-details-${id}-tab`).props.onClick();
  select(tab);
  const { onLeaveGuard } = component(renderTabs(), `./${path}`);
  onLeaveGuard(() => false);
  select("device");
  assert.ok(renderTabs().some(node => node.props.id === `screen-details-${tab}-tab` && node.props["aria-selected"]), `${tab} can keep unsaved work when changing tabs`);
  onLeaveGuard(() => true);
  select("device");
  assert.ok(renderTabs().some(node => node.props.id === "screen-details-device-tab" && node.props["aria-selected"]), `${tab} permits changing tabs after confirmation`);
  onLeaveGuard(null);
}

for (const [section, name, fieldCount] of [["screens", "Screen", 4], ["countries", "Country", 2], ["regions", "Region", 2], ["locations", "Store", 3]]) {
  const render = await mount("admin-dashboard", { section });
  render();
  await settle();
  if (section === "screens") {
    const links = render();
    const details = links.find(node => node.props["aria-label"] === "Details for Screen");
    assert.equal(details?.type, "a", "Screen Details opens in a new document so browser Back can prompt");
    assert.equal(details.props.href, "/admin/screens/screen");
    assert.ok(links.some(node => node.type === "next/link" && node.props.href === "/workspaces"), "ordinary dashboard navigation stays client-side");
  }
  render().find(node => node.props["aria-label"] === `Edit ${name}`).props.onClick();
  const form = () => component(render(), "form");
  const fields = () => nodes(form().children).filter(node => ["input", "select", "textarea"].includes(node.type));
  assert.equal(fields().length, fieldCount);
  assert.ok(fields().every(node => !node.props.disabled));
  fields()[0].props.onChange({ target: { value: `Edited ${name}` } });
  const save = form().onSubmit({ preventDefault() {} });
  assert.equal(posts.at(-1).name, `Edited ${name}`);
  assert.ok(fields().every(node => node.props.disabled));
  respond(Response.json({ error: "Fixture save failure" }, { status: 503 }));
  await save;
  assert.equal(fields()[0].props.value, `Edited ${name}`);
  assert.ok(fields().every(node => !node.props.disabled));
}

for (const [section, name, sharedKey, target] of [["screens", "Screen", "sharedLocationId", "shared-store"], ["locations", "Store", "sharedRegionId", "shared-region"]]) {
  const render = await mount("admin-dashboard", { section });
  render(); await settle();
  render().find(node => node.props["aria-label"] === `Edit ${name}`).props.onClick();
  render(); await settle();
  const form = () => component(render(), "form");
  const formNodes = () => nodes(form().children);
  const source = formNodes().find(node => node.type === "select" && node.props.value === "client");
  assert.ok(source, "An existing item opens with its existing client destination");
  source.props.onChange({ target: { value: "shared" } });
  const picker = label => formNodes().find(node => node.type === "@/components/location-picker" && node.props.label === label).props;
  assert.ok(formNodes().find(node => node.type === "button" && node.props.type === "submit").props.disabled, "Switching destinations requires a fresh selection");
  picker("Country").onChange("shared-country");
  picker("Region").onChange("shared-region");
  if (section === "screens") picker("Location").onChange("shared-store");
  const save = form().onSubmit({ preventDefault() {} });
  const body = posts.at(-1);
  assert.equal(body.action, "update");
  assert.equal(body.id, section === "screens" ? "screen" : "store");
  assert.equal(body[sharedKey], target);
  assert.equal("parentId" in body, false, "A shared destination is never sent as a client inventory ID");
  if (section === "screens") assert.equal(body.onsignPlayerId, "fixture-player", "Relocating a screen keeps its connection");
  else {
    assert.equal("locationDetails" in body, false, "Moving a location does not rewrite unchanged details");
    assert.equal("locationPhotos" in body, false, "Moving a location does not rewrite unchanged reference photos");
  }
  respond(Response.json(inventory)); await save;
}

for (const [section, name] of [["countries", "Country"], ["regions", "Region"], ["locations", "Store"]]) {
  const render = await mount("admin-dashboard", { section });
  render(); await settle();
  render().find(node => node.props["aria-label"] === `Delete ${name}`).props.onClick();
  const dialog = render().find(node => node.type === "AlertDialog" && node.props.open);
  const contents = nodes(dialog.props.children);
  assert.equal(contents.find(node => node.type === "AlertDialogTitle").props.children, `Cannot delete ${name}`);
  assert.ok(!contents.some(node => node.type === "AlertDialogAction"), "Non-empty geography has no destructive confirmation action");
}
const emptyLocation = await mount("admin-dashboard", { section: "locations" });
emptyLocation(); await settle();
emptyLocation().find(node => node.props["aria-label"] === "Delete Empty Store").props.onClick();
const emptyDialog = emptyLocation().find(node => node.type === "AlertDialog" && node.props.open);
const deleteEmpty = nodes(emptyDialog.props.children).find(node => node.type === "AlertDialogAction");
const deletion = deleteEmpty.props.onClick({ preventDefault() {} });
assert.deepEqual(posts.at(-1), { action: "delete", id: "empty-store", expectedDeleteVersion: "empty-delete" });
respond(Response.json(inventory)); await deletion;

const listUrl = "http://localhost/admin/screens";
const scrolls = [];
const tableScrolls = [];
const browser = {
  window: {
    location: new URL(listUrl), scrollY: 540,
    history: { state: { fixture: true }, replaceState(state, _title, path) {
      assert.equal(state, this.state, "Preserves framework history state");
      browser.window.location = new URL(path, listUrl);
    } },
    dispatchEvent() {},
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {},
    scrollTo(options) { scrolls.push(options.top); },
  },
  document: { getElementById: () => null },
  table: { scrollLeft: 340, scrollTo: options => tableScrolls.push(options.left) },
};
const screenList = await mount("admin-dashboard", { section: "screens" }, browser);
screenList();
await settle();
const playbackFilter = tree => tree.find(node => node.props.className === "adm-playback-resolution-filter").props.children[0];
assert.equal(playbackFilter(screenList()).props.checked, false);
const detailsFor = (tree, name) => tree.find(node => node.props["aria-label"] === `Details for ${name}`);
assert.ok(detailsFor(screenList(), "Ready Screen"));
playbackFilter(screenList()).props.onChange({ target: { checked: true } });
assert.equal(playbackFilter(screenList()).props.checked, true);
assert.ok(detailsFor(screenList(), "Screen"));
assert.equal(detailsFor(screenList(), "Ready Screen"), undefined);
screenList().find(node => node.type === "button" && node.props.children === "Clear filters").props.onClick();
assert.equal(playbackFilter(screenList()).props.checked, false);
assert.ok(detailsFor(screenList(), "Ready Screen"));
playbackFilter(screenList()).props.onChange({ target: { checked: true } });
screenList().find(node => node.props["aria-label"] === "Search screens").props.onChange({ target: { value: "Screen & Café" } });
const picker = label => screenList().find(node => node.type === "@/components/location-picker" && node.props.label === label).props;
picker("Country").onChange("country");
picker("Region").onChange("region");
picker("Location").onChange("store");
assert.equal(new URLSearchParams(browser.window.location.hash.slice(1)).get("search"), "Screen & Café");
screenList().find(node => node.props["aria-label"] === "Search screens").props.onChange({ target: { value: "Screen" } });
const details = screenList().find(node => node.props["aria-label"] === "Details for Screen");
const link = new URL(details.props.href, listUrl);
link.closest = selector => selector === ".adm-table-wrap" ? browser.table : { id: "screen-row-screen", getBoundingClientRect: () => ({ top: 90 }) };
details.props.onClick({ button: 0, ctrlKey: true, currentTarget: link });
assert.ok(!link.hash.includes("scroll=") && !browser.window.location.hash.includes("scroll="), "Opening another tab leaves the list history untouched");
details.props.onClick({ button: 0, currentTarget: link });
const originalListUrl = browser.window.location.href;
const savedParams = new URLSearchParams(browser.window.location.hash.slice(1));
assert.equal(savedParams.get("client"), "sephora");
assert.equal(savedParams.get("scroll"), "540");
assert.equal(savedParams.get("left"), "340");
assert.equal(savedParams.get("needsPlaybackResolution"), "1");
assert.equal(browser.window.location.hash, link.hash);

browser.window.location = link;
const returnDetails = await mount("admin-dashboard", { section: "screens", screenDetails: { screen } }, browser);
const back = nodes(component(returnDetails(), "@/components/onsign-screen-details").header(null)).find(node => node.props.className === "onsign-back-link");
assert.equal(new URL(back.props.href, listUrl).href, originalListUrl);

browser.window.location = new URL(back.props.href + "&ssid=v%3AStore+%26+Caf%C3%A9", listUrl);
browser.window.scrollY = 0;
const returnedList = await mount("admin-dashboard", { section: "screens" }, browser);
returnedList();
await settle();
const restored = returnedList();
assert.deepEqual(scrolls, [], "Waits for the OnSign snapshot before scrolling the results");
assert.deepEqual(tableScrolls, []);
assert.equal(restored.find(node => node.props["aria-label"] === "Search screens").props.value, "Screen");
assert.equal(restored.find(node => node.props.label === "Location").props.value, "store");
assert.equal(playbackFilter(restored).props.checked, true);
assert.equal(component(restored, "screen-filters").state.filters.ssid, "v:Store & Café");
browser.onSignReady = true;
returnedList();
assert.deepEqual(scrolls, [540], "Restores the saved position when the previous row is unavailable");
assert.deepEqual(tableScrolls, [340], "Restores the scroll inside the table");
browser.onSignReady = false;
returnedList();
browser.onSignReady = true;
returnedList();
assert.deepEqual(scrolls, [540], "A later OnSign refresh does not jump back to the saved row");
assert.deepEqual(tableScrolls, [340]);
assert.ok(restored.some(node => node.type === "a" && node.props.href === "/admin/screens"), "Sidebar opens a fresh list");

browser.window.location = new URL(originalListUrl + "&ssid=v%3AStore+%26+Caf%C3%A9");
const newClientList = await mount("admin-dashboard", { section: "screens", clientId: "other-client" }, browser);
newClientList();
await settle();
const otherClient = newClientList();
const otherSearch = otherClient.find(node => node.props["aria-label"] === "Search screens");
assert.equal(otherSearch.props.value, "", "The new client starts with the default search");
assert.equal(otherClient.find(node => node.props.label === "Location").props.value, "");
assert.equal(playbackFilter(otherClient).props.checked, false);
assert.equal(component(otherClient, "screen-filters").state.filters.ssid, "");
assert.equal(browser.window.location.href, listUrl);
assert.deepEqual(scrolls, [540], "The new client never jumps to the previous client's row");
assert.deepEqual(tableScrolls, [340]);
otherSearch.props.onChange({ target: { value: "New client" } });
const newParams = new URLSearchParams(browser.window.location.hash.slice(1));
assert.deepEqual(Object.fromEntries(newParams), { search: "New client", client: "other-client" });
console.log("Screen navigation restores both scroll axes and preserves filters for the same client only.");
console.log("Playback resolution filtering defaults off, hides configured screens, and resets with Clear filters.");

// Exercise the actual OnSign hook and picker with mixed linked/unlinked inventory.
const providerRequests = [], localScrolls = [], localTableScrolls = [];
const providerBrowser = {
  window: {
    location: new URL(listUrl + "#client=sephora&connectivity=%40unlinked&scroll=120&left=5"),
    history: { state: { fixture: true }, replaceState(state, _title, path) {
      assert.equal(state, this.state);
      providerBrowser.window.location = new URL(path, listUrl);
    } },
    dispatchEvent() {}, setTimeout(callback) { callback(); return 1; }, clearTimeout() {},
    requestAnimationFrame(callback) { callback(); return 1; }, cancelAnimationFrame() {},
    scrollTo(options) { localScrolls.push(options.top); },
  },
  document: { getElementById: () => null },
  table: { scrollTo: options => localTableScrolls.push(options.left) },
  onSignFetch(options) {
    return new Promise(resolve => providerRequests.push({ signal: options.signal, finish: resolve }));
  },
};
const nodeText = node => Array.isArray(node) ? node.map(nodeText).join("") : node?.props ? nodeText(node.props.children) : typeof node === "string" ? node : "";
const actualFilter = tree => tree.find(node => typeof node.type === "function" && node.type.name === "OnSignScreenFilters");
const pickerTree = tree => nodes(actualFilter(tree).type(actualFilter(tree).props));
const pickerField = tree => pickerTree(tree).filter(node => node.type === "select")[0];
const pickerValue = tree => pickerTree(tree).filter(node => node.type === "select")[1];
const optionValues = tree => nodes(pickerValue(tree)).filter(node => node.type === "option").map(node => node.props.value);
const pdfEnabled = tree => !tree.find(node => node.type === "button" && nodeText(node) === "Download PDF").props.disabled;
const visible = tree => ["Screen", "Ready Screen"].filter(name => detailsFor(tree, name));
const mountProviderList = async () => {
  const render = await mount("admin-dashboard", { section: "screens" }, providerBrowser);
  render(); await settle();
  render(); await settle();
  return render;
};
const localList = await mountProviderList();
assert.deepEqual(visible(localList()), ["Ready Screen"]);
assert.equal(pdfEnabled(localList()), true);
assert.equal(providerRequests.length, 0, "a saved unlinked filter requires no provider request even with linked inventory");
assert.deepEqual(localScrolls, [120]);
assert.deepEqual(localTableScrolls, [5]);

pickerField(localList()).props.onChange({ target: { value: "ssid" } });
const pendingOptions = localList();
assert.equal(actualFilter(pendingOptions).props.state.loading, true);
assert.deepEqual(optionValues(pendingOptions), ["", "@unlinked"]);
assert.equal(pickerValue(pendingOptions).props.disabled, false);
assert.equal(pdfEnabled(pendingOptions), true, "picker loading cannot block an already local-only PDF");
const abandonedOptions = providerRequests.at(-1);
pickerValue(pendingOptions).props.onChange({ target: { value: "@unlinked" } });
localList();
assert.equal(abandonedOptions.signal.aborted, true, "selecting a local-only filter cancels the fetch when the picker closes");
abandonedOptions.finish(Response.json({ error: "Abandoned provider error" }, { status: 503 }));
await settle();
assert.equal(actualFilter(localList()).props.state.error, "");
assert.equal(actualFilter(localList()).props.state.loading, false);
assert.equal(pdfEnabled(localList()), true);
assert.equal(new URLSearchParams(providerBrowser.window.location.hash.slice(1)).get("ssid"), "@unlinked");

pickerField(localList()).props.onChange({ target: { value: "os" } });
localList();
providerRequests.at(-1).finish(Response.json({ error: "Provider offline" }, { status: 503 }));
await settle();
const offlineOptions = localList();
assert.equal(actualFilter(offlineOptions).props.state.error, "Provider offline");
assert.deepEqual(optionValues(offlineOptions), ["", "@unlinked"]);
assert.equal(pickerValue(offlineOptions).props.disabled, false);
assert.deepEqual(visible(offlineOptions), ["Ready Screen"]);
assert.equal(pdfEnabled(offlineOptions), true);
pickerValue(offlineOptions).props.onChange({ target: { value: "@unlinked" } });
assert.equal(actualFilter(localList()).props.state.error, "", "closing the picker removes an irrelevant provider error");

pickerTree(localList()).find(node => node.type === "button" && nodeText(node) === "Clear OnSign filters").props.onClick();
assert.deepEqual(visible(localList()), ["Screen", "Ready Screen"]);
pickerField(localList()).props.onChange({ target: { value: "connectivity" } });
localList();
providerRequests.at(-1).finish(Response.json({ configured: true, players: [{ id: "fixture-player", isConnected: true, ssids: ["Fixture Wi-Fi"], osVersion: "Windows" }] }));
await settle();
const healthyOptions = localList();
assert.deepEqual(optionValues(healthyOptions), ["", "v:Connected", "@unlinked"]);
pickerValue(healthyOptions).props.onChange({ target: { value: "v:Connected" } });
assert.deepEqual(visible(localList()), ["Screen"]);
assert.equal(pdfEnabled(localList()), true);

const unavailableProviderList = await mountProviderList();
providerRequests.at(-1).finish(Response.json({ configured: false, players: [] }));
await settle();
assert.deepEqual(visible(unavailableProviderList()), []);
assert.equal(pdfEnabled(unavailableProviderList()), false, "provider-dependent values still require a valid provider result");
pickerField(unavailableProviderList()).props.onChange({ target: { value: "ssid" } });
const unavailableOptions = unavailableProviderList();
assert.equal(actualFilter(unavailableOptions).props.state.error, "OnSign is not configured on the server.");
assert.deepEqual(optionValues(unavailableOptions), ["", "@unlinked"]);
pickerValue(unavailableOptions).props.onChange({ target: { value: "@unlinked" } });
assert.deepEqual(visible(unavailableProviderList()), [], "an unlinked filter combined with a provider value is deterministically empty");
assert.equal(actualFilter(unavailableProviderList()).props.state.ready, true);
pickerTree(unavailableProviderList()).find(node => node.props["aria-label"] === "Remove Connectivity: Connected").props.onClick();
assert.deepEqual(visible(unavailableProviderList()), ["Ready Screen"]);
assert.equal(pdfEnabled(unavailableProviderList()), true);

const beforeLocalSearch = providerRequests.length;
providerBrowser.window.location = new URL(listUrl + "#client=sephora&search=Ready+Screen&connectivity=v%3AConnected");
const locallyEmpty = await mountProviderList();
assert.equal(actualFilter(locallyEmpty()).props.state.ready, true);
assert.deepEqual(visible(locallyEmpty()), []);
assert.equal(pdfEnabled(locallyEmpty()), false);
assert.equal(providerRequests.length, beforeLocalSearch, "local search excluding every linked candidate does not fetch provider data");
console.log("OnSign filters and screen PDF availability preserve deterministically local results through provider loading, failure and recovery.");

console.log("Screen Details, CMS Support and Content Requests use native navigation boundaries. Screen Details guards tab changes and inventory drafts survive failed saves.");
