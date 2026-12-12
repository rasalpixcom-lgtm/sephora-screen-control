import { readFileSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const gate = process.env.PHOTO_COMMIT_TEST_GATE;
const database = new URL(process.env.DATABASE_URL).pathname;
if (!gate || !/^\/sephora_photos_test_[0-9a-f]+$/.test(database)) throw new Error("Expected a disposable photo database.");
const { Client } = createRequire(path.resolve(".next/standalone/server.js"))("pg");
const query = Client.prototype.query;
const pending = new WeakSet();

Client.prototype.query = function (statement, ...args) {
  if (statement === "ROLLBACK") pending.delete(this);
  if (statement === "COMMIT" && pending.delete(this)) {
    return query.call(this, statement, ...args).then(() => {
      throw new Error("Fixture lost a successful commit acknowledgement.");
    });
  }
  const table = typeof statement === "string" ? /^(?:INSERT INTO |UPDATE )(screen_reference_photos|location_photos|entities)\b/.exec(statement)?.[1] : null;
  if (table) {
    try {
      if (readFileSync(gate, "utf8") === table) {
        unlinkSync(gate);
        pending.add(this);
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return query.call(this, statement, ...args);
};
