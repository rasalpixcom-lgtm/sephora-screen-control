"use client";

import { useEffect, useRef, useState } from "react";
import { Archive, Download, Film, FolderPlus, Trash2, Upload, X } from "lucide-react";
import { clientFetch } from "@/lib/client-fetch";
import { formatContentStorage, type ContentAsset, type ContentMediaFolder, type ContentStorageUsage, type ContentVideoReference } from "@/lib/content-requests";
import { contentUploadKey } from "@/lib/content-upload-key";

type LibraryAsset = ContentAsset & { inUse?: boolean; resumable?: boolean; canArchive?: boolean };
type MediaNotice = { message: string; destination?: { folder: ContentMediaFolder; filename: string } };
export type ContentMediaData = { assets: LibraryAsset[]; folders: ContentMediaFolder[]; maxBytes: number; chunkBytes: number; archiveConfigured?: boolean; storage?: ContentStorageUsage };
export const videoSize = (width: number | null, height: number | null) => width && height ? `${width} × ${height}` : "Size unknown";
export const fileSize = (bytes: number) => bytes >= 1024 * 1024 * 1024 ? `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export default function ContentRequestsMedia({ data, onAsset, onDiscard, compact = false, disabled = false, loading = false, manage = false, onBusyChange, folder = "", onFolderChange, onFolderCreated, onOpenRequest }: {
  data: ContentMediaData; onAsset: (asset: LibraryAsset) => void;
  onDiscard?: (assetId: string) => void;
  compact?: boolean; disabled?: boolean; loading?: boolean; manage?: boolean; onBusyChange?: (value: boolean) => void;
  folder?: string; onFolderChange?: (folderId: string) => void; onFolderCreated?: (folder: ContentMediaFolder) => void;
  onOpenRequest?: (id: string) => Promise<void>;
}) {
  const [active, setActive] = useState<{ name: string; received: number | null; size: number } | null>(null);
  const [error, setError] = useState("");
  const [notices, setNotices] = useState<MediaNotice[]>([]);
  const [search, setSearch] = useState("");
  const [folderName, setFolderName] = useState("");
  const [addingFolder, setAddingFolder] = useState(false);
  const [renamingFolder, setRenamingFolder] = useState<ContentMediaFolder | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [operation, setOperation] = useState<{ id: string; kind: "archive" | "discard" } | null>(null);
  const controller = useRef<AbortController | null>(null);
  const usageRequest = useRef<AbortController | null>(null);
  const [usage, setUsage] = useState<{ id: string; references?: ContentVideoReference[]; error?: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => () => usageRequest.current?.abort(), []);

  const blocked = disabled || Boolean(active || operation) || creatingFolder;
  const selectedFolder = data.folders.find(item => item.id === folder);

  async function addFolder() {
    if (!onFolderCreated || blocked || !folderName.trim()) return;
    setCreatingFolder(true); onBusyChange?.(true); setError(""); setNotices([]);
    try {
      const response = await clientFetch("/api/content-media/folders", { method: renamingFolder ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: folderName,
          ...(renamingFolder && { id: renamingFolder.id, expectedName: renamingFolder.name }) }) });
      const result = await response.json();
      if (!response.ok) {
        if (response.status === 409 && renamingFolder && result.folder?.id === renamingFolder.id) {
          setRenamingFolder(result.folder);
          onFolderCreated(result.folder);
        }
        throw new Error(result.error || "Could not save this folder.");
      }
      onFolderCreated(result.folder);
      setFolderName(""); setAddingFolder(false); setRenamingFolder(null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save this folder."); }
    finally { setCreatingFolder(false); onBusyChange?.(false); }
  }

  async function showUsage(id: string) {
    usageRequest.current?.abort();
    if (usage?.id === id) { setUsage(null); return; }
    const request = new AbortController();
    usageRequest.current = request;
    setUsage({ id });
    try {
      const response = await clientFetch(`/api/content-media/${encodeURIComponent(id)}?usage=1`, { signal: request.signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load video usage.");
      if (!request.signal.aborted) setUsage({ id, references: data.references });
    } catch (cause) {
      if (!request.signal.aborted) setUsage({ id, error: cause instanceof Error ? cause.message : "Could not load video usage." });
    }
  }

  async function upload(files: File[]) {
    if (blocked || loading || !data.maxBytes || controller.current || !files.length) return;
    const nextController = new AbortController();
    controller.current = nextController;
    onBusyChange?.(true); setError(""); setNotices([]);
    try {
      for (const file of files) {
        if (!/\.mp4$/i.test(file.name)) throw new Error("Choose an MP4 video.");
        if (!file.size || file.size > data.maxBytes) throw new Error(`Choose a video up to ${fileSize(data.maxBytes)}.`);
        setActive({ name: file.name, received: null, size: file.size });
        const key = await contentUploadKey(file, nextController.signal);
        const created = await clientFetch("/api/content-media", { method: "POST", signal: nextController.signal,
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: file.name, size: file.size, uploadKey: key, folderId: folder || undefined }) });
        const createdData = await created.json();
        if (!created.ok) throw new Error(createdData.error || "Could not start this upload.");
        let asset = createdData.asset as LibraryAsset;
        const existingFolder = createdData.existingFolder as ContentMediaFolder | undefined;
        const onVisibleAsset = existingFolder ? undefined : onAsset;
        onVisibleAsset?.(asset);
        let retries = 0;
        while (asset.status === "uploading") {
          if (!Number.isSafeInteger(asset.receivedBytes) || asset.receivedBytes < 0 || asset.receivedBytes > file.size) throw new Error("The upload position is invalid. Refresh and try again.");
          // Send the final byte again if the server saved the file before verification was interrupted.
          const offset = Math.min(asset.receivedBytes, file.size - 1);
          setActive({ name: file.name, received: asset.receivedBytes, size: file.size });
          const response = await clientFetch(`/api/content-media/${encodeURIComponent(asset.id)}`, { method: "PATCH", signal: nextController.signal,
            headers: { "Content-Type": "application/octet-stream", "Upload-Offset": String(offset) },
            body: file.slice(offset, Math.min(offset + data.chunkBytes, file.size)) }, 5 * 60 * 1000);
          const result = await response.json();
          if (response.status === 409 && result.asset && retries++ < 2) {
            asset = result.asset; onVisibleAsset?.(asset); continue;
          }
          if (!response.ok) throw new Error(result.error || "Upload interrupted. Choose the same file to resume.");
          asset = result.asset;
          if (asset.status === "uploading" && asset.receivedBytes <= offset) throw new Error("Upload did not advance. Choose the same file to resume.");
          retries = 0; onVisibleAsset?.(asset);
        }
        if (asset.status !== "ready") throw new Error(asset.error || "Could not read the video resolution. Choose another MP4 file.");
        const completed: MediaNotice = existingFolder ? {
          message: `${asset.name} is available in ${existingFolder.name}.`,
          destination: { folder: existingFolder, filename: asset.name },
        } : { message: `${file.name} uploaded. Resolution detected as ${videoSize(asset.width, asset.height)}.` };
        setNotices(current => [...current.filter(item => item.destination), completed]);
      }
    } catch (cause) {
      if (nextController.signal.aborted) setNotices(current => [...current, { message: "Upload paused. Choose the same file to resume." }]);
      else setError(cause instanceof Error ? cause.message : "Upload failed. Choose the same file to resume.");
    } finally {
      controller.current = null; setActive(null); onBusyChange?.(false);
      if (input.current) input.current.value = "";
    }
  }
  async function discard(asset: LibraryAsset) {
    if (blocked || loading || asset.archiveState || asset.inUse || (!manage && asset.status === "ready")) return;
    if (manage && !window.confirm(`Remove "${asset.name}" from the media library and free its storage?`)) return;
    setOperation({ id: asset.id, kind: "discard" }); onBusyChange?.(true); setError(""); setNotices([]);
    try {
      const response = await clientFetch(`/api/content-media/${encodeURIComponent(asset.id)}`, { method: "DELETE" });
      if (!response.ok) { const result = await response.json(); throw new Error(result.error || "Could not remove this upload."); }
      onDiscard?.(asset.id); setNotices([{ message: manage ? "Upload removed and storage released." : "Upload discarded." }]);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not remove this upload."); }
    finally { setOperation(null); onBusyChange?.(false); }
  }
  async function archive(asset: LibraryAsset) {
    if (!manage || !asset.canArchive || blocked || loading) return;
    if (!asset.archiveState && !window.confirm(`Move "${asset.name}" to the private archive? It will remain available on past requests.`)) return;
    setOperation({ id: asset.id, kind: "archive" }); onBusyChange?.(true); setError(""); setNotices([]);
    try {
      const response = await clientFetch(`/api/content-media/${encodeURIComponent(asset.id)}`, { method: "POST" }, 5 * 60 * 1000);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not archive this video.");
      onAsset(result.asset);
      setNotices([{ message: "Video archived. Active storage released." }]);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not archive this video."); }
    finally { setOperation(null); onBusyChange?.(false); }
  }
  const visible = data.assets.filter(asset => asset.name.toLowerCase().includes(search.trim().toLowerCase()));
  const uploadControl = !manage && <label className={`adm-primary-btn cr-upload-button${blocked || !data.maxBytes ? " cr-disabled" : ""}`}>
    <Upload size={16}/>{active ? "Processing…" : "Upload videos"}
    <input ref={input} type="file" accept="video/mp4,.mp4" multiple disabled={blocked || !data.maxBytes} onChange={event => void upload(Array.from(event.target.files || []))}/>
  </label>;
  const newFolderControl = onFolderChange && onFolderCreated && <button type="button" className="adm-secondary-btn" disabled={blocked}
    aria-expanded={addingFolder && !renamingFolder} onClick={() => { setAddingFolder(!addingFolder || Boolean(renamingFolder)); setRenamingFolder(null); setFolderName(""); }}><FolderPlus size={16}/>New folder</button>;

  return <section className={`cr-media${compact ? " cr-media-compact" : ""}`} aria-label="Media library">
    <div className="cr-toolbar"><div><h2>{compact ? "Upload videos" : "Media library"}</h2>{manage
      ? <p>{data.archiveConfigured ? "Archive videos used only in past requests or updates, or remove unused uploads." : "Remove unused videos and incomplete uploads to free space."}</p>
      : <p>{selectedFolder ? `Upload to ${selectedFolder.name} · ` : ""}MP4 videos · up to {fileSize(data.maxBytes)} each</p>}</div>
      {compact && uploadControl}
    </div>
    {!compact && data.storage && <div className="cr-upload-progress" aria-label="Active video storage">
      <div><strong>Active video storage</strong><span>{formatContentStorage(data.storage.usedBytes)} of {formatContentStorage(data.storage.limitBytes)} used · {formatContentStorage(Math.max(0, data.storage.limitBytes - data.storage.usedBytes))} left</span></div>
      <progress aria-label="Video storage used" max={data.storage.limitBytes} value={Math.min(data.storage.usedBytes, data.storage.limitBytes)}/>
    </div>}
    {!compact && <div className="cr-media-toolbar">
      {onFolderChange && <label className="cr-media-folder">Video folder<select value={folder} disabled={blocked || Boolean(renamingFolder)} onChange={event => onFolderChange(event.target.value)}>
        <option value="">All folders</option><option value="unfiled">Unfiled</option>
        {data.folders.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>}
      <label className="cr-media-search">Search videos<input type="search" value={search} maxLength={200} placeholder="Search by file name" onChange={event => setSearch(event.target.value)}/></label>
      {(newFolderControl || uploadControl) && <div className="cr-actions cr-media-toolbar-actions">
        {newFolderControl}
        {manage && selectedFolder && <button type="button" className="adm-secondary-btn" disabled={blocked || Boolean(renamingFolder)} onClick={() => {
          setRenamingFolder(selectedFolder); setFolderName(selectedFolder.name); setAddingFolder(true); setError("");
        }}>Rename folder</button>}
        {uploadControl}
      </div>}
    </div>}
    {!compact && addingFolder && <form className="cr-folder-form" onSubmit={event => { event.preventDefault(); void addFolder(); }}>
      <label>Folder name<input value={folderName} disabled={blocked} maxLength={80} required onChange={event => setFolderName(event.target.value)}/></label>
      <button type="submit" className="adm-primary-btn" disabled={blocked || !folderName.trim()}>{creatingFolder ? "Saving…" : renamingFolder ? "Save name" : "Create folder"}</button>
      {renamingFolder && <button type="button" className="adm-secondary-btn" disabled={blocked} onClick={() => { setAddingFolder(false); setRenamingFolder(null); setFolderName(""); setError(""); }}>Cancel</button>}
    </form>}
    {active && <div className="cr-upload-progress" role="status" aria-live="polite"><div><strong>{active.name}</strong><span>{active.received === null ? "Checking file…" : `${fileSize(active.received)} / ${fileSize(active.size)}`}</span><button type="button" className="adm-icon-btn" aria-label="Pause upload" onClick={() => controller.current?.abort()}><X size={16}/></button></div><progress max={active.size} value={active.received ?? undefined}/></div>}
    {error && <div className="cr-message cr-error" role="alert">{error}</div>}
    {notices.map(({ message, destination }, index) => <div className="cr-notice cr-actions" key={`${message}-${index}`}>
      <span role="status">{message}</span>{destination && onFolderChange && destination.folder.id !== folder && <button type="button"
        className="adm-secondary-btn" disabled={blocked} onClick={() => { setSearch(destination.filename); onFolderChange(destination.folder.id); }}>
        View folder
      </button>}
    </div>)}
    {!compact && <div className="cr-media-grid">{visible.map(asset => <article className="cr-media-card" key={asset.id}>
      <div className="cr-media-icon"><Film size={28}/></div>
      <div><h3>{asset.name}</h3><p>{videoSize(asset.width, asset.height)} · {fileSize(asset.size)}</p>
        <span className="cr-status" data-status={asset.status}>{asset.archiveState === "archived" ? "Archived" : asset.archiveState === "copied" ? "Archive cleanup pending" : asset.status === "ready" ? "Ready" : asset.status === "uploading" ? "Upload incomplete" : "Rejected"}</span>
        {manage && asset.inUse && <p className="cr-hint">Attached to a request or CMS update.</p>}
        {manage && usage?.id === asset.id && <div aria-live="polite">
          {usage.error ? <p className="cr-error-text">{usage.error}</p> : !usage.references ? <p>Loading usage…</p> : usage.references.length ? <ul>
            {usage.references.map(ref => <li key={`${ref.kind}-${ref.id}`}>
              {ref.kind === "update" ? <a href={`/admin/cms-support?id=${encodeURIComponent(ref.id)}`}>CMS update · {ref.name || "Untitled update"}</a>
                : onOpenRequest ? <button type="button" className="adm-secondary-btn" disabled={blocked} onClick={() => void onOpenRequest(ref.id)}>{ref.name || "Untitled request"}</button> : ref.name || "Untitled request"}
            </li>)}
          </ul> : <p>No submitted requests or CMS updates use this video.</p>}
        </div>}
        {asset.error && <p className="cr-error-text">{asset.error}</p>}
        {!manage && asset.status === "uploading" && <p className="cr-hint">{asset.resumable ? "Choose the same file to resume its upload." : "Discard this older upload and choose the original file to restart."}</p>}
      </div>
      <div className="cr-actions">
        {manage && asset.inUse && <button className="adm-secondary-btn" type="button" aria-expanded={usage?.id === asset.id} onClick={() => void showUsage(asset.id)}>Used in</button>}
        {asset.status === "ready" && <><a className="adm-secondary-btn" target="_blank" rel="noopener noreferrer" href={`/api/content-media/${encodeURIComponent(asset.id)}`}>Preview</a><a className="adm-secondary-btn" download href={`/api/content-media/${encodeURIComponent(asset.id)}?download=1`}><Download size={15}/>Download</a></>}
        {manage && asset.canArchive && <button type="button" className="adm-secondary-btn" disabled={Boolean(disabled || active || operation)} onClick={() => void archive(asset)}>
          <Archive size={15}/>{operation?.id === asset.id && operation.kind === "archive" ? "Archiving…" : asset.archiveState === "copied" ? "Finish archiving" : "Archive video"}
        </button>}
        {onDiscard && !asset.archiveState && (manage ? !asset.inUse : asset.status !== "ready") && <button type="button" className="adm-secondary-btn" disabled={Boolean(disabled || active || operation)} onClick={() => void discard(asset)}>
          <Trash2 size={15}/>{operation?.id === asset.id && operation.kind === "discard" ? "Removing…"
            : asset.status === "ready" ? "Delete video" : manage ? "Remove upload" : "Discard upload"}
        </button>}
      </div>
    </article>)}</div>}
    {!compact && loading && <p className="cr-empty" role="status">Loading videos…</p>}
    {!compact && !loading && !visible.length && <p className="cr-empty">{data.assets.length ? "No videos match your search." : selectedFolder ? "This folder has no videos yet." : manage ? "No videos have been uploaded." : "No videos here yet. Upload an MP4 to use it in a content request."}</p>}
  </section>;
}
