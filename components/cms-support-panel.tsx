"use client";
/* eslint-disable @next/next/no-img-element -- Private authenticated images and local previews bypass the public optimizer. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Download, Plus, RefreshCw } from "lucide-react";
import { clientFetch } from "@/lib/client-fetch";
import { cmsEmptyDetails, cmsId, cmsImageMime, cmsSchedulingTimeLabel, cmsScreenLimit, cmsStatuses, cmsTime, restoreCmsPlaybackPeriod, sameCmsPlaybackPeriod, type CmsDetails, type CmsPayload, type CmsRecord, type CmsScreen, type CmsStatusKind } from "@/lib/cms-support";
import type { Entity, Member } from "@/lib/store";
import { cmsAdditionalScreens, cmsScreenOptions, cmsVisibleMarkedIds } from "@/lib/cms-screen-selection";
import { emptyCmsResultFilters, filterCmsResults } from "@/lib/cms-result-filters";
import { cmsPlaybackDay, cmsPlaybackStatuses, type CmsPlaybackStatus } from "@/lib/cms-playback-status";
import "./cms-support.css";

type Summary = { id: string; contentName: string; campaignName: string; category: string; playbackStart: string; playbackEnd: string; playbackStatus: CmsPlaybackStatus; screens: number; scheduled: number; reports: number };
type ListResult = { key: string } & ({ data: { updates: Summary[]; total: number }; error?: never } | { data?: never; error: string });
const blank = (): CmsPayload => ({ ...cmsEmptyDetails, screens: [] });
const blankBulk = () => ({ network: "", scheduling: "", playback: "", checkedAt: "" });
const localTime = (value: string) => value ? new Date(new Date(value).getTime() + 4 * 3600000).toISOString().slice(0, 16) : "";
const isoTime = (value: string) => value ? new Date(value + ":00+04:00").toISOString() : "";
class CmsResponseError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
async function json(url: string, options?: RequestInit) {
  const response = await clientFetch(url, options);
  if (response.status === 401) { window.location.replace("/login"); throw new CmsResponseError(401, "Sign in again."); }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new CmsResponseError(response.status, data?.error || "The request could not be completed.");
  }
  return response.json();
}
function ContentVideo({ url, label }: { url: string; label: string }) {
  const [failed, setFailed] = useState(false);
  return <div className="cms-video"><video controls playsInline preload="none" src={url} onError={() => setFailed(true)} aria-label={label}/>{failed && <p className="cms-hint" role="status">Video unavailable. The link may have expired or may not support embedded playback.</p>}<a href={url} target="_blank" rel="noopener noreferrer" className="cms-video-link">Open {label.toLowerCase()}</a></div>;
}
function ImagePreview({ file, source }: { file: File | null; source: string }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { if (typeof reader.result === "string") setUrl(reader.result); };
    reader.readAsDataURL(file);
    return () => { reader.onload = null; if (reader.readyState === FileReader.LOADING) reader.abort(); };
  }, [file]);
  return (file ? url : source) ? <img className="cms-image" src={file ? url : source} alt="Content reference"/> : null;
}
export default function CmsSupportPanel({ entities, members, refreshKey }: { entities: Entity[]; members: Member[]; refreshKey: number }) {
  const [listResult, setListResult] = useState<ListResult | null>(null);
  const [countries, setCountries] = useState<string[]>([]), [locations, setLocations] = useState<string[]>([]);
  const [filters, setFilters] = useState({ search: "", country: "", location: "", status: "", playbackStatus: "", start: "", end: "" }), [page, setPage] = useState(1), [revision, setRevision] = useState(0);
  const listQuery = new URLSearchParams({ ...filters, page: String(page) }).toString();
  const listKey = JSON.stringify([listQuery, refreshKey, revision]);
  const currentList = listResult?.key === listKey ? listResult : null;
  const listLoading = !currentList;
  const updates = currentList?.data?.updates ?? [];
  const total = currentList?.data?.total;
  const [record, setRecord] = useState<CmsRecord | null>(null), [draft, setDraft] = useState<CmsPayload>(blank), [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [image, setImage] = useState<File | null>(null), [imageAction, setImageAction] = useState<"keep" | "remove" | "replace">("keep");
  const [picker, setPicker] = useState({ search: "", country: "", region: "", location: "", group: "" }), [marked, setMarked] = useState<string[]>([]);
  const [bulk, setBulk] = useState(blankBulk);
  const [resultFilters, setResultFilters] = useState(emptyCmsResultFilters);
  const [finalizeTarget, setFinalizeTarget] = useState<Pick<CmsRecord, "id" | "version"> | null>(null);
  const [finalizedReport, setFinalizedReport] = useState<{ updateId: string; reportId: string } | null>(null);
  const imageInput = useRef<HTMLInputElement>(null), detailRequest = useRef<AbortController | null>(null);
  const draftSaveKey = useRef<string | null>(null);
  const dirty = editing && (imageAction !== "keep" || JSON.stringify(draft) !== JSON.stringify(record?.payload || blank()));
  const active = Boolean(record || editing);
  const withdrawn = record?.payload.withdrawn === true;
  const contentAssetId = record?.payload.contentAssetId;
  const linkedPeriod = record?.linkedPlaybackPeriod;
  const conflictingLinkedDates = linkedPeriod === null;
  const datesNeedRepair = Boolean(record && linkedPeriod && !sameCmsPlaybackPeriod(record.payload, linkedPeriod));
  const reportsBlocked = withdrawn || datesNeedRepair || conflictingLinkedDates;
  const confirmation = !editing && !loading && !reportsBlocked && record &&
    finalizeTarget?.id === record.id && finalizeTarget.version === record.version ? finalizeTarget : null;
  const unlistedReport = record && finalizedReport?.updateId === record.id &&
    !record.reports.some(report => report.id === finalizedReport.reportId) ? finalizedReport : null;
  const draftDatesNeedRepair = Boolean(linkedPeriod && !sameCmsPlaybackPeriod(draft, linkedPeriod));
  const requestVideo = !withdrawn && cmsId(contentAssetId) ? "/api/content-media/" + contentAssetId : "";
  const reportVideo = withdrawn ? "" : record?.payload.videoUrl || "";
  const displayVideo = requestVideo || reportVideo;
  useEffect(() => {
    if (active) return;
    let day = cmsPlaybackDay();
    const checkDay = () => {
      const next = cmsPlaybackDay();
      if (next !== day) { day = next; setRevision(value => value + 1); }
    };
    const timer = window.setInterval(checkDay, 60000);
    window.addEventListener("focus", checkDay);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", checkDay); };
  }, [active]);
  useEffect(() => {
    const before = (event: BeforeUnloadEvent) => { if (dirty || busy) { event.preventDefault(); event.returnValue = ""; } };
    const click = (event: MouseEvent) => { if (!(event.target instanceof Element) || !event.target.closest("a[href]") || (!dirty && !busy)) return; if (busy || !window.confirm("Discard unsaved content changes?")) { event.preventDefault(); event.stopPropagation(); } };
    window.addEventListener("beforeunload", before); document.addEventListener("click", click, true);
    return () => { window.removeEventListener("beforeunload", before); document.removeEventListener("click", click, true); };
  }, [dirty, busy]);
  useEffect(() => () => detailRequest.current?.abort(), []);
  useEffect(() => {
    if (active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setListResult(null);
      try {
        const data = await json(`/api/cms-support?${listQuery}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setListResult({ key: listKey, data: { updates: data.updates, total: data.total } });
        setCountries(data.countries);
        setLocations(data.locations);
      } catch (cause) {
        if (!controller.signal.aborted) {
          setListResult({ key: listKey, error: cause instanceof Error ? cause.message : "Could not load content updates." });
        }
      }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [listQuery, listKey, active]);
  const showRecord = useCallback((saved: CmsRecord) => {
    setRecord(saved); setDraft(saved.payload); setEditing(false); setImage(null); setImageAction("keep"); setMarked([]); setBulk(blankBulk()); setResultFilters(emptyCmsResultFilters());
  }, []);
  const open = useCallback(async (id: string) => {
    detailRequest.current?.abort(); const controller = new AbortController(); detailRequest.current = controller;
    setLoading(true); setError(""); setFinalizeTarget(null);
    try { const data = await json(`/api/cms-support?id=${encodeURIComponent(id)}`, { signal: controller.signal }); if (!controller.signal.aborted) showRecord(data.record); }
    catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load this update."); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  }, [showRecord]);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id");
    if (!cmsId(id)) return;
    const timer = window.setTimeout(() => void open(id), 0);
    return () => window.clearTimeout(timer);
  }, [open]);
  function editRecord() {
    if (!record || busy || withdrawn) return;
    detailRequest.current?.abort();
    draftSaveKey.current = null;
    setFinalizeTarget(null);
    setLoading(false);
    setError("");
    setDraft(record.payload);
    setEditing(true);
    setMarked([]);
    setBulk(blankBulk());
  }
  const inventory = useMemo(() => {
    const byId = new Map(entities.map(item => [item.id, item]));
    return entities.filter(item => item.type === "screen").map(screen => { const location = byId.get(screen.parentId || ""), region = byId.get(location?.parentId || ""), country = byId.get(region?.parentId || ""); return { screen, location, region, country }; });
  }, [entities]);
  const options = cmsScreenOptions(inventory, members, picker);
  const selected = new Set(draft.screens.map(row => row.screenId));
  const linkedScreens = new Set(record?.linkedScreenIds);
  const available = options.filter(row => !selected.has(row.screen.id));
  const resultRows = filterCmsResults(editing ? draft.screens : record?.payload.screens || [], resultFilters);
  const markedRows = cmsVisibleMarkedIds(resultRows, marked);
  const resultSearchBar = <div className="cms-result-search">
    <div className="cms-result-filters"><label>Search results<input type="search" maxLength={200} placeholder="Search screen, location, region or country" value={resultFilters.search} disabled={busy} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} onChange={event => { setResultFilters({ ...resultFilters, search: event.target.value }); setMarked([]); }}/></label>
      {(Object.keys(cmsStatuses) as CmsStatusKind[]).map(kind => <label key={kind}>{kind[0].toUpperCase() + kind.slice(1)}<select aria-label={`Filter ${kind}`} value={resultFilters[kind]} disabled={busy} onChange={event => { setResultFilters({ ...resultFilters, [kind]: event.target.value }); setMarked([]); }}><option value="">All statuses</option>{cmsStatuses[kind].map(status => <option key={status} value={status}>{status}</option>)}</select></label>)}
    </div>
    <div className="cms-result-toolbar"><span className="cms-hint" role="status">Showing {resultRows.length} of {(editing ? draft.screens : record?.payload.screens || []).length} screens</span><div className="cms-actions">
      <button type="button" className="adm-secondary-btn" disabled={busy || !Object.values(resultFilters).some(Boolean)} onClick={() => { setResultFilters(emptyCmsResultFilters()); setMarked([]); }}>Clear filters</button>
      {!editing && record && (resultRows.length && !reportsBlocked ? <a className="adm-secondary-btn" target="_blank" rel="noopener noreferrer" href={`/api/cms-support/pdf?${new URLSearchParams({ id: record.id, filtered: "1", version: record.version, ...resultFilters })}`}><Download size={16}/>Export filtered PDF</a> : <button type="button" className="adm-secondary-btn" disabled>Export filtered PDF</button>)}
    </div></div>
  </div>;
  function addScreens(ids: string[]) {
    const next = cmsAdditionalScreens(inventory, selected, ids);
    if (draft.screens.length + next.length > cmsScreenLimit) { setError(`Select up to ${cmsScreenLimit} screens per update.`); return; }
    setDraft(value => ({ ...value, screens: [...value.screens, ...next.map(({ screen, location, region, country }): CmsScreen => ({ screenId: screen.id, screenName: screen.name, location: location?.name || "", region: region?.name || "", country: country?.name || "", network: "Not checked", scheduling: "Pending", playback: "Not verified", checkedAt: "", remarks: "" }))] }));
    setError("");
  }
  function removeScreen(screenId: string) {
    if (linkedScreens.has(screenId)) return;
    setDraft(current => ({ ...current, screens: current.screens.filter(row => row.screenId !== screenId) }));
  }
  const field = (key: keyof CmsDetails, value: string) => setDraft(current => ({ ...current, [key]: value }));
  function leave() {
    if (busy || (dirty && !window.confirm("Discard unsaved content changes?"))) return;
    detailRequest.current?.abort();
    setLoading(false);
    setRecord(null); setEditing(false); setImage(null); setImageAction("keep"); setError(""); setFinalizeTarget(null);
    setFinalizedReport(null);
    setRevision(value => value + 1);
  }
  async function save(event: React.FormEvent) {
    event.preventDefault(); if (busy || draftDatesNeedRepair || conflictingLinkedDates) return; setBusy(true); setError("");
    try {
      const saveKey = draftSaveKey.current ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
      const reference = record
        ? { action: "update", id: record.id, version: record.version, updateKey: saveKey }
        : { action: "create", createKey: saveKey };
      const metadata = { ...reference, payload: { ...draft, screens: draft.screens.map(({ screenId, network, scheduling, playback, checkedAt, remarks }) => ({ screenId, network, scheduling, playback, checkedAt, remarks })) }, imageAction };
      let body: BodyInit = JSON.stringify(metadata); let headers: HeadersInit | undefined = { "Content-Type": "application/json" };
      if (image) { const form = new FormData(); form.set("metadata", JSON.stringify(metadata)); form.set("image", image); body = form; headers = undefined; }
      const send = () => json("/api/cms-support", { method: "POST", headers, body });
      const { record: saved }: { record: CmsRecord } = await send().catch(cause => {
        if (!record || (cause instanceof CmsResponseError && cause.status < 500)) throw cause;
        return send();
      });
      showRecord(saved);
    } catch (cause) { setResultFilters(emptyCmsResultFilters()); setError(cause instanceof Error ? cause.message : "Could not save this update."); }
    finally { setBusy(false); }
  }
  async function finalize() {
    if (!confirmation || busy) return;
    setBusy(true); setError("");
    try {
      const { reportId } = await json("/api/cms-support", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "finalize", ...confirmation }) }) as { reportId: string };
      setFinalizedReport({ updateId: confirmation.id, reportId });
      await open(confirmation.id);
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not finalize the report."); }
    finally { setBusy(false); }
  }
  const inputs: { key: keyof CmsDetails; label: string; type?: string; required?: boolean; max?: number }[] = [
    { key: "contentName", label: "Content name", required: true, max: 160 }, { key: "campaignName", label: "Campaign name (optional)", max: 160 }, { key: "category", label: "Screen category", required: true, max: 100 },
    { key: "receivedAt", label: "Received date and time (GST)", type: "datetime-local", required: true }, { key: "missingReceivedAt", label: "Missing files received (GST, optional)", type: "datetime-local" }, { key: "scheduledAt", label: `${cmsSchedulingTimeLabel(draft?.screens ?? record?.payload.screens ?? [])} (GST, optional)`, type: "datetime-local" },
    { key: "playbackStart", label: "Playback start", type: "date", required: true }, { key: "playbackEnd", label: "Playback end", type: "date", required: true }, { key: "approvedBy", label: "Approved by (optional)", max: 120 }, { key: "resizedBy", label: "Resized by (optional)", max: 120 },
  ];
  function statusSelect(kind: CmsStatusKind, value: string, onChange: (value: string) => void, label: string, optional = false) { return <select aria-label={label} value={value} onChange={event => onChange(event.target.value)} disabled={busy || (datesNeedRepair && kind !== "network")}>{optional && <option value="">No change</option>}{cmsStatuses[kind].map(item => <option key={item}>{item}</option>)}</select>; }
  return <div className="cms-support">
    {(error || (!active && currentList?.error)) && <div className="adm-error" role="alert">{error || currentList?.error}</div>}
    {!active ? <section className="adm-panel cms-list-card" aria-label="Content updates">
      <div className="cms-toolbar"><div className="cms-list-heading"><h2>Content updates</h2><span className="cms-loading-status" role="status" aria-live="polite" data-loading={listLoading}>{listLoading ? "Loading updates…" : ""}</span></div><button className="adm-primary-btn" disabled={loading || listLoading} onClick={() => { draftSaveKey.current = null; setRecord(null); setResultFilters(emptyCmsResultFilters()); setDraft(blank()); setEditing(true); setImage(null); setImageAction("keep"); setPicker({ search: "", country: "", region: "", location: "", group: "" }); setMarked([]); setBulk(blankBulk()); setError(""); }}><Plus size={16}/>Add update</button></div>
      <div className="cms-filters"><label>Search<input maxLength={160} placeholder="Content, campaign or category" value={filters.search} onChange={e => { setFilters({ ...filters, search: e.target.value }); setPage(1); }}/></label><label>Country<select value={filters.country} onChange={e => { setFilters({ ...filters, country: e.target.value, location: "" }); setPage(1); }}><option value="">All countries</option>{countries.map(name => <option key={name}>{name}</option>)}</select></label><label>Location<select value={filters.location} onChange={e => { setFilters({ ...filters, location: e.target.value }); setPage(1); }}><option value="">All locations</option>{locations.map(name => <option key={name}>{name}</option>)}</select></label><label>Scheduling<select value={filters.status} onChange={e => { setFilters({ ...filters, status: e.target.value }); setPage(1); }}><option value="">All statuses</option>{["Scheduled", "Pending", "Failed", "Not required"].map(value => <option key={value}>{value}</option>)}</select></label><label>Playback status<select value={filters.playbackStatus} onChange={e => { setFilters({ ...filters, playbackStatus: e.target.value }); setPage(1); }}><option value="">All statuses</option>{cmsPlaybackStatuses.map(value => <option key={value}>{value}</option>)}</select></label><label>Playback from<input type="date" value={filters.start} onChange={e => { setFilters({ ...filters, start: e.target.value }); setPage(1); }}/></label><label>Playback to<input type="date" value={filters.end} onChange={e => { setFilters({ ...filters, end: e.target.value }); setPage(1); }}/></label><button type="button" className="adm-secondary-btn cms-clear-filters" onClick={() => { setFilters({ search: "", country: "", location: "", status: "", playbackStatus: "", start: "", end: "" }); setPage(1); }}>Clear filters</button></div>
      <div className="cms-table cms-update-table" aria-busy={listLoading}><table><thead><tr><th>Content / campaign</th><th>Category</th><th>Playback period</th><th title="Based on playback dates in GST; does not confirm device playback.">Playback status</th><th>Scheduling</th><th>Reports</th><th>Actions</th></tr></thead><tbody>{updates.map(row => <tr key={row.id}><td><strong>{row.contentName}</strong>{row.campaignName && <small>{row.campaignName}</small>}</td><td>{row.category}</td><td>{row.playbackStart} to {row.playbackEnd}</td><td><span className="cms-playback-status" data-status={row.playbackStatus}>{row.playbackStatus}</span></td><td>{row.scheduled} / {row.screens} scheduled</td><td>{row.reports}</td><td><button className="adm-secondary-btn" disabled={busy || loading || listLoading} onClick={() => void open(row.id)}>View</button></td></tr>)}{!updates.length && <tr><td colSpan={7} className="cms-list-empty">{listLoading ? "Loading content updates…" : currentList?.error ? "Content updates unavailable." : "No content updates match these filters."}</td></tr>}</tbody></table></div>
      <div className="cms-toolbar cms-pagination"><span>{total !== undefined && <>{total} {total === 1 ? "update" : "updates"}</>}</span><div className="cms-actions"><button className="adm-secondary-btn" disabled={page === 1 || loading || listLoading} onClick={() => setPage(value => value - 1)}>Previous</button> <span>Page {page}</span> <button className="adm-secondary-btn" disabled={total === undefined || page * 25 >= total || loading} onClick={() => setPage(value => value + 1)}>Next</button></div></div>
    </section> : <>
      <div className="cms-toolbar">
        <button className="adm-secondary-btn" disabled={busy} onClick={leave}><ArrowLeft size={16}/>Content updates</button>
        <div className="cms-actions">
          <span className="cms-loading-status" role="status" aria-live="polite" data-loading={loading}>{loading ? "Loading update…" : ""}</span>
          {!editing && record && <>
            <button className="adm-secondary-btn" disabled={busy} onClick={() => void open(record.id)} aria-label="Refresh content update"><RefreshCw size={16}/></button>
            <button className="adm-secondary-btn" disabled={busy || conflictingLinkedDates || withdrawn} onClick={editRecord}>Edit</button>
            {reportsBlocked
              ? <button type="button" className="adm-secondary-btn" disabled>Preview PDF</button>
              : <a className="adm-secondary-btn" href={`/api/cms-support/pdf?id=${record.id}`} target="_blank" rel="noopener">Preview PDF</a>}
            <button className="adm-primary-btn" disabled={busy || loading || reportsBlocked} onClick={() => setFinalizeTarget({ id: record.id, version: record.version })}>Finalize report</button>
          </>}
        </div>
      </div>
      {conflictingLinkedDates && <p className="adm-error" role="alert">The linked client requests disagree on playback dates. Review the linked requests before editing or finalizing this update.</p>}
      {!editing && datesNeedRepair && <p className="adm-error" role="alert">Playback dates differ from the client request. Edit this update to restore the requested dates.</p>}
      {withdrawn && <p className="cms-hint" role="status">This draft was withdrawn when the request was returned for correction. Its details show the original draft for reference.</p>}
      {confirmation && <section className="adm-panel cms-confirm" aria-label="Confirm report"><h2>Finalize client report?</h2><p>This saves a fixed PDF of the current details and statuses. Later edits create a new revision. Nothing is sent automatically.</p><div className="cms-actions"><button className="adm-secondary-btn" disabled={busy} onClick={() => setFinalizeTarget(null)}>Cancel</button><button className="adm-primary-btn" disabled={busy} onClick={() => void finalize()}>{busy ? "Preparing…" : "Finalize report"}</button></div></section>}
      {editing ? <form onSubmit={event => void save(event)}>
        <fieldset disabled={busy} className="adm-panel cms-fieldset">
          <h2>{record ? "Edit content update" : "Add content update"}</h2>
          {linkedPeriod && <p className="cms-hint">Playback dates follow the client request.</p>}
          {linkedPeriod && datesNeedRepair && <div>
            <p className="cms-hint">Restore {linkedPeriod.playbackStart} to {linkedPeriod.playbackEnd} and save. Record scheduling and verification again after saving the restored dates.</p>
            {draftDatesNeedRepair && <button type="button" className="adm-secondary-btn" onClick={() => setDraft(current => restoreCmsPlaybackPeriod(current, linkedPeriod))}>Restore request dates</button>}
          </div>}
          <div className="cms-fields">{inputs.map(input => <label key={input.key}>{input.label}<input type={input.type || "text"} maxLength={input.max} required={input.required || input.key === "scheduledAt" && draft.screens.some(row => row.scheduling === "Scheduled")} readOnly={Boolean(linkedPeriod && input.type === "date") || (datesNeedRepair && input.key === "scheduledAt")} value={input.type === "datetime-local" ? localTime(draft[input.key]) : draft[input.key] || ""} onChange={event => field(input.key, input.type === "datetime-local" ? isoTime(event.target.value) : event.target.value)} min={input.key === "playbackEnd" ? draft.playbackStart : undefined}/></label>)}</div>
          {draft.requestNotes && <p className="cms-request-notes"><strong>Request notes</strong><br/>{draft.requestNotes}</p>}
          <div className="cms-fields"><label>Client remarks (optional)<input maxLength={600} value={draft.remarks} onChange={event => field("remarks", event.target.value)}/></label><label>Internal notes (excluded from PDF)<input maxLength={1000} value={draft.internalNotes} onChange={event => field("internalNotes", event.target.value)}/></label></div>
          <div className="cms-fields"><label>Content image (optional)<input ref={imageInput} type="file" accept="image/jpeg,image/png,image/webp" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (!file) return; if (!file.size) { setError("This image is empty. Choose another file."); return; } if (file.size > 5 * 1024 * 1024) { setError("Choose an image up to 5 MB."); return; } const mime = cmsImageMime(file.name, file.type); if (!["image/jpeg", "image/png", "image/webp"].includes(mime)) { setError("Choose a JPG, PNG or WebP image."); return; } setImage(file.type === mime ? file : new File([file], file.name, { type: mime })); setImageAction("replace"); setError(""); }}/></label><label>Content video URL (optional)<input type="url" maxLength={4096} value={draft.videoUrl || ""} placeholder="https://example.com/content.mp4" onChange={event => field("videoUrl", event.target.value)}/></label></div>
          <ImagePreview file={image} source={record?.hasImage && imageAction === "keep" ? `/api/cms-support?id=${record.id}&image=1&v=${record.version}` : ""}/>{(image || record?.hasImage && imageAction !== "remove") && <button type="button" className="adm-secondary-btn" onClick={() => { setImage(null); setImageAction("remove"); }}>Remove image</button>}{imageAction !== "keep" && record && <button type="button" className="adm-secondary-btn" onClick={() => { setImage(null); setImageAction("keep"); }}>Undo image change</button>}
        </fieldset>
        <section className="adm-panel"><h2>Select screens</h2><div className="cms-filters"><label>Group<select disabled={busy} value={picker.group} onChange={event => setPicker({ ...picker, group: event.target.value })}><option value="">All groups</option>{entities.filter(item => item.type === "group").sort((a, b) => a.name.localeCompare(b.name)).map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label><label>Find screens<input value={picker.search} onChange={e => setPicker({ ...picker, search: e.target.value })} placeholder="Screen or location"/></label>{(["country", "region", "location"] as const).map(kind => <label key={kind}>{kind === "location" ? "Location" : kind === "region" ? "Region" : "Country"}<select disabled={busy} value={picker[kind]} onChange={e => setPicker({ ...picker, [kind]: e.target.value, ...(kind === "country" ? { region: "", location: "" } : kind === "region" ? { location: "" } : {}) })}><option value="">All</option>{entities.filter(item => item.type === (kind === "location" ? "store" : kind) && (kind === "region" ? !picker.country || item.parentId === picker.country : kind === "location" ? (!picker.region || item.parentId === picker.region) && (!picker.country || entities.find(region => region.id === item.parentId)?.parentId === picker.country) : true)).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>)}</div>
          <button type="button" className="adm-secondary-btn" disabled={busy || !available.length} onClick={() => addScreens(options.map(row => row.screen.id))}>{!options.length ? "No matching screens" : !available.length ? "All matching screens added" : `Add matching screens (${available.length})`}</button>
          {linkedScreens.size > 0 && <p className="cms-hint">Screens linked to the client request are required in this update.</p>}
          <div className="cms-picker"><div className="cms-picker-grid">{!options.length && <p className="cms-hint cms-picker-empty">No screens match this group and the selected filters.</p>}{options.map(({ screen, location, country }) => <label key={screen.id}><input type="checkbox" disabled={busy || (selected.has(screen.id) && linkedScreens.has(screen.id))} checked={selected.has(screen.id)} onChange={event => event.target.checked ? addScreens([screen.id]) : removeScreen(screen.id)}/><span><strong>{screen.name}</strong><small>{location?.name} · {country?.name}</small></span></label>)}</div></div>
        </section>
        <section className="adm-panel"><h2>Screen results ({draft.screens.length})</h2>{!draft.screens.length ? <p className="cms-hint">Select screens above to add their results.</p> : <>{resultSearchBar}
          <div className="cms-bulk">{(Object.keys(cmsStatuses) as CmsStatusKind[]).map(kind => <label key={kind}>{kind === "network" ? "Network" : kind === "scheduling" ? "Scheduling" : "Playback"}{statusSelect(kind, bulk[kind], value => setBulk({ ...bulk, [kind]: value }), `Bulk ${kind}`, true)}</label>)}<label>Playback checked (GST)<input type="datetime-local" disabled={busy || datesNeedRepair} value={localTime(bulk.checkedAt)} onChange={e => setBulk({ ...bulk, checkedAt: isoTime(e.target.value) })}/></label><button type="button" className="adm-secondary-btn" disabled={busy || !markedRows.length} onClick={() => { if (bulk.playback === "Verified" && !bulk.checkedAt && draft.screens.some(row => markedRows.includes(row.screenId) && !row.checkedAt)) { setError("Choose a check time for selected screens that have no verification time."); return; } setDraft(value => ({ ...value, screens: value.screens.map(row => markedRows.includes(row.screenId) ? { ...row, ...(bulk.network ? { network: bulk.network } : {}), ...(bulk.scheduling ? { scheduling: bulk.scheduling } : {}), ...(bulk.playback ? { playback: bulk.playback } : {}), ...(bulk.checkedAt ? { checkedAt: bulk.checkedAt } : {}) } : row) })); setError(""); }}>Apply to {markedRows.length} {markedRows.length === 1 ? "row" : "rows"}</button></div>
          <div className="cms-table cms-results"><table><thead><tr><th><label className="cms-select-all"><input type="checkbox" disabled={busy || !resultRows.length} aria-label="Select all matching result rows" ref={element => { if (element) element.indeterminate = markedRows.length > 0 && markedRows.length < resultRows.length; }} checked={resultRows.length > 0 && markedRows.length === resultRows.length} onChange={e => setMarked(e.target.checked ? resultRows.map(row => row.screenId) : [])}/>All matching</label></th><th>Screen / location</th><th>Network</th><th>Scheduling</th><th>Playback</th><th>Playback checked (GST)</th><th>Client remarks</th><th/></tr></thead><tbody>{!resultRows.length && <tr><td colSpan={8} className="cms-results-empty">No screens match these filters.</td></tr>}{resultRows.map(row => <tr key={row.screenId}><td><input type="checkbox" disabled={busy} aria-label={`Select ${row.screenName}`} checked={markedRows.includes(row.screenId)} onChange={e => setMarked(value => e.target.checked ? [...value, row.screenId] : value.filter(id => id !== row.screenId))}/></td><td><strong>{row.screenName}</strong><small>{row.location} · {row.region} · {row.country}</small></td>{(Object.keys(cmsStatuses) as CmsStatusKind[]).map(kind => <td key={kind}>{statusSelect(kind, row[kind], value => setDraft(current => ({ ...current, screens: current.screens.map(item => item.screenId === row.screenId ? { ...item, [kind]: value } : item) })), `${kind} for ${row.screenName}`)}</td>)}<td><input type="datetime-local" aria-label={`Playback checked for ${row.screenName}`} required={row.playback === "Verified"} disabled={busy || datesNeedRepair} value={localTime(row.checkedAt)} onChange={e => setDraft(current => ({ ...current, screens: current.screens.map(item => item.screenId === row.screenId ? { ...item, checkedAt: isoTime(e.target.value) } : item) }))}/></td><td><input aria-label={`Remarks for ${row.screenName}`} maxLength={300} disabled={busy} value={row.remarks} onChange={e => setDraft(current => ({ ...current, screens: current.screens.map(item => item.screenId === row.screenId ? { ...item, remarks: e.target.value } : item) }))}/></td><td><button type="button" className="adm-secondary-btn" disabled={busy || linkedScreens.has(row.screenId)} onClick={() => removeScreen(row.screenId)}>Remove</button></td></tr>)}</tbody></table></div></>}
        </section>
        <div className="cms-save"><button type="button" className="adm-secondary-btn" disabled={busy} onClick={() => { if (!record) { leave(); return; } if (dirty && !window.confirm("Discard unsaved content changes?")) return; else { setDraft(record.payload); setEditing(false); setImage(null); setImageAction("keep"); setError(""); } }}>Cancel</button><button type="submit" className="adm-primary-btn" disabled={busy || !dirty || !draft.screens.length || draftDatesNeedRepair || conflictingLinkedDates}>{busy ? "Saving…" : "Save update"}</button></div>
      </form> : record && <>
        <section className="adm-panel">
          <h2>{record.payload.contentName}</h2>
          <div className="cms-view-fields">{inputs.filter(input => input.key !== "videoUrl" && (input.required || input.key === "scheduledAt" || record.payload[input.key])).map(input => <div key={input.key}><span>{input.label.replace(" (optional)", "").replace("(GST, optional)", "(GST)")}</span><strong>{input.type === "datetime-local" ? cmsTime(record.payload[input.key]) : record.payload[input.key] || "Not recorded"}</strong></div>)}</div>
          {(record.hasImage || displayVideo) && <div className="cms-content-media" data-pair={Boolean(record.hasImage && displayVideo)}><ImagePreview file={null} source={record.hasImage ? `/api/cms-support?id=${record.id}&image=1&v=${record.version}` : ""}/>{displayVideo && <ContentVideo key={displayVideo} url={displayVideo} label={requestVideo ? "Submitted video" : "Video linked in new PDFs"}/>}</div>}
          {requestVideo && <div className="cms-actions">
            <a className="cms-video-link" href={requestVideo + "?download=1"}>Download submitted video</a>
            {reportVideo && <a className="cms-video-link" href={reportVideo} target="_blank" rel="noopener noreferrer">Open video linked in new PDFs</a>}
          </div>}
          {record.payload.requestNotes && <p className="cms-request-notes"><strong>Request notes</strong><br/>{record.payload.requestNotes}</p>}
          {record.payload.remarks && <p>Client remarks: {record.payload.remarks}</p>}
          {record.payload.internalNotes && <p>Internal notes: {record.payload.internalNotes}</p>}
          <p className="cms-hint">Last edited {cmsTime(record.updatedAt)} by {record.updatedBy}</p>
        </section>
        <section className="adm-panel"><h2>Screen results ({record.payload.screens.length})</h2>{resultSearchBar}<div className="cms-table"><table><thead><tr><th>Country / region</th><th>Location</th><th>Screen</th><th>Network</th><th>Scheduling</th><th>Playback</th><th>Checked</th><th>Remarks</th></tr></thead><tbody>{!resultRows.length && <tr><td colSpan={8} className="cms-results-empty">No screens match these filters.</td></tr>}{resultRows.map(row => <tr key={row.screenId}><td>{row.country}<small>{row.region}</small></td><td>{row.location}</td><td>{row.screenName}</td>{(["network", "scheduling", "playback"] as const).map(kind => <td key={kind}><span className="cms-status" data-status={row[kind]}>{row[kind]}</span></td>)}<td>{row.checkedAt ? cmsTime(row.checkedAt) : "—"}</td><td>{row.remarks || "—"}</td></tr>)}</tbody></table></div></section>
        <section className="adm-panel">
          <h2>Finalized reports</h2><p className="cms-hint">Each revision is a fixed client PDF. Editing the update does not change an existing report.</p>
          {!record.reports.length && !unlistedReport && <p>No report finalized yet.</p>}
          {unlistedReport && <div className="cms-toolbar">
            <span role="status">Report finalized.</span>
            <a className="adm-secondary-btn" href={`/api/cms-support/pdf?reportId=${encodeURIComponent(unlistedReport.reportId)}`} download><Download size={16}/>Download PDF</a>
          </div>}
          {record.reports.map(report => <div className="cms-toolbar" key={report.id}><span>Revision {report.revision} · {cmsTime(report.createdAt)}</span><a className="adm-secondary-btn" href={`/api/cms-support/pdf?reportId=${report.id}`} download={`cms-report-r${report.revision}.pdf`}><Download size={16}/>Download PDF</a></div>)}
        </section>
      </>}
    </>}
  </div>;
}
