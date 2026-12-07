import assert from "node:assert/strict";
import { screensFor, toggleSelectedScreen } from "../lib/screens.ts";
const entity = (id, type, parentId = null) => ({ id, type, parentId, name: id, liveUrl: null, isDemo: 0, createdAt: "" });
const state = {
  entities: [entity("uae", "country"), entity("ksa", "country"), entity("dubai", "region", "uae"), entity("riyadh", "region", "ksa"), entity("mall1", "store", "dubai"), entity("mall2", "store", "dubai"), entity("mall3", "store", "riyadh"), entity("a", "screen", "mall1"), entity("b", "screen", "mall2"), entity("c", "screen", "mall3"), entity("cash", "group")],
  members: [{ groupId: "cash", screenId: "a" }, { groupId: "cash", screenId: "c" }],
  display: { selection: {}, autoAdvance: true, intervalSeconds: 10, updatedAt: "" },
};
const cases = [
  [{}, ["a", "b", "c"]],
  [{ countryId: "uae" }, ["a", "b"]],
  [{ regionId: "dubai" }, ["a", "b"]],
  [{ storeId: "mall1" }, ["a"]],
  [{ groupId: "cash" }, ["a", "c"]],
  [{ screenIds: ["b", "c"] }, ["b", "c"]],
  [{ countryId: "uae", screenIds: ["a", "c"] }, ["a"]],
  [{ groupId: "cash", screenIds: ["c"] }, ["c"]],
  [{ storeId: "mall1", screenIds: [] }, ["a"]],
  [{ screenIds: null }, []],
  [{ groupId: "cash", screenIds: null }, []],
  [{ storeId: "mall1", screenIds: null }, []],
  [{ groupId: "missing" }, []],
  [{ countryId: "missing" }, []],
];
for (const [selection, expected] of cases) assert.deepEqual(screensFor(state, selection).map(screen => screen.id), expected);
assert.deepEqual(screensFor({ ...state, entities: [], members: [] }, {}), []);
console.log(`${cases.length + 1} Controller/Monitor selection logic checks passed.`);

let selected = toggleSelectedScreen({ groupId: "cash" }, "a");
selected = toggleSelectedScreen(selected, "c");
assert.deepEqual(selected, { groupId: "cash", screenIds: ["a", "c"] });
selected = toggleSelectedScreen(selected, "a");
assert.deepEqual(selected, { groupId: "cash", screenIds: ["c"] });
selected = toggleSelectedScreen(selected, "c");
assert.deepEqual(selected, { groupId: "cash", screenIds: null });
assert.deepEqual(screensFor(state, selected), []);
assert.deepEqual(toggleSelectedScreen(selected, "a"), { groupId: "cash", screenIds: ["a"] });
const locationSelection = toggleSelectedScreen({ storeId: "mall1", screenIds: ["a"] }, "a");
assert.deepEqual(locationSelection, { storeId: "mall1", screenIds: null });
assert.deepEqual(screensFor(state, locationSelection), []);
console.log("Controller toggles preserve scope and leave the wall blank after the final deselection.");
