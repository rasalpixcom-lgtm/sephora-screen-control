import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { transform } from "esbuild";

const entities = [
  { id: "country", type: "country", name: "Country" },
  { id: "region", type: "region", name: "Region", parentId: "country" },
  { id: "store", type: "store", name: "Store", parentId: "region" },
  { id: "screen", type: "screen", name: "Screen", parentId: "store", liveUrl: "https://example.test/screen" },
];
const inventory = { entities, display: { selection: {} }, locationDetails: {}, locationPhotos: [], members: [] };

const posts = [];
let respond;
function clientFetch(path, options) {
  if (path === "/api/state?activity=none") return Promise.resolve(Response.json(inventory));
  assert.equal(path, "/api/state");
  assert.equal(options.method, "POST");
  posts.push(JSON.parse(options.body));
  return new Promise(resolve => { respond = resolve; });
}

const jsx = (type, props) => ({ type, props });
const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const component = (tree, type) => tree.find(node => node.type === type)?.props ?? assert.fail(`Missing ${type}`);
const settle = () => new Promise(setImmediate);

async function mount(file, props) {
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
      useEffect(callback, deps) { memo(() => effects.push(callback), deps); },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "@/lib/client-fetch": { clientFetch },
    "@/lib/screen-type": { screenTypes: ["LED", "LCD", "Video Wall"] },
    "@/lib/screen-inventory-report": { screenInventoryRows: rows => rows.filter(row => row.type === "screen").map(screen => ({ screen })) },
    "@/lib/location-filters": { locationCountsByCountry: () => new Map(), locationCountsByRegion: () => new Map() },
    "@/components/onsign-screen-filters": { default: "screen-filters", useOnSignScreenFilters: () => ({ filters: {}, players: {} }) },
  };
  const source = await fs.readFile(new URL(`../components/${file}.tsx`, import.meta.url), "utf8");
  const { code } = await transform(source, { format: "cjs", loader: "tsx", jsx: "automatic" });
  const fixtureModule = { exports: {} };
  vm.runInNewContext(code, {
    module: fixtureModule,
    require: path => mocks[path] ?? new Proxy({ __esModule: true, default: path }, { get: (value, key) => Reflect.get(value, key) ?? key }),
  });
  return () => {
    cursor = 0;
    const tree = nodes(fixtureModule.exports.default(props));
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
assert.ok(links.some(link => link.props.className === "onsign-back-link"));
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

for (const [section, name, fieldCount] of [["screens", "Screen", 3], ["countries", "Country", 2], ["regions", "Region", 2], ["locations", "Store", 2]]) {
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

console.log("Screen Details, CMS Support and Content Requests use native navigation boundaries. Screen Details guards tab changes and inventory drafts survive failed saves.");
