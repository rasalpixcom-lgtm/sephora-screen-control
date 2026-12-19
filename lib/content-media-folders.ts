import { randomUUID } from "node:crypto";
import { cmsId } from "./cms-support";
import type { ContentMediaFolder } from "./content-requests";
import type { ServerDatabase } from "./database";
import { RequestError, validDatabaseText } from "./request";

export function readContentFolderId(value: unknown): string | undefined {
  if (value === undefined) return;
  if (!cmsId(value)) throw new RequestError("Choose a valid video folder.");
  return value;
}

export async function requireContentFolder(db: ServerDatabase, folderId: string) {
  const folder = await db.prepare("SELECT id,name FROM content_media_folders WHERE id=?").bind(folderId).first<ContentMediaFolder>();
  if (!folder) throw new RequestError("Video folder not found.", 404);
  return folder;
}

function contentFolderName(value: unknown) {
  const name = typeof value === "string" ? value.trim().normalize("NFC") : "";
  if (!name || name.length > 80 || !name.isWellFormed() || /\p{Cc}/u.test(name) || /^(all folders|unfiled)$/i.test(name)) {
    throw new RequestError("Enter a folder name of up to 80 characters. All folders and Unfiled are reserved.");
  }
  return name;
}

export async function createContentFolder(db: ServerDatabase, value: unknown) {
  const name = contentFolderName(value);
  const folder = await db.prepare(`INSERT INTO content_media_folders(id,name)
    VALUES (?,?) ON CONFLICT (client_id,lower(name)) DO NOTHING RETURNING id,name`)
    .bind(randomUUID(),name).first<ContentMediaFolder>();
  return folder ?? await db.prepare("SELECT id,name FROM content_media_folders WHERE lower(name)=lower(?)")
    .bind(name).first<ContentMediaFolder>();
}

export async function renameContentFolder(db: ServerDatabase, id: unknown, value: unknown, expectedName: unknown) {
  const folderId = readContentFolderId(id);
  if (!folderId || typeof expectedName !== "string" || !validDatabaseText(expectedName)) throw new RequestError("Choose a valid folder to rename.");
  const name = contentFolderName(value);
  try {
    const folder = await db.prepare("UPDATE content_media_folders SET name=? WHERE id=? AND name=? RETURNING id,name")
      .bind(name, folderId, expectedName).first<ContentMediaFolder>();
    if (folder) return { folder, renamed: true };
    const current = await db.prepare("SELECT id,name FROM content_media_folders WHERE id=?").bind(folderId).first<ContentMediaFolder>();
    if (!current) throw new RequestError("This folder is no longer available.", 409);
    return { folder: current, renamed: current.name === name };
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw new RequestError("A folder with this name already exists.", 409);
    throw error;
  }
}
