import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const output = await build({
  stdin: {
    contents: 'export { previewHealthSnapshot } from "./lib/preview-health-server"; export { runWithWorkspace } from "./lib/client-workspace"; export { previewFingerprintForLink } from "./lib/preview-source"; export { default as PreviewIssues, previewChecksForInventory } from "./components/preview-issues";',
    resolveDir: process.cwd(), loader: "ts",
  },
  platform: "node", format: "cjs", bundle: true, write: false, jsx: "automatic", packages: "external",
});
function unexpectedSideEffect() { throw new Error("Paused preview checks must not connect or schedule work"); }
const mod = { exports: {} };
vm.runInNewContext(output.outputFiles[0].text, {
  module: mod, exports: mod.exports, require: createRequire(import.meta.url), URL,
  process: { env: { PREVIEW_WORKER_DISABLED: "false", PREVIEW_HEALTH_DISABLED: "false" } },
  setTimeout: unexpectedSideEffect, setInterval: unexpectedSideEffect, WebSocket: unexpectedSideEffect, fetch: unexpectedSideEffect,
});
const { previewHealthSnapshot, runWithWorkspace, previewFingerprintForLink, PreviewIssues, previewChecksForInventory } = mod.exports;
const workspace = { id: "fixture", name: "Fixture" };
const paused = runWithWorkspace(workspace, previewHealthSnapshot);
assert.equal(paused.clientId, workspace.id);
assert.equal(paused.automaticChecksPaused, true);
assert.equal(paused.checks.length, 0);
assert.equal(paused.inventoryAt, null);

const link = "https://app.onsign.tv/embed/existing-fixture";
const screen = { id: "screen", type: "screen", name: "Test screen", liveUrl: link, previewSourceFingerprint: previewFingerprintForLink(link) };
const check = { screenId: screen.id, sourceFingerprint: screen.previewSourceFingerprint, status: "unavailable", lastImageAt: null, checkedAt: paused.checkedAt };
const status = { ...paused, checks: [check], inventoryAt: paused.checkedAt, automaticChecksPaused: false };
assert.equal(previewChecksForInventory([screen], status, workspace.id)?.checks.size, 1);
assert.equal(previewChecksForInventory([{ ...screen, previewSourceFingerprint: "different" }], status, workspace.id)?.checks.size, 0);
assert.equal(previewChecksForInventory([screen], status, "other-client"), null);
const staleWhenPaused = { ...paused, checks: [check] };
assert.equal(previewChecksForInventory([screen], staleWhenPaused, workspace.id)?.checks.size, 0);
const html = renderToStaticMarkup(createElement(PreviewIssues, { clientId: workspace.id, entities: [screen], health: staleWhenPaused, busy: false, error: "", onDisplayChange() {} }));
assert.match(html, /Automatic preview checks are paused/);
assert.match(html, /class="ctrl-open-wall" disabled/);
assert.match(html, /Unchecked/);
assert.doesNotMatch(html, /checker is starting|for the first time|Awaiting checks|How checks work/);
console.log("PASS paused preview health performs no network work and never reports a stale outage as live.");
