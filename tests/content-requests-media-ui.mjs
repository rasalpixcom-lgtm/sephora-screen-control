import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";

const mocks = {
  react: "export const useState=hooks.state,useRef=hooks.ref,useEffect=()=>{};",
  "react/jsx-runtime": "export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment='fragment';",
  "lucide-react": "export const Archive='archive',Download='download',Film='film',FolderPlus='folder-plus',Trash2='trash',Upload='upload',X='x';",
  "@/lib/client-fetch": "export const clientFetch=testFetch;",
  "@/lib/content-upload-key": "export const contentUploadKey=async file=>file.name;",
};
const { outputFiles } = await build({
  entryPoints: ["components/content-requests-media.tsx"], bundle: true, format: "cjs", platform: "node",
  write: false, jsx: "automatic",
  plugins: [{ name: "content-media-test", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "fixture" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }],
});

const namedFolder = { id: "named-folder", name: "BENEFIT" };
const file = name => new File(["mp4"], name, { type: "video/mp4" });
const info = { size: 3, receivedBytes: 3, width: 1920, height: 1080, status: "ready" };
const existing = { ...info, id: "existing", name: "campaign.mp4" };
const fresh = { ...info, id: "fresh", name: "new.mp4" };
const requests = [], updates = [], busy = [], slots = [];
const assets = new Map();
let cursor = 0, folder = "unfiled";
const hooks = {
  state(initial) {
    const index = cursor++;
    if (!(index in slots)) slots[index] = initial;
    return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
  },
  ref(initial) {
    const index = cursor++;
    if (!(index in slots)) slots[index] = { current: initial };
    return slots[index];
  },
};
function testFetch(path, options) {
  if (options.method === "POST" && path === "/api/content-media") {
    const body = JSON.parse(options.body);
    requests.push([path, options.method, body.folderId, body.name]);
    if (body.name === existing.name) return Response.json({ asset: existing, existingFolder: namedFolder });
    if (body.name === fresh.name) return Response.json({ asset: { ...fresh, status: "uploading", receivedBytes: 0 } });
  }
  if (options.method === "PATCH" && path === "/api/content-media/fresh") {
    requests.push([path, options.method, options.headers["Upload-Offset"], options.body.size]);
    return Response.json({ asset: fresh });
  }
  throw new Error(`Unexpected request ${options.method} ${path}`);
}
const context = vm.createContext({ module: { exports: {} }, AbortController, hooks, testFetch });
vm.runInContext(outputFiles[0].text, context);
const children = node => Array.isArray(node) ? node.flatMap(children) : node?.props ? [node, ...children(node.props.children)] : [];
const text = node => Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : typeof node === "string" ? node : "";
function render() {
  cursor = 0;
  return children(context.module.exports.default({
    data: { assets: folder === "unfiled" ? [...assets.values()] : [existing], folders: [namedFolder], maxBytes: 100, chunkBytes: 20 },
    folder, onFolderChange: id => { folder = id; }, onBusyChange: value => busy.push(value),
    onAsset(asset) { assets.set(asset.id, asset); updates.push([asset.id, asset.status]); },
  }));
}
function find(type, condition) {
  const node = render().find(item => item.type === type && condition(item));
  assert.ok(node, `Expected to find ${type}`);
  return node.props;
}

find("input", node => node.props.type === "file").onChange({ target: { files: [file(existing.name), file(fresh.name)] } });
await new Promise(setImmediate);
assert.deepEqual(requests, [
  ["/api/content-media", "POST", "unfiled", existing.name],
  ["/api/content-media", "POST", "unfiled", fresh.name],
  ["/api/content-media/fresh", "PATCH", "0", 3],
]);
assert.deepEqual(updates, [["fresh", "uploading"], ["fresh", "ready"]]);
assert.deepEqual(busy, [true, false]);
find("span", node => node.props.role === "status" && text(node) === "campaign.mp4 is available in BENEFIT.");
find("span", node => node.props.role === "status" && text(node) === "new.mp4 uploaded. Resolution detected as 1920 × 1080.");
assert.deepEqual(render().filter(node => node.type === "h3").map(text), [fresh.name]);
find("button", node => text(node) === "View folder").onClick();
assert.equal(folder, namedFolder.id);
assert.equal(find("input", node => node.props.type === "search").value, existing.name);
assert.deepEqual(render().filter(node => node.type === "h3").map(text), [existing.name]);
console.log("PASS Unfiled upload shows new video and links to an identical video in its existing folder");
