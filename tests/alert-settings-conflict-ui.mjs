import assert from "node:assert/strict";
import { basename } from "node:path";
import vm from "node:vm";
import { build } from "esbuild";

const mocks = {
  react: "export const useState=hooks.state, useRef=hooks.ref, useEffect=hooks.effect, useCallback=callback=>callback;",
  "react/jsx-runtime": "export const jsx=(type,props,key)=>({type,props,key}),jsxs=jsx,Fragment='fragment';",
  "lucide-react": "export const Mail='mail', MessageCircle='message', Plus='plus', Trash2='trash';",
  "@/lib/client-fetch": "export const clientFetch=(...args)=>testFetch(...args);",
  "@/components/ui/dialog": "export const Dialog='dialog', DialogContent='dialog-content', DialogDescription='dialog-description', DialogHeader='dialog-header', DialogTitle='dialog-title';",
};
const bundle = await build({
  entryPoints: ["components/email-alert-panel.tsx", "components/whatsapp-alert-panel.tsx"],
  outdir: "alert-panel-test", bundle: true, platform: "node", format: "cjs", write: false,
  loader: { ".css": "empty" },
  plugins: [{ name: "alert-panel-test", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "fixture" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }],
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const nodes = tree => Array.isArray(tree) ? tree.flatMap(nodes) : tree?.props ? [tree, ...nodes(tree.props.children)] : [];

function mount(channel) {
  let cursor = 0;
  let pollTimer;
  const slots = [];
  const effects = [];
  const requests = [];
  const hooks = {
    state(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    ref(initial) {
      const index = cursor++;
      return slots[index] ??= { current: initial };
    },
    effect(callback) { effects.push(callback); },
  };
  const context = vm.createContext({
    module: { exports: {} }, hooks,
    testFetch(url, options) {
      return new Promise(resolve => requests.push({ url, options, resolve }));
    },
    setTimeout(callback) { pollTimer = callback; },
    clearTimeout() { pollTimer = undefined; },
  });
  const source = bundle.outputFiles.find(file => basename(file.path) === `${channel}-alert-panel.js`).text;
  vm.runInContext(source, context);
  function render() {
    cursor = 0;
    return nodes(context.module.exports.default());
  }

  render();
  const cleanup = effects[0]();
  return {
    cleanup, requests,
    startPoll() {
      assert.ok(pollTimer, `${channel} scheduled its next settings poll`);
      const callback = pollTimer;
      pollTimer = undefined;
      callback();
    },
    async reply(request, status, body) {
      assert.ok(request, `${channel} made the expected request`);
      request.resolve({ status, ok: status === 200, async json() { return body; } });
      await tick();
    },
    button: label => render().find(node => node.type === "button" && node.props.children === label)?.props,
    hasParagraph: text => render().some(node => node.type === "p" && node.props.children === text),
    input: label => render().find(node => node.props["aria-label"] === label)?.props,
    dialog: () => render().find(node => node.type === "dialog").props,
    alerts: () => render().filter(node => node.props.role === "alert").map(node => node.props.children).join(" "),
    submit: () => render().find(node => node.type === "form").props.onSubmit({ preventDefault() {} }),
  };
}

for (const channel of ["email", "whatsapp"]) {
  const panel = mount(channel);
  const endpoint = `/api/${channel}-alerts`;
  const testLabel = channel === "email" ? "Send test email" : "Send test PDF";
  const savedRecipient = channel === "email" ? "first@example.com" : "+971501234567";
  const editedRecipient = channel === "email" ? "draft@example.com" : "+971551234567";
  const otherRecipient = channel === "email" ? "other@example.com" : "+971561234567";
  const snapshot = (revision, thresholdMinutes, recipient = savedRecipient) => ({
    settings: { enabled: true, thresholdMinutes, groupingMinutes: 5, recoveryEmail: false, recipients: [recipient], revision },
    sender: { configured: true, address: "sender@example.com", instance: "fixture" },
    deliveries: [],
  });
  const replyLatest = (status, body) => panel.reply(panel.requests.at(-1), status, body);
  assert.equal(panel.requests[0].url, endpoint);
  await replyLatest(200, snapshot("revision-1", 30));
  assert.ok(panel.hasParagraph("Automatic screenshot outage and recovery alerts are paused."), `${channel} shows the pause even when saved alerts are enabled`);
  assert.equal(panel.button(testLabel).disabled, false);
  assert.equal(panel.input("Alert after").value, 30);
  assert.equal(panel.button("Save settings").disabled, true);
  panel.input("Recipient 1").onChange({ target: { value: editedRecipient } });
  panel.input("Recipient 1").onChange({ target: { value: savedRecipient } });
  assert.equal(panel.button("Save settings").disabled, true, `${channel} recognizes when edits are reverted`);

  panel.startPoll();
  await replyLatest(200, snapshot("revision-2", 37, otherRecipient));
  assert.equal(panel.input("Recipient 1").value, otherRecipient, `${channel} follows remote changes while idle`);
  assert.equal(panel.input("Custom alert duration in minutes").value, 37);
  assert.equal(panel.button("Save settings").disabled, true);
  assert.equal(panel.button(testLabel).disabled, false);

  panel.button("Send current alerts now").onClick();
  assert.equal(panel.requests.at(-1).url, `${endpoint}/manual?revision=revision-2`);
  await replyLatest(200, { screenCount: 2, recipientCount: 1, confirmationToken: "old-settings-token" });
  assert.equal(panel.dialog().open, true);
  panel.startPoll();
  await replyLatest(200, snapshot("revision-3", 60));
  assert.equal(panel.dialog().open, false, `${channel} clears manual confirmation when the saved revision changes`);
  assert.equal(panel.input("Alert after").value, 60);
  assert.equal(panel.input("Custom alert duration in minutes"), undefined);
  const requestCount = panel.requests.length;
  panel.button("Send now").onClick();
  assert.equal(panel.requests.length, requestCount);

  panel.input("Recipient 1").onChange({ target: { value: editedRecipient } });
  assert.equal(panel.button("Save settings").disabled, false);
  panel.startPoll();
  await replyLatest(200, snapshot("revision-4", 120, otherRecipient));
  assert.equal(panel.input("Recipient 1").value, editedRecipient, `${channel} preserves edits on a conflicting poll`);
  assert.equal(panel.input("Alert after").value, 60, `${channel} retains the whole draft on conflict`);
  assert.match(panel.alerts(), /settings changed in another session/);
  assert.equal(panel.button("Save settings").disabled, true);
  assert.equal(panel.button(testLabel).disabled, true);
  assert.equal(panel.button("Send current alerts now").disabled, true);
  const conflictedRequestCount = panel.requests.length;
  panel.submit();
  panel.button(testLabel).onClick();
  panel.button("Send current alerts now").onClick();
  assert.equal(panel.requests.length, conflictedRequestCount, `${channel} guards writes and sends while conflicted`);
  panel.button("Reload saved settings").onClick();
  assert.equal(panel.requests.at(-1).url, endpoint);
  assert.equal(panel.requests.at(-1).options.method, undefined);
  await replyLatest(200, snapshot("revision-4", 120, otherRecipient));
  assert.equal(panel.input("Recipient 1").value, otherRecipient);
  assert.equal(panel.input("Alert after").value, 120);
  assert.equal(panel.button("Reload saved settings"), undefined);

  panel.input("Recipient 1").onChange({ target: { value: editedRecipient } });
  panel.submit();
  assert.equal(JSON.parse(panel.requests.at(-1).options.body).revision, "revision-4");
  await replyLatest(409, { error: "Settings changed in another window. Reload and try again." });
  assert.match(panel.alerts(), /settings changed in another session/);
  assert.equal(panel.input("Recipient 1").value, editedRecipient);
  panel.button("Reload saved settings").onClick();
  await replyLatest(503, { error: "Settings are temporarily unavailable." });
  assert.match(panel.alerts(), /temporarily unavailable/);
  assert.equal(panel.input("Recipient 1").value, editedRecipient, `${channel} retains edits if reload fails`);
  assert.equal(panel.button("Save settings").disabled, true);

  panel.button("Reload saved settings").onClick();
  const reloadRequest = panel.requests.at(-1);
  panel.startPoll();
  const latePoll = panel.requests.at(-1);
  await panel.reply(reloadRequest, 200, snapshot("revision-5", 180));
  await panel.reply(latePoll, 200, snapshot("revision-4", 120, otherRecipient));
  assert.equal(panel.input("Alert after").value, 180, `${channel} rejects stale polls started during reload`);
  assert.equal(panel.button("Save settings").disabled, true);

  panel.input("Recipient 1").onChange({ target: { value: editedRecipient } });
  panel.submit();
  assert.equal(JSON.parse(panel.requests.at(-1).options.body).revision, "revision-5", `${channel} saves edits from the newly loaded revision`);
  await replyLatest(200, snapshot("revision-6", 180, editedRecipient));
  assert.equal(panel.button("Save settings").disabled, true);
  assert.equal(panel.button(testLabel).disabled, false);
  assert.equal(panel.input("Recipient 1").value, editedRecipient);

  const revisionConflict = { code: "alert_settings_changed", error: "Saved alert settings changed." };
  panel.button("Send current alerts now").onClick();
  assert.equal(panel.requests.at(-1).url, `${endpoint}/manual?revision=revision-6`, `${channel} previews only the displayed revision`);
  await replyLatest(409, revisionConflict);
  assert.equal(panel.dialog().open, false, `${channel} never confirms using the newer, unseen recipients`);
  assert.equal(panel.requests.at(-1).url, endpoint, `${channel} refreshes settings after a stale preview`);
  await replyLatest(200, snapshot("revision-7", 180, otherRecipient));
  assert.equal(panel.input("Recipient 1").value, otherRecipient);
  assert.match(panel.alerts(), /Review the recipients/);

  panel.button("Send current alerts now").onClick();
  assert.equal(panel.requests.at(-1).url, `${endpoint}/manual?revision=revision-7`);
  await replyLatest(200, { screenCount: 2, recipientCount: 1, confirmationToken: "fresh-token" });
  assert.equal(panel.dialog().open, true);
  panel.button("Send now").onClick();
  assert.equal(panel.requests.at(-1).url, `${endpoint}/manual`);
  assert.deepEqual(JSON.parse(panel.requests.at(-1).options.body), { confirmationToken: "fresh-token" });
  await replyLatest(409, { error: "Screens or recipients changed. Review the counts and try again." });
  assert.equal(panel.dialog().open, false);
  assert.match(panel.alerts(), /Review the counts/);

  panel.button(testLabel).onClick();
  assert.equal(panel.requests.at(-1).url, `${endpoint}/test`);
  assert.deepEqual(JSON.parse(panel.requests.at(-1).options.body), { revision: "revision-7" });
  await replyLatest(409, revisionConflict);
  assert.equal(panel.requests.at(-1).url, endpoint, `${channel} refreshes settings after rejecting a stale test`);
  await replyLatest(503, { error: "Settings temporarily unavailable." });
  assert.equal(panel.input("Recipient 1").value, otherRecipient);
  assert.equal(panel.button(testLabel).disabled, true, `${channel} blocks sending if refreshing after a stale test fails`);
  assert.equal(panel.button("Send current alerts now").disabled, true);
  assert.match(panel.alerts(), /Review the recipients/);
  panel.startPoll();
  await replyLatest(200, snapshot("revision-8", 180, savedRecipient));
  assert.equal(panel.input("Recipient 1").value, savedRecipient);
  assert.equal(panel.button(testLabel).disabled, false);

  panel.button(testLabel).onClick();
  assert.deepEqual(JSON.parse(panel.requests.at(-1).options.body), { revision: "revision-8" });
  const testRequestCount = panel.requests.length;
  await replyLatest(409, { error: "A report is being sent. Try again shortly." });
  assert.match(panel.alerts(), /A report is being sent/);
  assert.equal(panel.requests.length, testRequestCount, `${channel} preserves other 409 errors without reloading settings`);
  panel.cleanup();
}

console.log("Email and WhatsApp alert settings conflict UI checks passed.");
