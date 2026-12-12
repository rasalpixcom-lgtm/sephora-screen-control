import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { access, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: ["lib/content-media-storage.ts"], bundle: true, platform: "node", format: "esm", write: false,
  plugins: [{ name: "storage-workspace-fixture", setup(plugin) {
    plugin.onResolve({ filter: /^\.\/client-workspace$/ }, () => ({ path: "client-workspace", namespace: "fixture" }));
    plugin.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const validClientId = id => /^[a-z0-9_-]+$/.test(id);" }));
  } }],
});
const { ArchiveStorageUnavailable, archiveVideoStorageConfigured, checkActiveVideoStorage, checkArchiveVideoStorage, discardContentVideo, discardUnpublishedArchiveCopies, openArchivedContentVideo, openContentVideo, prepareArchivedContentVideo, removeContentVideoReceipt, syncContentVideoCheckpoint } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

const fixtureParent = await realpath(tmpdir());
const fixture = await mkdtemp(path.join(fixtureParent, "sephora-video-archive-test-"));
const activeRoot = path.join(fixture, "active");
const archiveRoot = path.join(fixture, "archived");
process.env.CONTENT_VIDEO_DIR = activeRoot;
process.env.CONTENT_VIDEO_ARCHIVE_DIR = archiveRoot;
const client = "archive-fixture";
const bytes = Buffer.alloc(1024 * 1024, 0xa8);
const videoPath = (root, id) => path.join(root, "clients", `client-${client}`, `${id}.mp4`);

async function createOriginal() {
  const id = randomUUID();
  const file = await openContentVideo(client, id, true, true);
  try { await file.writeFile(bytes); }
  finally { await file.close(); }
  return id;
}

try {
  assert.equal(archiveVideoStorageConfigured(), true);
  await assert.rejects(checkActiveVideoStorage(), { status: 503 });
  await mkdir(activeRoot);
  await assert.rejects(createOriginal(), { status: 503 }, "a writable bare mount cannot accept a new video");
  assert.deepEqual(await readdir(activeRoot), []);
  await writeFile(path.join(activeRoot, ".content-video-active"), "");

  const checkpointId = randomUUID();
  const checkpointFile = await openContentVideo(client, checkpointId, true, true);
  const checkpointPath = videoPath(activeRoot, checkpointId);
  const fileDirectory = path.dirname(checkpointPath);
  const expectedSyncs = process.platform === "win32" ? [checkpointPath] : [checkpointPath, fileDirectory, path.dirname(fileDirectory), activeRoot];
  const synced = [];
  let failDirectory = process.platform !== "win32";
  const observeSync = (handle, file) => {
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      synced.push(file);
      if (failDirectory && file === fileDirectory) {
        failDirectory = false;
        throw Object.assign(new Error("Interrupted directory sync"), { code: "EIO" });
      }
      await sync();
    };
    return handle;
  };
  const originalOpen = fs.promises.open;
  fs.promises.open = async (file, ...args) => observeSync(await originalOpen(file, ...args), file);
  syncBuiltinESMExports();
  try {
    await checkpointFile.writeFile(bytes);
    observeSync(checkpointFile, checkpointPath);
    if (failDirectory) {
      await assert.rejects(syncContentVideoCheckpoint(client, checkpointId, checkpointFile, true), { code: "EIO" });
      assert.deepEqual(synced.splice(0), [checkpointPath, fileDirectory]);
    }
    await syncContentVideoCheckpoint(client, checkpointId, checkpointFile, true);
    assert.deepEqual(synced.splice(0), expectedSyncs, "a first-chunk retry synchronizes all directory entries again");
    await syncContentVideoCheckpoint(client, checkpointId, checkpointFile, false);
    assert.deepEqual(synced, [checkpointPath], "later chunks synchronize the existing file");
  } finally {
    fs.promises.open = originalOpen;
    syncBuiltinESMExports();
    await checkpointFile.close();
  }
  console.log("Video checkpoint sync and retry tests passed.");

  const removed = await createOriginal();
  const receipt = await discardContentVideo(client, removed, "recorded");
  await assert.rejects(access(videoPath(activeRoot, removed)), { code: "ENOENT" });
  assert.equal((await stat(receipt)).size, 0);
  assert.equal(await discardContentVideo(client, removed, "recorded"), receipt, "a retry can recognize a completed removal");
  await removeContentVideoReceipt(receipt);
  await assert.rejects(access(receipt), { code: "ENOENT" });
  await assert.rejects(discardContentVideo(client, removed, "recorded"), { status: 503 });
  assert.equal(await discardContentVideo(client, removed, "discard"), null, "explicit discard accepts confirmed absence on the mounted volume");
  const first = await createOriginal();
  await assert.rejects(checkArchiveVideoStorage(), ArchiveStorageUnavailable);
  await assert.rejects(prepareArchivedContentVideo(client, first, bytes.length), ArchiveStorageUnavailable);
  await assert.rejects(stat(archiveRoot), { code: "ENOENT" });
  await mkdir(archiveRoot);
  const marker = path.join(archiveRoot, ".content-video-archive");
  await writeFile(marker, "");
  const linkDenied = Object.assign(new Error("Archive hard links unavailable"), { code: "EPERM" });
  const nativeLink = fs.promises.link;
  try {
    fs.promises.link = async () => { throw linkDenied; };
    syncBuiltinESMExports();
    await assert.rejects(checkArchiveVideoStorage(),
      error => error instanceof ArchiveStorageUnavailable && error.cause === linkDenied,
      "a writable archive with its marker still fails readiness if publication cannot create a hard link");
    assert.deepEqual(await readdir(archiveRoot), [path.basename(marker)], "failed readiness removes its probe");
  } finally {
    fs.promises.link = nativeLink;
    syncBuiltinESMExports();
  }
  await checkArchiveVideoStorage();
  assert.deepEqual(await readdir(archiveRoot), [path.basename(marker)], "successful readiness removes both probe names");
  await assert.rejects(checkArchiveVideoStorage([client]), ArchiveStorageUnavailable,
    "recorded archives require a clients directory");
  const archiveClients = path.join(archiveRoot, "clients");
  await mkdir(archiveClients);
  try {
    fs.promises.link = async (file, destination) => {
      if (path.dirname(destination) === archiveClients) throw linkDenied;
      return nativeLink(file, destination);
    };
    syncBuiltinESMExports();
    await assert.rejects(checkArchiveVideoStorage(), error => error instanceof ArchiveStorageUnavailable && error.cause === linkDenied,
      "an existing clients directory must support archive publication");
  } finally {
    fs.promises.link = nativeLink;
    syncBuiltinESMExports();
  }
  await checkArchiveVideoStorage();
  assert.deepEqual(await readdir(archiveClients), [], "archive clients readiness removes its probes");
  await assert.rejects(checkArchiveVideoStorage([client]), ArchiveStorageUnavailable,
    "recorded archives require their workspace directory");
  const archiveWorkspace = path.dirname(videoPath(archiveRoot, first));
  await writeFile(archiveWorkspace, "", { flag: "wx" });
  try {
    await assert.rejects(checkArchiveVideoStorage(), ArchiveStorageUnavailable,
      "a workspace path must be a directory before it can receive archives");
  } finally {
    await unlink(archiveWorkspace);
  }
  await mkdir(archiveWorkspace);
  try {
    fs.promises.link = async (file, destination) => {
      if (path.dirname(destination) === archiveWorkspace) throw linkDenied;
      return nativeLink(file, destination);
    };
    syncBuiltinESMExports();
    await assert.rejects(checkArchiveVideoStorage([client]),
      error => error instanceof ArchiveStorageUnavailable && error.cause === linkDenied,
      "readiness probes publication within the workspace directory");
  } finally {
    fs.promises.link = nativeLink;
    syncBuiltinESMExports();
  }
  await checkArchiveVideoStorage([client]);
  assert.deepEqual(await readdir(archiveWorkspace), [], "workspace readiness removes its probes");
  const copied = [{ clientId: client, id: first, bytes: bytes.length, complete: true, copied: true }];
  await checkActiveVideoStorage(copied);
  const detached = path.join(fixture, "detached");
  await rename(activeRoot, detached);
  try {
    await assert.rejects(checkActiveVideoStorage(copied), { status: 503 });
    await assert.rejects(discardContentVideo(client, first, "recorded"), { status: 503 });
    await assert.rejects(discardContentVideo(client, first, "discard"), { status: 503 });
    assert.deepEqual(await readFile(videoPath(detached, first)), bytes);
  } finally { await rename(detached, activeRoot); }
  const firstArchive = await prepareArchivedContentVideo(client, first, bytes.length);
  const firstDigest = firstArchive.digest;
  await firstArchive.checkAvailable();
  await rename(activeRoot, detached);
  try {
    await assert.rejects(checkActiveVideoStorage(copied), { status: 503 });
    await assert.rejects(discardContentVideo(client, first, "archive"), { status: 503 });
    assert.deepEqual(await readFile(videoPath(detached, first)), bytes);
  }
  finally { await rename(detached, activeRoot); }
  const opened = await openArchivedContentVideo(client, first);
  try { assert.deepEqual(await opened.readFile(), bytes); }
  finally { await opened.close(); }
  assert.deepEqual(await readFile(videoPath(activeRoot, first)), bytes);
  const archived = videoPath(archiveRoot, first);
  const archivedEntry = await stat(archived);
  assert.equal((await prepareArchivedContentVideo(client, first, bytes.length)).digest, firstDigest);
  assert.equal((await prepareArchivedContentVideo(client, first, bytes.length, { expectedDigest: firstDigest })).digest, firstDigest);
  assert.equal((await stat(archived)).ino, archivedEntry.ino, "retry never replaces the committed archive file");
  const download = await openContentVideo(client, first);
  try {
    const prefix = Buffer.alloc(128);
    assert.equal((await download.read(prefix, 0, prefix.length, null)).bytesRead, prefix.length);
    // Simulate an interrupted archive after persisting the receipt but before unlinking.
    await writeFile(videoPath(activeRoot, first) + ".removal", "");
    const archiveReceipt = await discardContentVideo(client, first, "archive", firstArchive.checkAvailable);
    await assert.rejects(access(videoPath(activeRoot, first)), { code: "ENOENT" });
    assert.equal(await discardContentVideo(client, first, "archive"), archiveReceipt);
    await removeContentVideoReceipt(archiveReceipt);
    assert.deepEqual(Buffer.concat([prefix, await download.readFile()]), bytes, "an open download keeps its remaining bytes after cleanup");
    assert.deepEqual(await readFile(archived), bytes);
  } finally { await download.close(); }
  const openingId = await createOriginal();
  const openingPath = videoPath(activeRoot, openingId);
  fs.promises.open = async (file, ...args) => {
    const handle = await originalOpen(file, ...args);
    if (file === openingPath) await unlink(openingPath);
    return handle;
  };
  syncBuiltinESMExports();
  try {
    const openingDownload = await openContentVideo(client, openingId);
    try { assert.deepEqual(await openingDownload.readFile(), bytes); }
    finally { await openingDownload.close(); }
  } finally {
    fs.promises.open = originalOpen;
    syncBuiltinESMExports();
  }
  console.log("Archive cleanup preserves open downloads and resumes from a durable removal receipt.");

  const legacyId = await createOriginal();
  const legacyPath = videoPath(activeRoot, legacyId) + ".removed";
  await rename(videoPath(activeRoot, legacyId), legacyPath);
  const legacyReceipt = await discardContentVideo(client, legacyId, "recorded");
  await assert.rejects(access(legacyPath), { code: "ENOENT" });
  assert.equal(await discardContentVideo(client, legacyId, "recorded"), legacyReceipt);
  await removeContentVideoReceipt(legacyReceipt);

  const interrupted = await createOriginal();
  const partial = `${videoPath(archiveRoot, interrupted)}.pending`;
  await writeFile(partial, bytes.subarray(0, 100));
  await prepareArchivedContentVideo(client, interrupted, bytes.length);
  await assert.rejects(stat(partial), { code: "ENOENT" });

  const published = await createOriginal();
  const publishedPath = videoPath(archiveRoot, published);
  await writeFile(`${publishedPath}.pending`, bytes);
  await link(`${publishedPath}.pending`, publishedPath);
  await unlink(videoPath(activeRoot, published));
  await prepareArchivedContentVideo(client, published, bytes.length, { expectedDigest: firstDigest });
  assert.equal((await stat(publishedPath)).nlink, 1);
  await assert.rejects(stat(`${publishedPath}.pending`), { code: "ENOENT" });
  assert.equal(await discardContentVideo(client, published, "archive"), null, "a mounted volume can finish a legacy copy after source removal");

  const different = await createOriginal();
  const wrong = Buffer.from(bytes);
  wrong[wrong.length - 1] ^= 1;
  await writeFile(videoPath(archiveRoot, different), wrong);
  await assert.rejects(prepareArchivedContentVideo(client, different, bytes.length), /does not match/);
  await assert.rejects(prepareArchivedContentVideo(client, different, bytes.length, { expectedDigest: firstDigest }), /does not match/);
  assert.deepEqual(await readFile(videoPath(archiveRoot, different)), wrong, "mismatched existing archives are never overwritten");
  assert.deepEqual(await readFile(videoPath(activeRoot, different)), bytes);
  await assert.rejects(prepareArchivedContentVideo(client, first, bytes.length - 1, { expectedDigest: firstDigest }), /does not match/);

  const resumed = await createOriginal();
  const resumedPath = videoPath(archiveRoot, resumed);
  let retainedDigest;
  await assert.rejects(prepareArchivedContentVideo(client, resumed, bytes.length, {
    beforePublish: async digest => {
      await assert.rejects(stat(resumedPath), { code: "ENOENT" });
      retainedDigest = digest;
      throw new Error("publication interrupted");
    },
  }), /publication interrupted/);
  assert.equal(retainedDigest, firstDigest);
  await assert.rejects(stat(resumedPath), { code: "ENOENT" });
  assert.deepEqual(await readFile(videoPath(activeRoot, resumed)), bytes);
  await assert.rejects(prepareArchivedContentVideo(client, resumed, bytes.length, { expectedDigest: "a".repeat(64) }), /does not match/);
  assert.equal((await prepareArchivedContentVideo(client, resumed, bytes.length, { expectedDigest: retainedDigest })).digest, firstDigest);
  assert.deepEqual(await readFile(resumedPath), bytes);
  assert.ok((await readdir(path.dirname(archived))).every(file => file.endsWith(".mp4")));

  const unpublished = await createOriginal();
  const unpublishedPath = videoPath(archiveRoot, unpublished);
  const unpublishedPending = `${unpublishedPath}.${randomUUID()}.pending`;
  const unrelatedPending = `${videoPath(archiveRoot, randomUUID())}.pending`;
  await writeFile(unpublishedPending, bytes.subarray(0, 100));
  await writeFile(unrelatedPending, bytes.subarray(0, 100));
  const publishedPending = `${archived}.pending`;
  await link(archived, publishedPending);
  await discardUnpublishedArchiveCopies(client, first);
  assert.equal((await stat(archived)).nlink, 2, "staging cleanup never touches a published original");
  await unlink(publishedPending);
  await unlink(marker);
  await discardUnpublishedArchiveCopies(client, unpublished);
  await stat(unpublishedPending);
  await writeFile(marker, "");
  await discardUnpublishedArchiveCopies(client, unpublished);
  await assert.rejects(stat(unpublishedPending), { code: "ENOENT" });
  await stat(unrelatedPending);
  assert.deepEqual(await readFile(videoPath(activeRoot, unpublished)), bytes);

  const alias = path.join(fixture, "active-alias");
  await symlink(activeRoot, alias, "junction");
  process.env.CONTENT_VIDEO_ARCHIVE_DIR = path.join(alias, "new-nested-archive");
  await assert.rejects(prepareArchivedContentVideo(client, first, bytes.length), ArchiveStorageUnavailable);
  await assert.rejects(stat(path.join(activeRoot, "new-nested-archive")), { code: "ENOENT" });
  process.env.CONTENT_VIDEO_ARCHIVE_DIR = fixture;
  await assert.rejects(prepareArchivedContentVideo(client, first, bytes.length), ArchiveStorageUnavailable);
  process.env.CONTENT_VIDEO_ARCHIVE_DIR = path.resolve("public", `unused-${randomUUID()}`);
  await assert.rejects(prepareArchivedContentVideo(client, first, bytes.length), ArchiveStorageUnavailable);
  process.env.CONTENT_VIDEO_ARCHIVE_DIR = archiveRoot;
  const foreignFolder = path.join(archiveRoot, "clients", "client-target");
  await mkdir(foreignFolder);
  await symlink(foreignFolder, path.join(archiveRoot, "clients", "client-alias"), "junction");
  await assert.rejects(checkArchiveVideoStorage(), ArchiveStorageUnavailable, "archive readiness rejects a linked workspace directory");
  await assert.rejects(prepareArchivedContentVideo("alias", first, bytes.length), /Unsafe/);
  await assert.rejects(openArchivedContentVideo(client, "../unsafe"), /Unsafe/);
  await unlink(marker);
  await assert.rejects(openArchivedContentVideo(client, first), ArchiveStorageUnavailable);
  console.log("Private archive readiness, original preservation, digest verification, interrupted retries and folder isolation passed.");
} finally {
  assert.equal(path.dirname(path.resolve(fixture)), fixtureParent);
  assert.match(path.basename(fixture), /^sephora-video-archive-test-[a-z0-9]+$/i);
  await rm(fixture, { recursive: true, force: true });
}
