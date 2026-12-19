import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";

const output = path.resolve(".server-runtime/request-encoding-test.cjs");
await build({
  stdin: { contents: `export { readObject, parseUtf8FormData } from './lib/request.ts';
    export { readScreenMutation } from './lib/screen-photo.ts';
    export { readLocationMutation } from './lib/location-photo.ts';
    export { readClientLogoMutation } from './lib/client-logo.ts';`, resolveDir: process.cwd() },
  outfile: output, bundle: true, platform: "node", format: "cjs", external: ["sharp"],
});
const { readObject, parseUtf8FormData, readScreenMutation, readLocationMutation, readClientLogoMutation } = createRequire(import.meta.url)(output);
const url = "http://localhost";
const validMetadata = { label: "Literal replacement \uFFFD, Arabic مرحبا and 📺" };
const validJson = JSON.stringify(validMetadata);
const [beforeReplacement, afterReplacement] = validJson.split("\uFFFD");
const malformedJson = Buffer.concat([Buffer.from(beforeReplacement), Buffer.from([0xff]), Buffer.from(afterReplacement)]);
const jsonRequest = body => new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
const isBadRequest = error => error.status === 400;

await assert.rejects(() => readObject(jsonRequest(malformedJson)), isBadRequest);
assert.deepEqual(await readObject(jsonRequest(validJson)), validMetadata);
assert.deepEqual(await readObject(jsonRequest("\uFEFF" + validJson)), validMetadata);

const boundary = "encoding-test-boundary";
const contentType = `multipart/form-data; boundary="${boundary}"`;
// Binary contents include invalid UTF-8, CRLF, boundary-like bytes and valid
// metadata as a decoy. Only the actual text part should be checked.
const binary = Buffer.concat([Buffer.from([0xff, 0x80, 0x00, 0x89]), Buffer.from(`\r\n--encoding-test-boundarX\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${validJson}`)]);
const multipart = parts => Buffer.concat([
  ...parts.flatMap(({ name, content, filename, encoding }) => [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"\r\nContent-Type: image/png` : ""}${encoding ? `\r\nContent-Transfer-Encoding: ${encoding}` : ""}\r\n\r\n`),
    Buffer.from(content), Buffer.from("\r\n"),
  ]),
  Buffer.from(`--${boundary}--\r\n`),
]);
const filePart = name => ({ name, filename: "photo.png", content: binary });
const metadataPart = content => ({ name: "metadata", content });
const multipartRequest = parts => new Request(url, { method: "POST", headers: { "Content-Type": contentType }, body: multipart(parts) });

for (const { parse, fileName, fileOf } of [
  { parse: readScreenMutation, fileName: "photo", fileOf: result => result.file },
  { parse: readLocationMutation, fileName: "locationPhoto2", fileOf: result => result.files.get(2) },
  { parse: request => readClientLogoMutation(request, true), fileName: "background", fileOf: result => result.background },
]) {
  for (const imageFirst of [true, false]) {
    const parts = text => imageFirst ? [filePart(fileName), metadataPart(text)] : [metadataPart(text), filePart(fileName)];
    await assert.rejects(() => parse(multipartRequest(parts(malformedJson))), isBadRequest);
    const result = await parse(multipartRequest(parts(validJson)));
    assert.deepEqual(result.body, validMetadata);
    assert.deepEqual(Buffer.from(await fileOf(result).arrayBuffer()), binary);
  }
  // A browser-style FormData request must preserve the same text and file.
  const form = new FormData();
  form.set("metadata", validJson);
  form.set(fileName, new File([binary], "photo.png", { type: "image/png" }));
  const result = await parse(new Request(url, { method: "POST", body: form }));
  assert.deepEqual(result.body, validMetadata);
  assert.deepEqual(Buffer.from(await fileOf(result).arrayBuffer()), binary);
}

// Preserve the native parser's supported text transfer encoding on the rare
// replacement-character verification path, including when the input is malformed.
const base64Parts = content => [filePart("image"), { ...metadataPart(Buffer.from(content).toString("base64")), encoding: "base64" }];
await assert.rejects(() => parseUtf8FormData(multipart(base64Parts(malformedJson)), contentType));
const base64Form = await parseUtf8FormData(multipart(base64Parts(validJson)), contentType);
assert.equal(base64Form.get("metadata"), validJson);
assert.deepEqual(Buffer.from(await base64Form.get("image").arrayBuffer()), binary);

console.log("PASS malformed UTF-8 rejected, literal Unicode and binary multipart files preserved");
