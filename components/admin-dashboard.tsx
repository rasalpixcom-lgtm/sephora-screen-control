"use client";



import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clientFetch, workspaceRequestHeaders } from "@/lib/client-fetch";

import Link from "next/link";

import { Activity as ActivityIcon, ArrowLeft, ArrowUpRight, ClipboardList, Copy, Download, Ellipsis, FileText, Globe2, LayoutDashboard, Layers3, Map, MapPin, Menu, Monitor, Plus, RefreshCw, Search, Settings2, Trash2, X, ArrowLeftRight } from "lucide-react";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";

import type { Activity, Display, Entity, EntityType, InventoryDeletePreview, LocationPhoto, Member } from "@/lib/store";

import { ThemeToggle } from "@/components/theme-toggle";

import "./admin-dashboard.css";
import ClientLogo from "@/components/client-logo";
import GroupScreenAssignment from "@/components/group-screen-assignment";
import SignOut from "@/components/sign-out";
import ChangePassword from "@/components/change-password";
import MonitorLinkPanel from "@/components/monitor-link-panel";
import ActivityPanel from "@/components/activity-panel";
import LocationPicker from "@/components/location-picker";
import PreviewReportsPanel from "@/components/preview-reports-panel";
import MaintenanceReportPanel from "@/components/maintenance-report-panel";
import CmsSupportPanel from "@/components/cms-support-panel";
import ContentRequestsPanel from "@/components/content-requests-panel";
import EmailAlertPanel from "@/components/email-alert-panel";
import WhatsAppAlertPanel from "@/components/whatsapp-alert-panel";
import SettingsTabs from "@/components/settings-tabs";
import { ScreenPhotoInput, ScreenPhotoView, type PhotoDraft } from "@/components/screen-photo";
import { LocationPhotosInput, LocationPhotosView, type LocationPhotoDraft } from "@/components/location-photos";
import OnSignScreenFilters, { useOnSignScreenFilters } from "@/components/onsign-screen-filters";
import { matchesOnSignScreen } from "@/lib/onsign-screen-filters";
import OnSignPlayerPicker from "@/components/onsign-player-picker";
import ScreenDetailsDownload from "@/components/screen-details-download";
import OnSignScreenDetails from "@/components/onsign-screen-details";
import { rememberScreenListPosition, updateScreenListFilters, useRestoreScreenListPosition, useScreenListNavigation, type ScreenListFilterChanges } from "@/components/screen-list-navigation";
import { screenInventoryRows } from "@/lib/screen-inventory-report";
import { LocationDetailsInput, LocationDetailsView } from "@/components/location-details";
import type { LocationDetails, LocationDetailFields } from "@/lib/location-details";
import { screenTypes } from "@/lib/screen-type";
import { locationCountsByCountry, locationCountsByRegion } from "@/lib/location-filters";
import type { SharedGeographyPlace, SharedPlaceType } from "@/lib/shared-geography";



type State = { locationDetails: Record<string, LocationDetails>; entities: Entity[]; members: Member[]; locationPhotos: LocationPhoto[]; display: Display; activity: Activity[] };

export type Section = "dashboard" | "screens" | "countries" | "regions" | "locations" | "groups" | "activity" | "cms-support" | "content-requests" | "reports" | "settings";

const empty: State = { locationDetails: {}, entities: [], members: [], locationPhotos: [], display: { selection: {}, autoAdvance: true, intervalSeconds: 10, updatedAt: "" }, activity: [] };

const sectionNames: Record<Section, string> = { dashboard: "Dashboard", screens: "Screens", countries: "Countries", regions: "Regions", locations: "Locations", groups: "Groups", activity: "Activity", "cms-support": "CMS Support", "content-requests": "Content Requests", reports: "Reports", settings: "Settings" };

const typeNames: Record<EntityType, string> = { country: "Country", region: "Region", store: "Location", screen: "Screen", group: "Group" };

const metricLabels: Record<EntityType, string> = { country: "Countries", region: "Regions", store: "Locations", screen: "Screens", group: "Groups" };

const metricPaths: Record<EntityType, string> = { country: "/admin/countries", region: "/admin/regions", store: "/admin/locations", screen: "/admin/screens", group: "/admin/groups" };

const navigation = [

  { id: "dashboard", icon: LayoutDashboard }, { id: "screens", icon: Monitor },

  { id: "countries", icon: Globe2 }, { id: "regions", icon: Map },

  { id: "locations", icon: MapPin }, { id: "groups", icon: Layers3 },

  { id: "activity", icon: ClipboardList },
  { id: "cms-support", icon: FileText },
  { id: "content-requests", icon: FileText },
  { id: "reports", icon: FileText },

  { id: "settings", icon: Settings2 },

] as const;



function parentNames(item: Entity, entities: Entity[]) {

  const first = entities.find((candidate) => candidate.id === item.parentId);

  const second = entities.find((candidate) => candidate.id === first?.parentId);

  const third = entities.find((candidate) => candidate.id === second?.parentId);

  return [first?.name, second?.name, third?.name].filter(Boolean).join(" · ");

}



export default function AdminDashboard({ section, accountEmail, accountId, screenDetails, clientId = "sephora", clientName = "Sephora", clientLogoKey, canManageSystem = false }: { section: Section; accountEmail: string | null; accountId?: string; clientId?: string; clientName?: string; clientLogoKey?:string|null; screenDetails?: { screen: Entity; location: string }; canManageSystem?: boolean }) {

  const [state, setState] = useState<State>(empty);
  const [usersRefreshKey, setUsersRefreshKey] = useState(0);

  const [loading, setLoading] = useState(true);

  const [error, setError] = useState("");

  const [busy, setBusy] = useState(false);
  const [downloadingScreens, setDownloadingScreens] = useState(false);
  const [screenReportError, setScreenReportError] = useState("");
  const saving = useRef(false);
  const reading = useRef(false);
  const revision = useRef(0);
  // Give editing routes their own documents so their beforeunload guards
  // also run on Back and Forward.
  const NavigationLink = screenDetails || section === "cms-support" || section === "content-requests" ? "a" : Link;

  const screenNavigation = useScreenListNavigation(section === "screens" ? clientId : null);
  const screenTable = useRef<HTMLDivElement>(null);
  const setScreenFilters = (changes: ScreenListFilterChanges) => updateScreenListFilters(clientId, changes);
  const [inventorySearch, setInventorySearch] = useState("");
  const search = section === "screens" ? screenNavigation.search : inventorySearch;
  const setSearch = section === "screens" ? (search: string) => setScreenFilters({ search }) : setInventorySearch;
  const screenFilters = screenNavigation.geography;
  const needsPlaybackResolution = screenNavigation.needsPlaybackResolution;
  const isScreenList = section === "screens" && !screenDetails;
  const [screenPath, setScreenPath] = useState({countryId: "", regionId: ""});

  const [editor, setEditor] = useState<{ type: EntityType; item?: Entity } | null>(null);
  const addingScreen = editor?.type === "screen" && !editor.item;
  const editingLocation = editor?.type === "store" && !!editor.item;
  const sharedDestinationType = editor?.type === "screen" ? "store" : editingLocation ? "region" : null;
  const [sharedPlaces, setSharedPlaces] = useState<SharedGeographyPlace[] | null>(null);
  const [sharedPlacesUnavailable, setSharedPlacesUnavailable] = useState(false);
  const [locationSource, setLocationSource] = useState<"shared" | "client">("shared");
  const hasSharedDestinations = sharedPlaces?.some(place => place.type === sharedDestinationType);
  const usingSharedLocations = !!sharedDestinationType && locationSource === "shared" && !!hasSharedDestinations;
  const loadingSharedLocations = !!sharedDestinationType && locationSource === "shared" && sharedPlaces === null;

  const [photoDraft, setPhotoDraft] = useState<PhotoDraft>({ file: null, remove: false });
  const [locationDetailDraft, setLocationDetailDraft] = useState<LocationDetailFields>({});
  const [locationDetailInitial, setLocationDetailInitial] = useState<LocationDetailFields>({});
  const [locationDetailVersion, setLocationDetailVersion] = useState<string | null>(null);
  const [viewLocation, setViewLocation] = useState<Entity | null>(null);
  const [locationPhotoDraft, setLocationPhotoDraft] = useState<LocationPhotoDraft[]>([]);
  const [locationPhotoInitial, setLocationPhotoInitial] = useState<LocationPhoto[]>([]);
  const [draft, setDraft] = useState({ name: "", shortName: "", parentId: "", liveUrl: "", onsignPlayerId: "", screenType: "" });

  const [groupId, setGroupId] = useState<string | null>(null);
  const [duplicateDraft, setDuplicateDraft] = useState<{ source: Entity; name: string } | null>(null);
  const duplicateNameInput = useRef<HTMLInputElement>(null);
  const openingCopy = useRef(false);


  const [deleteTarget, setDeleteTarget] = useState<(Pick<Entity, "id" | "name" | "type"> & InventoryDeletePreview) | null>(null);

  const entities = state.entities;
  const countryLocationCounts = useMemo(() => locationCountsByCountry(entities), [entities]);
  const regionLocationCounts = useMemo(() => locationCountsByRegion(entities), [entities]);

  const byType = useCallback((type: EntityType) => entities.filter((item) => item.type === type), [entities]);

  const currentWall = state.display.selection.screenIds === null ? "No screens selected" : [state.display.selection.countryId, state.display.selection.regionId, state.display.selection.storeId, state.display.selection.groupId]

    .map((id) => entities.find((item) => item.id === id)?.name).filter(Boolean).join(" / ") || "All locations";



  const load = useCallback(async () => {
    if (reading.current || saving.current) return;
    reading.current = true;
    const startedAt = revision.current;

    try {

      const endpoint = isScreenList ? "/api/state?activity=none&includePlaybackResolution=1" : "/api/state?activity=none";
      const response = await clientFetch(endpoint, { cache: "no-store" });

      if (response.status === 401) { window.location.replace("/login?next=/admin"); return; }
      const next = await response.json() as State & { error?: string };

      if (!response.ok) throw new Error(next.error || "Could not load inventory.");

      if (startedAt === revision.current) { setState(next); setError(""); setUsersRefreshKey((value) => value + 1); }

    } catch (cause) { if (startedAt === revision.current) setError(cause instanceof Error ? cause.message : "Could not load inventory."); }

    finally { reading.current = false; setLoading(false); }

  }, [isScreenList]);

  useEffect(() => { if (!screenDetails) void Promise.resolve().then(load); }, [load, screenDetails]);
  useEffect(() => { if (!busy && error) duplicateNameInput.current?.focus(); }, [busy, error]);

  useEffect(() => {
    if (!sharedDestinationType) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await clientFetch("/api/geography", { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("Could not load shared locations.");
        const { places } = await response.json() as { places: SharedGeographyPlace[] };
        if (!controller.signal.aborted) setSharedPlaces(places);
      } catch {
        if (!controller.signal.aborted) {
          setSharedPlaces([]);
          setSharedPlacesUnavailable(true);
        }
      }
    })();
    return () => controller.abort();
  }, [sharedDestinationType]);



  async function mutate(body: Record<string, unknown>, photo?: PhotoDraft, locationPhotos?: LocationPhotoDraft[]) {
    if (saving.current) return false;
    saving.current = true;
    revision.current++;

    setBusy(true); setError("");

    try {

      const form = photo?.file || locationPhotos?.some(item => item.file) ? new FormData() : null;
      if (form && photo?.file) { form.set("metadata", JSON.stringify(body)); form.set("photo", photo.file); }
      if (form && locationPhotos) {
        form.set("metadata", JSON.stringify(body));
        locationPhotos.forEach((item, index) => { if (item.file) form.set(`locationPhoto${index}`, item.file); });
      }
      const endpoint = body.action === "group-members" ? "/api/state?action=group-members"
        : isScreenList ? "/api/state?includePlaybackResolution=1" : "/api/state";
      const response = await clientFetch(endpoint, { method: "POST", ...(form ? { headers: locationPhotos ? { "X-Location-Photos": "1" } : undefined, body: form } : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });

      if (response.status === 401) { window.location.replace("/login?next=/admin"); return; }
      const next = await response.json() as State & { error?: string; duplicatedGroupId?: string };

      if (!response.ok) throw new Error(next.error || "Could not save.");

      setState(next); return next;

    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save."); return false; }

    finally { saving.current = false; setBusy(false); }

  }

  function closeEditor() { setEditor(null); setPhotoDraft({ file: null, remove: false }); setLocationPhotoDraft([]); setLocationPhotoInitial([]); }

  function openEditor(type: EntityType, item?: Entity) {

    setError("");
    if (type === "screen" || (type === "store" && item)) {
      setLocationSource(item ? "client" : "shared");
      setSharedPlaces(null);
      setSharedPlacesUnavailable(false);
    }

    setPhotoDraft({ file: null, remove: false });
    const savedLocationPhotos = item?.type === "store" ? state.locationPhotos.filter(photo => photo.locationId === item.id) : [];
    const savedLocationDetails = item ? state.locationDetails[item.id]?.fields || {} : {};
    setLocationDetailDraft(savedLocationDetails);
    setLocationDetailInitial(savedLocationDetails);
    setLocationDetailVersion(item ? state.locationDetails[item.id]?.version || null : null);
    setLocationPhotoInitial(savedLocationPhotos);
    setLocationPhotoDraft(savedLocationPhotos.map(({ id, label }) => ({ id, label })));
    setDraft({ name: item?.name || "", shortName: item?.shortName || "", parentId: item?.parentId || "", liveUrl: item?.liveUrl || "", onsignPlayerId: item?.onsignPlayerId || "", screenType: item?.screenType || "" });

    const store = entities.find(entity => entity.id === item?.parentId && entity.type === "store");
    const region = entities.find(entity => entity.id === (type === "store" ? item?.parentId : store?.parentId) && entity.type === "region");
    setScreenPath({countryId: region?.parentId || "", regionId: region?.id || ""});
    setEditor({ type, item });

  }

  async function saveEditor(event: React.FormEvent) {

    event.preventDefault();

    if (!editor || busy || loadingSharedLocations) return;
    if (editor.type === "screen" && !screenLocationOptions("store", screenPath.regionId).some(place => place.id === draft.parentId)) {
      setError("Choose a country, region, and location for this screen."); return;
    }
    if (editingLocation && usingSharedLocations && (!screenPath.countryId || !screenLocationOptions("region", screenPath.countryId).some(place => place.id === draft.parentId))) {
      setError("Choose a country and region for this location."); return;
    }

    const { screenType, ...details } = draft;
    const saveLocationDetails = editor.type === "store" && (!editor.item || JSON.stringify(locationDetailDraft) !== JSON.stringify(locationDetailInitial));
    const saveLocationPhotos = editor.type === "store" && (!editor.item || locationPhotoDraft.length !== locationPhotoInitial.length || locationPhotoDraft.some((photo, index) => photo.file || photo.id !== locationPhotoInitial[index]?.id || photo.label !== locationPhotoInitial[index]?.label));
    if (await mutate({ action: editor.item ? "update" : "create", type: editor.type, id: editor.item?.id, ...details,
      ...(usingSharedLocations ? { parentId: undefined, ...(editingLocation ? { sharedRegionId: draft.parentId } : { sharedLocationId: draft.parentId }) } : {}),
      ...(editor.item ? { expectedVersion: editor.item.editVersion } : {}),
      ...(editor.type === "screen" ? { screenType: screenType || null } : {}),
      ...(editor.type === "screen" && (photoDraft.file || photoDraft.remove) ? { photoAction: photoDraft.file ? "replace" : "remove", photoExpectedKey: editor.item?.photoKey || null } : {}),
      ...(saveLocationDetails ? { locationDetails: locationDetailDraft, locationDetailsExpected: locationDetailVersion } : {}),
      ...(saveLocationPhotos ? { locationPhotos: locationPhotoDraft.map((item, index) => item.id ? { id: item.id, label: item.label } : { uploadIndex: index, label: item.label }), locationPhotoExpected: locationPhotoInitial.map(({ id, label }) => ({ id, label })) } : {}),
    }, editor.type === "screen" ? photoDraft : undefined, saveLocationPhotos ? locationPhotoDraft : undefined)) closeEditor();

  }

  const sections: Partial<Record<Section, EntityType>> = { screens: "screen", countries: "country", regions: "region", locations: "store" };
  const currentType = screenDetails ? undefined : sections[section];
  const searchable = useMemo(() => entities.filter((item) => `${item.name} ${item.shortName || ""} ${parentNames(item, entities)}`.toLowerCase().includes(search.trim().toLowerCase())), [entities, search]);

  const onSignScreens = useMemo(() => entities.filter(item => item.type === "screen"), [entities]);
  const locallyMatchingScreens = useMemo(() => currentType === "screen" ? screenInventoryRows(entities, { ...screenFilters, search, needsPlaybackResolution }).map(row => row.screen) : [], [currentType, entities, screenFilters, search, needsPlaybackResolution]);
  const onSignFilters = useOnSignScreenFilters(onSignScreens, usersRefreshKey, currentType === "screen", screenNavigation.onSign, setScreenFilters, locallyMatchingScreens);
  const hasOnSignFilters = Object.values(onSignFilters.filters).some(Boolean);
  const hasLocalScreenFilters = Object.values(screenFilters).some(Boolean) || needsPlaybackResolution;
  const hasScreenFilters = hasLocalScreenFilters || hasOnSignFilters;
  const visibleScreens = useMemo(() => locallyMatchingScreens.filter(screen => !hasOnSignFilters || (onSignFilters.ready && matchesOnSignScreen(screen, onSignFilters.filters, onSignFilters.players))), [locallyMatchingScreens, hasOnSignFilters, onSignFilters.ready, onSignFilters.filters, onSignFilters.players]);
  useRestoreScreenListPosition(screenNavigation.position, screenTable, currentType === "screen" && !loading && !error && (!hasOnSignFilters || onSignFilters.ready));
  async function downloadScreenReport() {
    setDownloadingScreens(true); setScreenReportError("");
    try {
      const params = new URLSearchParams({ ...screenFilters, search, ...onSignFilters.filters });
      if (needsPlaybackResolution) params.set("needsPlaybackResolution", "1");
      const response = await fetch(`/api/reports/screens/pdf?${params}`, { cache: "no-store", headers: workspaceRequestHeaders(`/api/reports/screens/pdf?${params}`), signal: AbortSignal.timeout(60000) });
      if (response.status === 401) { window.location.replace("/login?next=/admin/screens"); return; }
      if (!response.ok) { const result = await response.json().catch(() => ({})); throw new Error(result.error || "Could not create the screens PDF."); }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = response.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] || "screens-report.pdf";
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) { setScreenReportError(cause instanceof Error ? cause.message : "Could not create the screens PDF."); }
    finally { setDownloadingScreens(false); }
  }
  const sortedOptions = (type: EntityType, parentId?: string) => byType(type).filter(item => parentId === undefined || item.parentId === parentId).sort((a,b)=>a.name.localeCompare(b.name));
  const screenLocationOptions = (type: SharedPlaceType, parentId?: string) => usingSharedLocations
    ? (sharedPlaces ?? []).filter(place => place.type === type && (parentId === undefined || place.parentId === parentId)).sort((a, b) => a.name.localeCompare(b.name))
    : sortedOptions(type, parentId);
  const missingLinks = byType("screen").filter((item) => !item.liveUrl);

  const assignmentGroup = entities.find(item => item.id === groupId && item.type === "group");

  function openGroup(id: string) { setError(""); setGroupId(id); }

  function openDuplicateGroup(source: Entity) {
    const names = new Set(byType("group").map(group => group.name.toLowerCase()));
    let name: string;
    let copyNumber = 1;
    do {
      const suffix = copyNumber === 1 ? " (copy)" : ` (copy ${copyNumber})`;
      const base = source.name.slice(0, 80 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "").trimEnd();
      name = base + suffix;
      copyNumber++;
    } while (names.has(name.toLowerCase()));
    openingCopy.current = false;
    setError("");
    setDuplicateDraft({ source, name });
  }

  function closeDuplicateGroup() {
    if (saving.current) return;
    setError("");
    setDuplicateDraft(null);
  }

  async function duplicateGroup() {
    if (!duplicateDraft || !duplicateDraft.name.trim()) return;
    const next = await mutate({ action: "duplicate-group", sourceGroupId: duplicateDraft.source.id, name: duplicateDraft.name.trim() });
    if (!next) return;
    openingCopy.current = !!next.duplicatedGroupId;
    setDuplicateDraft(null);
    if (next.duplicatedGroupId) openGroup(next.duplicatedGroupId);
  }

  function openDelete(item: Entity) {
    if (!item.deletePreview) { setError("Refresh inventory before deleting this item."); return; }
    const { id, name, type, deletePreview } = item;
    setError(""); setDeleteTarget({ id, name, type, ...deletePreview });
  }

  const dialogError = error ? <div className="adm-error" role="alert">{error}</div> : null;
  const deletionBlocked = !!deleteTarget && deleteTarget.descendants > 0 && deleteTarget.type !== "screen" && deleteTarget.type !== "group";

  const sharedSourcePicker = sharedDestinationType && <>
    {(sharedPlaces === null || hasSharedDestinations) && <label>{editingLocation ? "Region source" : "Location source"}
      <select value={locationSource} disabled={busy} onChange={event => {
        setLocationSource(event.target.value === "shared" ? "shared" : "client");
        setScreenPath({ countryId: "", regionId: "" });
        setDraft(current => ({ ...current, parentId: "" }));
        setError("");
      }}>
        <option value="shared">{editingLocation ? "Shared regions" : "Shared locations"}</option>
        <option value="client">{editingLocation ? "Existing client regions" : "Existing client locations"}</option>
      </select>
    </label>}
    {sharedPlacesUnavailable && <p className="adm-picker-hint" role="status">Shared locations are unavailable. {byType(sharedDestinationType).length ? "Choose an existing client destination." : "Reopen the editor to try again."}</p>}
  </>;



  function entityTable(type: EntityType) {

    const list = type === "screen" ? visibleScreens : searchable.filter((item) => item.type === type);
    const label = metricLabels[type].toLowerCase();
    const hasFilters = search.trim() || (type === "screen" && hasScreenFilters);
    const gettingStarted = type === "screen" ? "Add a screen to get started." : "These appear when you save a screen using Shared Locations.";

    return <div ref={type === "screen" ? screenTable : undefined} className="adm-table-wrap"><table className={`adm-table${type === "country" ? " adm-country-table" : (type === "region" || type === "store") ? ` adm-region-table${type === "store" ? " adm-location-table" : ""}` : type === "screen" ? " adm-screen-table" : ""}`}>
      <thead><tr><th>Name</th><th>{type === "country" ? "Regions" : type === "region" ? "Country" : type === "store" ? "Region / country" : "Location / region"}</th>{(type === "country" || type === "region") && <th>Locations</th>}{type === "screen" && <th>Details</th>}<th>{type === "screen" ? "Preview link" : "Screens"}</th>{type === "store" && <th>Photos</th>}<th>Actions</th></tr></thead>
      <tbody>{list.map((item) => <tr key={item.id} id={type === "screen" ? `screen-row-${item.id}` : undefined}>
        <td><div className="adm-name-cell"><span className="adm-list-icon">{type === "screen" ? <Monitor size={17}/> : type === "country" ? <Globe2 size={17}/> : <MapPin size={17}/>}</span><div><strong>{item.name}</strong>{type === "country" && item.shortName && <small>Abbreviation: {item.shortName}</small>}{item.isDemo ? <small>Sample data</small> : null}</div></div></td>
        <td>{type === "country" ? byType("region").filter((child) => child.parentId === item.id).length : parentNames(item, entities)}</td>
        {(type === "country" || type === "region") && <td>{(type === "country" ? countryLocationCounts : regionLocationCounts).get(item.id) || 0}</td>}
        {type === "screen" && <td><a href={screenNavigation.detailsHref(item.id)} onClick={event => rememberScreenListPosition(event, clientId)} className="adm-secondary-btn onsign-details-button" aria-label={`Details for ${item.name}`}>Details</a></td>}
        <td>{type === "screen" ? item.liveUrl ? <span className="adm-source-ready">Link saved</span> : <span className="adm-source-missing">No link</span> : entities.filter((screen) => screen.type === "screen" && (type === "store" ? screen.parentId === item.id : type === "region" ? entities.find((store) => store.id === screen.parentId)?.parentId === item.id : entities.find((region) => region.id === entities.find((store) => store.id === screen.parentId)?.parentId)?.parentId === item.id)).length}</td>
        {type === "store" && <td><LocationPhotosView locationId={item.id} name={item.name} photos={state.locationPhotos.filter(photo => photo.locationId === item.id)}/></td>}
        <td><div className="adm-row-actions">{type === "store" && <button aria-label={`Details for ${item.name}`} onClick={() => setViewLocation(item)}>Details</button>}<button aria-label={`Edit ${item.name}`} onClick={() => openEditor(type, item)}>Edit</button><button className="adm-delete" onClick={() => openDelete(item)} aria-label={`Delete ${item.name}`}><Trash2 size={16}/></button></div></td>
      </tr>)}</tbody>
    </table>{!list.length && <div className="adm-empty">{hasFilters ? `No ${label} match your filters.` : `No ${label} yet. ${gettingStarted}`}</div>}</div>;

  }



  const sectionDescription: Record<Section, string> = {

    dashboard: "Your locations, screens, and preview links.", screens: "Manage screens and their OnSign preview links.",

    countries: "Manage the countries in your network.", regions: "Manage regions within each country.",

    locations: "Stores and malls where screens are installed.", groups: "Combine similar screens across locations.",

    activity: "Recent changes to screens, groups, and the monitoring wall.",
    "cms-support": "Record content updates and prepare client upload reports.",
    "content-requests": "Review client video requests and follow scheduling progress.",
    reports: "View unavailable previews and export reports.",

    settings: "Email and WhatsApp alerts, preview links, and account settings.",

  };



  return <SidebarProvider className="adm-shell" data-client-workspace={clientId} style={{ "--sidebar-width": "15rem" } as React.CSSProperties}>

    <Sidebar collapsible="offcanvas" className="adm-sidebar">
      <SidebarHeader className="adm-sidebar-header"><NavigationLink href="/admin" className="adm-brand"><ClientLogo className="adm-brand-icon" clientId={clientId} version={clientLogoKey} fallback={<Monitor size={23}/>}/><span><strong>{clientName.toUpperCase()}</strong><small>SCREEN CONTROL</small></span></NavigationLink></SidebarHeader>
      <SidebarContent className="adm-sidebar-content">
        <SidebarGroup><SidebarGroupContent><SidebarMenu>{navigation.map(({ id, icon: Icon }) => {
          const SectionLink = id === "cms-support" || id === "content-requests" || (id === "screens" && section === "screens") ? "a" : NavigationLink;
          return <SidebarMenuItem key={id}><SidebarMenuButton asChild isActive={section === id} size="lg" className="adm-nav-button"><SectionLink href={id === "dashboard" ? "/admin" : `/admin/${id}`}><Icon size={19}/><span>{sectionNames[id]}</span></SectionLink></SidebarMenuButton></SidebarMenuItem>;
        })}</SidebarMenu></SidebarGroupContent></SidebarGroup>
        <div className="adm-sidebar-divider"/>
        <SidebarGroup><SidebarGroupContent><SidebarMenu>
          <SidebarMenuItem><SidebarMenuButton asChild size="lg" className="adm-nav-button"><NavigationLink href="/workspaces"><ArrowLeftRight size={19}/><span>Switch client</span></NavigationLink></SidebarMenuButton></SidebarMenuItem>
          <SidebarMenuItem><SidebarMenuButton asChild size="lg" className="adm-nav-button"><NavigationLink href="/controller"><ActivityIcon size={19}/><span>Wall controller</span><ArrowUpRight size={14} className="adm-nav-trailing"/></NavigationLink></SidebarMenuButton></SidebarMenuItem>
          <SidebarMenuItem><SidebarMenuButton asChild size="lg" className="adm-nav-button"><NavigationLink href="/monitor"><Monitor size={19}/><span>Monitoring wall</span><ArrowUpRight size={14} className="adm-nav-trailing"/></NavigationLink></SidebarMenuButton></SidebarMenuItem>
        </SidebarMenu></SidebarGroupContent></SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="adm-sidebar-footer"><div className="adm-account"><span className="adm-account-avatar">S</span><div><strong>Administrator</strong><small>{accountEmail || "Admin account"}</small></div><SignOut className="adm-signout"/></div></SidebarFooter>
    </Sidebar>

    <SidebarInset className="adm-inset">

      <div className="adm-content">{screenDetails ? <OnSignScreenDetails key={`${screenDetails.screen.id}:${screenDetails.screen.onsignPlayerId || ""}`} screen={screenDetails.screen} header={connection => <>
        <NavigationLink className="onsign-back-link" href={screenNavigation.backHref}><ArrowLeft size={16}/>Back to screens</NavigationLink>
        <header className="adm-page-head onsign-page-head"><div className="adm-page-heading"><div className="adm-title-row"><SidebarTrigger className="adm-menu-trigger" aria-label="Toggle menu"><Menu size={19}/></SidebarTrigger><h1>Screen details</h1></div><p>{[screenDetails.screen.name, screenDetails.location].filter(Boolean).join(" · ")}</p></div><div className="adm-head-actions">{connection}<ScreenPhotoView key={`${screenDetails.screen.id}:${screenDetails.screen.photoKey || "none"}`} screenId={screenDetails.screen.id} photoKey={screenDetails.screen.photoKey} name={screenDetails.screen.name}/><ScreenDetailsDownload key={screenDetails.screen.id} screenId={screenDetails.screen.id}/><ThemeToggle/></div></header>
      </>}/> : <header className="adm-page-head"><div className="adm-page-heading"><div className="adm-title-row"><SidebarTrigger className="adm-menu-trigger" aria-label="Toggle menu"><Menu size={19}/></SidebarTrigger><h1>{sectionNames[section]}</h1></div><p>{sectionDescription[section]}</p></div><div className="adm-head-actions"><ThemeToggle/><button className="adm-icon-btn" onClick={() => void load()} aria-label="Refresh data"><RefreshCw size={17}/></button>{currentType === "screen" && <button className="adm-primary-btn" onClick={() => openEditor("screen")}><Plus size={17}/> Add screen</button>}{section === "groups" && <button className="adm-primary-btn" onClick={() => openEditor("group")}><Plus size={17}/> Add group</button>}</div></header>}

      {!screenDetails && error && !editor && !groupId && !duplicateDraft && !deleteTarget && <div role="alert" className="adm-error"><span>{error}</span><button onClick={() => setError("")} aria-label="Dismiss error"><X size={16}/></button></div>}

      {screenDetails ? null : loading ? <div className="adm-loading">Loading network…</div> : <>

        {section === "dashboard" && <>

          <section className="adm-wall-status" aria-label="Current monitoring wall selection"><Monitor size={20}/><div><span>Currently showing</span><strong>{currentWall}</strong></div><span className="adm-wall-rotation">{state.display.autoAdvance ? `Automatic rotation · ${state.display.intervalSeconds}s` : "Rotation paused"}</span></section>

          <div className="adm-inventory-heading"><h2>Your network</h2><span>Countries · locations · displays</span></div>

          <div className="adm-metrics">{(["country","region","store","screen","group"] as EntityType[]).map((type) => <Link href={metricPaths[type]} className="adm-metric" key={type}><span>{type === "screen" ? <Monitor size={20}/> : type === "country" ? <Globe2 size={20}/> : <Layers3 size={20}/>}</span><strong>{byType(type).length}</strong><small>{metricLabels[type]}</small>{type === "screen" && <em className="adm-metric-detail">{byType("screen").filter((item) => !!item.liveUrl).length} of {byType("screen").length} preview links added</em>}<ArrowUpRight className="adm-metric-arrow" size={14}/></Link>)}</div>

          <section className="adm-panel adm-attention"><div className="adm-panel-head"><div><h2>Screens missing a preview link</h2><p>{missingLinks.length} {missingLinks.length === 1 ? "screen needs" : "screens need"} a preview link</p></div><Link href="/admin/screens">All screens <ArrowUpRight size={15}/></Link></div><div className="adm-compact-list">{missingLinks.slice(0,6).map((item) => <button key={item.id} onClick={() => openEditor("screen", item)}><span className="adm-list-icon"><Monitor size={16}/></span><span><strong>{item.name}</strong><small>{parentNames(item, entities)}</small></span><span className="adm-setup-action">Add link <Plus size={14}/></span></button>)}{!byType("screen").some((item) => !item.liveUrl) && <div className="adm-empty">{byType("screen").length ? "Every screen has a preview link." : "No screens yet. Add a screen and choose its location from Shared Locations."}</div>}</div></section>

        </>}

        {currentType && <section className="adm-panel adm-list-panel"><div className={`adm-list-toolbar${currentType === "screen" ? " adm-screen-list-toolbar" : ""}`}><div className="adm-search"><Search size={17}/><input value={search} maxLength={currentType === "screen" ? 200 : undefined} onChange={(event) => setSearch(event.target.value)} placeholder={`Search ${sectionNames[section].toLowerCase()}`} aria-label={`Search ${sectionNames[section].toLowerCase()}`}/></div>{currentType === "screen" && <OnSignScreenFilters screens={onSignScreens} state={onSignFilters}/>}<div className="adm-list-toolbar-actions"><span aria-live="polite">{search.trim() || (currentType === "screen" && hasScreenFilters) ? `${currentType === "screen" ? visibleScreens.length : searchable.filter((item) => item.type === currentType).length} of ${byType(currentType).length}` : `${byType(currentType).length} total`}</span>{currentType === "screen" && <button type="button" className="adm-secondary-btn" disabled={downloadingScreens || !visibleScreens.length || (hasOnSignFilters && !onSignFilters.ready)} onClick={() => void downloadScreenReport()}><Download size={16}/>{downloadingScreens ? "Creating PDF..." : "Download PDF"}</button>}</div></div>{currentType === "screen" && screenReportError && <div className="adm-error adm-screen-report-error" role="alert"><span>{screenReportError}</span><button type="button" onClick={() => setScreenReportError("")} aria-label="Dismiss report error"><X size={16}/></button></div>}
          {currentType === "screen" && <div className="adm-screen-filters">
          <LocationPicker label="Country" value={screenFilters.countryId} placeholder="All countries" options={[{id:"",name:"All countries"},...sortedOptions("country")]} onChange={countryId=>setScreenFilters({countryId,regionId:"",storeId:""})}/>
          <LocationPicker label="Region" value={screenFilters.regionId} placeholder="All regions" disabled={!screenFilters.countryId} options={[{id:"",name:"All regions"},...sortedOptions("region",screenFilters.countryId)]} onChange={regionId=>setScreenFilters({regionId,storeId:""})}/>
          <LocationPicker label="Location" value={screenFilters.storeId} placeholder="All locations" disabled={!screenFilters.regionId} options={[{id:"",name:"All locations"},...sortedOptions("store",screenFilters.regionId)]} onChange={storeId=>setScreenFilters({storeId})}/>
          <div className="adm-screen-filter-actions">
            <label className="adm-playback-resolution-filter">
              <input type="checkbox" checked={needsPlaybackResolution} onChange={event => setScreenFilters({ needsPlaybackResolution: event.target.checked ? "1" : "" })}/>
              Needs playback resolution
            </label>
            <button className="adm-secondary-btn" disabled={!hasLocalScreenFilters && !search} onClick={() => setScreenFilters({ countryId: "", regionId: "", storeId: "", search: "", needsPlaybackResolution: "" })}>Clear filters</button>
          </div>
        </div>}{entityTable(currentType)}</section>}

        {section === "groups" && <div className="adm-group-grid">
          {byType("group").map(group => {
            const members = state.members.filter(member => member.groupId === group.id);
            return <article className="adm-group-card" key={group.id}>
              <div className="adm-group-card-heading">
                <div><h2>{group.name}</h2><p>{members.length} assigned {members.length === 1 ? "screen" : "screens"}</p></div>
                <div className="adm-group-card-controls">
                  <DropdownMenu modal={false}>
                    <DropdownMenuTrigger asChild>
                      <button type="button" className="adm-group-menu-trigger" id={`group-actions-${group.id}`} aria-label={`More actions for ${group.name}`} disabled={busy}><Ellipsis size={19}/></button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (duplicateDraft) event.preventDefault(); }}>
                      <DropdownMenuItem onSelect={() => openDuplicateGroup(group)}><Copy/>Duplicate group</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <button className="adm-delete" onClick={() => openDelete(group)} aria-label={`Delete ${group.name}`}><Trash2 size={17}/></button>
                </div>
              </div>
              <div className="adm-group-screen-list">
                {members.slice(0, 3).map(member => {
                  const screen = entities.find(item => item.id === member.screenId);
                  return screen ? <span key={member.screenId}><Monitor size={16}/><span className="adm-group-screen-copy"><strong>{screen.name}</strong><small>{parentNames(screen, entities)}</small></span></span> : null;
                })}
                {members.length > 3 && <span>+{members.length - 3} more screens</span>}
                {!members.length && <span>No screens assigned</span>}
              </div>
              <div className="adm-group-actions">
                <button className="adm-secondary-btn" onClick={() => openEditor("group", group)}>Rename</button>
                <button className="adm-primary-btn" id={`manage-group-screens-${group.id}`} onClick={() => openGroup(group.id)}>Manage screens</button>
              </div>
            </article>;
          })}
          {!byType("group").length && <div className="adm-empty adm-panel">No groups yet. Add one to collect screens across stores.</div>}
        </div>}

        {section === "activity" && <ActivityPanel refreshKey={usersRefreshKey}/>}
        {section === "reports" && <><PreviewReportsPanel entities={entities} refreshKey={usersRefreshKey}/><MaintenanceReportPanel refreshKey={usersRefreshKey}/></>}
        {section === "cms-support" && <CmsSupportPanel entities={entities} members={state.members} refreshKey={usersRefreshKey}/>}
        {section === "content-requests" && <ContentRequestsPanel admin adminAccountId={accountId} clientId={clientId}/>}


        {section === "settings" && <SettingsTabs email={<EmailAlertPanel/>} whatsapp={<WhatsAppAlertPanel/>} monitoring={<><MonitorLinkPanel refreshKey={usersRefreshKey}/>{canManageSystem && <MonitorLinkPanel common refreshKey={usersRefreshKey}/>}<section className="adm-panel adm-monitor-overview"><div className="adm-overview-heading"><Monitor size={20}/><div><h2>Monitor overview</h2><p>The wall follows your Controller selection and rotates through additional screens.</p></div></div><div className="adm-monitor-stats"><div><span>Preview links</span><strong>{byType("screen").filter(item => !!item.liveUrl).length} of {byType("screen").length} configured</strong></div><div><span>Page rotation</span><strong>{state.display.autoAdvance ? `Every ${state.display.intervalSeconds} seconds` : "Paused"}</strong></div></div><p className="adm-overview-note">Manage preview links in <Link href="/admin/screens">Screens</Link> and rotation in <Link href="/controller">Controller</Link>. Preview links do not confirm whether a physical screen is online.</p></section></>} account={<ChangePassword modal/>}/>}

      </>}

      </div></SidebarInset>



    <Dialog open={!!editor} onOpenChange={(open) => !open && !busy && closeEditor()}>
      <DialogContent className={`adm-dialog${editor?.type === "screen" ? " adm-screen-editor" : editor?.type === "store" ? " adm-location-editor" : ""}`}>
        <DialogHeader>
          <DialogTitle>{editor?.item ? `Edit ${typeNames[editor.type]}` : editor ? `Add ${typeNames[editor.type]}` : "Edit"}</DialogTitle>
          <DialogDescription>{editor?.type === "screen" ? "Choose the screen location, preview connection and an optional screen front photo." : editor?.type === "store" ? "Set the location and add up to five reference photos." : "Keep the name clear for everyone using the network."}</DialogDescription>
        </DialogHeader>
        {editor?.type !== "screen" && dialogError}
        <form onSubmit={saveEditor} className="adm-form">
          {editor?.type === "screen" ? <div className="adm-screen-editor-fields">
            {dialogError}
            <div className="adm-screen-editor-columns">
              <section className="adm-screen-editor-column" aria-label="Screen and location">
                <h3>Screen & location</h3>
                <label>Name<input autoFocus required maxLength={80} value={draft.name} disabled={busy} onChange={(event) => setDraft({ ...draft, name: event.target.value })}/></label>
                <label>Screen type<select value={draft.screenType} disabled={busy} onChange={event => setDraft({ ...draft, screenType: event.target.value })}><option value="">Not specified</option>{screenTypes.map(type => <option key={type} value={type}>{type}</option>)}</select></label>
      {sharedSourcePicker}
      <LocationPicker label="Country" value={screenPath.countryId} placeholder={loadingSharedLocations ? "Loading shared locations…" : "Select country"} disabled={busy || loadingSharedLocations} options={screenLocationOptions("country")} onChange={countryId=>{setScreenPath({countryId,regionId:""});setDraft({...draft,parentId:""});}}/>
      <LocationPicker label="Region" value={screenPath.regionId} placeholder="Select region" disabled={busy || !screenPath.countryId} options={screenLocationOptions("region",screenPath.countryId)} onChange={regionId=>{setScreenPath({...screenPath,regionId});setDraft({...draft,parentId:""});}}/>
      <LocationPicker label="Location" value={draft.parentId} placeholder="Select location" disabled={busy || !screenPath.regionId} options={screenLocationOptions("store",screenPath.regionId)} onChange={parentId=>setDraft({...draft,parentId})}/>
      {addingScreen && !sharedPlacesUnavailable && !usingSharedLocations && !loadingSharedLocations && !byType("store").length && <p className="adm-picker-hint">{hasSharedDestinations ? "Choose Shared locations to select a place." : "Ask an All clients Admin to add the place in Shared Locations."}</p>}

              </section>
              <section className="adm-screen-editor-column" aria-label="OnSign connection">
                <h3>OnSign connection</h3>
                <OnSignPlayerPicker value={draft.onsignPlayerId} onChange={onsignPlayerId => setDraft({...draft,onsignPlayerId})} disabled={busy}/>
                <label>OnSign live URL <small>Optional until the link is ready</small><input type="url" value={draft.liveUrl} disabled={busy} onChange={(event) => setDraft({ ...draft, liveUrl: event.target.value })} placeholder="https://…"/></label>
              </section>
            </div>
            <ScreenPhotoInput key={editor.item?.id || "new"} screenId={editor.item?.id} photoKey={editor.item?.photoKey} value={photoDraft} onChange={setPhotoDraft} disabled={busy}/>
          </div> : <div className={editor?.type === "store" ? "adm-location-editor-fields" : "adm-standard-editor-fields"}>
            <label>Name<input autoFocus required maxLength={80} value={draft.name} disabled={busy} onChange={(event) => setDraft({ ...draft, name: event.target.value })}/></label>
            {editor?.type === "country" && <label>Abbreviation (optional)<input maxLength={12} value={draft.shortName} disabled={busy} onChange={(event) => setDraft({ ...draft, shortName: event.target.value })} placeholder="e.g. UAE, KSA"/></label>}
            {editingLocation && sharedSourcePicker}
            {editingLocation && (usingSharedLocations || loadingSharedLocations) ? <>
              <LocationPicker label="Country" value={screenPath.countryId} placeholder={loadingSharedLocations ? "Loading shared regions…" : "Select country"} disabled={busy || loadingSharedLocations} options={screenLocationOptions("country")} onChange={countryId => { setScreenPath({ countryId, regionId: "" }); setDraft(current => ({ ...current, parentId: "" })); }}/>
              <LocationPicker label="Region" value={draft.parentId} placeholder="Select region" disabled={busy || !screenPath.countryId || loadingSharedLocations} options={screenLocationOptions("region", screenPath.countryId)} onChange={parentId => setDraft(current => ({ ...current, parentId }))}/>
            </> : editor && ["region","store"].includes(editor.type) && <label>{editor.type === "region" ? "Country" : "Region"}<select required value={draft.parentId} disabled={busy} onChange={(event) => setDraft({ ...draft, parentId: event.target.value })}><option value="">Select {editor.type === "region" ? "country" : "region"}</option>{byType(editor.type === "region" ? "country" : "region").map((item) => <option key={item.id} value={item.id}>{item.name}{item.parentId ? ` · ${parentNames(item, entities)}` : ""}</option>)}</select></label>}
            {editor?.type === "store" && <LocationDetailsInput value={locationDetailDraft} onChange={setLocationDetailDraft} disabled={busy}/>}
            {editor?.type === "store" && <LocationPhotosInput locationId={editor.item?.id} value={locationPhotoDraft} onChange={setLocationPhotoDraft} disabled={busy}/>}
          </div>}
          <div className="adm-form-actions">
            <button type="button" className="adm-secondary-btn" disabled={busy} onClick={() => closeEditor()}>Cancel</button>
            <button type="submit" className="adm-primary-btn" disabled={busy || loadingSharedLocations || ((editor?.type === "screen" || editingLocation) && !draft.parentId)}>{busy ? "Saving..." : `Save ${editor ? typeNames[editor.type].toLowerCase() : ""}`}</button>
          </div>
        </form>
      </DialogContent>
    </Dialog>

    <Dialog open={!!viewLocation} onOpenChange={open => !open && setViewLocation(null)}><DialogContent className="adm-dialog"><DialogHeader><DialogTitle>{viewLocation?.name}</DialogTitle><DialogDescription>Shared location details</DialogDescription></DialogHeader><LocationDetailsView fields={viewLocation ? state.locationDetails[viewLocation.id]?.fields || {} : {}}/><div className="adm-form-actions"><button className="adm-secondary-btn" onClick={() => setViewLocation(null)}>Close</button><button className="adm-primary-btn" onClick={() => { if (viewLocation) { openEditor("store", viewLocation); setViewLocation(null); } }}>Edit</button></div></DialogContent></Dialog>

    {duplicateDraft && <Dialog open onOpenChange={open => { if (!open) closeDuplicateGroup(); }}>
      <DialogContent className="adm-dialog adm-group-copy" showCloseButton={!busy} aria-busy={busy} onCloseAutoFocus={event => {
        event.preventDefault();
        if (!openingCopy.current) document.getElementById(`group-actions-${duplicateDraft.source.id}`)?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>Duplicate group</DialogTitle>
          <DialogDescription>The new group starts with the same screens as {duplicateDraft.source.name}.</DialogDescription>
        </DialogHeader>
        {dialogError}
        <form className="adm-form" onSubmit={event => { event.preventDefault(); void duplicateGroup(); }}>
          <label>Group name<input ref={duplicateNameInput} required maxLength={80} value={duplicateDraft.name} disabled={busy} onChange={event => {
            setDuplicateDraft({ ...duplicateDraft, name: event.target.value });
            setError("");
          }}/></label>
          <div className="adm-form-actions">
            <button type="button" className="adm-secondary-btn" disabled={busy} onClick={closeDuplicateGroup}>Cancel</button>
            <button type="submit" className="adm-primary-btn" disabled={busy || !duplicateDraft.name.trim()}>{busy ? "Creating..." : "Create copy"}</button>
          </div>
        </form>
      </DialogContent>
    </Dialog>}

    {assignmentGroup && <GroupScreenAssignment key={`${clientId}:${assignmentGroup.id}`} group={assignmentGroup} entities={entities} members={state.members} busy={busy} error={error} onClose={() => setGroupId(null)} onSave={async body => !!await mutate(body)} onCloseAutoFocus={event => {
      event.preventDefault();
      document.getElementById(`manage-group-screens-${assignmentGroup.id}`)?.focus();
    }}/>}

    <AlertDialog open={!!deleteTarget} onOpenChange={(open) => !open && !busy && setDeleteTarget(null)}>
      <AlertDialogContent className="adm-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{deletionBlocked ? `Cannot delete ${deleteTarget?.name}` : `Delete ${deleteTarget?.name}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {deletionBlocked ? <>This {deleteTarget?.type === "store" ? "location" : deleteTarget?.type} still contains {deleteTarget?.descendants} inventory {deleteTarget?.descendants === 1 ? "item" : "items"}. Move its contents to the correct destination before deleting it.</>
              : <>{deleteTarget?.type === "group" ? "This removes the group. Its screens remain in your network." : deleteTarget?.type === "screen" ? "This removes the screen and its group assignments." : deleteTarget?.type === "store" ? "This removes the empty location and its location details and reference photos." : `This removes the empty ${deleteTarget?.type}.`} This cannot be undone.</>}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {dialogError}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{deletionBlocked ? "Close" : "Cancel"}</AlertDialogCancel>
          {!deletionBlocked && <AlertDialogAction disabled={busy} onClick={async (event) => {
            event.preventDefault();
            if (deleteTarget && !busy && !deletionBlocked && await mutate({ action: "delete", id: deleteTarget.id, expectedDeleteVersion: deleteTarget.version })) setDeleteTarget(null);
          }}>{busy ? "Deleting..." : "Delete"}</AlertDialogAction>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

  </SidebarProvider>;

}



