"use client";
/* eslint-disable @next/next/no-img-element -- Private authenticated images and local previews bypass the public optimizer. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { ArrowLeft, Download, Ellipsis, History, Plus, RefreshCw } from "lucide-react";
import { clientFetch } from "@/lib/client-fetch";
import { cmsEmptyDetails, cmsId, cmsImageMime, cmsLatestPlaybackEnd, cmsOpenEndedLabel, cmsPlaybackEndLabel, cmsPreparedByLabel, cmsPreparedByMax, cmsPreparedByReportError, cmsRecordWithdrawn, cmsSchedulingTimeLabel, cmsScreenLimit, cmsScreenPlaybackEnd, cmsScreenPeriodStatus, cmsStatuses, cmsTime, duplicateCmsPayload, hasCmsPreparedBy, newCmsScreen, restoreCmsPlaybackPeriod, sameCmsPlaybackPeriod, validCmsSingleLineText, type CmsDetails, type CmsHistoryChange, type CmsHistoryPage, type CmsPayload, type CmsRecord, type CmsScreen, type CmsStatusKind } from "@/lib/cms-support";
import type { Entity, Member } from "@/lib/store";
import { cmsAdditionalScreens, cmsScreenOptions, cmsVisibleMarkedIds } from "@/lib/cms-screen-selection";
import { emptyCmsResultFilters, filterCmsResults } from "@/lib/cms-result-filters";
import { cmsPlaybackDay, cmsPlaybackStatuses, type CmsPlaybackStatus } from "@/lib/cms-playback-status";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import "./cms-support.css";

type Summary = { id: string; contentName: string; campaignName: string; category: string; playbackStart: string; playbackEnd: string; latestPlaybackEnd?: string; differingPlaybackEnds?: number; playbackStatus: CmsPlaybackStatus; screens: number; scheduled: number; reports: number };
type ListResult = { key: string } & ({ data: { updates: Summary[]; total: number }; error?: never } | { data?: never; error: string });
type HistoryState = CmsHistoryPage & { recordId: string; loading: boolean; error: string };
const historyFieldLabels: Record<CmsHistoryChange["field"], string> = {
  contentName: "Content name", campaignName: "Campaign name", category: "Screen category", receivedAt: "Received date and time (GST)",
  missingReceivedAt: "Missing files received (GST)", scheduledAt: "Scheduling recorded (GST)", playbackStart: "Playback start",
  playbackEnd: "Playback end", approvedBy: "Approved by", resizedBy: cmsPreparedByLabel, remarks: "Client remarks", internalNotes: "Internal notes",
  videoUrl: "Content video URL", requestNotes: "Request notes", contentAssetId: "Submitted video reference", image: "Content image",
};
function historyValue(field: CmsHistoryChange["field"], value: string) {
  if (field === "playbackEnd") return cmsPlaybackEndLabel(value);
  if (!value) return "Not recorded";
  if (["receivedAt", "missingReceivedAt", "scheduledAt"].includes(field) && Number.isFinite(Date.parse(value))) return cmsTime(value);
  return value;
}
const blank = (): CmsPayload => ({ ...cmsEmptyDetails, screens: [] });
type BulkPlaybackEndMode = "" | "campaign" | "date" | "open";
const blankBulk = () => ({ network: "", scheduling: "", playback: "", checkedAt: "", playbackEndMode: "" as BulkPlaybackEndMode, playbackEnd: "" });
const screenRemarksMax = 300;
const earliestPlaybackDate = "1970-01-01";
const latestPlaybackDate = "9998-12-31";
const validPlaybackEnd = (value: string, start: string) => value === "" ||
  (/^\d{4}-\d{2}-\d{2}$/.test(value) && value >= earliestPlaybackDate && value <= latestPlaybackDate &&
    (!start || value >= start) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value);
function withPlaybackEndOverride(row: CmsScreen, end: string | undefined): CmsScreen {
  const next = { ...row };
  if (end === undefined) delete next.playbackEndOverride;
  else next.playbackEndOverride = end;
  return next;
}
function screenEndSource(payload: Pick<CmsPayload, "playbackEnd">, row: CmsScreen) {
  if (row.playbackEndOverride === undefined) return "Campaign end";
  if (payload.playbackEnd && (!row.playbackEndOverride || row.playbackEndOverride > payload.playbackEnd)) return "Extended";
  return "Custom end";
}
function screenEndDetails(payload: CmsPayload, row: CmsScreen, today: string, edit = false) {
  const periodStatus = cmsScreenPeriodStatus(payload, row, today);
  return <>
    {edit && !cmsScreenPlaybackEnd(payload, row) && <small className="cms-screen-open-end">{cmsOpenEndedLabel}</small>}
    <small className="cms-screen-end-meta">
      {periodStatus && <span className="cms-screen-period-status" data-status={periodStatus} title="Playback period status (GST)">{periodStatus}</span>}
      <span className="cms-screen-end-source">{screenEndSource(payload, row)}</span>
    </small>
  </>;
}
const localTime = (value: string) => value ? new Date(new Date(value).getTime() + 4 * 3600000).toISOString().slice(0, 16) : "";
const isoTime = (value: string) => value ? new Date(value + ":00+04:00").toISOString() : "";
function replaceRecordUrl(id: string | null) {
  const query = new URLSearchParams(window.location.search);
  if (id === null) {
    if (!query.has("id")) return;
    query.delete("id");
  } else {
    if (query.getAll("id").length === 1 && query.get("id") === id) return;
    query.set("id", id);
  }
  const search = query.toString();
  // Use Next's native history integration without creating a new history entry.
  window.history.replaceState(null, "", `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`);
}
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
  const [playbackDay, setPlaybackDay] = useState(cmsPlaybackDay);
  const [listResult, setListResult] = useState<ListResult | null>(null);
  const [countries, setCountries] = useState<string[]>([]), [locations, setLocations] = useState<string[]>([]);
  const [filters, setFilters] = useState({ search: "", country: "", location: "", status: "", playbackStatus: "", start: "", end: "" }), [page, setPage] = useState(1), [revision, setRevision] = useState(0);
  const listQuery = new URLSearchParams({ ...filters, page: String(page) }).toString();
  const listKey = JSON.stringify([listQuery, refreshKey, revision, playbackDay]);
  const currentList = listResult?.key === listKey ? listResult : null;
  const listLoading = !currentList;
  const updates = currentList?.data?.updates ?? [];
  const total = currentList?.data?.total;
  const [record, setRecord] = useState<CmsRecord | null>(null), [draft, setDraft] = useState<CmsPayload>(blank), [editing, setEditing] = useState(false);
  const [duplicateSource, setDuplicateSource] = useState<CmsRecord | null>(null);
  const [loading, setLoading] = useState(false), [operation, setOperation] = useState<"save" | "finalize" | "image" | null>(null), [error, setError] = useState("");
  const busy = operation !== null;
  const [image, setImage] = useState<File | null>(null), [imageAction, setImageAction] = useState<"keep" | "remove" | "replace">("keep");
  const [picker, setPicker] = useState({ search: "", country: "", region: "", location: "", group: "" }), [marked, setMarked] = useState<string[]>([]);
  const [bulk, setBulk] = useState(blankBulk);
  const [remarksDraft, setRemarksDraft] = useState<{ screenId: string; name: string; original: string; value: string } | null>(null);
  const [resultFilters, setResultFilters] = useState(emptyCmsResultFilters);
  const [finalizeTarget, setFinalizeTarget] = useState<Pick<CmsRecord, "id" | "version"> | null>(null);
  const [finalizedReport, setFinalizedReport] = useState<{ updateId: string; reportId: string } | null>(null);
  const [history, setHistory] = useState<HistoryState | null>(null);
  const imageInput = useRef<HTMLInputElement>(null), detailRequest = useRef<AbortController | null>(null);
  const remarksTrigger = useRef<HTMLButtonElement | null>(null);
  const historyRequest = useRef<AbortController | null>(null), historyTrigger = useRef<HTMLButtonElement | null>(null);
  const draftSaveKey = useRef<string | null>(null);
  const dirty = editing && (imageAction !== "keep" || JSON.stringify(draft) !== JSON.stringify(record?.payload || blank()) ||
    (remarksDraft !== null && remarksDraft.value !== remarksDraft.original));
  const invalidScreenEnds = editing ? draft.screens.filter(row =>
    row.playbackEndOverride !== undefined && !validPlaybackEnd(row.playbackEndOverride, draft.playbackStart)).length : 0;
  const validRemarks = Boolean(remarksDraft && remarksDraft.value.length <= screenRemarksMax && validCmsSingleLineText(remarksDraft.value));
  const active = Boolean(record || editing);
  const withdrawn = Boolean(record && cmsRecordWithdrawn(record.payload));
  const contentAssetId = record?.payload.contentAssetId;
  const linkedPeriod = record?.linkedPlaybackPeriod;
  const conflictingLinkedDates = linkedPeriod === null;
  const datesNeedRepair = Boolean(record && linkedPeriod && !sameCmsPlaybackPeriod(record.payload, linkedPeriod));
  const missingPreparedBy = Boolean(record && !hasCmsPreparedBy(record.payload.resizedBy));
  const reportsBlocked = withdrawn || datesNeedRepair || conflictingLinkedDates || missingPreparedBy;
  const confirmation = !editing && !loading && !reportsBlocked && record &&
    finalizeTarget?.id === record.id && finalizeTarget.version === record.version ? finalizeTarget : null;
  const unlistedReport = record && finalizedReport?.updateId === record.id &&
    !record.reports.some(report => report.id === finalizedReport.reportId) ? finalizedReport : null;
  const draftDatesNeedRepair = Boolean(linkedPeriod && !sameCmsPlaybackPeriod(draft, linkedPeriod));
  const requestVideo = !withdrawn && cmsId(contentAssetId) ? "/api/content-media/" + contentAssetId : "";
  const reportVideo = withdrawn ? "" : record?.payload.videoUrl || "";
  const displayVideo = requestVideo || reportVideo;
  useEffect(() => {
    const checkDay = () => setPlaybackDay(cmsPlaybackDay());
    const timer = window.setInterval(checkDay, 60000);
    window.addEventListener("focus", checkDay);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", checkDay); };
  }, []);
  useUnsavedWork(dirty, busy);
  useEffect(() => () => { detailRequest.current?.abort(); historyRequest.current?.abort(); }, []);
  const closeHistory = useCallback(() => {
    historyRequest.current?.abort();
    historyRequest.current = null;
    setHistory(null);
  }, []);
  async function loadHistory(id: string, before: string | null = null) {
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    setHistory(current => before && current?.recordId === id
      ? { ...current, loading: true, error: "" }
      : { recordId: id, entries: [], nextCursor: null, loading: true, error: "" });
    const query = new URLSearchParams({ id, history: "1" });
    if (before) query.set("before", before);
    try {
      const page: CmsHistoryPage = await json(`/api/cms-support?${query}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setHistory(current => current?.recordId === id ? {
        recordId: id, entries: before ? [...current.entries, ...page.entries] : page.entries,
        nextCursor: page.nextCursor, loading: false, error: "",
      } : current);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setHistory(current => current?.recordId === id ? { ...current, loading: false, error: cause instanceof Error ? cause.message : "Could not load change history." } : current);
    } finally {
      if (historyRequest.current === controller) historyRequest.current = null;
    }
  }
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
    closeHistory();
    replaceRecordUrl(saved.id);
    setDuplicateSource(null); setRecord(saved); setDraft(saved.payload); setEditing(false); setImage(null); setImageAction("keep"); setMarked([]); setBulk(blankBulk()); setResultFilters(emptyCmsResultFilters());
    setRemarksDraft(null);
  }, [closeHistory]);
  const beginNew = useCallback((source: CmsRecord | null = null) => {
    closeHistory();
    replaceRecordUrl(null);
    draftSaveKey.current = null;
    setRecord(null);
    setDuplicateSource(source);
    setDraft(source ? duplicateCmsPayload(source.payload) : blank());
    setEditing(true);
    setImage(null);
    setImageAction("keep");
    setPicker({ search: "", country: "", region: "", location: "", group: "" });
    setMarked([]);
    setBulk(blankBulk());
    setRemarksDraft(null);
    setResultFilters(emptyCmsResultFilters());
    setFinalizeTarget(null);
    setFinalizedReport(null);
    setError("");
  }, [closeHistory]);
  const open = useCallback(async (id: string) => {
    closeHistory();
    detailRequest.current?.abort(); const controller = new AbortController(); detailRequest.current = controller;
    setLoading(true); setError(""); setFinalizeTarget(null);
    try {
      const data = await json(`/api/cms-support?id=${encodeURIComponent(id)}`, { signal: controller.signal });
      if (!controller.signal.aborted) showRecord(data.record);
    }
    catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load this update."); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  }, [closeHistory, showRecord]);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id");
    if (!cmsId(id)) return;
    const timer = window.setTimeout(() => void open(id), 0);
    return () => window.clearTimeout(timer);
  }, [open]);
  function editRecord() {
    if (!record || busy || withdrawn) return;
    closeHistory();
    detailRequest.current?.abort();
    draftSaveKey.current = null;
    setFinalizeTarget(null);
    setLoading(false);
    setError("");
    setDraft(record.payload);
    setEditing(true);
    setMarked([]);
    setBulk(blankBulk());
    setRemarksDraft(null);
  }
  const inventory = useMemo(() => {
    const byId = new Map(entities.map(item => [item.id, item]));
    return entities.filter(item => item.type === "screen").map(screen => { const location = byId.get(screen.parentId || ""), region = byId.get(location?.parentId || ""), country = byId.get(region?.parentId || ""); return { screen, location, region, country }; });
  }, [entities]);
  const availableInventory = inventory.filter(row => row.location?.type === "store" && row.region?.type === "region" && row.country?.type === "country");
  const availableScreens = new Map(availableInventory.map(row => [row.screen.id, row]));
  const pickerInventory = duplicateSource ? availableInventory : inventory;
  const options = cmsScreenOptions(pickerInventory, members, picker);
  const selected = new Set(draft.screens.map(row => row.screenId));
  const unavailableDuplicateScreens = duplicateSource ? draft.screens.filter(row => !availableScreens.has(row.screenId)) : [];
  const duplicateResults = duplicateSource ? draft.screens.map(row => {
    const current = availableScreens.get(row.screenId);
    return current ? { ...row, screenName: current.screen.name, location: current.location!.name, region: current.region!.name, country: current.country!.name } : row;
  }) : draft.screens;
  const linkedScreens = new Set(record?.linkedScreenIds);
  const available = options.filter(row => !selected.has(row.screen.id));
  const resultRows = filterCmsResults(editing ? duplicateResults : record?.payload.screens || [], resultFilters);
  const markedRows = cmsVisibleMarkedIds(resultRows, marked);
  const invalidBulkEnd = bulk.playbackEndMode === "date" && (!bulk.playbackEnd || !validPlaybackEnd(bulk.playbackEnd, draft.playbackStart));
  const resultSearchBar = <div className="cms-result-search">
    <h3 className="cms-result-section-title">Search &amp; Filters</h3>
    <div className="cms-result-filters"><label>Search results<input type="search" maxLength={200} placeholder="Search screen, location, region or country" value={resultFilters.search} disabled={busy} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} onChange={event => { setResultFilters({ ...resultFilters, search: event.target.value }); setMarked([]); }}/></label>
      {(Object.keys(cmsStatuses) as CmsStatusKind[]).map(kind => <label key={kind}>{kind[0].toUpperCase() + kind.slice(1)}<select aria-label={`Filter ${kind}`} value={resultFilters[kind]} disabled={busy} onChange={event => { setResultFilters({ ...resultFilters, [kind]: event.target.value }); setMarked([]); }}><option value="">All statuses</option>{cmsStatuses[kind].map(status => <option key={status} value={status}>{status}</option>)}</select></label>)}
    </div>
    <div className="cms-result-toolbar"><span className="cms-hint" role="status">Showing {resultRows.length} of {(editing ? draft.screens : record?.payload.screens || []).length} screens</span><div className="cms-actions">
      <button type="button" className="adm-secondary-btn" disabled={busy || !Object.values(resultFilters).some(Boolean)} onClick={() => { setResultFilters(emptyCmsResultFilters()); setMarked([]); }}>Clear filters</button>
      {!editing && record && (resultRows.length && !reportsBlocked ? <a className="adm-secondary-btn" target="_blank" rel="noopener noreferrer" href={`/api/cms-support/pdf?${new URLSearchParams({ id: record.id, filtered: "1", version: record.version, ...resultFilters })}`}><Download size={16}/>Export filtered PDF</a> : <button type="button" className="adm-secondary-btn" disabled>Export filtered PDF</button>)}
    </div></div>
  </div>;
  function addScreens(ids: string[]) {
    const next = cmsAdditionalScreens(pickerInventory, selected, ids);
    if (draft.screens.length + next.length > cmsScreenLimit) { setError(`Select up to ${cmsScreenLimit} screens per update.`); return; }
    setDraft(value => ({ ...value, screens: [...value.screens, ...next.map(({ screen, location, region, country }) => newCmsScreen({ screenId: screen.id, screenName: screen.name, location: location?.name || "", region: region?.name || "", country: country?.name || "" }))] }));
    setError("");
  }
  function removeScreen(screenId: string) {
    if (linkedScreens.has(screenId)) return;
    setDraft(current => ({ ...current, screens: current.screens.filter(row => row.screenId !== screenId) }));
    setMarked(current => current.filter(id => id !== screenId));
  }
  function removeUnavailableScreens() {
    const removed = new Set(unavailableDuplicateScreens.map(row => row.screenId));
    setDraft(current => ({ ...current, screens: current.screens.filter(row => !removed.has(row.screenId)) }));
    setMarked(current => current.filter(id => !removed.has(id)));
  }
  const field = (key: keyof CmsDetails, value: string) => setDraft(current => ({ ...current, [key]: value }));
  function updateScreenEnd(screenId: string, value: string | undefined) {
    if (busy || draftDatesNeedRepair || remarksDraft) return;
    setDraft(current => ({ ...current, screens: current.screens.map(row =>
      row.screenId === screenId ? withPlaybackEndOverride(row, value) : row) }));
  }
  function applyBulk() {
    if (busy || remarksDraft || !markedRows.length || invalidBulkEnd) return;
    if (bulk.playbackEndMode && draftDatesNeedRepair) return;
    if (bulk.playback === "Verified" && !bulk.checkedAt && draft.screens.some(row => markedRows.includes(row.screenId) && !row.checkedAt)) {
      setError("Choose a check time for selected screens that have no verification time.");
      return;
    }
    setDraft(value => ({ ...value, screens: value.screens.map(row => {
      if (!markedRows.includes(row.screenId)) return row;
      const updated = { ...row, ...(bulk.network ? { network: bulk.network } : {}), ...(bulk.scheduling ? { scheduling: bulk.scheduling } : {}), ...(bulk.playback ? { playback: bulk.playback } : {}), ...(bulk.checkedAt ? { checkedAt: bulk.checkedAt } : {}) };
      if (!bulk.playbackEndMode) return updated;
      return withPlaybackEndOverride(updated, bulk.playbackEndMode === "campaign" ? undefined : bulk.playbackEndMode === "open" ? "" : bulk.playbackEnd);
    }) }));
    setError("");
  }
  function saveRemarks(event: React.FormEvent) {
    event.preventDefault();
    if (!editing || busy || !remarksDraft || !validRemarks) return;
    setDraft(current => ({ ...current, screens: current.screens.map(row =>
      row.screenId === remarksDraft.screenId ? { ...row, remarks: remarksDraft.value } : row) }));
    setRemarksDraft(null);
  }
  async function reuseSourceImage() {
    if (!duplicateSource?.hasImage || busy) return;
    setOperation("image");
    setError("");
    try {
      const query = new URLSearchParams({ id: duplicateSource.id, image: "1", version: duplicateSource.version });
      const response = await clientFetch(`/api/cms-support?${query}`);
      if (response.status === 401) { window.location.replace("/login"); throw new Error("Sign in again."); }
      if (response.status === 409) throw new Error("The original update changed. Reopen it to reuse its current image, or choose a file.");
      if (!response.ok) throw new Error("Could not reuse the original image. Try again or choose a file.");
      const blob = await response.blob();
      if (blob.type !== "image/webp" || !blob.size || blob.size > 5 * 1024 * 1024) throw new Error("The original image is unavailable. Choose another image.");
      setImage(new File([blob], "content.webp", { type: blob.type }));
      setImageAction("replace");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not reuse the original image."); }
    finally { setOperation(null); }
  }
  function leave() {
    if (busy || remarksDraft || (dirty && !window.confirm("Discard unsaved content changes?"))) return;
    closeHistory();
    detailRequest.current?.abort();
    replaceRecordUrl(null);
    setLoading(false);
    setDuplicateSource(null); setRecord(null); setEditing(false); setImage(null); setImageAction("keep"); setError(""); setFinalizeTarget(null);
    setFinalizedReport(null);
    setRevision(value => value + 1);
  }
  async function save(event: React.FormEvent) {
    event.preventDefault(); if (busy || remarksDraft || invalidScreenEnds > 0 || draftDatesNeedRepair || conflictingLinkedDates || unavailableDuplicateScreens.length) return;
    if (!hasCmsPreparedBy(draft.resizedBy)) { setError("Enter a valid name in Prepared by."); return; }
    setOperation("save"); setError("");
    try {
      const saveKey = draftSaveKey.current ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
      const reference = record
        ? { action: "update", id: record.id, version: record.version, updateKey: saveKey }
        : { action: "create", createKey: saveKey };
      const metadata = { ...reference, payload: { ...draft, screens: draft.screens.map(({ screenId, network, scheduling, playback, checkedAt, remarks, playbackEndOverride }) => ({ screenId, network, scheduling, playback, checkedAt, remarks, ...(playbackEndOverride !== undefined && { playbackEndOverride }) })) }, imageAction };
      let body: BodyInit = JSON.stringify(metadata); let headers: HeadersInit | undefined = { "Content-Type": "application/json" };
      if (image) { const form = new FormData(); form.set("metadata", JSON.stringify(metadata)); form.set("image", image); body = form; headers = undefined; }
      const send = () => json("/api/cms-support", { method: "POST", headers, body });
      const { record: saved }: { record: CmsRecord } = await send().catch(cause => {
        if (!record || (cause instanceof CmsResponseError && cause.status < 500)) throw cause;
        return send();
      });
      showRecord(saved);
    } catch (cause) { setResultFilters(emptyCmsResultFilters()); setError(cause instanceof Error ? cause.message : "Could not save this update."); }
    finally { setOperation(null); }
  }
  async function finalize() {
    if (!confirmation || busy) return;
    setOperation("finalize"); setError("");
    try {
      const { reportId } = await json("/api/cms-support", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "finalize", ...confirmation }) }) as { reportId: string };
      setFinalizedReport({ updateId: confirmation.id, reportId });
      await open(confirmation.id);
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not finalize the report."); }
    finally { setOperation(null); }
  }
  const inputs: { key: keyof CmsDetails; label: string; type?: string; required?: boolean; max?: number }[] = [
    { key: "contentName", label: "Content name", required: true, max: 160 }, { key: "campaignName", label: "Campaign name (optional)", max: 160 }, { key: "category", label: "Screen category", required: true, max: 100 },
    { key: "receivedAt", label: "Received date and time (GST)", type: "datetime-local", required: true }, { key: "missingReceivedAt", label: "Missing files received (GST, optional)", type: "datetime-local" }, { key: "scheduledAt", label: `${cmsSchedulingTimeLabel(draft?.screens ?? record?.payload.screens ?? [])} (GST, optional)`, type: "datetime-local" },
    { key: "playbackStart", label: "Playback start", type: "date", required: true }, { key: "playbackEnd", label: linkedPeriod ? "Playback end" : "Playback end (optional)", type: "date", required: Boolean(linkedPeriod) }, { key: "approvedBy", label: "Approved by (optional)", max: 120 }, { key: "resizedBy", label: cmsPreparedByLabel, required: true, max: cmsPreparedByMax },
  ];
  function statusSelect(kind: CmsStatusKind, value: string, onChange: (value: string) => void, label: string, optional = false) { return <select aria-label={label} value={value} onChange={event => onChange(event.target.value)} disabled={busy || (datesNeedRepair && kind !== "network")}>{optional && <option value="">No change</option>}{cmsStatuses[kind].map(item => <option key={item}>{item}</option>)}</select>; }
  return <div className="cms-support">
    {(error || (!active && currentList?.error)) && <div className="adm-error" role="alert">{error || currentList?.error}</div>}
    {!active ? <section className="adm-panel cms-list-card" aria-label="Content updates">
      <div className="cms-toolbar"><div className="cms-list-heading"><h2>Content updates</h2><span className="cms-loading-status" role="status" aria-live="polite" data-loading={listLoading}>{listLoading ? "Loading updates…" : ""}</span></div><button className="adm-primary-btn" disabled={loading || listLoading} onClick={() => beginNew()}><Plus size={16}/>Add update</button></div>
      <div className="cms-filters"><label>Search<input maxLength={160} placeholder="Content, campaign or category" value={filters.search} onChange={e => { setFilters({ ...filters, search: e.target.value }); setPage(1); }}/></label><label>Country<select value={filters.country} onChange={e => { setFilters({ ...filters, country: e.target.value, location: "" }); setPage(1); }}><option value="">All countries</option>{countries.map(name => <option key={name} value={name}>{name}</option>)}</select></label><label>Location<select value={filters.location} onChange={e => { setFilters({ ...filters, location: e.target.value }); setPage(1); }}><option value="">All locations</option>{locations.map(name => <option key={name} value={name}>{name}</option>)}</select></label><label>Scheduling<select value={filters.status} onChange={e => { setFilters({ ...filters, status: e.target.value }); setPage(1); }}><option value="">All statuses</option>{["Scheduled", "Pending", "Failed", "Not required"].map(value => <option key={value}>{value}</option>)}</select></label><label>Playback status<select value={filters.playbackStatus} onChange={e => { setFilters({ ...filters, playbackStatus: e.target.value }); setPage(1); }}><option value="">All statuses</option>{cmsPlaybackStatuses.map(value => <option key={value}>{value}</option>)}</select></label><label>Playback from<input type="date" value={filters.start} onChange={e => { setFilters({ ...filters, start: e.target.value }); setPage(1); }}/></label><label>Playback to<input type="date" value={filters.end} onChange={e => { setFilters({ ...filters, end: e.target.value }); setPage(1); }}/></label><button type="button" className="adm-secondary-btn cms-clear-filters" onClick={() => { setFilters({ search: "", country: "", location: "", status: "", playbackStatus: "", start: "", end: "" }); setPage(1); }}>Clear filters</button></div>
      <div className="cms-table cms-update-table" aria-busy={listLoading}><table><thead><tr><th>Content / campaign</th><th>Category</th><th>Playback period</th><th title="Based on playback dates in GST. Device playback verification is recorded separately.">Playback status</th><th>Scheduling</th><th>Reports</th><th>Actions</th></tr></thead><tbody>{updates.map(row => <tr key={row.id}><td><strong>{row.contentName}</strong>{row.campaignName && <small>{row.campaignName}</small>}</td><td>{row.category}</td><td>{row.playbackStart} to {cmsPlaybackEndLabel(row.latestPlaybackEnd ?? row.playbackEnd)}{Boolean(row.differingPlaybackEnds) && <small>Default end {cmsPlaybackEndLabel(row.playbackEnd)} · {row.differingPlaybackEnds} {row.differingPlaybackEnds === 1 ? "screen" : "screens"} with different ends</small>}</td><td><span className="cms-playback-status" data-status={row.playbackStatus}>{row.playbackStatus}</span></td><td>{row.scheduled} / {row.screens} scheduled</td><td>{row.reports}</td><td><button className="adm-secondary-btn" disabled={busy || loading || listLoading} onClick={() => void open(row.id)}>View</button></td></tr>)}{!updates.length && <tr><td colSpan={7} className="cms-list-empty">{listLoading ? "Loading content updates…" : currentList?.error ? "Content updates unavailable." : "No content updates match these filters."}</td></tr>}</tbody></table></div>
      <div className="cms-toolbar cms-pagination"><span>{total !== undefined && <>{total} {total === 1 ? "update" : "updates"}</>}</span><div className="cms-actions"><button className="adm-secondary-btn" disabled={page === 1 || loading || listLoading} onClick={() => setPage(value => value - 1)}>Previous</button> <span>Page {page}</span> <button className="adm-secondary-btn" disabled={total === undefined || page * 25 >= total || loading} onClick={() => setPage(value => value + 1)}>Next</button></div></div>
    </section> : <>
      <div className="cms-toolbar">
        <button className="adm-secondary-btn" disabled={busy || Boolean(remarksDraft)} onClick={leave}><ArrowLeft size={16}/>Content updates</button>
        <div className="cms-actions">
          <span className="cms-loading-status" role="status" aria-live="polite" data-loading={loading}>{loading ? "Loading update…" : ""}</span>
          {!editing && record && <>
            <button className="adm-secondary-btn" disabled={busy} onClick={() => void open(record.id)} aria-label="Refresh content update"><RefreshCw size={16}/></button>
            <button className="adm-secondary-btn" disabled={busy || conflictingLinkedDates || withdrawn} onClick={editRecord}>Edit</button>
            <button className="adm-secondary-btn" disabled={busy || loading} onClick={() => beginNew(record)}>Duplicate</button>
            {reportsBlocked
              ? <button type="button" className="adm-secondary-btn" disabled>Preview PDF</button>
              : <a className="adm-secondary-btn" href={`/api/cms-support/pdf?id=${record.id}`} target="_blank" rel="noopener">Preview PDF</a>}
            <button className="adm-primary-btn" disabled={busy || loading || reportsBlocked} onClick={() => setFinalizeTarget({ id: record.id, version: record.version })}>Finalize report</button>
          </>}
        </div>
      </div>
      {!withdrawn && conflictingLinkedDates && <p className="adm-error" role="alert">The linked client requests disagree on playback dates. Review the linked requests before editing or finalizing this update.</p>}
      {!editing && !withdrawn && datesNeedRepair && <p className="adm-error" role="alert">Playback dates differ from the client request. Edit this update to restore the requested dates.</p>}
      {!editing && !withdrawn && missingPreparedBy && <p className="adm-error" role="alert">{cmsPreparedByReportError}</p>}
      {withdrawn && <p className="cms-hint" role="status">This content update is withdrawn. Its recorded details and historical reports are available for reference.</p>}
      {confirmation && <section className="adm-panel cms-confirm" aria-label="Confirm report"><h2>Finalize client report?</h2><p>This saves a fixed PDF of the current details and statuses. Later edits create a new revision. Nothing is sent automatically.</p><div className="cms-actions"><button className="adm-secondary-btn" disabled={busy} onClick={() => setFinalizeTarget(null)}>Cancel</button><button className="adm-primary-btn" disabled={busy} onClick={() => void finalize()}>{busy ? "Preparing…" : "Finalize report"}</button></div></section>}
      {editing ? <form onSubmit={event => void save(event)}>
        <fieldset disabled={busy} className="adm-panel cms-fieldset">
          <h2>{record ? "Edit content update" : duplicateSource ? "Duplicate content update" : "Add content update"}</h2>
          {duplicateSource && <p className="cms-hint">Copied from {duplicateSource.payload.contentName}. {draft.screens.length} {draft.screens.length === 1 ? "screen selected" : "screens selected"}. Enter new dates and record scheduling and playback for this update.</p>}
          {unavailableDuplicateScreens.length > 0 && <div role="alert" className="adm-error">
            <p>{unavailableDuplicateScreens.length} {unavailableDuplicateScreens.length === 1 ? "screen is" : "screens are"} no longer available. Remove or replace these screens before saving.</p>
            <button type="button" className="adm-secondary-btn" onClick={removeUnavailableScreens}>Remove unavailable screens ({unavailableDuplicateScreens.length})</button>
          </div>}
          {linkedPeriod && <p className="cms-hint">Playback dates follow the client request.</p>}
          {linkedPeriod && datesNeedRepair && <div>
            <p className="cms-hint">Restore {linkedPeriod.playbackStart} to {linkedPeriod.playbackEnd} and save. Record scheduling and verification again after saving the restored dates.</p>
            {draftDatesNeedRepair && <button type="button" className="adm-secondary-btn" onClick={() => setDraft(current => restoreCmsPlaybackPeriod(current, linkedPeriod))}>Restore request dates</button>}
          </div>}
          <div className="cms-fields">{inputs.map(input => {
            const isPlaybackEnd = input.key === "playbackEnd";
            const showOpenEndedHint = isPlaybackEnd && !linkedPeriod && !draft.playbackEnd;
            return <label key={input.key}>
              {showOpenEndedHint ? <span>{input.label} · <span id="cms-open-ended-hint" className="cms-hint">{cmsOpenEndedLabel}</span></span> : input.label}
              <input type={input.type || "text"} maxLength={input.max} required={input.required || input.key === "scheduledAt" && draft.screens.some(row => row.scheduling === "Scheduled")} readOnly={Boolean(linkedPeriod && input.type === "date") || (datesNeedRepair && input.key === "scheduledAt")} value={input.type === "datetime-local" ? localTime(draft[input.key]) : draft[input.key] || ""} onChange={event => field(input.key, input.type === "datetime-local" ? isoTime(event.target.value) : event.target.value)} min={isPlaybackEnd ? draft.playbackStart : undefined}
                aria-label={isPlaybackEnd ? input.label : undefined} aria-describedby={showOpenEndedHint ? "cms-open-ended-hint" : undefined}/>
              {isPlaybackEnd && <small>Default for screens without a custom playback end.</small>}
            </label>;
          })}</div>
          {draft.requestNotes && <p className="cms-request-notes"><strong>Request notes</strong><br/>{draft.requestNotes}</p>}
          <div className="cms-fields"><label>Client remarks (optional)<input maxLength={600} value={draft.remarks} onChange={event => field("remarks", event.target.value)}/></label><label>Internal notes (excluded from PDF)<input maxLength={1000} value={draft.internalNotes} onChange={event => field("internalNotes", event.target.value)}/></label></div>
          <div className="cms-fields"><label>Content image (optional)<input ref={imageInput} type="file" accept="image/jpeg,image/png,image/webp" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (!file) return; if (!file.size) { setError("This image is empty. Choose another file."); return; } if (file.size > 5 * 1024 * 1024) { setError("Choose an image up to 5 MB."); return; } const mime = cmsImageMime(file.name, file.type); if (!["image/jpeg", "image/png", "image/webp"].includes(mime)) { setError("Choose a JPG, PNG or WebP image."); return; } setImage(file.type === mime ? file : new File([file], file.name, { type: mime })); setImageAction("replace"); setError(""); }}/></label><label>Content video URL (optional)<input type="url" maxLength={4096} value={draft.videoUrl || ""} placeholder="https://example.com/content.mp4" onChange={event => field("videoUrl", event.target.value)}/></label></div>
          {duplicateSource && <div className="cms-actions">
            {duplicateSource.hasImage && !image && <button type="button" className="adm-secondary-btn" disabled={busy} onClick={() => void reuseSourceImage()}>{operation === "image" ? "Reusing image…" : "Reuse original image"}</button>}
            {duplicateSource.payload.videoUrl && !draft.videoUrl && <button type="button" className="adm-secondary-btn" onClick={() => field("videoUrl", duplicateSource.payload.videoUrl)}>Reuse original video link</button>}
          </div>}
          <ImagePreview file={image} source={record?.hasImage && imageAction === "keep" ? `/api/cms-support?id=${record.id}&image=1&v=${record.version}` : ""}/>{(image || record?.hasImage && imageAction !== "remove") && <button type="button" className="adm-secondary-btn" onClick={() => { setImage(null); setImageAction("remove"); }}>Remove image</button>}{imageAction !== "keep" && record && <button type="button" className="adm-secondary-btn" onClick={() => { setImage(null); setImageAction("keep"); }}>Undo image change</button>}
        </fieldset>
        <section className="adm-panel"><h2>Select screens</h2><div className="cms-filters"><label>Group<select disabled={busy} value={picker.group} onChange={event => setPicker({ ...picker, group: event.target.value })}><option value="">All groups</option>{entities.filter(item => item.type === "group").sort((a, b) => a.name.localeCompare(b.name)).map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label><label>Find screens<input value={picker.search} onChange={e => setPicker({ ...picker, search: e.target.value })} placeholder="Screen or location"/></label>{(["country", "region", "location"] as const).map(kind => <label key={kind}>{kind === "location" ? "Location" : kind === "region" ? "Region" : "Country"}<select disabled={busy} value={picker[kind]} onChange={e => setPicker({ ...picker, [kind]: e.target.value, ...(kind === "country" ? { region: "", location: "" } : kind === "region" ? { location: "" } : {}) })}><option value="">All</option>{entities.filter(item => item.type === (kind === "location" ? "store" : kind) && (kind === "region" ? !picker.country || item.parentId === picker.country : kind === "location" ? (!picker.region || item.parentId === picker.region) && (!picker.country || entities.find(region => region.id === item.parentId)?.parentId === picker.country) : true)).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>)}</div>
          <button type="button" className="adm-secondary-btn" disabled={busy || !available.length} onClick={() => addScreens(options.map(row => row.screen.id))}>{!options.length ? "No matching screens" : !available.length ? "All matching screens added" : `Add matching screens (${available.length})`}</button>
          {linkedScreens.size > 0 && <p className="cms-hint">Screens linked to the client request are required in this update.</p>}
          <div className="cms-picker"><div className="cms-picker-grid">{!options.length && <p className="cms-hint cms-picker-empty">No screens match this group and the selected filters.</p>}{options.map(({ screen, location, country }) => <label key={screen.id}><input type="checkbox" disabled={busy || (selected.has(screen.id) && linkedScreens.has(screen.id))} checked={selected.has(screen.id)} onChange={event => event.target.checked ? addScreens([screen.id]) : removeScreen(screen.id)}/><span><strong>{screen.name}</strong><small>{location?.name} · {country?.name}</small></span></label>)}</div></div>
        </section>
        <section className="adm-panel"><h2>Screen results ({draft.screens.length})</h2>{!draft.screens.length ? <p className="cms-hint">Select screens above to add their results.</p> : <>{resultSearchBar}
          <section className="cms-bulk-section" aria-label="Bulk update">
            <div className="cms-bulk-header">
              <h3 className="cms-result-section-title">Bulk Update</h3>
              <span className="cms-bulk-selection" role="status">{markedRows.length} {markedRows.length === 1 ? "screen" : "screens"} selected</span>
            </div>
            <div className="cms-bulk">
              {(Object.keys(cmsStatuses) as CmsStatusKind[]).map(kind => <label key={kind}>{kind === "network" ? "Network" : kind === "scheduling" ? "Scheduling" : "Playback"}{statusSelect(kind, bulk[kind], value => setBulk({ ...bulk, [kind]: value }), `Bulk ${kind}`, true)}</label>)}
              <label>Playback end<select aria-label="Bulk playback end" disabled={busy || draftDatesNeedRepair} value={bulk.playbackEndMode} onChange={event => setBulk({ ...bulk, playbackEndMode: event.target.value as BulkPlaybackEndMode })}>
                <option value="">No change</option><option value="campaign">Use campaign end</option><option value="date">Set date</option><option value="open">{cmsOpenEndedLabel}</option>
              </select></label>
              {bulk.playbackEndMode === "date" && <label>End date<input type="date" aria-label="Bulk playback end date" aria-invalid={invalidBulkEnd} disabled={busy || draftDatesNeedRepair} value={bulk.playbackEnd} onChange={event => setBulk({ ...bulk, playbackEnd: event.target.value })}/></label>}
              <label>Playback checked (GST)<input type="datetime-local" disabled={busy || datesNeedRepair} value={localTime(bulk.checkedAt)} onChange={e => setBulk({ ...bulk, checkedAt: isoTime(e.target.value) })}/></label>
              <button type="button" className="adm-secondary-btn" disabled={busy || Boolean(remarksDraft) || !markedRows.length || invalidBulkEnd || Boolean(bulk.playbackEndMode && draftDatesNeedRepair)} onClick={applyBulk}>Apply to {markedRows.length} {markedRows.length === 1 ? "row" : "rows"}</button>
            </div>
            {bulk.playbackEndMode === "date" && invalidBulkEnd && <p className="cms-hint" role="status">Choose a valid end date on or after playback start before applying.</p>}
          </section>
          {invalidScreenEnds > 0 && <p className="adm-error" role="alert">{invalidScreenEnds} {invalidScreenEnds === 1 ? "screen has" : "screens have"} an invalid playback end. Adjust the end dates or use the campaign end before saving.</p>}
          <div className="cms-table cms-results"><table>
            <thead><tr><th><label className="cms-select-all" title="Select all matching result rows"><input type="checkbox" disabled={busy || !resultRows.length} aria-label="Select all matching result rows" ref={element => { if (element) element.indeterminate = markedRows.length > 0 && markedRows.length < resultRows.length; }} checked={resultRows.length > 0 && markedRows.length === resultRows.length} onChange={e => setMarked(e.target.checked ? resultRows.map(row => row.screenId) : [])}/>All</label></th><th>Screen / location</th><th>Network</th><th>Scheduling</th><th>Playback</th><th>Playback end</th><th>Playback checked (GST)</th><th>Remarks</th><th/></tr></thead>
            <tbody>{!resultRows.length && <tr><td colSpan={9} className="cms-results-empty">No screens match these filters.</td></tr>}{resultRows.map(row => {
              const end = cmsScreenPlaybackEnd(draft, row);
              const invalidEnd = row.playbackEndOverride !== undefined && !validPlaybackEnd(row.playbackEndOverride, draft.playbackStart);
              return <tr key={row.screenId}>
                <td><input type="checkbox" disabled={busy} aria-label={`Select ${row.screenName}`} checked={markedRows.includes(row.screenId)} onChange={e => setMarked(value => e.target.checked ? [...value, row.screenId] : value.filter(id => id !== row.screenId))}/></td>
                <td data-label="Screen / location"><strong>{row.screenName}</strong><small>{row.location} · {row.region} · {row.country}</small></td>
                {(Object.keys(cmsStatuses) as CmsStatusKind[]).map(kind => <td key={kind} data-label={kind[0].toUpperCase() + kind.slice(1)}>{statusSelect(kind, row[kind], value => setDraft(current => ({ ...current, screens: current.screens.map(item => item.screenId === row.screenId ? { ...item, [kind]: value } : item) })), `${kind} for ${row.screenName}`)}</td>)}
                <td className="cms-screen-end" data-label="Playback end">
                  <div className="cms-end-input">
                    <input type="date" aria-label={`Playback end for ${row.screenName}`} aria-invalid={invalidEnd} min={draft.playbackStart || earliestPlaybackDate} max={latestPlaybackDate} disabled={busy || draftDatesNeedRepair} value={end} onChange={event => updateScreenEnd(row.screenId, event.target.value)}/>
                    <DropdownMenu modal={false}>
                      <DropdownMenuTrigger asChild><button type="button" className="cms-end-options" disabled={busy || draftDatesNeedRepair || Boolean(remarksDraft)} aria-label={`Playback end options for ${row.screenName}`} title="Playback end options"><Ellipsis size={17} aria-hidden="true"/></button></DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="cms-end-menu">
                        <DropdownMenuItem aria-label={`Use campaign end for ${row.screenName}`} disabled={row.playbackEndOverride === undefined} onSelect={() => updateScreenEnd(row.screenId, undefined)}>Use campaign end</DropdownMenuItem>
                        <DropdownMenuItem aria-label={`${cmsOpenEndedLabel} for ${row.screenName}`} disabled={row.playbackEndOverride === ""} onSelect={() => updateScreenEnd(row.screenId, "")}>{cmsOpenEndedLabel}</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                  {screenEndDetails(draft, row, playbackDay, true)}
                </td>
                <td data-label="Playback checked (GST)"><input type="datetime-local" aria-label={`Playback checked for ${row.screenName}`} required={row.playback === "Verified"} disabled={busy || datesNeedRepair} value={localTime(row.checkedAt)} onChange={e => setDraft(current => ({ ...current, screens: current.screens.map(item => item.screenId === row.screenId ? { ...item, checkedAt: isoTime(e.target.value) } : item) }))}/></td>
                <td className="cms-remarks-cell" data-label="Remarks"><button type="button" className="adm-secondary-btn" aria-label={`${row.remarks ? "Edit" : "Add"} remarks for ${row.screenName}`} disabled={busy || Boolean(remarksDraft)} onClick={event => { remarksTrigger.current = event.currentTarget; setRemarksDraft({ screenId: row.screenId, name: row.screenName, original: row.remarks, value: row.remarks }); }}>{row.remarks ? "Edit" : "Add"}</button>{row.remarks && <small title={row.remarks}>{row.remarks}</small>}</td>
                <td data-label="Remove"><button type="button" className="adm-secondary-btn" disabled={busy || linkedScreens.has(row.screenId)} onClick={() => removeScreen(row.screenId)}>Remove</button></td>
              </tr>;
            })}</tbody>
          </table></div></>}
        </section>
        <div className="cms-save"><button type="button" className="adm-secondary-btn" disabled={busy || Boolean(remarksDraft)} onClick={() => { if (remarksDraft) return; if (!record) { leave(); return; } if (dirty && !window.confirm("Discard unsaved content changes?")) return; else { setDraft(record.payload); setEditing(false); setImage(null); setImageAction("keep"); setError(""); } }}>Cancel</button><button type="submit" className="adm-primary-btn" disabled={busy || Boolean(remarksDraft) || !dirty || !draft.screens.length || invalidScreenEnds > 0 || draftDatesNeedRepair || conflictingLinkedDates || unavailableDuplicateScreens.length > 0}>{operation === "save" ? "Saving…" : "Save update"}</button></div>
      </form> : record && <>
        <section className="adm-panel">
          <h2>{record.payload.contentName}</h2>
          <div className="cms-view-fields">{inputs.filter(input => input.key !== "videoUrl" && (input.required || input.key === "scheduledAt" || input.key === "playbackEnd" || record.payload[input.key])).map(input => <div key={input.key}><span>{input.key === "playbackEnd" && record.payload.screens.some(row => cmsScreenPlaybackEnd(record.payload, row) !== record.payload.playbackEnd) ? "Campaign playback end" : input.label.replace(" (optional)", "").replace("(GST, optional)", "(GST)")}</span><strong>{input.key === "playbackEnd" ? cmsPlaybackEndLabel(record.payload.playbackEnd) : input.type === "datetime-local" ? cmsTime(record.payload[input.key]) : input.key === "resizedBy" && missingPreparedBy ? "Not recorded" : record.payload[input.key] || "Not recorded"}</strong></div>)}
            {record.payload.screens.some(row => cmsScreenPlaybackEnd(record.payload, row) !== record.payload.playbackEnd) && <div><span>Latest screen end</span><strong>{cmsPlaybackEndLabel(cmsLatestPlaybackEnd(record.payload))}</strong></div>}
          </div>
          {(record.hasImage || displayVideo) && <div className="cms-content-media" data-pair={Boolean(record.hasImage && displayVideo)}><ImagePreview file={null} source={record.hasImage ? `/api/cms-support?id=${record.id}&image=1&v=${record.version}` : ""}/>{displayVideo && <ContentVideo key={displayVideo} url={displayVideo} label={requestVideo ? "Submitted video" : "Video linked in new PDFs"}/>}</div>}
          {requestVideo && <div className="cms-actions">
            <a className="cms-video-link" href={requestVideo + "?download=1"}>Download submitted video</a>
            {reportVideo && <a className="cms-video-link" href={reportVideo} target="_blank" rel="noopener noreferrer">Open video linked in new PDFs</a>}
          </div>}
          {record.payload.requestNotes && <p className="cms-request-notes"><strong>Request notes</strong><br/>{record.payload.requestNotes}</p>}
          {record.payload.remarks && <p>Client remarks: {record.payload.remarks}</p>}
          {record.payload.internalNotes && <p>Internal notes: {record.payload.internalNotes}</p>}
          <div className="cms-last-edited">
            <p className="cms-hint">Last edited {cmsTime(record.updatedAt)} by {record.updatedBy}</p>
            <button type="button" className="adm-secondary-btn" ref={historyTrigger} disabled={busy || loading} onClick={() => void loadHistory(record.id)}><History size={16}/>Change history</button>
          </div>
        </section>
        <section className="adm-panel">
          <h2>Screen results ({record.payload.screens.length})</h2>{resultSearchBar}
          <div className="cms-table cms-view-results"><table>
            <thead><tr><th>Country / region</th><th>Location</th><th>Screen</th><th>Network</th><th>Scheduling</th><th>Playback</th><th>Playback end</th><th>Playback checked (GST)</th><th>Remarks</th></tr></thead>
            <tbody>{!resultRows.length && <tr><td colSpan={9} className="cms-results-empty">No screens match these filters.</td></tr>}{resultRows.map(row => <tr key={row.screenId}>
              <td data-label="Country / region">{row.country}<small>{row.region}</small></td>
              <td data-label="Location">{row.location}</td>
              <td data-label="Screen">{row.screenName}</td>
              {(["network", "scheduling", "playback"] as const).map(kind => <td key={kind} data-label={kind[0].toUpperCase() + kind.slice(1)}><span className="cms-status" data-status={row[kind]}>{row[kind]}</span></td>)}
              <td data-label="Playback end">{cmsPlaybackEndLabel(cmsScreenPlaybackEnd(record.payload, row))}{screenEndDetails(record.payload, row, playbackDay)}</td>
              <td data-label="Playback checked (GST)">{row.checkedAt ? cmsTime(row.checkedAt) : "—"}</td>
              <td data-label="Remarks">{row.remarks || "—"}</td>
            </tr>)}</tbody>
          </table></div>
        </section>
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
    {!editing && record && history?.recordId === record.id && <Dialog open onOpenChange={open => { if (!open) closeHistory(); }}>
      <DialogContent className="adm-dialog cms-history-dialog" onCloseAutoFocus={event => { event.preventDefault(); historyTrigger.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle>Change history</DialogTitle>
          <DialogDescription>Saved campaign detail changes since history became available, newest first.</DialogDescription>
        </DialogHeader>
        <div className="cms-history-entries" aria-busy={history.loading}>
          {history.entries.map(entry => <section className="cms-history-entry" key={entry.id}>
            <h3>Revised {cmsTime(entry.changedAt)}</h3>
            <p>By {entry.changedBy}</p>
            <table>
              <thead><tr><th scope="col">Field</th><th scope="col">Previous value</th><th scope="col">Revised value</th></tr></thead>
              <tbody>{entry.changes.map(change => <tr key={change.field}>
                <th scope="row">{historyFieldLabels[change.field] ?? change.field}</th>
                <td data-label="Previous value">{historyValue(change.field, change.previous)}</td>
                <td data-label="Revised value">{historyValue(change.field, change.revised)}</td>
              </tr>)}</tbody>
            </table>
          </section>)}
          {history.loading && <p role="status" className="cms-history-note">Loading change history…</p>}
          {!history.loading && !history.error && !history.entries.length && <p role="status" className="cms-history-note">No campaign detail changes recorded yet.</p>}
          {history.error && <p role="alert" className="adm-error">{history.error}</p>}
          {!history.loading && (history.error || history.nextCursor) && <div className="cms-history-actions">
            <button type="button" className="adm-secondary-btn" onClick={() => void loadHistory(record.id, history.nextCursor)}>{history.error ? "Retry" : "Load more"}</button>
          </div>}
        </div>
      </DialogContent>
    </Dialog>}
    {editing && remarksDraft && <Dialog open onOpenChange={open => { if (!open) setRemarksDraft(null); }}>
      <DialogContent className="adm-dialog cms-remarks-dialog" onCloseAutoFocus={event => { event.preventDefault(); remarksTrigger.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle>Screen remarks</DialogTitle>
          <DialogDescription>{remarksDraft.name}. These client remarks are included in the report after you save the content update.</DialogDescription>
        </DialogHeader>
        <form className="cms-remarks-form" onSubmit={saveRemarks}>
          <label>Client remarks<textarea autoFocus aria-label="Screen client remarks" aria-invalid={!validRemarks} maxLength={screenRemarksMax} rows={4} value={remarksDraft.value} disabled={busy} onChange={event => setRemarksDraft({ ...remarksDraft, value: event.target.value })} onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }}/></label>
          {!validRemarks && <p role="alert" className="cms-remarks-error">Enter a single-line remark of up to {screenRemarksMax} characters.</p>}
          <div className="cms-actions"><button type="button" disabled={busy} className="adm-secondary-btn" onClick={() => setRemarksDraft(null)}>Cancel remarks</button><button type="submit" disabled={busy || !validRemarks} className="adm-primary-btn">Save remarks</button></div>
        </form>
      </DialogContent>
    </Dialog>}
  </div>;
}
