import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { database, getPool, ServerDatabase } from "./database";
import { inventoryLockSql } from "./client-workspace";
import { RequestError } from "./request";
import type { ContentAsset, ContentMediaFolder, ContentVideoReference } from "./content-requests";
import { readContentFolderId, requireContentFolder } from "./content-media-folders";
import { InvalidMp4Error, readMp4Dimensions } from "./content-media-mp4";
import {
  ArchiveStorageUnavailable, ArchiveVideoMismatch, ContentVideoSizeMismatch, archiveVideoStorageConfigured,
  discardContentVideo, discardUnpublishedArchiveCopies, missingVideoFile, openCheckedContentVideo, openContentVideo,
  openContentVideoForVerification, prepareArchivedContentVideo, removeContentVideoReceipt, requireActiveVideoStorage, syncContentVideoCheckpoint,
  verifyArchivedContentVideo,
} from "./content-media-storage";
import { contentUploadKeyPattern } from "./content-upload-key";

export const contentVideoChunkBytes = 4 * 1024 * 1024;
export const contentMediaHeaders = { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" };

type AssetRow = Omit<ContentAsset, "createdAt"> & { createdAt: Date; resumable: boolean };
type ContentMediaWriter = (db: ServerDatabase) => Promise<void>;
type Upload = { name: string; size: number; uploadKey: string; folderId?: string };
const assetFields = `id, name, size::float8 AS size, received_bytes::float8 AS "receivedBytes",
  status, width, height, error, created_at AS "createdAt", archive_state AS "archiveState",
  upload_key ~ '${contentUploadKeyPattern.source}' AS resumable`;
const toAsset = <Row extends AssetRow>(row: Row) => ({ ...row, createdAt: row.createdAt.toISOString() });
const videoNotFound = () => new RequestError("Video not found.", 404);
const restartUpload = () => new RequestError("This upload uses an older format. Discard the incomplete upload and choose the original MP4 to restart.", 409);
const missingUploadData = () => new RequestError("Upload data is unavailable. Discard this upload and choose the original MP4 to restart.", 409);

function byteLimit(setting: "CONTENT_VIDEO_MAX_BYTES" | "CONTENT_VIDEO_CLIENT_MAX_BYTES", defaultGiB: number) {
  const configured = process.env[setting]?.trim();
  if (!configured) return defaultGiB * 1024 * 1024 * 1024;
  const bytes = Number(configured);
  if (!/^\d+$/.test(configured) || !Number.isSafeInteger(bytes) || bytes < 1) throw new Error("Invalid content video limit.");
  return bytes;
}

const maxVideoBytes = () => byteLimit("CONTENT_VIDEO_MAX_BYTES", 1);
const maxClientVideoBytes = () => byteLimit("CONTENT_VIDEO_CLIENT_MAX_BYTES", 10);

async function reservedVideoBytes(db: ServerDatabase) {
  const usage = await db.prepare(`SELECT COALESCE(SUM(size),0)::text AS reserved FROM content_media
    WHERE NOT storage_released AND archive_state IS DISTINCT FROM 'archived'`).first<{ reserved: string }>();
  if (!usage) throw new Error("Could not check video storage limits.");
  return BigInt(usage.reserved);
}

export async function contentStorageUsage(db: ServerDatabase) {
  return { usedBytes: Number(await reservedVideoBytes(db)), limitBytes: maxClientVideoBytes() };
}

export function readContentUpload(body: Record<string, unknown>): Upload {
  const { size, uploadKey } = body;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length > 180 || name.length <= 4 || !name.isWellFormed() || /[<>:"/\\|?*\p{Cc}]/u.test(name) || !/\.mp4$/i.test(name)) {
    throw new RequestError("Choose an MP4 video file with a valid name.");
  }
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) throw new RequestError("Enter a valid video size.");
  if (typeof uploadKey !== "string" || !contentUploadKeyPattern.test(uploadKey)) throw restartUpload();
  const nameDigest = createHash("sha256").update(name).digest("hex").slice(0, 32);
  if (!uploadKey.endsWith(`-${nameDigest}`)) throw new RequestError("Choose the video again to verify its file name.");
  const folderId = body.folderId === "unfiled" ? body.folderId : readContentFolderId(body.folderId);
  return { name, size, uploadKey, folderId };
}

export async function readContentVideoChunk(request: Request) {
  const offsetValue = request.headers.get("Upload-Offset");
  const offset = Number(offsetValue);
  if (offsetValue === null || !/^\d+$/.test(offsetValue) || !Number.isSafeInteger(offset)) {
    throw new RequestError("Send the current upload offset.");
  }
  const declared = request.headers.get("Content-Length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > contentVideoChunkBytes) {
    throw new RequestError("Video chunks must be 4 MiB or smaller.", 413);
  }
  const stream = request.body?.getReader();
  if (!stream) throw new RequestError("Send a video chunk.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await stream.read();
      if (done) break;
      total += value.byteLength;
      if (total > contentVideoChunkBytes) {
        await stream.cancel();
        throw new RequestError("Video chunks must be 4 MiB or smaller.", 413);
      }
      chunks.push(value);
    }
  } finally { stream.releaseLock(); }
  if (!total) throw new RequestError("Send a video chunk.");
  return { offset, bytes: Buffer.concat(chunks, total) };
}

const requestUsesVideo = (videoId: string) => `(payload->'targets' @> jsonb_build_array(jsonb_build_object('assetId', ${videoId}))
  OR (status='changes_requested' AND correction_draft->'targets' @> jsonb_build_array(jsonb_build_object('assetId', ${videoId}))))`;
const videoInUse = (videoId: string) => `(EXISTS (
    SELECT 1 FROM content_requests WHERE ${requestUsesVideo(videoId)}
  ) OR EXISTS (SELECT 1 FROM cms_updates WHERE payload->>'contentAssetId'=${videoId} AND payload->>'withdrawn' IS DISTINCT FROM 'true'))`;

const currentOrUnknownPeriod = `(COALESCE(payload->>'playbackEnd','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  OR payload->>'playbackEnd' >= to_char(now() AT TIME ZONE 'Asia/Dubai', 'YYYY-MM-DD'))`;
const canArchiveVideo = `(media.status='ready' AND (media.archive_state IS NOT DISTINCT FROM 'copied' OR (
  media.archive_state IS NULL AND ${videoInUse("media.id")}
))
  AND NOT EXISTS (SELECT 1 FROM content_requests
    WHERE ${requestUsesVideo("media.id")}
      AND (status IN ('draft','changes_requested') OR ${currentOrUnknownPeriod}))
  AND NOT EXISTS (SELECT 1 FROM cms_updates
    WHERE payload->>'contentAssetId'=media.id AND payload->>'withdrawn' IS DISTINCT FROM 'true'
      AND jsonb_typeof(payload->'cancellation') IS DISTINCT FROM 'object' AND public.pixcom_cms_current_playback(payload))
)`;

export async function listContentMedia(userId: string, manage: boolean, folder: string | undefined) {
  const db = database();
  const archiveConfigured = manage && archiveVideoStorageConfigured();
  const { results: folders } = await db.prepare("SELECT id,name FROM content_media_folders ORDER BY lower(name),id").all<ContentMediaFolder>();
  const folderId = folder === "metadata" || folder === "unfiled" ? undefined : readContentFolderId(folder);
  if (folderId && !folders.some(item => item.id === folderId)) throw new RequestError("Video folder not found.", 404);
  const settings = { folders, maxBytes: maxVideoBytes(), chunkBytes: contentVideoChunkBytes, archiveConfigured };
  if (folder === "metadata") return { ...settings, assets: [] };

  const membership = "SELECT 1 FROM content_media_folder_entries entry WHERE (entry.client_id,entry.media_id)=(media.client_id,media.id)";
  const scope = folderId ? `AND EXISTS (${membership} AND entry.folder_id=?)` : folder === "unfiled" ? `AND NOT EXISTS (${membership})` : "";
  const fields = manage ? `, ${videoInUse("media.id")} AS "inUse", ${archiveConfigured ? canArchiveVideo : "false"} AS "canArchive"` : "";
  const result = await db.prepare(`SELECT ${assetFields}${fields} FROM content_media media
    WHERE ${manage ? "true" : "(status='ready' OR uploaded_by=?)"} ${scope} ORDER BY created_at DESC, id DESC`)
    .bind(...(manage ? [] : [userId]), ...(folderId ? [folderId] : [])).all<AssetRow & { inUse?: boolean; canArchive?: boolean }>();
  return { ...settings, assets: result.results.map(toAsset), storage: await contentStorageUsage(db) };
}

export async function contentVideoReferences(id: string) {
  const db = database();
  if (!await db.prepare("SELECT id FROM content_media WHERE id=?").bind(id).first()) throw new RequestError("Video not found.", 404);
  return (await db.prepare(`SELECT id, COALESCE(payload->>'campaignName','') AS name, 'request' AS kind FROM content_requests
    WHERE status<>'draft' AND ${requestUsesVideo("?::text")}
    UNION ALL
    SELECT id, COALESCE(payload->>'contentName','') AS name, 'update' AS kind FROM cms_updates
    WHERE payload->>'contentAssetId'=? AND payload->>'withdrawn' IS DISTINCT FROM 'true'
    ORDER BY kind, name, id`).bind(id, id, id).all<ContentVideoReference>()).results;
}

export async function requireAvailableContentVideo(clientId: string, asset: Pick<ContentAsset, "id" | "name" | "size" | "archiveState">) {
  try {
    if (asset.archiveState) {
      const file = await openCheckedContentVideo(clientId, asset.id, asset.size, asset.archiveState);
      await file.close();
      return;
    }
    const { file, checkAvailable } = await openContentVideoForVerification(clientId, asset.id, asset.size);
    await file.close();
    await checkAvailable();
  } catch (error) {
    if (error instanceof ArchiveStorageUnavailable) throw new RequestError(error.message, 503);
    if (missingVideoFile(error) || error instanceof ContentVideoSizeMismatch) {
      throw new RequestError(`The saved copy of "${asset.name}" is unavailable. Restore the original and retry.`, 503);
    }
    throw error;
  }
}

export async function startContentUpload(clientId: string, userId: string, upload: Upload, lock: ContentMediaWriter) {
  return database().transaction(async db => {
    const unfiled = upload.folderId === "unfiled";
    const folderId = unfiled ? undefined : upload.folderId;
    if (folderId) await db.prepare(inventoryLockSql()).run();
    // Reserve the declared bytes once under a workspace lock before accepting a new upload.
    await db.prepare("SELECT pg_advisory_xact_lock(724045,hashtext(pixcom_workspace()))").run();
    const find = () => db.prepare(`SELECT ${assetFields} FROM content_media WHERE uploaded_by=? AND upload_key=? FOR UPDATE`)
      .bind(userId, upload.uploadKey).first<AssetRow>();
    let row = await find();
    await lock(db);
    if (folderId) await requireContentFolder(db, folderId);
    if (!row) {
      if (upload.size > maxVideoBytes()) throw new RequestError("This video exceeds the server upload limit.", 413);
      if (await reservedVideoBytes(db) + BigInt(upload.size) > BigInt(maxClientVideoBytes())) {
        throw new RequestError("This client's video storage limit has been reached.", 413);
      }
      await requireActiveVideoStorage();
      row = await db.prepare(`INSERT INTO content_media (id,uploaded_by,upload_key,name,size)
        VALUES (?,?,?,?,?) ON CONFLICT (client_id,uploaded_by,upload_key) DO NOTHING RETURNING ${assetFields}`)
        .bind(randomUUID(), userId, upload.uploadKey, upload.name, upload.size).first<AssetRow>() ?? await find();
    }
    if (!row) throw new Error("Upload initialization returned no asset.");
    if (row.name !== upload.name || row.size !== upload.size) throw new RequestError("This upload key is assigned to a different video.", 409);
    if (folderId) {
      if (row.archiveState) throw new RequestError("Archived videos are available for past requests. Choose an active file for this folder.", 409);
      await db.prepare(`INSERT INTO content_media_folder_entries(folder_id,media_id)
        VALUES (?,?) ON CONFLICT DO NOTHING`).bind(folderId, row.id).run();
    }
    const existingFolder = unfiled ? await db.prepare(`SELECT folder.id,folder.name FROM content_media_folder_entries entry
      JOIN content_media_folders folder ON (folder.client_id,folder.id)=(entry.client_id,entry.folder_id)
      WHERE entry.media_id=? ORDER BY lower(folder.name),folder.id LIMIT 1`).bind(row.id).first<ContentMediaFolder>() : null;
    // A failed availability check rolls back the new folder membership.
    if (row.status === "ready") await requireAvailableContentVideo(clientId, row);
    return { asset: toAsset(row), ...(existingFolder && { existingFolder }) };
  });
}

async function lockContentUpload(db: ServerDatabase, userId: string, id: string, lock: ContentMediaWriter) {
  const upload = await db.prepare(`SELECT ${assetFields}, upload_key AS "uploadKey" FROM content_media WHERE id=? AND uploaded_by=? FOR UPDATE`)
    .bind(id, userId).first<AssetRow & { uploadKey: string }>();
  if (!upload) throw videoNotFound();
  await lock(db);
  const { uploadKey, ...asset } = upload;
  const expectedDigest = contentUploadKeyPattern.exec(uploadKey)?.[1];
  if (!expectedDigest) throw restartUpload();
  return { asset, expectedDigest };
}

type UploadVerification = { dimensions: { width: number; height: number } | null; error: string | null; checkAvailable: () => Promise<void> };
const uploadVerifications = new Map<string, Promise<UploadVerification>>();

function verifyContentUpload(clientId: string, id: string, size: number, expectedDigest: string) {
  const key = `${clientId}:${id}`;
  const running = uploadVerifications.get(key);
  if (running) return running;
  const verification = (async () => {
    const { file, checkAvailable } = await openContentVideoForVerification(clientId, id).catch(error => {
      if (missingVideoFile(error)) throw missingUploadData();
      throw error;
    });
    try {
      const digest = createHash("sha256");
      for await (const chunk of file.createReadStream({ start: 0, end: size - 1, autoClose: false })) digest.update(chunk);
      if ((await file.stat()).size !== size || digest.digest("hex") !== expectedDigest) {
        return { dimensions: null, error: "The uploaded bytes do not match the selected video. Discard this upload and choose the original MP4 to restart.", checkAvailable };
      }
      return { dimensions: await readMp4Dimensions(file, size), error: null, checkAvailable };
    } catch (error) {
      if (error instanceof InvalidMp4Error) return { dimensions: null, error: "This file is not a valid MP4 video with readable dimensions.", checkAvailable };
      await checkAvailable();
      throw error;
    } finally { await file.close(); }
  })().finally(() => uploadVerifications.delete(key));
  uploadVerifications.set(key, verification);
  return verification;
}

export async function appendContentChunk(clientId: string, userId: string, id: string, offset: number, bytes: Buffer, lock: ContentMediaWriter) {
  const checkpoint = await database().transaction(async db => {
    const { asset, expectedDigest } = await lockContentUpload(db, userId, id, lock);
    if (asset.status !== "uploading") return { asset, conflict: false };
    if (asset.receivedBytes === asset.size) return { asset, conflict: false, expectedDigest };
    if (offset !== asset.receivedBytes) return { asset, conflict: true };
    if (!bytes.length || bytes.length > contentVideoChunkBytes || bytes.length > asset.size - offset) {
      throw new RequestError("This chunk exceeds the remaining video size.", 413);
    }
    const received = offset + bytes.length;
    const file = await openContentVideo(clientId, id, true, offset === 0).catch(error => {
      if (missingVideoFile(error)) throw missingUploadData();
      throw error;
    });
    try {
      const diskSize = (await file.stat()).size;
      if (diskSize < offset) throw missingUploadData();
      // A crash between the file write and DB commit can leave uncommitted bytes.
      if (diskSize > offset) await file.truncate(offset);
      let written = 0;
      while (written < bytes.length) {
        const { bytesWritten } = await file.write(bytes, written, bytes.length - written, offset + written);
        if (!bytesWritten) throw new Error("The video chunk could not be written.");
        written += bytesWritten;
      }
      await syncContentVideoCheckpoint(clientId, id, file, offset === 0);
    } finally { await file.close(); }
    const row = await db.prepare(`UPDATE content_media SET received_bytes=? WHERE id=? RETURNING ${assetFields}`)
      .bind(received, id).first<AssetRow>();
    if (!row) throw new Error("Upload update returned no asset.");
    return { asset: row, conflict: false, expectedDigest: received === row.size ? expectedDigest : undefined };
  });
  let { asset } = checkpoint;
  if (checkpoint.expectedDigest) {
    // The full upload is durable and further PATCH requests cannot write to it.
    // Verify outside the application database pool, then recheck access and state before publishing.
    const digest = checkpoint.expectedDigest;
    const { dimensions, error, checkAvailable } = await verifyContentUpload(clientId, id, asset.size, digest);
    asset = await database().transaction(async db => {
      if (dimensions) await db.prepare(inventoryLockSql()).run();
      const current = await lockContentUpload(db, userId, id, lock);
      if (current.asset.status !== "uploading") return current.asset;
      if (current.asset.receivedBytes !== asset.size || current.asset.size !== asset.size || current.expectedDigest !== digest) {
        throw new RequestError("This upload changed while being verified. Choose the same file to resume.", 409);
      }
      const row = await db.prepare(`UPDATE content_media SET status=?,width=?,height=?,error=? WHERE id=?
        RETURNING ${assetFields}`).bind(error ? "rejected" : "ready", dimensions?.width ?? null, dimensions?.height ?? null, error, id).first<AssetRow>();
      if (!row) throw new Error("Upload update returned no asset.");
      // Keep the checkpoint retryable if the verified file is no longer available at commit.
      await checkAvailable();
      return row;
    });
  }
  // Rejected state is durable before the file is discarded. A retry can also finish cleanup.
  if (asset.status === "rejected") {
    try { await finishRejectedVideoRemoval(clientId, id, false); }
    catch { console.error("Rejected video cleanup failed"); }
  }
  return { asset: toAsset(asset), conflict: checkpoint.conflict };
}

async function finishRejectedVideoRemoval(clientId: string, id: string, deleteRecord: boolean, cleanArchive = false) {
  const receipt = await database().transaction(async db => {
    const row = await db.prepare(`SELECT received_bytes::float8 AS "receivedBytes", storage_released AS "storageReleased"
      FROM content_media WHERE id=? AND status='rejected' FOR UPDATE`)
      .bind(id).first<{ receivedBytes: number; storageReleased: boolean }>();
    if (!row) return null;
    if (cleanArchive) await discardUnpublishedArchiveCopies(clientId, id);
    let receipt = null;
    if (!row.storageReleased) {
      const mode = row.receivedBytes === 0 ? "unconfirmed" : deleteRecord ? "discard" : "recorded";
      receipt = await discardContentVideo(clientId, id, mode);
    }
    if (deleteRecord) await db.prepare("DELETE FROM content_media WHERE id=?").bind(id).run();
    else if (!row.storageReleased) await db.prepare("UPDATE content_media SET storage_released=true WHERE id=?").bind(id).run();
    return receipt;
  });
  await removeContentVideoReceipt(receipt);
}

export async function discardContentUpload(clientId: string, userId: string, id: string, manage: boolean, lock: ContentMediaWriter) {
  const marked = await database().transaction(async db => {
    const archiveLock = await db.prepare("SELECT pg_try_advisory_xact_lock(724049,hashtext(?)) AS locked")
      .bind(id).first<{ locked: boolean }>();
    if (!archiveLock?.locked) throw archiveBusy();
    // Request submissions and CMS draft creation use the same workspace lock.
    if (manage) await db.prepare(inventoryLockSql()).run();
    const row = await db.prepare(`SELECT status, archive_state AS "archiveState"
      FROM content_media WHERE id=? AND (? OR uploaded_by=?) FOR UPDATE`)
      .bind(id, manage, userId).first<Pick<ContentAsset, "status" | "archiveState">>();
    await lock(db);
    if (!row) return false;
    if (row.archiveState) throw new RequestError("Archived originals are retained for historical requests.", 409);
    if (!manage && row.status === "ready") throw new RequestError("A completed video cannot be discarded.", 409);
    if (manage) {
      const usage = await db.prepare(`SELECT ${videoInUse("?::text")} AS "inUse"`).bind(id, id, id).first<{ inUse: boolean }>();
      if (usage?.inUse) throw new RequestError("This video is attached to a content request or CMS update.", 409);
    }
    // Make the upload terminal before unlinking. A failed cleanup can be retried.
    await db.prepare("UPDATE content_media SET status='rejected',width=NULL,height=NULL,error=? WHERE id=?")
      .bind(manage ? "Removal pending. Retry if the file is still listed." : "Upload discarded.", id).run();
    return true;
  });
  if (marked) await finishRejectedVideoRemoval(clientId, id, true, manage);
}

const archiveBusy = () => new RequestError("This video is already being archived. Check its status in Media Library.", 409);
type ArchiveRow = AssetRow & { canArchive: boolean; archiveSha256: string | null; uploadKey: string };

export async function archiveContentUpload(clientId: string, id: string, actor: string, lock: ContentMediaWriter) {
  const client = await getPool(clientId, "archive").connect();
  const guard = new ServerDatabase(client);
  let locked = false;
  let connectionFailed = false;
  const noteConnectionError = () => { connectionFailed = true; };
  client.on("error", noteConnectionError);
  async function verifyGuard() {
    if (connectionFailed) throw archiveBusy();
    try { await guard.prepare("SELECT 1").first(); }
    catch { connectionFailed = true; throw archiveBusy(); }
  }
  async function eligibleAsset(db: ServerDatabase) {
    await db.prepare(inventoryLockSql()).run();
    const asset = await db.prepare(`SELECT ${assetFields}, ${canArchiveVideo} AS "canArchive",
      archive_sha256 AS "archiveSha256", upload_key AS "uploadKey"
      FROM content_media media WHERE id=? FOR UPDATE`).bind(id).first<ArchiveRow>();
    await lock(db);
    if (!asset) throw videoNotFound();
    if (asset.archiveState !== "archived" && !asset.canArchive) {
      throw new RequestError("Only videos used exclusively by past requests or updates can be archived.", 409);
    }
    return asset;
  }

  try {
    locked = Boolean((await guard.prepare("SELECT pg_try_advisory_lock(724049,hashtext(?)) AS locked").bind(id).first<{ locked: boolean }>())?.locked);
    if (!locked) throw archiveBusy();
    const { archiveSha256, uploadKey, ...original } = await database().transaction(eligibleAsset);
    const acceptedDigest = contentUploadKeyPattern.exec(uploadKey)?.[1];
    if (original.archiveState === "archived") {
      const expectedDigest = archiveSha256 ?? acceptedDigest;
      if (!expectedDigest) throw new RequestError("This older archive has no recorded checksum. Compare it with a verified backup.", 409);
      await verifyArchivedContentVideo(clientId, id, original.size, expectedDigest);
      return { ...toAsset(original), canArchive: false, inUse: true };
    }
    const { digest, checkAvailable } = await prepareArchivedContentVideo(clientId, id, original.size, {
      expectedDigest: acceptedDigest ?? archiveSha256 ?? undefined,
      beforePublish: async verified => {
        await verifyGuard();
        // Freeze reuse and record the digest before the archive file becomes visible.
        // If publication is interrupted, the active original still supports a verified retry.
        await database().transaction(async db => {
          const current = await eligibleAsset(db);
          if (current.archiveState === "archived" || current.size !== original.size
              || (current.archiveSha256 && current.archiveSha256 !== verified)) throw archiveBusy();
          if (!current.archiveSha256) await db.prepare("UPDATE content_media SET archive_state='copied',archive_sha256=?,upload_key=? WHERE id=?")
            .bind(verified, `archive-${id}`, id).run();
        });
        await verifyGuard();
      },
    });
    await verifyGuard();
    const { finished, receipt } = await database().transaction(async db => {
      // Recheck current screen playback before releasing the active original,
      // including retries of an interrupted archive and concurrent CMS changes.
      const asset = await eligibleAsset(db);
      if (asset.archiveState !== "copied" || asset.archiveSha256 !== digest) throw archiveBusy();
      const receipt = await discardContentVideo(clientId, id, "archive", checkAvailable);
      await checkAvailable();
      const updated = await db.prepare(`UPDATE content_media SET archive_state='archived' WHERE id=? RETURNING ${assetFields}`).bind(id).first<AssetRow>();
      if (!updated) throw new Error("Video archive update returned no asset.");
      await db.prepare(`INSERT INTO activity_log(id,action,entity_type,entity_id,entity_name,actor,created_at)
        VALUES (?,'archived content video','content_media',?,?,?,?)`).bind(randomUUID(), id, asset.name, actor, new Date().toISOString()).run();
      return { finished: updated, receipt };
    });
    await removeContentVideoReceipt(receipt);
    return { ...toAsset(finished), canArchive: false, inUse: true };
  } catch (error) {
    if (error instanceof ArchiveStorageUnavailable) throw new RequestError(error.message, 503);
    if (error instanceof ArchiveVideoMismatch) throw new RequestError(`${error.message} Restore a verified copy before retrying.`, 409);
    if (missingVideoFile(error)) throw new RequestError("A file needed for archive verification is missing. Restore its verified copy before retrying.", 409);
    throw error;
  } finally {
    try {
      if (locked && !connectionFailed) await guard.prepare("SELECT pg_advisory_unlock(724049,hashtext(?))").bind(id).run();
    } catch { connectionFailed = true; }
    finally {
      client.removeListener("error", noteConnectionError);
      client.release(connectionFailed);
    }
  }
}

function singleRange(raw: string, size: number) {
  const match = /^bytes=(\d{0,20})-(\d{0,20})$/i.exec(raw);
  if (!match) return null;
  const [, first, last] = match;
  if (!first) {
    const length = Number(last);
    return length > 0 ? { start: Math.max(0, size - length), end: size - 1 } : null;
  }
  const start = Number(first), end = last ? Math.min(size - 1, Number(last)) : size - 1;
  return start < size && end >= start ? { start, end } : null;
}

export async function serveContentVideo(request: Request, clientId: string, id: string, head = false) {
  const row = await database().prepare(`SELECT ${assetFields} FROM content_media WHERE id=? AND status='ready'`)
    .bind(id).first<AssetRow>();
  if (!row) throw videoNotFound();
  const file = await openCheckedContentVideo(clientId, id, row.size, row.archiveState ?? null).catch(async error => {
    if (row.archiveState || (!missingVideoFile(error) && !(error instanceof ContentVideoSizeMismatch))) throw error;
    // A read may begin just before the archive takes over.
    const current = await database().prepare('SELECT archive_state AS "archiveState" FROM content_media WHERE id=? AND archive_state IS NOT NULL')
      .bind(id).first<{ archiveState: "copied" | "archived" }>();
    if (current) return openCheckedContentVideo(clientId, id, row.size, current.archiveState);
    throw error;
  }).catch(error => {
    if (error instanceof ArchiveStorageUnavailable) throw new RequestError(error.message, 503);
    if (missingVideoFile(error) || error instanceof ContentVideoSizeMismatch) throw new RequestError("Video file unavailable.", 404);
    throw error;
  });
  let streaming = false;
  try {
    const headers = new Headers({ ...contentMediaHeaders, "Accept-Ranges": "bytes", "Content-Type": "video/mp4" });
    const download = new URL(request.url).searchParams.get("download") === "1";
    const encodedName = encodeURIComponent(row.name).replace(/[!'()*]/g, value => "%" + value.charCodeAt(0).toString(16).toUpperCase());
    headers.set("Content-Disposition", `${download ? "attachment" : "inline"}; filename="video.mp4"; filename*=UTF-8''${encodedName}`);
    const rawRange = request.headers.get("Range");
    const range = rawRange ? singleRange(rawRange, row.size) : null;
    if (rawRange && !range) {
      headers.set("Content-Range", `bytes */${row.size}`);
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = range ?? { start: 0, end: row.size - 1 };
    if (range) headers.set("Content-Range", `bytes ${start}-${end}/${row.size}`);
    headers.set("Content-Length", String(end - start + 1));
    const stream = head ? null : Readable.toWeb(file.createReadStream({ start, end, autoClose: true })) as ReadableStream<Uint8Array>;
    const response = new Response(stream, { status: range ? 206 : 200, headers });
    streaming = Boolean(stream);
    return response;
  } finally { if (!streaming) await file.close(); }
}
