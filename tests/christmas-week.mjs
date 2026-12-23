import assert from "node:assert/strict";
import { isChristmasWeek, subscribeChristmasWeek } from "../lib/christmas-week.ts";

const originalNow = Date.now;
const timers = new Map();
const listeners = new Map();
let now = Date.parse("2026-12-20T23:59:59+04:00");
let nextTimer = 0;

Date.now = () => now;
globalThis.window = {
  setTimeout(callback, delay) {
    const id = ++nextTimer;
    timers.set(id, { callback, at: now + delay });
    return id;
  },
  clearTimeout(id) { timers.delete(id); },
};
globalThis.document = {
  addEventListener(name, callback) { listeners.set(name, callback); },
  removeEventListener(name, callback) {
    if (listeners.get(name) === callback) listeners.delete(name);
  },
};

function advance(milliseconds) {
  now += milliseconds;
  for (const [id, timer] of [...timers]) {
    if (timer.at <= now) {
      timers.delete(id);
      timer.callback();
    }
  }
}

try {
  const changes = [];
  const unsubscribe = subscribeChristmasWeek(() => changes.push(isChristmasWeek()));
  assert.equal(isChristmasWeek(), false);
  advance(999);
  assert.deepEqual(changes, []);
  advance(1);
  assert.deepEqual(changes, [true], "Decorations start exactly at midnight UAE time");

  now = Date.parse("2026-12-27T23:59:59.500+04:00");
  listeners.get("visibilitychange")();
  assert.equal(isChristmasWeek(), true);
  advance(499);
  assert.deepEqual(changes, [true, true]);
  advance(1);
  assert.deepEqual(changes, [true, true, false], "Decorations stop exactly at midnight UAE time");
  assert.equal(timers.size, 1, "Only one timer remains scheduled");

  now = Date.parse("2027-12-25T12:00:00+04:00");
  listeners.get("visibilitychange")();
  assert.equal(isChristmasWeek(), false, "The decoration is limited to 2026");
  unsubscribe();
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
  console.log("PASS: exact UAE Christmas boundaries, visibility refresh, one-time expiry and subscription cleanup");
} finally {
  Date.now = originalNow;
  delete globalThis.window;
  delete globalThis.document;
}
