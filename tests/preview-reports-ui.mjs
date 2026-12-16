import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";

const mocks = {
  react: "export const useState=hooks.state,useEffect=hooks.effect,useMemo=fn=>fn(),useRef=hooks.ref;",
  "react/jsx-runtime": "export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment='fragment';",
  "lucide-react": "export const ChevronLeft='ChevronLeft',ChevronRight='ChevronRight',Download='Download',Search='Search';",
  "@/components/location-picker": "export default 'LocationPicker';",
  "@/lib/client-fetch": "export const clientFetch=testFetch,workspaceRequestHeaders=()=>({});",
};
const { outputFiles } = await build({
  entryPoints: ["components/preview-reports-panel.tsx"], bundle: true, format: "cjs", platform: "node",
  jsx: "automatic", write: false,
  plugins: [{ name: "preview-reports-ui", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "fixture" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }],
});

const slots = [], effects = [], requests = [];
let cursor = 0;
const hooks = {
  state(initial) {
    const index = cursor++;
    if (!(index in slots)) slots[index] = initial;
    return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
  },
  effect(callback, deps) {
    const index = cursor++;
    const previous = slots[index];
    if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
    effects.push(() => {
      previous?.cleanup?.();
      slots[index] = { deps, cleanup: callback() };
    });
  },
  ref(initial) {
    const index = cursor++;
    return slots[index] ??= { current: initial };
  },
};
function testFetch(url) {
  const { promise, resolve } = Promise.withResolvers();
  const query = new URL(url, "http://localhost").searchParams;
  requests.push({ query, resolve });
  return promise;
}
const context = vm.createContext({ module: { exports: {} }, hooks, testFetch, URLSearchParams,
  setInterval() {}, clearInterval() {}, setTimeout, clearTimeout });
vm.runInContext(outputFiles[0].text, context);
const children = node => Array.isArray(node) ? node.flatMap(children) : node?.props ? [node, ...children(node.props.children)] : [];
const text = node => Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : typeof node === "string" ? node : "";
const entities = [];
function render() {
  cursor = 0;
  const element = context.module.exports.default({ entities });
  for (const effect of effects.splice(0)) effect();
  return { element, nodes: children(element) };
}
const settle = () => new Promise(setImmediate);
const button = (tree, label) => tree.nodes.find(node => node.type === "button" && text(node).trim() === label)?.props;
function page(screenName, page, pages) {
  const generatedAt = "2026-12-10T09:59:00Z";
  return Response.json({ page, pages, total: pages * 10, pageSize: 10, generatedAt, truncated: false,
    entries: [{ incidentId: screenName, screenName, locationName: "Fixture location", regionName: "Dubai",
      countryName: "UAE", unavailableSince: "2026-12-10T06:00:00Z", lastCheckedAt: generatedAt }] });
}
function checkPending(oldScreen, oldPage) {
  const tree = render();
  const visible = text(tree.element);
  assert.ok(visible.includes("Loading report...") && !visible.includes(oldScreen) && !visible.includes(oldPage));
  assert.ok(button(tree, "Download PDF").disabled && button(tree, "Next").disabled);
}

render();
await settle();
assert.equal(requests[0].query.get("duration"), "all");
requests[0].resolve(page("Old screen", 1, 4));
await settle();
const original = render();
assert.ok(text(original.element).includes("Old screen") && text(original.element).includes("1 / 4"));
original.nodes.find(node => node.type === "select" && node.props["aria-label"] === "Unavailable for").props.onChange({ target: { value: "120" } });
checkPending("Old screen", "1 / 4");
await settle();
assert.equal(requests[1].query.get("duration"), "120");
requests[1].resolve(page("Filtered screen", 1, 2));
await settle();
const filtered = render();
assert.ok(text(filtered.element).includes("Filtered screen") && text(filtered.element).includes("1 / 2"));
button(filtered, "Next").onClick();
checkPending("Filtered screen", "1 / 2");
await settle();
assert.equal(requests[2].query.get("page"), "2");
requests[2].resolve(Response.json({ error: "Could not load this page." }, { status: 503 }));
await settle();
const failed = render();
assert.ok(text(failed.element).includes("Could not load this page.") && !text(failed.element).includes("Filtered screen"));
assert.equal(failed.nodes.find(node => node.type === "div" && node.props.className === "adm-table-wrap").props["aria-busy"], false);
button(failed, "Retry").onClick();
render();
await settle();
requests[3].resolve(page("Second page screen", 2, 2));
await settle();
const retried = render();
assert.ok(text(retried.element).includes("Second page screen") && text(retried.element).includes("2 / 2"));
assert.equal(button(retried, "Download PDF").disabled, false);
retried.nodes.find(node => node.type === "select" && node.props["aria-label"] === "Period").props.onChange({ target: { value: "7d" } });
checkPending("Second page screen", "2 / 2");
await settle();
assert.equal(requests[4].query.get("period"), "7d");
assert.equal(requests[4].query.get("page"), "1");
console.log("PASS Preview reports hide stale rows and page numbers during filter and page loads, including a failed load and retry.");
