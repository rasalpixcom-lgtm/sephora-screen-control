import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, open, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InvalidMp4Error, readMp4Dimensions } from "../lib/content-media-mp4.ts";
import { contentUploadKey, contentUploadKeyPattern } from "../lib/content-upload-key.ts";
import { box, fileType, media, movie, progressiveContentVideoFixture, sample, uint32 } from "./fixtures/content-media.mjs";

const filenameForKey = "Animation Table.mp4";
const lastModified = 10;
const sharedPrefix = Buffer.alloc(4 * 1024 * 1024, 1);
const first = new File([sharedPrefix, "A"], filenameForKey, { lastModified });
const replacement = new File([sharedPrefix, "B"], filenameForKey, { lastModified });
const signal = new AbortController().signal;
first.arrayBuffer = () => { throw new Error("Do not buffer the full video."); };
const sha = createHash("sha256").update(sharedPrefix).update("A").digest("hex");
const uploadKey = await contentUploadKey(first, signal);
assert.equal(contentUploadKeyPattern.exec(uploadKey)?.[1], sha);
assert.equal(await contentUploadKey(new File([sharedPrefix, "A"], filenameForKey), signal), uploadKey);
assert.notEqual(await contentUploadKey(replacement, signal), uploadKey);
assert.notEqual(await contentUploadKey(new File([sharedPrefix, "A"], "Other.mp4"), signal), uploadKey);
await assert.rejects(contentUploadKey(first, AbortSignal.abort()), { name: "AbortError" });
console.log("Full-file upload identity distinguishes replacements and supports cancellation without a full-file buffer.");

const dir = await mkdtemp(path.join(tmpdir(), "sephora-video-metadata-"));
const filename = path.join(dir, "fixture.mp4");
async function parse(fileBytes) {
  await writeFile(filename, fileBytes);
  const file = await open(filename, "r");
  try { return await readMp4Dimensions(file, fileBytes.length); }
  finally { await file.close(); }
}

try {
  const offset = fileType.length + 8;
  const normal = progressiveContentVideoFixture();
  assert.deepEqual(await parse(normal), { width: 1920, height: 1080 });
  assert.deepEqual(await parse(Buffer.concat([fileType, media, movie({ offset, rotate: true })])), { width: 1080, height: 1920 });

  const fragment = box("moof", box("traf", box("tfhd", uint32(0x000010, 1, sample.length)), box("trun", uint32(0, 1))));
  assert.deepEqual(await parse(Buffer.concat([fileType, movie({ width: 720, height: 1280 }), fragment, media])), { width: 720, height: 1280 });

  const extended = Buffer.concat([uint32(1), Buffer.from("mdat"), uint32(0, sample.length + 16), sample]);
  assert.deepEqual(await parse(Buffer.concat([fileType, extended, movie({ offset: fileType.length + 16 })])), { width: 1920, height: 1080 });

  for (const invalid of [
    Buffer.from("not a video"), normal.subarray(0, normal.length - 1),
    Buffer.concat([fileType, movie({ offset })]),
    Buffer.concat([fileType, media, movie({ offset, handler: "soun" })]),
    Buffer.concat([fileType, media, movie({ offset: 0 })]),
    Buffer.concat([fileType, media, movie({ offset, sampleSize: media.length })]),
    Buffer.concat([fileType, media, movie({ offset, width: 0 })]),
    Buffer.concat([fileType, media, movie(), fragment]),
  ]) await assert.rejects(() => parse(invalid), InvalidMp4Error);

  console.log("MP4 metadata, rotation, fragmented samples, large box headers and malformed input passed.");
} finally {
  await rm(filename, { force: true });
  await rmdir(dir);
}
