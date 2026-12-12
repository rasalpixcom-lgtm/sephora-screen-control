import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";

const mocks = {
  react: "export const useState = state, useRef = ref, useEffect = callback => { effects.push(callback()); };",
  "react/jsx-runtime": "export const jsx = (type, props) => ({ type, props }), jsxs = jsx, Fragment = 'fragment';",
  "lucide-react": "export const LogOut = 'sign-out-icon';",
  "@/lib/client-fetch": "export const clientFetch = fetch;",
};
const { outputFiles } = await build({
  stdin: {
    contents: `export { default as SignOut } from "./components/sign-out";
    export { useUnsavedWork } from "./hooks/use-unsaved-work";`,
    resolveDir: process.cwd(),
  },
  bundle: true, format: "cjs", platform: "node", write: false,
  plugins: [{ name: "sign-out-fixture", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "fixture" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }],
});

function fixture({ answers = [], statuses = [], startsNavigation = true, pendingResponse } = {}) {
  const calls = [], slots = [], effects = [], listeners = new Set(), timers = new Map();
  let cursor = 0, timerId = 0;
  let triggerFocused = false;
  const trigger = { focus() { triggerFocused = true; } };
  const dialog = {
    open: false,
    showModal() { assert.equal(this.open, false); this.open = true; },
    close() { this.open = false; },
  };
  function wouldPrompt() {
    let prevented = false;
    const event = { preventDefault() { prevented = true; } };
    for (const listener of listeners) listener(event);
    return prevented;
  }
  const window = {
    addEventListener(name, listener) { assert.equal(name, "beforeunload"); listeners.add(listener); },
    removeEventListener(name, listener) { assert.equal(name, "beforeunload"); listeners.delete(listener); },
    confirm() { calls.push("confirm"); assert.ok(answers.length); return answers.shift(); },
    setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    location: {
      replace(path) {
        assert.equal(dialog.open, true, "editing stays blocked during the login navigation");
        calls.push(path);
        if (startsNavigation) assert.equal(wouldPrompt(), false, "the approved navigation must not prompt again");
      },
    },
  };
  const context = vm.createContext({
    module: { exports: {} }, effects, window,
    state(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], next => { slots[index] = next; }];
    },
    ref(initial) {
      const index = cursor++;
      return slots[index] ??= { current: initial };
    },
    async fetch(path, options) {
      assert.equal(path, "/api/auth/sign-out");
      assert.equal(options.method, "POST");
      assert.equal(dialog.open, true, "the modal opens before starting the request");
      calls.push("post");
      assert.ok(statuses.length);
      if (pendingResponse) await pendingResponse;
      return { ok: statuses.shift() === 200 };
    },
  });
  vm.runInContext(outputFiles[0].text, context);
  const { SignOut, useUnsavedWork } = context.module.exports;
  function Guard({ dirty, busy }) { useUnsavedWork(dirty, busy); }
  function render() {
    cursor = 0;
    const items = SignOut({}).props.children;
    items[0].props.ref.current = trigger;
    items[2].props.ref.current = dialog;
    return items;
  }
  return {
    calls, listeners, wouldPrompt,
    guard(dirty, busy) { Guard({ dirty, busy }); return effects.at(-1); },
    click: () => render()[0].props.onClick(),
    error: () => render()[1]?.props.children,
    disabled: () => render()[0].props.disabled,
    isModalOpen: () => dialog.open,
    hasTriggerFocus: () => triggerFocused,
    pressEscape() {
      let prevented = false;
      render()[2].props.onCancel({ preventDefault() { prevented = true; } });
      if (!prevented) dialog.close();
    },
    expireNavigation: () => { for (const callback of timers.values()) callback(); },
  };
}

const clean = fixture({ statuses: [200] });
clean.guard(false, false);
assert.equal(clean.listeners.size, 0);
await clean.click();
assert.deepEqual(clean.calls, ["post", "/login"]);

const dirty = fixture({ answers: [false, true, true], statuses: [503, 200] });
const unmount = dirty.guard(true, false);
assert.equal(dirty.wouldPrompt(), true);
await dirty.click();
assert.deepEqual(dirty.calls, ["confirm"], "cancel keeps the authenticated draft and does not send a request");
assert.equal(dirty.isModalOpen(), false);
assert.equal(dirty.disabled(), false);
assert.equal(dirty.wouldPrompt(), true);
await dirty.click();
assert.deepEqual(dirty.calls, ["confirm", "confirm", "post"]);
assert.match(dirty.error(), /Could not sign out/);
assert.equal(dirty.disabled(), false);
assert.equal(dirty.isModalOpen(), false);
assert.equal(dirty.hasTriggerFocus(), true);
assert.equal(dirty.wouldPrompt(), true, "a failed sign-out still protects the open draft");
await dirty.click();
assert.deepEqual(dirty.calls, ["confirm", "confirm", "post", "confirm", "post", "/login"]);
assert.equal(dirty.wouldPrompt(), true, "the accepted navigation consumes its one-time permission");
unmount();
assert.equal(dirty.listeners.size, 0);

const busy = fixture({ answers: [true], statuses: [200] });
busy.guard(true, false);
const finishSaving = busy.guard(false, true);
assert.equal(busy.listeners.size, 1);
await busy.click();
assert.deepEqual(busy.calls, [], "busy editors block sign-out even when a different editor is dirty");
assert.match(busy.error(), /current operation/);
finishSaving();
await busy.click();
assert.deepEqual(busy.calls, ["confirm", "post", "/login"]);

const interrupted = fixture({ answers: [true], statuses: [200], startsNavigation: false });
interrupted.guard(true, false);
await interrupted.click();
interrupted.expireNavigation();
assert.equal(interrupted.wouldPrompt(), true, "a navigation that never starts cannot disable the guard indefinitely");

const { promise, resolve } = Promise.withResolvers();
const delayed = fixture({ statuses: [503], pendingResponse: promise });
const pendingSignOut = delayed.click();
assert.equal(delayed.isModalOpen(), true);
assert.equal(delayed.disabled(), true);
delayed.pressEscape();
assert.equal(delayed.isModalOpen(), true);
await delayed.click();
assert.deepEqual(delayed.calls, ["post"], "a pending request cannot be submitted twice");
resolve();
await pendingSignOut;
assert.equal(delayed.isModalOpen(), false);
assert.equal(delayed.disabled(), false);
assert.equal(delayed.hasTriggerFocus(), true);

console.log("Sign-out confirmation, pending request protection, draft recovery, and one-time navigation approval passed.");
