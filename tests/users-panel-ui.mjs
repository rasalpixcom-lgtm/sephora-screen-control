import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";
import { parseLoginId } from "../lib/login-id.mjs";

const browserInvalidLogin = "admin@pixcom-.test";
assert.equal(parseLoginId(browserInvalidLogin), null);
assert.equal(parseLoginId(`admin@${"a".repeat(64)}.test`), null);
assert.equal(parseLoginId("legacy..account@example.test"), null);
assert.equal(parseLoginId("  Admin@Example.Test  "), "admin@example.test");

const mocks = {
  react: "export const useState=hooks.state,useRef=value=>hooks.state(()=>({current:value}))[0],useCallback=callback=>callback,useEffect=hooks.effect;",
  "react/jsx-runtime": "export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment='fragment';",
  "lucide-react": "export const Plus='plus',RefreshCw='refresh',X='close';",
  "@/components/administration-shell": "export default 'administration-shell';",
  "@/components/ui/dialog": "export const Dialog='dialog',DialogContent='dialog-content',DialogDescription='dialog-description',DialogHeader='dialog-header',DialogTitle='dialog-title';",
  "@/lib/client-fetch": "export const clientFetch=testFetch;",
};
const { outputFiles } = await build({
  entryPoints: ["components/users-panel.tsx"], bundle: true, write: false, loader: { ".css": "empty" },
  platform: "node", format: "cjs", plugins: [{ name: "users-panel-fixture", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "fixture" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }],
});

const staff = { id: "operator", name: "Operator", email: "desk:staff@example.test", role: "controller", disabled: false,
  sessions: 0, clientIds: ["current", "archived"], editVersion: "version" };
const clients = [{ id: "current", name: "Current client" }];
const requests = [], effects = [], slots = [];
let cursor = 0, mounted = false;
const context = vm.createContext({
  module: { exports: {} },
  hooks: {
    state(value) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof value === "function" ? value() : value;
      return [slots[index], update => { slots[index] = typeof update === "function" ? update(slots[index]) : update; }];
    },
    effect(callback) { if (!mounted) effects.push(callback); },
  },
  testFetch: async (_path, options) => {
    if (options.method === "POST") requests.push(JSON.parse(options.body));
    return Response.json({ users: [staff], clients });
  },
});
vm.runInContext(outputFiles[0].text, context);

const nodes = item => Array.isArray(item) ? item.flatMap(nodes) : item?.props ? [item, ...nodes(item.props.children)] : [];
const render = () => {
  cursor = 0;
  return nodes(context.module.exports.default({ accountEmail: "admin@example.test" }));
};
const find = (type, condition = () => true) => {
  const match = render().find(node => node.type === type && condition(node.props));
  assert.ok(match);
  return match.props;
};
const settle = () => new Promise(resolve => setImmediate(resolve));
render();
mounted = true;
for (const effect of effects) effect();
await settle();

function edit() { find("button", props => props.children === "Edit").onClick({ currentTarget: null }); }
async function save() { find("form").onSubmit({ preventDefault() {} }); await settle(); }
const loginInput = () => find("input", props => props.placeholder === "staff@pixcom.com");

edit();
assert.equal(loginInput().type, "text", "native email constraints allow the unchanged legacy ID to be submitted");
find("select", props => props.value === "active").onChange({ target: { value: "disabled" } });
await save();
assert.equal(requests[0].email, staff.email, "unrelated edits preserve the stored login ID exactly");
assert.equal(requests[0].disabled, true);
assert.ok(!Object.hasOwn(requests[0], "clientIds"), "unrelated edits preserve the hidden archived assignment");
edit();
find("select", props => props.value === "controller").onChange({ target: { value: "client_uploader" } });
await save();
assert.equal(requests[1].role, "client_uploader");
assert.deepEqual(requests[1].clientIds, ["current"], "role conversion submits the visible active assignment and excludes archived clients");

edit();
loginInput().onChange({ target: { value: browserInvalidLogin } });
await save();
assert.equal(requests.length, 2, "an invalid replacement does not reach the server");
assert.equal(find("p", props => props.role === "alert").children, "Enter a valid email-style login ID.");
loginInput().onChange({ target: { value: "  Repaired@Example.Test  " } });
await save();
assert.equal(requests[2].email, "repaired@example.test");

find("button", props => Array.isArray(props.children) && props.children.includes("Add user")).onClick({ currentTarget: null });
assert.equal(loginInput().type, "email", "new accounts keep native email validation");
assert.equal(loginInput().required, true);
console.log("User edits preserve unchanged legacy login IDs and archived assignments, and validate replacement login IDs.");
