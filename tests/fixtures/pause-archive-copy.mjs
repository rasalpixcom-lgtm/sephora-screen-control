import fs from "node:fs";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const archive = process.env.CONTENT_VIDEO_ARCHIVE_DIR;
const active = process.env.CONTENT_VIDEO_DIR?.trim() || process.env.CONTENT_VIDEO_DEFAULT_DIR?.trim();
const gate = process.env.CONTENT_ARCHIVE_TEST_GATE;
if (archive && gate) {
  const exists = file => fs.promises.access(file).then(() => true, () => false);
  async function pause(phase) {
    if (!await exists(`${phase}.pause`)) return;
    await fs.promises.writeFile(`${phase}.entered`, "");
    for (let remaining = 500; remaining > 0; remaining--) {
      if (await exists(`${phase}.resume`)) break;
      await delay(20);
    }
    if (await exists(`${phase}.fail`)) throw new Error("Interrupted test file operation.");
  }

  const originalOpen = fs.promises.open;
  fs.promises.open = async (file, flags, ...args) => {
    if (typeof file === "string" && file.startsWith(archive + path.sep) && file.endsWith(".pending")) await pause(gate);
    if (active && typeof file === "string" && file.startsWith(active + path.sep) && file.endsWith(".removal")) await pause(gate + ".archive-cleanup");
    if (active && typeof file === "string" && file.startsWith(active + path.sep) && file.endsWith(".mp4") && typeof flags === "number") {
      const operation = (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0 ? "verify" : "chunk";
      await pause(`${gate}.${operation}-${path.basename(file, ".mp4")}`);
    }
    return originalOpen(file, flags, ...args);
  };
  const originalLink = fs.promises.link;
  fs.promises.link = async (file, destination) => {
    if (typeof destination === "string" && destination.startsWith(archive + path.sep)) await pause(`${gate}.publish`);
    return originalLink(file, destination);
  };
  syncBuiltinESMExports();

  const { Client } = createRequire(path.resolve(".next/standalone/server.js"))("pg");
  const originalQuery = Client.prototype.query;
  Client.prototype.query = function (sql, values, callback) {
    if (typeof sql !== "string") return originalQuery.apply(this, arguments);
    let selectionGate;
    if (sql.startsWith("SELECT count(*)::int AS total FROM cms_updates")) selectionGate = gate + ".cms-list";
    else if (sql.includes("FROM public.content_requests") && sql.includes("ORDER BY updated_at DESC,id LIMIT")) selectionGate = gate + ".request-list";
    else if (sql.startsWith("UPDATE content_media SET status=$1,width=$2,height=$3,error=$4") && Array.isArray(values)) {
      selectionGate = `${gate}.publish-upload-${values[4]}`;
    }
    else return originalQuery.apply(this, arguments);
    if (typeof callback === "function") {
      return originalQuery.call(this, sql, values, (error, result) => {
        if (error) callback(error);
        else void pause(selectionGate).then(() => callback(null, result), callback);
      });
    }
    return originalQuery.call(this, sql, values).then(async result => {
      await pause(selectionGate);
      return result;
    });
  };
}
