import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, link, lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { validClientId } from "./client-workspace";
import { RequestError } from "./request";

export const validContentMediaId = (id: string) => /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
export const missingVideoFile = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const unsafe = () => new Error("Unsafe private video storage entry.");
export class ArchiveVideoMismatch extends Error {
  constructor() { super("The archived video does not match the verified original."); }
}
export class ContentVideoSizeMismatch extends Error {}

export class ArchiveStorageUnavailable extends Error {
  constructor(options?: ErrorOptions) { super("Private video archive storage is unavailable. Check that its volume is mounted.", options); }
}

export function archiveVideoStorageConfigured() {
  return Boolean(process.env.CONTENT_VIDEO_ARCHIVE_DIR?.trim());
}

function inside(folder: string, target: string) {
  const relative = path.relative(folder, target);
  return !relative || !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

const overlaps = (first: string, second: string) => inside(first, second) || inside(second, first);

async function intendedPath(folder: string): Promise<string> {
  try { return await realpath(folder); }
  catch (error) {
    const parent = path.dirname(folder);
    if (!missingVideoFile(error) || parent === folder) throw error;
    return path.join(await intendedPath(parent), path.basename(folder));
  }
}

function storageRoots() {
  const cwd = process.cwd();
  const project = path.basename(cwd) === "standalone" && path.basename(path.dirname(cwd)) === ".next"
    ? path.resolve(cwd, "../..") : cwd;
  const activeSetting = process.env.CONTENT_VIDEO_DIR?.trim() || process.env.CONTENT_VIDEO_DEFAULT_DIR?.trim();
  if (activeSetting && !path.isAbsolute(activeSetting)) throw unsafe();
  const active = path.resolve(activeSetting || path.join(project, "uploads", "content-videos"));
  const publicRoots = [path.join(project, "public"), path.join(project, ".next", "static"),
    path.join(project, ".next", "standalone", "public"), path.join(project, ".next", "standalone", ".next", "static")];
  return { active, publicRoots, configured: Boolean(activeSetting) };
}

function activeStorageUnavailable(cause?: unknown) {
  const failure = new RequestError("Private video storage is unavailable. Check that its active volume is mounted and retry.", 503);
  failure.cause = cause;
  return failure;
}

async function activeVolumeMarker() {
  const { active, configured } = storageRoots();
  try {
    return await safeEntry(path.join(active, ".content-video-active"));
  } catch (error) {
    if (!configured && missingVideoFile(error)) return null;
    throw activeStorageUnavailable(error);
  }
}

async function verifyActiveVolume(marker: Stats | null) {
  if (!marker) return;
  const current = await activeVolumeMarker();
  if (!current || !sameEntry(marker, current)) throw activeStorageUnavailable();
}

export async function requireActiveVideoStorage() {
  await activeVolumeMarker();
}

async function availableArchiveRoot(active: string, publicRoots: string[]) {
  try {
    const configured = process.env.CONTENT_VIDEO_ARCHIVE_DIR?.trim() || "";
    if (!path.isAbsolute(configured)) throw unsafe();
    const base = path.resolve(configured);
    if (overlaps(active, base) || publicRoots.some(folder => overlaps(folder, base))) throw unsafe();
    const archive = await realpath(base);
    if (overlaps(await intendedPath(active), archive)) throw unsafe();
    for (const root of publicRoots) {
      if (overlaps(await intendedPath(root), archive)) throw unsafe();
    }
    await access(archive, constants.R_OK | constants.W_OK | constants.X_OK);
    // The marker lives on the private volume. A bare mountpoint left behind is not the archive.
    const marker = path.join(archive, ".content-video-archive");
    await safeEntry(marker);
    await access(marker, constants.R_OK);
    return archive;
  } catch (error) {
    throw new ArchiveStorageUnavailable({ cause: error });
  }
}

async function probeArchivePublication(folder: string) {
  const pending = path.join(folder, `.content-video-health-${randomUUID()}.tmp`);
  const published = `${pending}.link`;
  const probe = await open(pending, "wx", 0o600);
  try {
    // Mirror the hard link used to publish a completed archive on this volume.
    await link(pending, published);
    await unlink(published);
  } finally {
    try { await probe.close(); }
    finally { await unlink(pending); }
  }
}

export async function checkArchiveVideoStorage(requiredWorkspaces: readonly string[] = []) {
  const { active, publicRoots } = storageRoots();
  const archive = await availableArchiveRoot(active, publicRoots);
  try {
    const clients = path.join(archive, "clients");
    const clientDirectory = await statIfPresent(clients);
    if (!clientDirectory) {
      if (requiredWorkspaces.length) throw unsafe();
      // The first archive operation creates the clients directory.
      await probeArchivePublication(archive);
      return;
    }
    requireVideoDirectory(clientDirectory);
    await probeArchivePublication(clients);

    const workspaces = new Set(requiredWorkspaces);
    for (const entry of await readdir(clients)) {
      const name = process.platform === "win32" ? entry.toLowerCase() : entry;
      if (name.startsWith("client-") && validClientId(name.slice(7))) workspaces.add(name.slice(7));
    }
    for (const workspace of workspaces) {
      if (!validClientId(workspace)) throw unsafe();
      const folder = path.join(clients, `client-${workspace}`);
      requireVideoDirectory(await lstat(folder));
      await access(folder, constants.R_OK);
      await probeArchivePublication(folder);
    }
  } catch (error) {
    throw new ArchiveStorageUnavailable({ cause: error });
  }
}

type ActiveVideoSample = { clientId: string; id: string; bytes: number; complete: boolean; copied?: boolean };

export async function checkActiveVideoStorage(samples: readonly ActiveVideoSample[] = []) {
  const { active, publicRoots } = storageRoots();
  const marker = await activeVolumeMarker();
  const resolved = await intendedPath(active);
  for (const root of publicRoots) {
    if (inside(root, active) || inside(await intendedPath(root), resolved)) throw unsafe();
  }

  for (const sample of samples) {
    const file = await openCheckedContentVideo(sample.clientId, sample.id, sample.bytes,
      sample.copied ? "copied" : null, sample.complete);
    await file.close();
  }

  const clients = path.join(active, "clients");
  let writable = clients;
  // New installations create the storage directories on first upload. Check
  // the closest existing directory without creating those directories here.
  for (;;) {
    const entry = await lstat(writable).catch(error => { if (!missingVideoFile(error)) throw error; return null; });
    if (entry) {
      if (writable === clients && entry.isSymbolicLink()) throw unsafe();
      if (!(await lstat(await realpath(writable))).isDirectory()) throw unsafe();
      break;
    }
    const parent = path.dirname(writable);
    if (parent === writable) throw unsafe();
    writable = parent;
  }
  const probe = path.join(writable, `.content-video-health-${randomUUID()}.tmp`);
  const file = await open(probe, "wx", 0o600);
  try { await file.close(); }
  finally { await unlink(probe); }
  await verifyActiveVolume(marker);
}

async function videoPath(clientId: string, id: string, create: boolean, archived = false) {
  if (!validClientId(clientId) || !validContentMediaId(id)) throw unsafe();
  const { active, publicRoots, configured } = storageRoots();
  let folder: string;
  if (archived) {
    folder = await availableArchiveRoot(active, publicRoots);
  } else {
    if (publicRoots.some(root => inside(root, active))) throw unsafe();
    if (create && !configured) await mkdir(active, { recursive: true, mode: 0o700 });
    folder = await realpath(active);
    for (const root of publicRoots) {
      const resolved = await realpath(root).catch(error => { if (!missingVideoFile(error)) throw error; return root; });
      if (inside(resolved, folder)) throw unsafe();
    }
  }
  for (const segment of ["clients", `client-${clientId}`]) {
    folder = path.join(folder, segment);
    if (create) {
      try {
        await mkdir(folder, { mode: 0o700 });
        if (archived) await syncDirectory(folder);
      }
      catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error; }
    }
    requireVideoDirectory(await lstat(folder));
  }
  return path.join(folder, `${id}.mp4`);
}

function requireVideoDirectory(entry: Stats) {
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw unsafe();
}

async function safeEntry(file: string, links = 1) {
  const entry = await lstat(file);
  if (entry.isSymbolicLink() || !entry.isFile() || entry.nlink !== links) throw unsafe();
  return entry;
}

const sameEntry = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

async function openVideoFile(file: string, write = false, allowCreate = false, links = 1) {
  const noFollow = constants.O_NOFOLLOW || 0;
  let entry;
  try { entry = await safeEntry(file, links); }
  catch (error) {
    if (!allowCreate || !missingVideoFile(error)) throw error;
    return open(file, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollow, 0o600);
  }
  const handle = await open(file, (write ? constants.O_RDWR : constants.O_RDONLY) | noFollow);
  try {
    const opened = await handle.stat();
    // A reader can open the original just before archive cleanup unlinks it.
    // The verified file remains readable through that handle.
    if (!opened.isFile() || !sameEntry(opened, entry) || (opened.nlink !== links && (write || opened.nlink !== 0))) throw unsafe();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function openContentVideo(clientId: string, id: string, write = false, allowCreate = false) {
  const marker = write || allowCreate ? await activeVolumeMarker() : null;
  let file: FileHandle | undefined;
  try {
    file = await openVideoFile(await videoPath(clientId, id, allowCreate), write, allowCreate);
    await verifyActiveVolume(marker);
    return file;
  } catch (error) {
    await file?.close();
    if (missingVideoFile(error)) await verifyActiveVolume(marker);
    throw error;
  }
}

const unavailableIfMissing = (error: unknown): never => {
  if (missingVideoFile(error)) throw activeStorageUnavailable();
  throw error;
};

export async function openContentVideoForVerification(clientId: string, id: string, expectedSize?: number) {
  const marker = await activeVolumeMarker();
  const file = await openContentVideo(clientId, id).catch(async error => {
    if (missingVideoFile(error)) await verifyActiveVolume(marker);
    throw error;
  });
  try {
    const original = await file.stat();
    if (expectedSize !== undefined && original.size !== expectedSize) throw new ContentVideoSizeMismatch("Video file unavailable.");
    await verifyActiveVolume(marker);
    async function checkAvailable() {
      const visible = await videoPath(clientId, id, false).then(target => safeEntry(target)).catch(unavailableIfMissing);
      if (!sameEntry(visible, original) || visible.size !== original.size ||
          visible.mtimeMs !== original.mtimeMs || visible.ctimeMs !== original.ctimeMs) throw activeStorageUnavailable();
      await verifyActiveVolume(marker);
    }
    return { file, checkAvailable };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function syncContentVideoCheckpoint(clientId: string, id: string, file: FileHandle, firstChunk: boolean) {
  const marker = await activeVolumeMarker();
  const target = await videoPath(clientId, id, false).catch(unavailableIfMissing);
  await file.sync();
  if (firstChunk) {
    // Persist the new filename and workspace directories before acknowledging
    // any bytes. A retry at offset zero must repeat the same directory syncs.
    const { configured } = storageRoots();
    let entry = target;
    const levels = configured ? 3 : 5; // Local storage can also create uploads/content-videos.
    for (let level = 0; level < levels; level++) {
      await syncDirectory(entry);
      entry = path.dirname(entry);
    }
  }
  const visible = await safeEntry(target).catch(unavailableIfMissing);
  if (!sameEntry(visible, await file.stat())) throw activeStorageUnavailable();
  await verifyActiveVolume(marker);
}

export async function openArchivedContentVideo(clientId: string, id: string) {
  return openVideoFile(await videoPath(clientId, id, false, true));
}

export async function openCheckedContentVideo(clientId: string, id: string, bytes: number,
  archiveState: "copied" | "archived" | null, complete = true) {
  async function openChecked(archived: boolean) {
    const file = await (archived ? openArchivedContentVideo : openContentVideo)(clientId, id);
    try {
      const { size } = await file.stat();
      if (size < bytes || (complete && size !== bytes)) throw new ContentVideoSizeMismatch("Video file unavailable.");
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  if (archiveState === "archived") return openChecked(true);
  try { return await openChecked(false); }
  catch (error) {
    if (archiveState !== "copied" || (!missingVideoFile(error) && !(error instanceof ContentVideoSizeMismatch))) throw error;
    return openChecked(true);
  }
}

async function statIfPresent(file: string) {
  return lstat(file).catch(error => { if (!missingVideoFile(error)) throw error; return undefined; });
}

async function videoDigest(file: FileHandle, size: number) {
  if ((await file.stat()).size !== size) throw new ArchiveVideoMismatch();
  const digest = createHash("sha256");
  let read = 0;
  for await (const bytes of file.createReadStream({ start: 0, end: size - 1, autoClose: false })) {
    read += bytes.length;
    digest.update(bytes);
  }
  if (read !== size) throw new ArchiveVideoMismatch();
  return digest.digest("hex");
}

export async function verifyArchivedContentVideo(clientId: string, id: string, size: number, expectedDigest: string) {
  const file = await openArchivedContentVideo(clientId, id);
  try {
    if (await videoDigest(file, size) !== expectedDigest) throw new ArchiveVideoMismatch();
  } finally { await file.close(); }
}

async function copyVideo(input: FileHandle, output: FileHandle, size: number) {
  if ((await input.stat()).size !== size) throw new ArchiveVideoMismatch();
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) throw new ArchiveVideoMismatch();
    digest.update(buffer.subarray(0, bytesRead));
    let written = 0;
    while (written < bytesRead) {
      const { bytesWritten } = await output.write(buffer, written, bytesRead - written, offset + written);
      if (!bytesWritten) throw new Error("The video archive copy could not be written.");
      written += bytesWritten;
    }
    offset += bytesRead;
  }
  if ((await input.stat()).size !== size) throw new ArchiveVideoMismatch();
  return digest.digest("hex");
}

async function syncDirectory(file: string) {
  if (process.platform === "win32") return;
  const directory = await open(path.dirname(file), "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

async function pendingCopies(destination: string) {
  const directory = path.dirname(destination);
  const filename = path.basename(destination);
  return (await readdir(directory)).filter(entry => entry === `${filename}.pending`
    || (entry.startsWith(`${filename}.`) && /^[0-9a-f-]{36}\.pending$/.test(entry.slice(filename.length + 1))))
    .map(entry => path.join(directory, entry));
}

function preparedArchive(clientId: string, id: string, digest: string, verified: Stats) {
  return {
    digest,
    async checkAvailable() {
      const file = await openArchivedContentVideo(clientId, id);
      try {
        const current = await file.stat();
        if (!sameEntry(current, verified) || current.nlink !== 1 || current.size !== verified.size || current.mtimeMs !== verified.mtimeMs) {
          throw new ArchiveVideoMismatch();
        }
      } finally { await file.close(); }
    },
  };
}

export async function prepareArchivedContentVideo(clientId: string, id: string, size: number, {
  expectedDigest, beforePublish,
}: { expectedDigest?: string; beforePublish?: (digest: string) => Promise<void> } = {}) {
  if (!Number.isSafeInteger(size) || size < 1) throw new ArchiveVideoMismatch();
  const destination = await videoPath(clientId, id, true, true);
  // A video-specific database lock serializes recovery and publication across app processes.
  const existing = await statIfPresent(destination);
  const previousPending = await pendingCopies(destination);
  if (existing) {
    let previousLink: string | undefined;
    if (existing.nlink === 2) {
      for (const pending of previousPending) {
        const entry = await lstat(pending);
        if (!entry.isSymbolicLink() && entry.isFile() && sameEntry(existing, entry)) { previousLink = pending; break; }
      }
    }
    let digest = expectedDigest;
    if (!digest) {
      const active = await openContentVideo(clientId, id);
      try { digest = await videoDigest(active, size); }
      finally { await active.close(); }
    }
    const archive = await openVideoFile(destination, false, false, previousLink ? 2 : 1);
    let verified: Stats;
    try {
      if (await videoDigest(archive, size) !== digest) throw new ArchiveVideoMismatch();
      verified = await archive.stat();
    } finally { await archive.close(); }
    await beforePublish?.(digest);
    for (const pending of previousPending) {
      await safeEntry(pending, pending === previousLink ? 2 : 1);
      await unlink(pending);
    }
    await syncDirectory(destination);
    return preparedArchive(clientId, id, digest, verified);
  }
  const active = await openContentVideo(clientId, id);
  try {
    for (const pending of previousPending) {
      await safeEntry(pending);
      await unlink(pending);
    }
    const pending = `${destination}.${randomUUID()}.pending`;
    const output = await open(pending, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
    let digest: string;
    let verified: Stats;
    try {
      digest = await copyVideo(active, output, size);
      if ((expectedDigest && expectedDigest !== digest) || await videoDigest(output, size) !== digest) throw new ArchiveVideoMismatch();
      await output.sync();
      verified = await output.stat();
      await beforePublish?.(digest);
      // A hard link publishes the completed file atomically without replacing any existing video.
      await link(pending, destination);
    } finally {
      try { await output.close(); }
      finally { await unlink(pending); }
    }
    await syncDirectory(destination);
    return preparedArchive(clientId, id, digest, verified);
  } finally { await active.close(); }
}

export async function discardContentVideo(clientId: string, id: string, mode: "unconfirmed" | "recorded" | "archive" | "discard" = "unconfirmed",
  beforeUnlink?: () => Promise<void>) {
  const marker = await activeVolumeMarker();
  const file = await videoPath(clientId, id, false).catch(error => {
    if (!missingVideoFile(error)) throw error;
    return null;
  });
  const localFolder = mode === "discard" && !marker && file ? path.dirname(file) : null;
  const localEntry = localFolder ? await statIfPresent(localFolder) : null;
  if (file) {
    const legacy = `${file}.removed`;
    const receipt = `${file}.removal`;
    const original = await statIfPresent(file);
    const renamed = await statIfPresent(legacy);
    if (original && renamed) throw unsafe();
    const source = original ? file : renamed ? legacy : null;
    if (source || await statIfPresent(receipt)) {
      if (source) await safeEntry(source);
      await verifyActiveVolume(marker);
      // Publish a durable receipt before unlinking the original. Open download
      // handles keep their bytes, and a retry can finish after a lost commit.
      const proof = await openVideoFile(receipt, true, true);
      try {
        if ((await proof.stat()).size !== 0) throw unsafe();
        await proof.sync();
      } finally { await proof.close(); }
      await syncDirectory(receipt);
      await verifyActiveVolume(marker);
      if (source) {
        await beforeUnlink?.();
        await unlink(source);
        await syncDirectory(receipt);
      }
      await verifyActiveVolume(marker);
      return receipt;
    }
  }
  // An explicit discard can clear genuinely missing bytes on the mounted
  // volume, or in an existing workspace directory for unconfigured local storage.
  // Automatic cleanup still needs the original or a removal receipt.
  if (mode === "recorded" || (!marker && mode === "archive")) {
    throw activeStorageUnavailable();
  }
  if (mode === "discard" && !marker) {
    const current = localFolder ? await statIfPresent(localFolder) : null;
    if (!localEntry?.isDirectory() || !current?.isDirectory() || !sameEntry(current, localEntry)) throw activeStorageUnavailable();
  }
  await verifyActiveVolume(marker);
  return null;
}

export async function removeContentVideoReceipt(receipt: string | null) {
  if (!receipt) return;
  try {
    if ((await safeEntry(receipt)).size === 0) await unlink(receipt);
  } catch (error) {
    if (!missingVideoFile(error)) console.error("Video removal receipt cleanup failed");
  }
}

export async function discardUnpublishedArchiveCopies(clientId: string, id: string) {
  if (!archiveVideoStorageConfigured()) return;
  try {
    const destination = await videoPath(clientId, id, false, true);
    // Preserve a published copy and any hard-linked staging name it may still have.
    if (await statIfPresent(destination)) return;
    const pending = await pendingCopies(destination);
    for (const file of pending) {
      try {
        await safeEntry(file);
        await unlink(file);
      } catch (error) {
        if (!missingVideoFile(error)) throw error;
      }
    }
    if (pending.length) await syncDirectory(destination);
  } catch (error) {
    if (!(error instanceof ArchiveStorageUnavailable) && !missingVideoFile(error)) throw error;
  }
}
