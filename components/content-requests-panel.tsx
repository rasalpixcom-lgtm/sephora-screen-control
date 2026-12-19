"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { ArrowLeft, Check, Download, FileText, Film, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { bytesToHex } from "@noble/hashes/utils.js";
import { clientFetch } from "@/lib/client-fetch";
import { cmsPlaybackEndLabel } from "@/lib/cms-support";
import type { ContentRequestAssignee } from "@/lib/content-request-assignee";
import { pendingReviewNotes } from "@/lib/content-request-review-drafts";
import {
  automaticContentVideo, contentAssignmentMatch, contentAssignmentsChanged, contentVideoCandidates, groupContentVideosBySize,
  matchContentVideo, reviewContentAssignments, type ContentAsset, type ContentMediaFolder, type ContentRequest, type ContentRequestDraft, type ContentRequestReport, type ContentScreen,
} from "@/lib/content-requests";
import ContentRequestsMedia, { type ContentMediaData, videoSize } from "./content-requests-media";
import "./content-requests.css";

type RequestData = { requests: ContentRequest[]; screens: ContentScreen[]; groups: { id: string; name: string }[]; hasMore?: boolean };
type Draft = ContentRequestDraft & { id: string; version?: string };
type Picker = { group: string; country: string; region: string; location: string; search: string };
const emptyPicker = (): Picker => ({ group: "", country: "", region: "", location: "", search: "" });
const statuses = { draft: "Draft", submitted: "Submitted", in_review: "In review", changes_requested: "Changes requested", scheduled: "Scheduled", complete: "Complete" };
const matches = { ready: "Ready", missing: "No video selected", mismatch: "Size does not match", unknown: "Screen or video size unknown", unavailable: "Video unavailable" };
const progressNames = { pending: "Pending", scheduled: "Scheduled", verified: "Verified", skipped: "Skipped", failed: "Needs attention" };
const dateTime = (value: string) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Dubai" }).format(new Date(value));
const playbackPeriod = (request: ContentRequest) => request.playbackStart || request.playbackEnd ? `${request.playbackStart || "Not set"} to ${request.playbackEnd || "Not set"}` : "Playback dates not set";
const verifiedPlaybackCount = (request: ContentRequest) => request.targets.filter(target => target.playbackVerified ?? (target.progress === "verified")).length;

class RequestResponseError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

async function json(url: string, options?: RequestInit) {
  const response = await clientFetch(url, options);
  options?.signal?.throwIfAborted();
  if (response.status === 401) { window.location.replace("/login"); throw new RequestResponseError(401, "Sign in again."); }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new RequestResponseError(response.status, data?.error || "The request could not be completed.", typeof data?.code === "string" ? data.code : undefined);
  }
  return response.json();
}
function draftFrom(request: ContentRequest): Draft {
  if (request.correctionDraft) return { ...request.correctionDraft, id: request.id, version: request.version };
  return { id: request.id, version: request.version, campaignName: request.campaignName, folderId: request.folderId, playbackStart: request.playbackStart, playbackEnd: request.playbackEnd, mode: request.mode, notes: request.notes,
    targets: request.targets.map(({ screen, assetId, autoMatch }) => ({ screenId: screen.id, assetId, ...(autoMatch !== undefined && { autoMatch }) })) };
}
function writeWasSaved(request: ContentRequest, draft: Draft, action: "save" | "submit", fingerprint: string | null) {
  if (request.id !== draft.id || request.version === draft.version) return false;
  if (action === "submit" && request.assignmentFingerprint !== fingerprint) return false;
  const persisted = action === "save"
    ? request.editable && (request.status === "draft" ? draftFrom(request) : request.correctionDraft)
    : request.status !== "draft" && request.status !== "changes_requested" && draftFrom(request);
  return Boolean(persisted && persisted.campaignName === draft.campaignName.trim() && persisted.folderId === draft.folderId &&
    persisted.notes === draft.notes.replace(/\r\n/g, "\n").trim() && persisted.mode === draft.mode &&
    persisted.playbackStart === draft.playbackStart && persisted.playbackEnd === draft.playbackEnd &&
    persisted.targets.length === draft.targets.length && persisted.targets.every((target, index) =>
      target.screenId === draft.targets[index].screenId && target.assetId === draft.targets[index].assetId &&
      (action === "submit" || target.autoMatch === draft.targets[index].autoMatch)));
}
function createRequestId() {
  // getRandomValues is available on the HTTP LAN test site.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function choices(screens: ContentScreen[], key: "country" | "region" | "location") {
  const ids = new Map<string, string>();
  for (const screen of screens) if (screen[`${key}Id`]) ids.set(screen[`${key}Id`], screen[key]);
  return [...ids].sort((a, b) => a[1].localeCompare(b[1]));
}

export default function ContentRequestsPanel({ admin = false, adminAccountId, clientId, view = "requests", onBusyChange }: {
  admin?: boolean; view?: "requests" | "media";
  adminAccountId?: string; clientId?: string;
  onBusyChange?: (value: boolean) => void;
}) {
  const [data, setData] = useState<RequestData>({ requests: [], screens: [], groups: [] });
  const [loadedQuery, setLoadedQuery] = useState<string | null>(null);
  const [media, setMedia] = useState<ContentMediaData>({ assets: [], folders: [], maxBytes: 0, chunkBytes: 0 });
  const [loadedMediaScope, setLoadedMediaScope] = useState<string>();
  const [mediaIssue, setMediaIssue] = useState<{ scope: string; message: string } | null>(null);
  const [mediaRevision, setMediaRevision] = useState(0);
  const [libraryFolder, setLibraryFolder] = useState("");
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [uploading, setUploading] = useState(false);
  const [showMediaLibrary, setShowMediaLibrary] = useState(false), [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null), [editingDraft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState<ContentRequest | null>(null), [page, setPage] = useState(1);
  const [picker, setPicker] = useState<Picker>(emptyPicker), [listSearch, setListSearch] = useState(""), [statusFilter, setStatusFilter] = useState("");
  const [startingSoon, setStartingSoon] = useState(false);
  const [reportList, setReportList] = useState<{ id: string; reports?: ContentRequestReport[]; error?: string } | null>(null);
  const listQuery = new URLSearchParams({ page: String(page), search: listSearch, status: statusFilter, ...(startingSoon && { starts: "soon" }) }).toString();
  const showingCurrentResults = loadedQuery === listQuery;
  const [bulkAssetId, setBulkAssetId] = useState("");
  const [reviewNoteDraft, setReviewNoteDraft] = useState<string | null>(null), [showIncomplete, setShowIncomplete] = useState(false), [acknowledgedIncomplete, setAcknowledgedIncomplete] = useState<string | null>(null);
  const [inventoryStale, setInventoryStale] = useState(false);
  const [reassignment, setReassignment] = useState<{ version: string; uploaders: ContentRequestAssignee[] } | null>(null);
  const [assigneeId, setAssigneeId] = useState("");
  const pending = useRef(false), draftForm = useRef<HTMLFormElement>(null);
  const refresh = useRef<AbortController | null>(null);
  const finalReportsSection = useRef<HTMLDetailsElement>(null);
  const finalReportsRequest = useRef<AbortController | null>(null);
  const loadRequest = useRef<{ controller: AbortController; purpose: "list" | "edit" } | null>(null);
  const canEditReviewNote = Boolean(admin && saved && !saved.orphanedDraft && saved.status !== "complete" && !saved.historicalCmsOnly);
  const savedReviewNote = saved?.reviewNote ?? "";
  const reviewNote = canEditReviewNote ? reviewNoteDraft ?? savedReviewNote : savedReviewNote;
  const reviewNoteDirty = canEditReviewNote && reviewNote !== savedReviewNote;
  const reviewDraftKey = (requestId: string) => admin && adminAccountId && clientId
    ? JSON.stringify([adminAccountId, clientId, requestId]) : null;
  const activeReviewDraftKey = saved ? reviewDraftKey(saved.id) : null;
  const dirty = Boolean(editingDraft && JSON.stringify(editingDraft) !== JSON.stringify(saved ? draftFrom(saved) : null)) || reviewNoteDirty;
  const locked = busy || uploading;
  const confirmLeave = useCallback(() => {
    if (locked || (dirty && !window.confirm("Discard unsaved request changes?"))) return false;
    if (reviewNoteDirty) {
      if (activeReviewDraftKey) pendingReviewNotes.delete(activeReviewDraftKey);
      setReviewNoteDraft(null);
    }
    return true;
  }, [activeReviewDraftKey, dirty, locked, reviewNoteDirty]);
  const libraryOpen = view === "media" || (admin && showMediaLibrary);
  const mediaScope = libraryOpen ? libraryFolder : editingDraft ? editingDraft.folderId ?? "" : "metadata";
  const mediaError = mediaIssue?.scope === mediaScope ? mediaIssue.message : "";
  const mediaLoaded = loadedMediaScope === mediaScope && !mediaError;
  const mediaAvailability = mediaError ? "Videos unavailable" : "Loading videos…";
  const assignmentDataReady = !libraryOpen && mediaLoaded && !inventoryStale;
  const assignmentAvailability = inventoryStale ? loading ? "Refreshing screens…" : "Screens unavailable" : mediaAvailability;
  const reloadMedia = () => {
    setMediaIssue(null); setLoadedMediaScope(undefined); setMediaRevision(value => value + 1);
  };
  const linkedScreens = useMemo(() => new Set(saved?.targets.filter(target => target.cmsId).map(target => target.screen.id)), [saved?.targets]);
  const schedulingStarted = linkedScreens.size > 0;
  const byScreen = useMemo(() => new Map(data.screens.map(screen => [screen.id, screen])), [data.screens]);
  const readyAssets = useMemo(() => assignmentDataReady ? media.assets.filter(asset => asset.status === "ready" && !asset.archiveState) : [], [assignmentDataReady, media.assets]);
  const videosBySize = useMemo(() => groupContentVideosBySize(readyAssets), [readyAssets]);
  const draft = useMemo(() => {
    if (!editingDraft) return null;
    const canAutoMatch = editingDraft.folderId && assignmentDataReady && !uploading;
    return { ...editingDraft, targets: editingDraft.targets.map(target => {
      if (!target.autoMatch || linkedScreens.has(target.screenId)) return target;
      const assetId = canAutoMatch ? automaticContentVideo(byScreen.get(target.screenId), videosBySize) : null;
      return { ...target, assetId };
    }) };
  }, [editingDraft, assignmentDataReady, uploading, linkedScreens, byScreen, videosBySize]);
  useEffect(() => { onBusyChange?.(locked); }, [locked, onBusyChange]);
  const load = useCallback(async (purpose: "list" | "edit" = "list") => {
    loadRequest.current?.controller.abort();
    const controller = new AbortController();
    loadRequest.current = { controller, purpose };
    const { signal } = controller;
    setLoading(true);
    try {
      const requests = await json(`/api/content-requests?${listQuery}`, { signal, cache: "no-store" });
      if (signal.aborted) return;
      setData(requests); setLoadedQuery(listQuery); setInventoryStale(false);
      if (purpose === "list") setError("");
    } catch (cause) {
      if (signal.aborted) return;
      const message = cause instanceof Error ? cause.message : "Could not load content requests.";
      setError(current => purpose === "edit" && current ? current : message);
    }
    finally { if (!signal.aborted) { loadRequest.current = null; setLoading(false); } }
  }, [listQuery]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 200);
    return () => { window.clearTimeout(timer); loadRequest.current?.controller.abort(); };
  }, [load]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const path = mediaScope ? `/api/content-media?folder=${encodeURIComponent(mediaScope)}` : "/api/content-media";
    void json(path, { signal, cache: "no-store" }).then((result: ContentMediaData) => {
      if (signal.aborted) return;
      setMedia({ ...result, folders: result.folders ?? [] }); setLoadedMediaScope(mediaScope); setMediaIssue(null);
    }).catch(cause => {
      if (!signal.aborted) setMediaIssue({ scope: mediaScope, message: cause instanceof Error ? cause.message : "Could not load videos." });
    });
    return () => controller.abort();
  }, [mediaScope, mediaRevision]);
  useEffect(() => () => {
    refresh.current?.abort();
    finalReportsRequest.current?.abort();
  }, []);
  useUnsavedWork(dirty, locked);
  function updateDraft(change: Partial<Draft>) {
    setDraft(current => current ? { ...current, ...change } : current);
    setAcknowledgedIncomplete(null); setNotice("");
  }
  function cancelRefresh() {
    if (!refresh.current) return;
    refresh.current.abort();
    refresh.current = null;
    setRefreshing(false);
  }
  function resetFinalReports() {
    finalReportsRequest.current?.abort();
    setReportList(null);
  }
  function open(request: ContentRequest) {
    if (!confirmLeave()) return;
    cancelRefresh();
    const key = reviewDraftKey(request.id);
    const retainedNote = key ? pendingReviewNotes.get(key) ?? null : null;
    if (key && retainedNote === request.reviewNote) pendingReviewNotes.delete(key);
    setReassignment(null);
    resetFinalReports();
    setSelectedId(request.id); setSaved(request); setDraft(null); setReviewNoteDraft(retainedNote === request.reviewNote ? null : retainedNote);
    setError(""); setNotice(""); setShowIncomplete(false); setAcknowledgedIncomplete(null);
  }

  async function loadFinalReports(id: string) {
    finalReportsRequest.current?.abort();
    const controller = new AbortController();
    finalReportsRequest.current = controller;
    setReportList({ id });
    try {
      const { reports } = await json(`/api/content-requests?reports=${encodeURIComponent(id)}`, { signal: controller.signal, cache: "no-store" });
      if (!controller.signal.aborted) setReportList({ id, reports });
    } catch (error) {
      if (!controller.signal.aborted) setReportList({ id, error: error instanceof Error ? error.message : "Could not load final reports." });
    } finally {
      if (finalReportsRequest.current === controller) finalReportsRequest.current = null;
    }
  }

  async function changeReportSharing(report: ContentRequestReport) {
    if (!saved || locked || pending.current) return;
    if (!report.shared && !window.confirm("Share this finalized PDF with the client uploader assigned to this request?")) return;
    const action = report.shared ? "unshareReport" : "shareReport";
    cancelRefresh();
    pending.current = true; setBusy(true); setError("");
    try {
      const { request } = await json("/api/content-requests", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, id: saved.id, version: saved.version, reportId: report.id }) });
      setSaved(request);
      setData(current => ({ ...current, requests: current.requests.map(item => item.id === request.id ? request : item) }));
      await loadFinalReports(saved.id);
    } catch (error) { setError(error instanceof Error ? error.message : "Could not update this request."); }
    finally { pending.current = false; setBusy(false); }
  }
  function leave() {
    if (!confirmLeave()) return;
    cancelRefresh();
    resetFinalReports();
    setSelectedId(null); setSaved(null); setDraft(null); setReviewNoteDraft(null); setError(""); setNotice(""); setShowIncomplete(false); setAcknowledgedIncomplete(null);
    void load();
  }
  function create() {
    if (locked) return;
    cancelRefresh();
    setSelectedId(null); setSaved(null); setDraft({ id: createRequestId(), campaignName: "", playbackStart: "", playbackEnd: "", mode: "replace", notes: "", targets: [] });
    setPicker(emptyPicker()); setBulkAssetId(""); setNotice(""); setShowIncomplete(false); setAcknowledgedIncomplete(null);
    reloadInventory();
  }
  function reloadInventory() {
    setInventoryStale(true);
    setError("");
    void load("edit");
  }
  function cancelInventoryRefresh() {
    const request = loadRequest.current;
    if (request?.purpose !== "edit") return;
    request.controller.abort();
    loadRequest.current = null;
    setLoading(false);
  }
  function cancelEdit() {
    if (!saved) { leave(); return; }
    if (dirty && !window.confirm("Discard unsaved request changes?")) return;
    cancelInventoryRefresh();
    setDraft(null);
    setError("");
  }
  function editRequest() {
    if (!saved?.editable || draft || locked) return;
    cancelRefresh();
    resetFinalReports();
    setDraft(draftFrom(saved));
    setPicker(emptyPicker());
    setBulkAssetId("");
    reloadInventory();
  }
  function updateReviewNote(value: string) {
    const nextDraft = value === savedReviewNote ? null : value;
    setReviewNoteDraft(nextDraft);
    if (activeReviewDraftKey) {
      if (nextDraft === null) pendingReviewNotes.delete(activeReviewDraftKey);
      else pendingReviewNotes.set(activeReviewDraftKey, nextDraft);
    }
  }
  function reconcileReviewNote(request: ContentRequest, keepDraft: boolean) {
    const key = reviewDraftKey(request.id);
    if (key && (!keepDraft || pendingReviewNotes.get(key) === request.reviewNote)) pendingReviewNotes.delete(key);
    setReviewNoteDraft(current => keepDraft && current !== request.reviewNote ? current : null);
  }
  function acceptRequest(request: ContentRequest, { keepUnsavedReviewNote = false } = {}) {
    cancelInventoryRefresh();
    setSaved(request);
    setReassignment(null);
    setSelectedId(request.id); setDraft(null); setAcknowledgedIncomplete(null); setShowIncomplete(false);
    reconcileReviewNote(request, keepUnsavedReviewNote);
  }
  async function refreshRequest() {
    if (!saved || draft || locked || pending.current || refresh.current) return;
    const controller = new AbortController();
    refresh.current = controller;
    setRefreshing(true); setError("");
    try {
      const { request } = await json(`/api/content-requests?id=${encodeURIComponent(saved.id)}`, { signal: controller.signal, cache: "no-store" }) as { request: ContentRequest };
      if (controller.signal.aborted) return;
      setSaved(request);
      if (request.version !== saved.version) setReassignment(null);
      reconcileReviewNote(request, true);
      if (request.status !== "draft" && finalReportsSection.current?.open) await loadFinalReports(request.id);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not refresh this request.");
    } finally {
      if (!controller.signal.aborted) {
        refresh.current = null;
        setRefreshing(false);
      }
    }
  }
  async function refreshAssignments(message: string) {
    setError(message);
    setInventoryStale(true);
    setAcknowledgedIncomplete(null);
    setShowIncomplete(true);
    reloadMedia();
    await load("edit");
  }
  async function save(action: "save" | "submit") {
    if (!draft || pending.current || uploading || (action === "submit" && !fingerprint)) return;
    if (outsideFolder > 0) { setError("Replace or clear videos outside this request's folder before saving."); return; }
    if (action === "submit" && !draftForm.current?.reportValidity()) return;
    if (action === "submit" && !draft.targets.length) { setError("Select at least one screen."); return; }
    if (action === "submit" && incompleteCount && !incompleteConfirmed) { setShowIncomplete(true); setError("Review the screens without a matching video before submitting."); return; }
    const submissionReview = action === "submit" ? {
      assignmentFingerprint: fingerprint,
      ...(incompleteConfirmed && { incompleteAcknowledgement: acknowledgedIncomplete }),
    } : {};
    pending.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const { request } = await json("/api/content-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...draft, ...submissionReview }) }).catch(async cause => {
        if (cause instanceof RequestResponseError && cause.code === contentAssignmentsChanged) throw cause;
        const uncertain = !(cause instanceof RequestResponseError) || cause.status >= 500;
        if (!uncertain && cause.status !== 409) throw cause;
        const saved = await json(`/api/content-requests?id=${encodeURIComponent(draft.id)}`, { cache: "no-store" }).catch(() => null);
        if (saved?.request && writeWasSaved(saved.request, draft, action, fingerprint)) return saved;
        if (!uncertain) throw cause;
        throw new Error(`Could not confirm the ${action === "submit" ? "submission" : "save"}. Try the same action again to check before discarding your changes.`);
      });
      acceptRequest(request);
      setError("");
      setNotice(action === "submit" ? "Request submitted for review." : "Draft saved.");
    } catch (cause) {
      if (cause instanceof RequestResponseError && cause.code === contentAssignmentsChanged) await refreshAssignments(cause.message);
      else setError(cause instanceof Error ? cause.message : "Could not save this request.");
    }
    finally { pending.current = false; setBusy(false); }
  }
  async function review(status: "in_review" | "changes_requested" | "releaseCms") {
    if (!saved || pending.current || uploading) return;
    if (status !== "in_review" && !reviewNote.trim()) { setError("Add a note explaining the changes needed."); return; }
    cancelRefresh();
    pending.current = true; setBusy(true); setError("");
    try {
      const change = status === "releaseCms" ? { action: "releaseCms", expectedScreenIds: saved.releasableCmsScreenIds } : { action: "review", status };
      const result = await json("/api/content-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...change, id: saved.id, version: saved.version, reviewNote }) });
      acceptRequest(result.request);
      setNotice(status === "in_review" ? "Request marked in review." : status === "releaseCms"
        ? "Pending screens released for correction. Your note is visible to the client."
        : "Changes requested. Your note is visible to the client.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update this review."); }
    finally { pending.current = false; setBusy(false); }
  }
  async function chooseAssignee() {
    if (!saved || locked || pending.current) return;
    cancelRefresh();
    pending.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const result = await json(`/api/content-requests?assignees=${encodeURIComponent(saved.id)}`, { cache: "no-store" }) as {
        version: string; ownerId: string; uploaders: ContentRequestAssignee[];
      };
      if (result.version !== saved.version) throw new Error("This request changed elsewhere. Refresh it before reassigning.");
      setAssigneeId("");
      setReassignment({ version: result.version, uploaders: result.uploaders.filter(user => user.id !== result.ownerId) });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not load available uploaders."); }
    finally { pending.current = false; setBusy(false); }
  }
  async function reassign() {
    if (!saved || !reassignment || !assigneeId || locked || pending.current) return;
    cancelRefresh();
    pending.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const result = await json("/api/content-requests", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reassign", id: saved.id, version: reassignment.version, assigneeId }),
      });
      if (result.draftTransferred) {
        setData(current => ({ ...current, requests: current.requests.filter(row => row.id !== saved.id) }));
        setSelectedId(null);
        setSaved(null);
        void load();
      } else {
        setSaved(result.request);
        reconcileReviewNote(result.request, true);
      }
      setReassignment(null);
      setNotice("Request reassigned.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not reassign this request."); }
    finally { pending.current = false; setBusy(false); }
  }
  async function createCms() {
    if (!saved || pending.current || uploading) return;
    cancelRefresh();
    pending.current = true; setBusy(true); setError("");
    try {
      const result = await json("/api/content-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "cms", id: saved.id, version: saved.version }) });
      acceptRequest(result.request, { keepUnsavedReviewNote: true });
      setNotice("CMS drafts are ready. Open CMS Support to record scheduling and verify playback.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not create CMS drafts."); }
    finally { pending.current = false; setBusy(false); }
  }
  const selectedScreens = new Set(draft?.targets.map(target => target.screenId) || []);
  const countryScreens = data.screens.filter(screen => !picker.country || screen.countryId === picker.country);
  const regionScreens = countryScreens.filter(screen => !picker.region || screen.regionId === picker.region);
  const filteredScreens = data.screens.filter(screen =>
    (!picker.group || screen.groupIds.includes(picker.group)) && (!picker.country || screen.countryId === picker.country) &&
    (!picker.region || screen.regionId === picker.region) && (!picker.location || screen.locationId === picker.location) &&
    [screen.name, screen.location, screen.region, screen.country, videoSize(screen.width, screen.height)].join(" ").toLowerCase().includes(picker.search.trim().toLowerCase()));
  const available = filteredScreens.filter(screen => !selectedScreens.has(screen.id));
  const byAsset = useMemo(() => new Map(mediaLoaded ? media.assets.map(asset => [asset.id, asset]) : []), [media.assets, mediaLoaded]);
  const canCreateCms = saved?.targets.some(target =>
    target.assetId && target.match === "ready" && !target.cmsId && !target.archived);
  const canReassign = !saved?.historicalCmsOnly && (saved?.status === "changes_requested" || saved?.orphanedDraft);
  const releasableCmsScreenIds = new Set(saved?.releasableCmsScreenIds);
  function addScreens(ids: string[]) {
    if (!editingDraft || inventoryStale || locked) return;
    const selected = new Set(editingDraft.targets.map(target => target.screenId));
    const incoming = [...new Set(ids)].filter(id => !selected.has(id));
    if (editingDraft.targets.length + incoming.length > 500) { setError("Select up to 500 screens per request."); return; }
    updateDraft({ targets: [...editingDraft.targets, ...incoming.map(screenId => ({
      screenId, assetId: null, ...(editingDraft.folderId && { autoMatch: true }),
    }))] });
    setError("");
  }
  function chooseVideoFolder(folderId: string) {
    if (!editingDraft || locked || schedulingStarted) return;
    const targets = editingDraft.targets.map(target => folderId && !target.assetId && target.autoMatch === undefined
      ? { ...target, autoMatch: true } : target);
    reloadMedia();
    updateDraft({ folderId: folderId || undefined, targets });
    setBulkAssetId(""); setShowIncomplete(false); setError("");
  }
  const screenSizes = new Set(draft?.targets.map(target => {
    const screen = byScreen.get(target.screenId);
    return videoSize(screen?.width ?? null, screen?.height ?? null);
  }));
  const bulkAssets = draft?.folderId ? readyAssets.filter(asset => screenSizes.has(videoSize(asset.width, asset.height))) : readyAssets;
  const bulkAsset = bulkAssets.find(asset => asset.id === bulkAssetId);
  const outsideFolderScreens = new Set(draft?.folderId && mediaLoaded ? draft.targets
    .filter(target => target.assetId && !linkedScreens.has(target.screenId) && !byAsset.has(target.assetId))
    .map(target => target.screenId) : []);
  const outsideFolder = outsideFolderScreens.size;
  const bulkMatches = bulkAsset ? draft?.targets.filter(({ screenId }) => {
    if (linkedScreens.has(screenId)) return false;
    const screen = byScreen.get(screenId);
    return screen && matchContentVideo(screen, bulkAsset) === "ready";
  }) ?? [] : [];
  const unassignedMatches = bulkMatches.filter(target => !target.assetId && target.autoMatch !== false);
  const outsideFolderMatches = bulkMatches.filter(target => outsideFolderScreens.has(target.screenId));
  function applyVideoToScreens(targets: ContentRequestDraft["targets"]) {
    if (!editingDraft || locked || !bulkAsset || !targets.length) return;
    const screenIds = new Set(targets.map(target => target.screenId));
    updateDraft({ targets: editingDraft.targets.map(target => screenIds.has(target.screenId) ? { screenId: target.screenId, assetId: bulkAsset.id } : target) });
    setError("");
    setNotice(`Video assigned to ${screenIds.size} ${screenIds.size === 1 ? "screen" : "screens"}.`);
  }
  const { warningCount: incompleteCount, fingerprint } = assignmentDataReady && draft ? reviewContentAssignments(draft, byScreen, byAsset, linkedScreens)
    : { warningCount: 0, fingerprint: null };
  const incompleteConfirmed = fingerprint !== null && acknowledgedIncomplete === fingerprint;
  const requests = showingCurrentResults ? data.requests : [];
  const skipped = saved?.targets.filter(target => target.progress === "skipped").length ?? 0;
  const onAsset = (asset: ContentAsset) => {
    if (asset.archiveState) {
      const markArchived = (request: ContentRequest): ContentRequest => request.targets.some(target => target.assetId === asset.id)
        ? { ...request, targets: request.targets.map(target => target.assetId === asset.id ? { ...target, archived: true } : target) }
        : request;
      setData(current => ({ ...current, requests: current.requests.map(markArchived) }));
      setSaved(current => current && markArchived(current));
    }
    setMedia(current => ({ ...current, assets: [asset, ...current.assets.filter(item => item.id !== asset.id)] }));
  };
  const onDiscard = (assetId: string) => setMedia(current => ({ ...current, assets: current.assets.filter(item => item.id !== assetId) }));
  const mediaData = mediaLoaded ? media : { ...media, assets: [], maxBytes: 0, storage: undefined };
  const uploadPanel = <ContentRequestsMedia data={mediaData} onAsset={onAsset} folder={draft?.folderId} compact disabled={busy || Boolean(mediaError)} loading={!mediaLoaded && !mediaError} onBusyChange={setUploading}/>;
  const messages = <>{error && <div className="cr-message cr-error" role="alert">{error}</div>}{notice && <div className="cr-message cr-success" role="status">{notice}</div>}</>;
  const mediaFailure = mediaError && <div className="cr-message cr-error" role="alert">{mediaError} <button type="button" className="adm-secondary-btn" disabled={locked} onClick={reloadMedia}>Retry loading videos</button></div>;

  if (libraryOpen) return <div className="content-requests">
    {admin && <div className="cr-toolbar">
      <button type="button" className="adm-secondary-btn" disabled={locked} onClick={() => { if (!locked) setShowMediaLibrary(false); }}><ArrowLeft size={16}/>All requests</button>
      <button type="button" className="adm-secondary-btn" disabled={locked || (!mediaLoaded && !mediaError)} onClick={reloadMedia}><RefreshCw size={16}/>Refresh</button>
    </div>}
    {messages}
    {mediaFailure}
    <section className="adm-panel cr-panel"><ContentRequestsMedia data={mediaData} onAsset={onAsset} onDiscard={onDiscard} disabled={busy}
      folder={libraryFolder} onFolderChange={setLibraryFolder} onFolderCreated={(folder: ContentMediaFolder) => {
        setMedia(current => ({ ...current, folders: [...current.folders.filter(item => item.id !== folder.id), folder].sort((a, b) => a.name.localeCompare(b.name)) }));
        setLibraryFolder(folder.id);
      }} onOpenRequest={admin ? async id => {
        if (locked || pending.current) return;
        pending.current = true;
        setBusy(true); setError("");
        try { const { request } = await json(`/api/content-requests?id=${encodeURIComponent(id)}`, { cache: "no-store" }); open(request); setShowMediaLibrary(false); }
        catch (cause) { setError(cause instanceof Error ? cause.message : "Could not open request."); }
        finally { pending.current = false; setBusy(false); }
      } : undefined} onBusyChange={value => {
        setUploading(value);
        if (!value) reloadMedia();
      }} loading={!mediaLoaded && !mediaError} manage={admin}/></section>
  </div>;
  return <div className="content-requests" aria-busy={busy}>
    {messages}
    {!selectedId && !draft ? <section className="adm-panel cr-panel">
      <div className="cr-toolbar"><div><h2>{admin ? "Client requests" : "Your content requests"}</h2><p>{admin ? "Review client submissions and prepare CMS updates." : "Submit videos and track scheduling for your selected screens."}</p></div><div className="cr-actions"><button className="adm-secondary-btn" type="button" disabled={loading || locked} onClick={() => void load()}><RefreshCw size={16}/>Refresh</button>{admin ? <button type="button" className="adm-secondary-btn" disabled={loading || locked} onClick={() => { setShowMediaLibrary(true); void load(); }}><Film size={16}/>Media library</button> : <button className="adm-primary-btn" type="button" disabled={loading || locked} onClick={create}><Plus size={16}/>New request</button>}</div></div>
      <div className="cr-list-filters"><label>Search requests<div className="cr-search-input"><Search size={16}/><input type="search" maxLength={200} value={listSearch} onChange={event => { setLoading(true); setPage(1); setListSearch(event.target.value); }} placeholder="Campaign or request notes"/></div></label><label>Status<select value={statusFilter} onChange={event => { setLoading(true); setPage(1); setStatusFilter(event.target.value); }}><option value="">All statuses</option>{Object.entries(statuses).map(([id, name]) => <option key={id} value={id}>{admin && id === "draft" ? "Drafts needing reassignment" : name}</option>)}</select></label></div>
      <label className="cr-check-label"><input type="checkbox" checked={startingSoon} onChange={event => { setLoading(true); setPage(1); setStartingSoon(event.target.checked); }}/> Starting in the next 7 days</label>
      <div className="cr-request-list">{requests.map(request => <button className="cr-request-card" type="button" key={request.id} disabled={loading || locked} onClick={() => open(request)}><div><strong>{request.campaignName || "Untitled draft"}</strong><span>{playbackPeriod(request)}</span><small>{request.targets.length} screens · {verifiedPlaybackCount(request)} playback verified</small></div><span className="cr-status" data-status={request.status}>{statuses[request.status]}</span></button>)}{!requests.length && (loading || showingCurrentResults) && <p className="cr-empty">{loading ? "Loading requests…" : "No requests match these filters."}</p>}</div>
      {(page > 1 || (showingCurrentResults && data.hasMore)) && <div className="cr-toolbar cr-pagination">
        <span className="cr-hint">Page {page}</span>
        <div className="cr-actions">
          <button type="button" className="adm-secondary-btn" disabled={loading || locked || page === 1} onClick={() => { setLoading(true); setPage(current => current - 1); }}>Previous</button>
          <button type="button" className="adm-secondary-btn" disabled={loading || locked || !showingCurrentResults || !data.hasMore} onClick={() => { setLoading(true); setPage(current => current + 1); }}>Next</button>
        </div>
      </div>}
    </section> : <>
      <div className="cr-toolbar"><button type="button" className="adm-secondary-btn" disabled={locked} onClick={leave}><ArrowLeft size={16}/>All requests</button><div className="cr-actions">{saved && <span className="cr-status" data-status={saved.status}>{saved.orphanedDraft ? "Draft · uploader unavailable" : statuses[saved.status]}</span>}{saved?.editable && !draft && <button type="button" className="adm-primary-btn" disabled={locked} onClick={editRequest}>Edit request</button>}{!draft && <button type="button" className="adm-secondary-btn" disabled={refreshing || loading || locked} onClick={() => void refreshRequest()}><RefreshCw size={16}/>{refreshing ? "Refreshing…" : "Refresh status"}</button>}</div></div>
      {draft ? <form ref={draftForm} onSubmit={event => { event.preventDefault(); void save("submit"); }}>
        <fieldset disabled={locked} className="adm-panel cr-panel cr-fieldset"><h2>{saved ? "Edit request" : "New content request"}</h2>{schedulingStarted && <p className="cr-hint">Some screens still have a linked CMS draft. You can update notes and other screens. The video folder, linked assignments and playback dates are locked.</p>}<div className="cr-fields"><label>Campaign name<input value={draft.campaignName} disabled={schedulingStarted} required maxLength={160} onChange={event => updateDraft({ campaignName: event.target.value })}/></label>
          <label>Video folder<select value={draft.folderId ?? ""} disabled={schedulingStarted} onChange={event => chooseVideoFolder(event.target.value)}><option value="">All folders</option>{media.folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</select>
          </label>
          <label>Playback from<input type="date" required disabled={schedulingStarted} value={draft.playbackStart} onChange={event => updateDraft({ playbackStart: event.target.value })}/></label><label>Playback to<input type="date" required disabled={schedulingStarted} min={draft.playbackStart || undefined} value={draft.playbackEnd} onChange={event => updateDraft({ playbackEnd: event.target.value })}/></label><label>Playback mode<select disabled={schedulingStarted} value={draft.mode} onChange={event => updateDraft({ mode: event.target.value as Draft["mode"] })}><option value="replace">Replace current content</option><option value="rotation">Add to rotation</option></select></label><label className="cr-wide">Notes for the team<textarea maxLength={600} value={draft.notes} rows={3} onChange={event => updateDraft({ notes: event.target.value })}/></label></div></fieldset>
        <section className="adm-panel cr-panel"><h2>Select screens</h2><div className="cr-picker-filters"><label>Group<select value={picker.group} disabled={locked} onChange={event => setPicker(current => ({ ...current, group: event.target.value }))}><option value="">All groups</option>{data.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label><label>Country<select value={picker.country} disabled={locked} onChange={event => setPicker(current => ({ ...current, country: event.target.value, region: "", location: "" }))}><option value="">All countries</option>{choices(data.screens, "country").map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label><label>Region / city<select value={picker.region} disabled={locked} onChange={event => setPicker(current => ({ ...current, region: event.target.value, location: "" }))}><option value="">All regions</option>{choices(countryScreens, "region").map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label><label>Location<select value={picker.location} disabled={locked} onChange={event => setPicker(current => ({ ...current, location: event.target.value }))}><option value="">All locations</option>{choices(regionScreens, "location").map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label></div>
          <div className="cr-picker-toolbar"><label className="cr-search">Find screens<input type="search" maxLength={200} placeholder="Screen, location, country or size" value={picker.search} disabled={locked} onChange={event => setPicker(current => ({ ...current, search: event.target.value }))}/></label><button type="button" className="adm-secondary-btn" disabled={locked || inventoryStale || !available.length} onClick={() => addScreens(available.map(screen => screen.id))}>Add matching ({available.length})</button><button type="button" className="adm-secondary-btn" disabled={locked || !Object.values(picker).some(Boolean)} onClick={() => setPicker(emptyPicker())}>Clear filters</button></div>
          <p className="cr-hint" role="status">{filteredScreens.length} matching · {draft.targets.length} selected</p><div className="cr-screen-picker">{filteredScreens.map(screen => <label key={screen.id} className="cr-screen-choice"><input type="checkbox" disabled={locked || inventoryStale || linkedScreens.has(screen.id)} checked={selectedScreens.has(screen.id)} onChange={event => event.target.checked ? addScreens([screen.id]) : updateDraft({ targets: draft.targets.filter(target => target.screenId !== screen.id) })}/><span><strong>{screen.name}</strong><small>{[screen.location, screen.region, screen.country].filter(Boolean).join(" · ")}</small><small>{videoSize(screen.width, screen.height)}</small></span></label>)}{!filteredScreens.length && <p className="cr-empty">No screens match these filters.</p>}</div>
        </section>
        {mediaFailure}
        <section className="adm-panel cr-panel">{uploadPanel}</section>
        <section className="adm-panel cr-panel">
          <div className="cr-toolbar"><h2>Videos for selected screens</h2><span className="cr-hint" role="status">{assignmentDataReady ? `${draft.targets.length - incompleteCount} of ${draft.targets.length} ready` : assignmentAvailability}</span></div>
          {inventoryStale && !loading && <button type="button" className="adm-secondary-btn" disabled={locked} onClick={reloadInventory}>Retry loading screens</button>}
          {draft.targets.length > 1 && bulkAssets.length > 0 && <>
            <div className="cr-picker-toolbar cr-bulk-assignment">
              <label>Video for matching screens
                <select value={bulkAsset?.id ?? ""} disabled={locked} onChange={event => setBulkAssetId(event.target.value)}>
                  <option value="">Choose a video</option>
                  {bulkAssets.map(asset => <option key={asset.id} value={asset.id}>{asset.name} · {videoSize(asset.width, asset.height)}</option>)}
                </select>
              </label>
              <button type="button" className="adm-secondary-btn" disabled={locked || !unassignedMatches.length} onClick={() => applyVideoToScreens(unassignedMatches)}>
                {unassignedMatches.length === 1 ? "Apply to 1 screen" : unassignedMatches.length ? `Apply to ${unassignedMatches.length} screens` : "Apply to matching screens"}
              </button>
              {outsideFolder > 0 && <button type="button" className="adm-secondary-btn" disabled={locked || !outsideFolderMatches.length} onClick={() => applyVideoToScreens(outsideFolderMatches)}>
                {outsideFolderMatches.length ? `Replace ${outsideFolderMatches.length} outside-folder ${outsideFolderMatches.length === 1 ? "assignment" : "assignments"}` : "Replace outside-folder assignments"}
              </button>}
            </div>
            <p className="cr-hint" role="status">
              {bulkAsset && !unassignedMatches.length
                ? "No unassigned screens can use this video."
                : "Applies to unassigned screens with the same resolution. Screens you cleared stay blank."}
            </p>
          </>}
          {outsideFolder > 0 && <p className="cr-error-text" role="alert">Replace or clear the {outsideFolder} assignments outside this folder, or choose the previous folder.</p>}
          {assignmentDataReady && draft.folderId && draft.targets.length > 0 && !bulkAssets.length && <p className="cr-hint">This folder has no ready videos matching the selected screens.</p>}
          <div className="cr-target-list">{draft.targets.map(target => {
          const linked = linkedScreens.has(target.screenId);
          const screen = linked ? saved?.targets.find(item => item.screen.id === target.screenId)?.screen : byScreen.get(target.screenId);
          if (!screen) return <div className="cr-target-row" key={target.screenId}><p>{inventoryStale ? assignmentAvailability : "Screen unavailable. Remove it before saving."}</p><button type="button" className="adm-secondary-btn" disabled={locked || inventoryStale || linked} onClick={() => updateDraft({ targets: draft.targets.filter(row => row.screenId !== target.screenId) })}>Remove</button></div>;
           const asset = byAsset.get(target.assetId || ""), match = contentAssignmentMatch(screen, asset, target.assetId);
          const candidates = contentVideoCandidates(screen, videosBySize);
          const assign = (assetId: string | null) => {
            if (!editingDraft) return;
            updateDraft({ targets: editingDraft.targets.map(row => row.screenId === screen.id
              ? { screenId: screen.id, assetId, ...(assetId === null && { autoMatch: false }) } : row) });
          };
          const options = draft.folderId ? candidates : readyAssets;
          const showsCurrent = target.assetId && !options.some(item => item.id === target.assetId);
          const outside = outsideFolderScreens.has(target.screenId);
          const previousName = asset?.name ?? saved?.targets.find(item => item.screen.id === screen.id)?.assetName;
          const resolutionWarning = screen.resolutionWarning ?? (draft.folderId && !target.assetId && candidates.length && !screen.hasSavedPlaybackResolution
            ? "Playback resolution is estimated. Confirm it before assigning a video." : undefined);
          const resolutionWarningId = resolutionWarning ? `cr-resolution-${encodeURIComponent(screen.id)}` : undefined;
          return <article key={screen.id} className="cr-target-row">
            <div className="cr-target-screen">
              <strong>{screen.name}</strong><small>{[screen.location, screen.region, screen.country].filter(Boolean).join(" · ")}</small><span>{videoSize(screen.width, screen.height)}</span>
              {resolutionWarning && <small className="cr-resolution-warning" id={resolutionWarningId}>{resolutionWarning}</small>}
            </div>
            <div className="cr-target-assignment">
               <label>Video for {screen.name}<select value={target.assetId || ""} aria-describedby={resolutionWarningId} disabled={locked || linked || !assignmentDataReady} onChange={event => assign(event.target.value || null)}>
                <option value="">{assignmentDataReady ? "Choose a video" : assignmentAvailability}</option>
                {options.map(item => <option key={item.id} value={item.id}>{item.name} · {videoSize(item.width, item.height)}</option>)}
                {showsCurrent && <option value={target.assetId!} disabled>{previousName || "Previously selected video"}{asset?.archiveState ? " · Archived" : outside ? " · Outside selected folder" : ""}</option>}
              </select></label>
              {!target.assetId && candidates.length === 1 && <div className="cr-suggestion"><span>Suggested: {candidates[0].name}</span><button type="button" className="adm-secondary-btn" disabled={locked || linked} onClick={() => assign(candidates[0].id)}><Check size={14}/>Use video</button></div>}
              {!target.assetId && candidates.length > 1 && <small>{candidates.length} videos match this screen size.</small>}
              {assignmentDataReady && <span className="cr-status" data-status={match}>{outside ? "Outside selected folder" : target.autoMatch && match === "ready" ? "Auto-assigned" : draft.folderId && match === "missing" && candidates.length === 0 ? "No matching video" : matches[match]}</span>}
              {target.autoMatch && asset && !linked && <button type="button" className="adm-secondary-btn" disabled={locked} aria-label={`Keep video for ${screen.name}`} onClick={() => assign(asset.id)}>Keep video</button>}
            </div>
            <button type="button" className="adm-icon-btn" disabled={locked || linked} aria-label={`Remove ${screen.name}`} onClick={() => updateDraft({ targets: draft.targets.filter(row => row.screenId !== screen.id) })}><Trash2 size={16}/></button>
          </article>;
        })}{!draft.targets.length && <p className="cr-empty">Select screens above, then choose their videos.</p>}</div></section>
        {showIncomplete && incompleteCount > 0 && <section className="cr-message cr-warning" role="alert"><strong>{incompleteCount} screens need attention.</strong><p>Missing videos, unknown sizes and size mismatches will be visible to the team. They cannot become ready CMS drafts until resolved.</p><label className="cr-check-label"><input type="checkbox" checked={incompleteConfirmed} disabled={locked} onChange={event => setAcknowledgedIncomplete(event.target.checked ? fingerprint : null)}/>Submit these screens with the issues shown above</label></section>}
        <div className="cr-save"><button type="button" className="adm-secondary-btn" disabled={locked} onClick={cancelEdit}>Cancel</button><button type="button" className="adm-secondary-btn" disabled={locked} onClick={() => void save("save")}>{busy ? "Saving…" : "Save draft"}</button><button type="submit" className="adm-primary-btn" disabled={locked || !assignmentDataReady || !draft.targets.length}>{busy ? "Saving…" : "Submit request"}</button></div>
      </form> : saved && <>
        <section className="adm-panel cr-panel"><div className="cr-toolbar"><h2>{saved.campaignName || "Untitled draft"}</h2><span className="cr-hint">Updated {dateTime(saved.updatedAt)} GST</span></div>{saved.correctionDraft && <p className="cr-hint">You have a private correction draft. Select Edit request to continue before submitting it to your team.</p>}<dl className="cr-details"><div><dt>Playback period</dt><dd>{playbackPeriod(saved)}</dd></div><div><dt>Playback mode</dt><dd>{saved.mode === "replace" ? "Replace current content" : "Add to rotation"}</dd></div><div><dt>Screens</dt><dd>{saved.targets.length}{skipped > 0 && ` · ${skipped} skipped`}</dd></div><div><dt>Verified playback</dt><dd>{verifiedPlaybackCount(saved)} of {saved.targets.length}</dd></div></dl>{saved.notes && <div className="cr-note"><strong>Request notes</strong><p>{saved.notes}</p></div>}{saved.reviewNote && <div className="cr-note"><strong>Team feedback</strong><p>{saved.reviewNote}</p></div>}</section>
        {saved.status !== "draft" && <section className="adm-panel cr-panel">
          <details ref={finalReportsSection} key={saved.id} onToggle={event => { if (event.currentTarget.open) void loadFinalReports(saved.id); }}>
            <summary>Final PDFs</summary>
            {reportList?.id === saved.id && (reportList.error ? <p role="alert" className="cr-error-text">{reportList.error}</p> : !reportList.reports ? <p>Loading reports…</p> : reportList.reports.length ?
              <ul>{reportList.reports.map(report => <li key={report.id} className="cr-actions">
                <a className="adm-secondary-btn" href={`/api/content-requests?id=${encodeURIComponent(saved.id)}&reportId=${encodeURIComponent(report.id)}`} download><Download size={15}/>{report.name || "Final report"} · Revision {report.revision}</a>
                {admin && <button type="button" className="adm-secondary-btn" disabled={locked} onClick={() => void changeReportSharing(report)}>{report.shared ? "Stop sharing" : "Share with client"}</button>}
              </li>)}</ul> : <p>{admin ? "No finalized PDFs are available for this request." : "No reports have been shared yet."}</p>)}
          </details>
        </section>}
        <section className="adm-panel cr-panel">
          <h2>Screen progress</h2>
          <div className="cr-target-list">{saved.targets.map(target => <article className="cr-target-row cr-target-view" key={target.screen.id}>
            <div className="cr-target-screen">
              <strong>{target.screen.name}</strong>
              <small>{[target.screen.location, target.screen.region, target.screen.country].filter(Boolean).join(" · ")}</small>
              <span>{videoSize(target.screen.width, target.screen.height)}</span>
              {target.screen.resolutionWarning && <small className="cr-resolution-warning">{target.screen.resolutionWarning}</small>}
            </div>
            <div className="cr-target-assignment">
              <strong>{target.assetName || "No video selected"}</strong>
              <div className="cr-actions">
                <span className="cr-status" data-status={target.match}>{matches[target.match]}</span>
                <span className="cr-status" data-status={target.progress}>{progressNames[target.progress]}</span>
                {target.playbackVerified && target.progress !== "verified" && <span className="cr-status" data-status="verified">Playback verified</span>}
              </div>
              {target.cmsPlaybackEnd !== undefined && <small>CMS playback end · {cmsPlaybackEndLabel(target.cmsPlaybackEnd)}{target.cmsPlaybackEndOverridden &&
                (!target.cmsPlaybackEnd || (saved.playbackEnd && target.cmsPlaybackEnd > saved.playbackEnd) ? " · Extended" : " · Custom screen date")}</small>}
              {admin && releasableCmsScreenIds.has(target.screen.id) && <small>Can be released for correction</small>}
            </div>
            <div className="cr-actions">
              {target.assetId && (target.videoAvailable ?? (target.match !== "unavailable")) && <a className="adm-secondary-btn" download href={`/api/content-media/${encodeURIComponent(target.assetId)}?download=1`}><Download size={15}/>Video</a>}
              {admin && target.cmsId && <a className="adm-secondary-btn" href={`/admin/cms-support?id=${encodeURIComponent(target.cmsId)}`}><FileText size={15}/>CMS update</a>}
            </div>
          </article>)}</div>
        </section>
        {admin && <section className="adm-panel cr-panel">
          <h2>{saved.orphanedDraft ? "Recover draft" : "Review request"}</h2>
          {saved.historicalCmsOnly && <p className="cr-hint">This request contains only historical CMS updates.</p>}
          {saved.orphanedDraft
            ? <p className="cr-hint">The current uploader no longer has access to this client. Assign the draft to an enabled uploader so it can be finished or cleared.</p>
            : canEditReviewNote && <label>Note visible to the client<textarea maxLength={600} rows={3} disabled={locked} value={reviewNote} onChange={event => updateReviewNote(event.target.value)}/></label>}
          <div className="cr-actions cr-review-actions">
            {!saved.orphanedDraft && <>
              <button type="button" className="adm-secondary-btn" disabled={locked || saved.status === "in_review" || saved.status === "complete" || saved.historicalCmsOnly || saved.status === "changes_requested"} onClick={() => void review("in_review")}>Start review</button>
              <button type="button" className="adm-secondary-btn" disabled={locked || !reviewNote.trim() || saved.status === "complete" || saved.historicalCmsOnly} onClick={() => void review("changes_requested")}>Request changes</button>
              {releasableCmsScreenIds.size > 0 && <button type="button" className="adm-secondary-btn" disabled={locked || !reviewNote.trim()} onClick={() => void review("releaseCms")}>
                Release {releasableCmsScreenIds.size} pending {releasableCmsScreenIds.size === 1 ? "screen" : "screens"} for correction
              </button>}
              <button type="button" className="adm-primary-btn" disabled={locked || saved.status === "changes_requested" || saved.historicalCmsOnly || !canCreateCms} onClick={() => void createCms()}>Create CMS drafts</button>
            </>}
            {canReassign && !reassignment && <button type="button" className="adm-secondary-btn" disabled={locked} onClick={() => void chooseAssignee()}>{saved.orphanedDraft ? "Reassign draft" : "Reassign request"}</button>}
          </div>
          {canReassign && reassignment && <div className="cr-note">
            {reassignment.uploaders.length ? <label>Client Uploader<select value={assigneeId} disabled={locked} onChange={event => setAssigneeId(event.target.value)}>
              <option value="">Choose an uploader</option>
              {reassignment.uploaders.map(user => <option key={user.id} value={user.id}>{user.name} ({user.email})</option>)}
            </select></label> : <p>No other enabled Client Uploaders are assigned to this client.</p>}
            <div className="cr-actions cr-review-actions">
              <button type="button" className="adm-secondary-btn" disabled={locked} onClick={() => setReassignment(null)}>Cancel</button>
              <button type="button" className="adm-primary-btn" disabled={locked || !assigneeId} onClick={() => void reassign()}>Confirm reassignment</button>
            </div>
          </div>}
          {!saved.orphanedDraft && <p className="cr-hint">Scheduling and playback progress follow the linked updates in CMS Support.</p>}
        </section>}
      </>}
    </>}
  </div>;
}
