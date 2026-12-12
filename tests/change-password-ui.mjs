import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";

const mocks = {
  react: "export const useState=hooks.state,useRef=value=>hooks.state(()=>({current:value}))[0];",
  "react/jsx-runtime": "export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment='fragment';",
  "lucide-react": "export const LockKeyhole='lock',X='close';",
  "@/lib/client-fetch": "export const clientFetch=testFetch;",
  "@/components/ui/dialog": "export const Dialog='dialog',DialogContent='dialog-content',DialogDescription='dialog-description',DialogHeader='dialog-header',DialogTitle='dialog-title';",
};
const { outputFiles } = await build({
  entryPoints: ["components/change-password.tsx"], bundle: true, format: "cjs", platform: "node",
  write: false, loader: { ".css": "empty" },
  plugins: [{ name: "change-password-test", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "fixture" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }],
});

function nodes(node) {
  if (Array.isArray(node)) return node.flatMap(nodes);
  return node?.props ? [node, ...nodes(node.props.children)] : [];
}

function text(node) {
  if (Array.isArray(node)) return node.map(text).join("");
  return node?.props ? text(node.props.children) : typeof node === "string" ? node : "";
}

function fixture(statuses, modal = false) {
  const slots = [], requests = [], redirects = [];
  let cursor = 0;
  const hooks = {
    state(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], value => { slots[index] = value; }];
    },
  };
  const context = vm.createContext({
    module: { exports: {} }, hooks,
    testFetch: async (path, options) => {
      requests.push({ path, body: JSON.parse(options.body) });
      assert.ok(statuses.length, "Unexpected request");
      const status = statuses.shift();
      if (status === "network error") throw new Error("Connection interrupted.");
      return { status, ok: status >= 200 && status < 300 };
    },
    window: { location: { replace: path => redirects.push(path) } },
  });
  vm.runInContext(outputFiles[0].text, context);
  const render = () => {
    cursor = 0;
    return nodes(context.module.exports.default({ modal }));
  };
  const inputs = () => render().filter(node => node.type === "input");
  const button = name => render().find(node => node.type === "button" && text(node) === name);
  return {
    render, button, inputs, requests, redirects,
    fill: () => inputs().forEach((input, index) => input.props.onChange({ target: { value: index ? "test-password-new" : "test-password-old" } })),
    submit: () => render().find(node => node.type === "form").props.onSubmit({ preventDefault() {} }),
  };
}

const retry = fixture([200, 503, "network error", 401]);
retry.fill();
await retry.submit();
assert.deepEqual(retry.redirects, [], "failed sign-out must leave the user on the form");
assert.ok(retry.render().some(node => node.props.role === "status" && text(node).includes("Password saved")));
assert.ok(retry.render().some(node => node.props.role === "alert" && text(node).includes("Could not sign out")));
assert.equal(retry.inputs().length, 0);
assert.ok(retry.button("Retry sign out"));
await retry.submit();
assert.deepEqual(retry.redirects, [], "a failed retry must also stay on the form");
await retry.submit();
assert.deepEqual(retry.redirects, ["/login"], "an already-ended session can navigate to login");
assert.deepEqual(retry.requests.map(request => request.path), ["/api/auth/change-password", "/api/auth/sign-out", "/api/auth/sign-out", "/api/auth/sign-out"]);
assert.deepEqual(retry.requests[0].body, { currentPassword: "test-password-old", newPassword: "test-password-new", revokeOtherSessions: true });
assert.ok(retry.requests.slice(1).every(request => Object.keys(request.body).length === 0));

const modal = fixture([200, 200], true);
modal.button("Change password").props.onClick();
modal.fill();
modal.button("Cancel").props.onClick();
assert.equal(modal.render().find(node => node.type === "dialog").props.open, false);
modal.button("Change password").props.onClick();
assert.ok(modal.inputs().every(input => input.props.value === ""), "closing an unsaved form clears its passwords");
modal.fill();
await modal.submit();
assert.deepEqual(modal.redirects, ["/login"]);
assert.equal(modal.requests.length, 2);

const rejected = fixture([400]);
rejected.fill();
await rejected.submit();
assert.deepEqual(rejected.redirects, []);
assert.equal(rejected.requests.length, 1);
assert.ok(rejected.button("Save and sign out"));
assert.equal(rejected.inputs().length, 3);
console.log("Password save, sign-out failure and retry, already-ended session, and modal reset checks passed.");
