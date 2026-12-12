import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const requests = [];
const downloads = [];
const revoked = [];
const states = [];
let offset = 0;
let disposition;
const jsx = (type, props) => ({ type, props });
const mocks = {
  react: { useState(initial) {
    const index = offset++;
    if (!(index in states)) states[index] = initial;
    return [states[index], value => { states[index] = value; }];
  } },
  "react/jsx-runtime": { jsx, jsxs: jsx },
  "lucide-react": { Download: "icon" },
  "@/components/ui/dialog": Object.fromEntries(
    ["Dialog", "DialogContent", "DialogDescription", "DialogHeader", "DialogTitle", "DialogTrigger"].map(name => [name, name]),
  ),
  "@/lib/client-fetch": { async clientFetch(url) {
    requests.push(url);
    return new Response("%PDF", { headers: disposition ? { "Content-Disposition": disposition } : undefined });
  } },
};
const { outputFiles } = await build({
  entryPoints: ["components/screen-details-download.tsx"], bundle: true, format: "cjs", platform: "node",
  external: Object.keys(mocks), write: false,
});
const fixtureModule = { exports: {} };
runInNewContext(outputFiles[0].text, {
  module: fixtureModule, require: name => mocks[name], URLSearchParams,
  document: {
    createElement(tag) {
      assert.equal(tag, "a");
      return { click() { downloads.push(this.download); }, remove() {} };
    },
    body: { appendChild() {} },
  },
  URL: {
    createObjectURL: () => "blob:screen-details-fixture",
    revokeObjectURL: url => revoked.push(url),
  },
  window: { setTimeout(callback) { callback(); } },
});
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return tree?.props ? [tree, ...nodes(tree.props.children)] : [];
}
function render() {
  offset = 0;
  return nodes(fixtureModule.exports.default({ screenId: "fixture" }));
}
async function download() {
  render().find(node => node.type === "Dialog").props.onOpenChange(true);
  render().find(node => node.type === "input").props.onChange({ target: { checked: true } });
  render().find(node => node.type === "button" && node.props.onClick && node.props.children === "Download PDF").props.onClick();
  await new Promise(setImmediate);
}

const prefix = "Legacy ".padEnd(99, "x");
const expected = `${prefix}📺 - Screen Details.pdf`;
disposition = `attachment; filename="${prefix}__ - Screen Details.pdf"; filename*=UTF-8''${encodeURIComponent(expected)}`;
await download();
assert.equal(requests[0], "/api/reports/screen-details/pdf?screenId=fixture&locationPhotos=1");
assert.equal(downloads[0], expected);

disposition = undefined;
await download();
assert.equal(downloads[1], "Screen Details.pdf");
assert.deepEqual(revoked, ["blob:screen-details-fixture", "blob:screen-details-fixture"]);
console.log("Screen Details downloads use the complete UTF-8 filename and fall back when the header is missing.");
