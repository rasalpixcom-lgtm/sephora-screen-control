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
const confirmations = [];
const assets = new Map();
let cursor = 0, folder = "unfiled";
let confirmRemoval = false;
let currentFolderName = namedFolder.name;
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
  if (options.method === "PATCH" && path === "/api/content-media/folders") {
    const { id, name, expectedName } = JSON.parse(options.body);
    const response = { folder: { id, name: currentFolderName } };
    if (expectedName !== currentFolderName) return Response.json({ ...response, error: "The folder changed." }, { status: 409 });
    currentFolderName = name;
    return Response.json({ folder: { id, name } });
  }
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
  if (options.method === "DELETE" && path === "/api/content-media/existing") {
    requests.push([path, options.method]);
    return Response.json({ ok: true });
  }
  throw new Error(`Unexpected request ${options.method} ${path}`);
}
const context = vm.createContext({ module: { exports: {} }, AbortController, hooks, testFetch,
  window: { confirm(message) { confirmations.push(message); return confirmRemoval; } },
});
vm.runInContext(outputFiles[0].text, context);
const children = node => Array.isArray(node) ? node.flatMap(children) : node?.props ? [node, ...children(node.props.children)] : [];
const text = node => Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : typeof node === "string" ? node : "";
function render(overrides = {}) {
  cursor = 0;
  return children(context.module.exports.default({
    data: { assets: folder === "unfiled" ? [...assets.values()] : [existing], folders: [namedFolder], maxBytes: 100, chunkBytes: 20 },
    folder, onFolderChange: id => { folder = id; }, onBusyChange: value => busy.push(value),
    onAsset(asset) { assets.set(asset.id, asset); updates.push([asset.id, asset.status]); },
    ...overrides,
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

find("input", node => node.props.type === "search").onChange({ target: { value: "" } });
const incomplete = { ...info, id: "incomplete", name: "incomplete.mp4", status: "uploading", receivedBytes: 1 };
const removed = [];
const library = {
  folder: "",
  data: { assets: [existing, { ...fresh, inUse: true }, incomplete], folders: [], maxBytes: 100, chunkBytes: 20 },
  onDiscard: id => removed.push(id),
};
function cardButtons(name, manage) {
  const card = render({ ...library, manage }).find(node => node.type === "article" && children(node).some(item => item.type === "h3" && text(item) === name));
  assert.ok(card, `Expected a card for ${name}`);
  return children(card).filter(node => node.type === "button");
}
assert.deepEqual(cardButtons(existing.name, false), [], "Uploader cannot delete a completed video");
assert.deepEqual(cardButtons(fresh.name, true).map(text), ["Used in"], "An in-use video offers usage instead of deletion");
assert.deepEqual(cardButtons(incomplete.name, true).map(text), ["Remove upload"]);
assert.deepEqual(cardButtons(incomplete.name, false).map(text), ["Discard upload"]);
const [deleteVideo] = cardButtons(existing.name, true);
assert.equal(text(deleteVideo), "Delete video");

const previousRequests = requests.length;
deleteVideo.props.onClick();
assert.equal(confirmations[0], 'Remove "campaign.mp4" from the media library and free its storage?');
assert.equal(requests.length, previousRequests, "Canceling confirmation sends no delete request");
assert.deepEqual(removed, []);

confirmRemoval = true;
deleteVideo.props.onClick();
await new Promise(setImmediate);
assert.equal(confirmations.length, 2);
assert.deepEqual(requests.slice(previousRequests), [["/api/content-media/existing", "DELETE"]]);
assert.deepEqual(removed, [existing.id]);
console.log("PASS Delete video is available for completed unused videos and requires confirmation");

const folderUpdates = [];
const managedFolder = () => render({
  manage: true,
  folder: namedFolder.id,
  data: { assets: [], folders: [{ ...namedFolder, name: currentFolderName }], maxBytes: 100, chunkBytes: 20 },
  onFolderCreated: updated => folderUpdates.push(updated),
});
const renameButton = () => managedFolder().find(node => node.type === "button" && text(node) === "Rename folder").props;
const nameInput = () => managedFolder().find(node => node.type === "input" && node.props.maxLength === 80).props;
const submitRename = () => managedFolder().find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
renameButton().onClick();
assert.equal(renameButton().disabled, true);
nameInput().onChange({ target: { value: "Campaign videos" } });
currentFolderName = "Another admin's name";
submitRename();
await new Promise(setImmediate);
assert.ok(managedFolder().some(node => node.props.role === "alert" && text(node).includes("The folder changed.")));
assert.equal(nameInput().value, "Campaign videos", "A rename conflict preserves the typed name");
assert.equal(folderUpdates.at(-1).name, "Another admin's name");
submitRename();
await new Promise(setImmediate);
assert.equal(currentFolderName, "Campaign videos", "The next save uses the latest folder name");
assert.equal(managedFolder().some(node => node.type === "form"), false);
console.log("PASS Folder rename conflicts keep the draft and allow an explicit retry");
