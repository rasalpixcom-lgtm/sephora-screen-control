import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";

const mocks = {
  react: "export const useState=hooks.state,useEffect=hooks.effect;",
  "react/jsx-runtime": "export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment='fragment';",
  "@/lib/client-fetch": "export const clientFetch=testFetch;",
};
const { outputFiles } = await build({
  entryPoints: ["components/screen-ppm-inspection.tsx"], bundle: true, format: "cjs", platform: "node",
  jsx: "automatic", write: false, loader: { ".css": "empty" },
  plugins: [{ name: "ppm-inspection-ui", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "fixture" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }],
});

const slots = [], effects = [], writes = [];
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
    if (previous && deps.every((value, i) => Object.is(value, previous[i]))) return;
    slots[index] = deps;
    effects.push(callback);
  },
};
const window = { addEventListener() {}, removeEventListener() {} };
let respond, leaveGuard;
function testFetch(url, options) {
  if (url === "/api/screen-ppm-inspection?screenId=fixture") {
    return Response.json({ record: { fields: { clientProject: "Existing project" }, version: "original", updatedAt: null } });
  }
  assert.equal(url, "/api/screen-ppm-inspection");
  assert.equal(options.method, "PUT");
  writes.push(JSON.parse(options.body));
  return new Promise(resolve => { respond = resolve; });
}
const context = vm.createContext({ module: { exports: {} }, hooks, testFetch, window });
vm.runInContext(outputFiles[0].text, context);
const children = node => Array.isArray(node) ? node.flatMap(children) : node?.props ? [node, ...children(node.props.children)] : [];
const text = node => Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : typeof node === "string" ? node : "";
const registerLeaveGuard = guard => { leaveGuard = guard; };
function render() {
  cursor = 0;
  const tree = children(context.module.exports.default({ screenId: "fixture", onLeaveGuard: registerLeaveGuard }));
  for (const callback of effects.splice(0)) callback();
  return tree;
}
function find(type, match = () => true) {
  const node = render().find(item => item.type === type && match(item));
  assert.ok(node, `Expected to find ${type}`);
  return node.props;
}
const button = label => find("button", node => text(node) === label);
const project = () => find("input", node => node.props.maxLength === 200);
const changeProject = value => project().onChange({ target: { value } });
const submit = () => find("form").onSubmit({ preventDefault() {} });
const settle = () => new Promise(setImmediate);
const fields = () => render().filter(node => ["input", "select", "textarea"].includes(node.type));

render();
await settle();
button("Edit inspection").onClick();
assert.ok(fields().length > 7 && fields().every(field => !field.props.disabled));
changeProject("First draft");
submit();
assert.deepEqual(writes[0], { screenId: "fixture", fields: { clientProject: "First draft" }, version: "original" });
assert.ok(fields().every(field => field.props.disabled));
assert.ok(button("Saving…").disabled && button("Cancel").disabled);
assert.equal(leaveGuard(), false);
respond(Response.json({ error: "Could not save fixture." }, { status: 503 }));
await settle();
assert.equal(project().value, "First draft");
assert.ok(fields().every(field => !field.props.disabled));
assert.equal(text({ props: find("p", node => node.props.role === "alert") }), "Could not save fixture.");

changeProject("Corrected draft");
submit();
assert.equal(writes[1].fields.clientProject, "Corrected draft");
assert.ok(fields().every(field => field.props.disabled));
respond(Response.json({ record: { fields: writes[1].fields, version: "saved", updatedAt: null } }));
await settle();
assert.equal(render().some(node => node.type === "form"), false);
find("dd", node => text(node) === "Corrected draft");
console.log("PPM fields lock during save, preserve an editable draft on failure, and show the saved record after retry.");
