import assert from "node:assert/strict";
import { requireTestDatabaseUrl } from "./fixtures/test-database.mjs";

assert.throws(() => requireTestDatabaseUrl({ env: { DATABASE_URL: "postgresql://db.example.test/sephora" } }), /Set TEST_DATABASE_URL/);
for (const url of [
  "postgresql://db.example.test:5439/postgres",
  "postgresql://127.0.0.1/postgres",
  "postgresql://127.0.0.1:0/postgres",
  "postgresql://127.0.0.1:5432/postgres",
  "postgresql://127.0.0.1:55432/postgres",
  "postgresql://127.0.0.1:55433/postgres",
  "postgresql://127.0.0.1:5439/sephora",
  "postgresql://127.0.0.1:5439/postgres?host=db.example.test",
  "postgresql://127.0.0.1:5439/postgres#alternate",
  "http://localhost:5439/postgres",
]) {
  assert.throws(() => requireTestDatabaseUrl({ env: { TEST_DATABASE_URL: url } }), /Set TEST_DATABASE_URL/);
}
const fixtureUrl = "postgresql://fixture:only-for-tests@127.0.0.1:5439/postgres";
assert.equal(requireTestDatabaseUrl({ env: { TEST_DATABASE_URL: fixtureUrl } }).href, fixtureUrl);
assert.equal(requireTestDatabaseUrl({ env: { TEST_DATABASE_URL: "postgres://[::1]:5439/postgres" } }).hostname, "[::1]");
assert.equal(requireTestDatabaseUrl({ variable: "MIGRATION_TEST_DATABASE_URL", maintenance: false,
  env: { MIGRATION_TEST_DATABASE_URL: "postgresql://localhost:5439/restore_fixture" } }).pathname, "/restore_fixture");
console.log("PASS database tests require an explicit disposable loopback fixture URL");
