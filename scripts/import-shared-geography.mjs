import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import pg from "pg";
import { importSharedGeography, SharedGeographyImportError } from "../lib/shared-geography-bulk-import.mjs";

const usage = `Usage: node scripts/import-shared-geography.mjs --plan <file> --database <name>
       Add --apply --plan-sha256 <digest> to commit the reviewed plan.
       Set SHARED_GEOGRAPHY_IMPORT_URL to the privileged PostgreSQL connection.`;

function requireInput(condition, message) {
  if (!condition) throw new SharedGeographyImportError(message);
}

function readArguments() {
  try {
    return parseArgs({
      options: {
        plan: { type: "string" },
        database: { type: "string" },
        "plan-sha256": { type: "string" },
        apply: { type: "boolean" },
        help: { type: "boolean" },
      },
    }).values;
  } catch {
    throw new SharedGeographyImportError(usage);
  }
}

function connectionUrl(database) {
  let url;
  let urlDatabase;
  try {
    url = new URL(process.env.SHARED_GEOGRAPHY_IMPORT_URL);
    urlDatabase = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new SharedGeographyImportError("Set SHARED_GEOGRAPHY_IMPORT_URL to the dedicated import connection.");
  }
  requireInput(["postgres:", "postgresql:"].includes(url.protocol) && url.hostname && url.username && !url.search && !url.hash,
    "Use a PostgreSQL TCP connection URL without query options.");
  requireInput(urlDatabase === database, "The import URL database must match --database.");
  return url.href;
}

async function readManifest(file) {
  let bytes;
  let manifest;
  try {
    bytes = await readFile(file);
    manifest = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new SharedGeographyImportError("Could not read a valid JSON plan.");
  }
  requireInput(Array.isArray(manifest?.groups) && manifest.groups.length > 0, "The reviewed plan must contain shared places.");
  return { groups: manifest.groups, digest: createHash("sha256").update(bytes).digest("hex") };
}

function reportError(error) {
  let detail = "An unexpected import error occurred.";
  if (error instanceof SharedGeographyImportError) detail = error.message;
  else if (error instanceof pg.DatabaseError && /^[0-9A-Z]{5}$/.test(error.code)) detail = `PostgreSQL error ${error.code}.`;
  console.error(`STOP: ${detail}`);
  process.exitCode = 1;
}

let pool;
try {
  const options = readArguments();
  if (options.help) {
    console.log(usage);
  } else {
    requireInput(options.plan && options.database, usage);
    requireInput(!options.apply || /^[a-f0-9]{64}$/i.test(options["plan-sha256"] ?? ""),
      "Apply requires --plan-sha256 from a successful preview.");
    const { groups, digest } = await readManifest(options.plan);
    requireInput(!options["plan-sha256"] || options["plan-sha256"].toLowerCase() === digest,
      "The plan file changed. Preview and review the current file before applying.");
    const url = connectionUrl(options.database);
    pool = new pg.Pool({
      connectionString: url,
      ssl: process.env.SHARED_GEOGRAPHY_IMPORT_SSL === "true" ? { rejectUnauthorized: true } : undefined,
      connectionTimeoutMillis: 5000,
      statement_timeout: 30000,
    });
    pool.on("error", reportError);
    const result = await importSharedGeography(pool, groups, { database: options.database, apply: options.apply });
    console.log(`Plan SHA256: ${digest}`);
    console.log(`Reviewed catalog: ${result.places} shared places and ${result.links} client links.`);
    if (options.apply) {
      console.log(`PASS: committed ${result.createdPlaces} new shared places and ${result.createdLinks} new client links.`);
    } else {
      console.log(`PASS: preview would create ${result.createdPlaces} shared places and ${result.createdLinks} client links. Database unchanged.`);
    }
  }
} catch (error) {
  reportError(error);
} finally {
  try {
    await pool?.end();
  } catch (error) {
    reportError(error);
  }
}
