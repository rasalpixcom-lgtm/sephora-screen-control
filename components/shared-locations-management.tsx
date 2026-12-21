"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Plus, RefreshCw } from "lucide-react";
import AdministrationShell from "@/components/administration-shell";
import LocationPicker from "@/components/location-picker";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { clientFetch } from "@/lib/client-fetch";
import type { SharedGeographyPlace as Place, SharedPlaceType as PlaceType, SharedGeographyUsage, SharedPlaceUsage } from "@/lib/shared-geography";
import "./shared-locations-management.css";

const sections = {
  country: { title: "Countries", singular: "country" },
  region: { title: "Regions", singular: "region" },
  store: { title: "Locations", singular: "location" },
} as const;

type Filters = { countryId: string; regionId: string };
type Draft = { mode: "create"; type: PlaceType; name: string; path: Filters }
  | { mode: "rename"; place: Place; name: string }
  | { mode: "archive" | "restore"; place: Place }
  | { mode: "details"; place: Place }
  | { mode: "unlinked" };
type Change = { action: "create"; type: PlaceType; name: string; parentId?: string }
  | { action: "rename"; id: string; name: string; expectedName: string }
  | { action: "archive" | "restore"; id: string };

const placeTypes: PlaceType[] = ["country", "region", "store"];
const emptyFilters: Filters = { countryId: "", regionId: "" };
const allCountries = { id: "", name: "All countries" };
const allRegions = { id: "", name: "All regions" };

async function checkResponse(response: Response, fallback: string) {
  if (response.ok) return;
  const body = await response.json().catch(() => null) as { error?: string } | null;
  throw new Error(body?.error || fallback);
}

async function listPlaces(signal?: AbortSignal): Promise<SharedGeographyUsage> {
  const response = await clientFetch("/api/geography?manage=1", { cache: "no-store", signal });
  await checkResponse(response, "Shared locations could not be loaded.");
  return response.json() as Promise<SharedGeographyUsage>;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "Please try again.";
}

function usageTotals(rows: SharedPlaceUsage[]) {
  return {
    clients: rows.length,
    screens: rows.reduce((sum, row) => sum + row.screens, 0),
    archivedClients: rows.filter(row => row.clientArchived).length,
    archivedScreens: rows.reduce((sum, row) => sum + (row.clientArchived ? row.screens : 0), 0),
  };
}

export default function SharedLocationsManagement({ email }: { email: string }) {
  const [tab, setTab] = useState<PlaceType>("country");
  const [report, setReport] = useState<SharedGeographyUsage | null>(null);
  const places = report?.places ?? [];
  const [filters, setFilters] = useState(emptyFilters);
  const [search, setSearch] = useState("");
  const [usageFilter, setUsageFilter] = useState("all");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const requestPending = useRef(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const dialogTrigger = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void listPlaces(controller.signal).then(next => {
      if (!controller.signal.aborted) setReport(next);
    }, cause => {
      if (!controller.signal.aborted) setError(message(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, []);

  const byId = new Map(places.map(place => [place.id, place]));
  const sorted = [...places].sort((a, b) => a.name.localeCompare(b.name));
  const countries = sorted.filter(place => place.type === "country");
  const regions = sorted.filter(place => place.type === "region");
  const locations = sorted.filter(place => place.type === "store");
  const activeCountries = countries.filter(place => !place.archived);
  const activeRegions = regions.filter(place => !place.archived && !!place.parentId && byId.get(place.parentId)?.archived === false);
  const parentOf = (place: Place) => place.parentId ? byId.get(place.parentId) : undefined;
  const pathName = (place: Place) => {
    const parent = parentOf(place);
    return [parent && parentOf(parent)?.name, parent?.name].filter(Boolean).join(" · ");
  };
  const usageByPlace = new Map<string, SharedPlaceUsage[]>();
  for (const row of report?.usage ?? []) {
    const existing = usageByPlace.get(row.placeId) ?? [];
    existing.push(row);
    usageByPlace.set(row.placeId, existing);
  }
  const usageFor = (place: Place) => usageByPlace.get(place.id) ?? [];
  const totalsFor = (place: Place) => usageTotals(usageFor(place));
  const regionsFor = (place: Place) => regions.filter(region => region.parentId === place.id);
  const locationsFor = (place: Place) => locations.filter(location =>
    place.type === "region" ? location.parentId === place.id : parentOf(location)?.parentId === place.id);
  const unlinkedScreens = report?.unlinked.reduce((sum, row) => sum + row.screens, 0) ?? 0;
  const unlinkedLocations = report?.unlinked.filter(row => row.locationId !== null).length ?? 0;
  const filterOptions = (options: Place[]) => options.map(place => {
    const label = place.archived ? `${place.name} (archived)` : place.name;
    const country = place.type === "region" && !filters.countryId ? parentOf(place) : undefined;
    return { id: place.id, name: country ? `${label} · ${country.name}` : label };
  });

  function filteredPlaces(type: PlaceType) {
    return sorted.filter(place => {
      if (place.type !== type) return false;
      if (!`${place.name} ${pathName(place)}`.toLowerCase().includes(search.trim().toLowerCase())) return false;
      const totals = totalsFor(place);
      if (usageFilter === "used" && !totals.clients) return false;
      if (usageFilter === "unused" && totals.clients) return false;
      if (usageFilter === "no-screens" && totals.screens) return false;
      if (type === "region") return !filters.countryId || place.parentId === filters.countryId;
      if (type === "store") {
        const region = parentOf(place);
        return (!filters.countryId || region?.parentId === filters.countryId) && (!filters.regionId || place.parentId === filters.regionId);
      }
      return true;
    });
  }

  async function refresh() {
    if (requestPending.current) return;
    requestPending.current = true;
    setLoading(true);
    setError("");
    setNotice("");
    try { setReport(await listPlaces()); }
    catch (cause) { setError(message(cause)); }
    finally { setLoading(false); requestPending.current = false; }
  }

  function openDraft(next: Draft, trigger: HTMLButtonElement) {
    dialogTrigger.current = trigger;
    setFormError("");
    setNotice("");
    setDraft(next);
  }

  function startCreate(trigger: HTMLButtonElement) {
    const region = tab === "store" ? activeRegions.find(option => option.id === filters.regionId) : undefined;
    const countryId = activeCountries.some(country => country.id === filters.countryId) ? filters.countryId : region?.parentId ?? "";
    const regionId = region?.parentId === countryId ? region.id : "";
    openDraft({ mode: "create", type: tab, name: "", path: { countryId, regionId } }, trigger);
  }

  async function save(change: Change) {
    if (requestPending.current) return;
    requestPending.current = true;
    setSaving(true);
    setFormError("");
    setError("");
    try {
      const response = await clientFetch("/api/geography", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
      await checkResponse(response, "The shared location change could not be saved.");
      try { setReport(await listPlaces()); }
      catch { setError("The change was saved. Refresh to load the updated directory."); }
      setNotice(change.action === "archive" ? "Shared place archived." : change.action === "restore" ? "Shared place restored." : "Shared place saved.");
      setDraft(null);
    } catch (cause) { setFormError(message(cause)); }
    finally { setSaving(false); requestPending.current = false; }
  }

  function closeDraft(open: boolean) {
    if (!open && !requestPending.current) setDraft(null);
  }

  function restoreFocus(event: Event) {
    event.preventDefault();
    const trigger = dialogTrigger.current;
    // A status change removes its action, so focus the current tab's Add button.
    if (trigger?.isConnected && !trigger.disabled) trigger.focus();
    else if (addButton.current && !addButton.current.disabled) addButton.current.focus();
    else refreshButton.current?.focus();
  }

  const editor = draft?.mode === "create" || draft?.mode === "rename" ? draft : null;
  const statusChange = draft?.mode === "archive" || draft?.mode === "restore" ? draft : null;
  const details = draft?.mode === "details" ? draft.place : null;
  const viewingUnlinked = draft?.mode === "unlinked";
  const restoring = statusChange?.mode === "restore";
  const restoreParent = restoring ? parentOf(statusChange.place) : undefined;
  const editorType = editor?.mode === "create" ? editor.type : editor?.place.type;
  const editorLabel = editorType ? sections[editorType].singular : "place";
  const chosenParent = editor?.mode === "create" ? (editor.type === "region" ? editor.path.countryId : editor.path.regionId) : "";
  const canSaveName = !!editor?.name.trim() && (editor.mode === "rename"
    ? editor.name.trim() !== editor.place.name
    : editor.type === "country" || !!chosenParent);

  function submitEditor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || !canSaveName) return;
    const name = editor.name.trim();
    if (editor.mode === "rename") void save({ action: "rename", id: editor.place.id, name, expectedName: editor.place.name });
    else void save({ action: "create", type: editor.type, name, ...(editor.type !== "country" && { parentId: chosenParent }) });
  }

  return <AdministrationShell section="geography" email={email} actions={<>
    <button type="button" ref={refreshButton} className="adm-icon-btn" aria-label="Refresh shared locations" disabled={loading || saving || !!draft} onClick={() => void refresh()}><RefreshCw size={18} aria-hidden="true"/></button>
    <button type="button" ref={addButton} className="adm-primary-btn" disabled={loading || saving || !!error} onClick={event => startCreate(event.currentTarget)}><Plus size={18} aria-hidden="true"/>Add {sections[tab].singular}</button>
  </>}>
    {error && <p className="clients-error" role="alert">{error}</p>}
    {notice && <p className="clients-notice" role="status">{notice}</p>}
    <div className="geography-summary" aria-label="Shared geography overview" aria-busy={loading}>
      {[
        ["Countries", countries.length], ["Regions", regions.length], ["Shared locations", locations.length],
        ["Linked screens", report?.linkedScreens ?? 0],
      ].map(([label, count]) => <div key={label} className="geography-stat">
        <span>{label}</span><strong>{report ? count : "—"}</strong>
      </div>)}
      <button type="button" className="geography-stat geography-stat-button" disabled={loading || !!error || !report}
        onClick={event => openDraft({ mode: "unlinked" }, event.currentTarget)}>
        <span>Unlinked screens</span><strong>{report ? unlinkedScreens : "—"}</strong>
        <small>{report ? `${unlinkedLocations} client locations · View details` : "View details"}</small>
      </button>
    </div>
    <p className="geography-count-note">Catalogue totals include archived places. Usage covers all clients, including archived clients. Country and region usage includes screens in unlinked locations under linked client countries and regions.</p>
    <Tabs value={tab} onValueChange={value => setTab(value as PlaceType)}>
      <TabsList aria-label="Shared locations categories" className="geography-tabs">
        {placeTypes.map(type => <TabsTrigger key={type} value={type}>{sections[type].title}</TabsTrigger>)}
      </TabsList>
      {placeTypes.map(type => {
        const visible = filteredPlaces(type);
        return <TabsContent key={type} value={type} className="clients-card" aria-busy={loading}>
          <div className="geography-filters">
            <label className="clients-field">Search<input type="search" value={search} placeholder={`Search ${sections[type].title.toLowerCase()}`}
              onChange={event => setSearch(event.target.value)}/></label>
            {type !== "country" && <LocationPicker label="Country" value={filters.countryId} options={[allCountries, ...filterOptions(countries)]}
              placeholder="All countries" onChange={countryId => setFilters({ countryId, regionId: "" })}/>}
            {type === "store" && <LocationPicker label="Region" value={filters.regionId}
              options={[allRegions, ...filterOptions(regions.filter(region => !filters.countryId || region.parentId === filters.countryId))]}
              placeholder="All regions" onChange={regionId => setFilters(previous => ({ ...previous, regionId }))}/>}
            <label className="clients-field">Usage<select value={usageFilter} onChange={event => setUsageFilter(event.target.value)}>
              <option value="all">All usage</option><option value="used">Used by clients</option>
              <option value="unused">Unused (no linked clients)</option><option value="no-screens">No screens</option>
            </select></label>
            <div className="geography-filter-actions">
              <span>{visible.length} of {sorted.filter(place => place.type === type).length}</span>
              <button type="button" className="adm-secondary-btn" disabled={!search && usageFilter === "all" && !filters.countryId && !filters.regionId}
                onClick={() => { setSearch(""); setUsageFilter("all"); setFilters(emptyFilters); }}>Clear filters</button>
            </div>
          </div>
          <div className="clients-table-wrap">
            <table className="clients-table geography-table" aria-label={`Shared ${sections[type].title.toLowerCase()}`}>
              <thead><tr><th>Name</th>{type !== "country" && <th>{type === "region" ? "Country" : "Country and region"}</th>}
                {type === "country" && <th className="geography-number">Regions</th>}
                {type !== "store" && <th className="geography-number">Locations</th>}
                <th className="geography-number">Clients</th><th className="geography-number">Screens</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>{visible.map(place => {
                const parent = parentOf(place);
                const ancestor = parent && parentOf(parent);
                const archived = place.archived || !!parent?.archived || !!ancestor?.archived;
                const totals = totalsFor(place);
                return <tr key={place.id}>
                  <td><strong>{place.name}</strong></td>
                  {type !== "country" && <td>{[ancestor?.name, parent?.name].filter(Boolean).join(" · ") || "—"}</td>}
                  {type === "country" && <td className="geography-number">{regionsFor(place).length}</td>}
                  {type !== "store" && <td className="geography-number">{locationsFor(place).length}</td>}
                  <td className="geography-number">{totals.clients}{totals.archivedClients > 0 && <small>{totals.archivedClients} archived</small>}</td>
                  <td className="geography-number">{totals.screens}{totals.archivedScreens > 0 && <small>{totals.archivedScreens} archived</small>}</td>
                  <td>{archived ? "Archived" : "Active"}</td>
                  <td><div className="clients-row-actions geography-row-actions">
                    <button type="button" className="adm-secondary-btn" disabled={loading || saving || !!error} aria-label={`Details for ${place.name}`}
                      onClick={event => openDraft({ mode: "details", place }, event.currentTarget)}>Details</button>
                    {place.archived && (
                      <button type="button" className="adm-secondary-btn" disabled={loading || saving || !!error} aria-label={`Restore ${place.name}`}
                        onClick={event => openDraft({ mode: "restore", place }, event.currentTarget)}>Restore</button>
                    )}{!archived && <>
                      <button type="button" className="adm-secondary-btn" disabled={loading || saving || !!error} aria-label={`Rename ${place.name}`}
                        onClick={event => openDraft({ mode: "rename", place, name: place.name }, event.currentTarget)}>Rename</button>
                      <button type="button" className="adm-secondary-btn adm-danger-btn" disabled={loading || saving || !!error} aria-label={`Archive ${place.name}`}
                        onClick={event => openDraft({ mode: "archive", place }, event.currentTarget)}>Archive</button>
                    </>}</div></td>
                </tr>;
              })}{!visible.length && <tr><td className="clients-empty" colSpan={type === "store" ? 6 : 7}>
                {loading ? "Loading shared locations…" : error ? "Refresh the directory to try again." : `No shared ${sections[type].title.toLowerCase()} match this view.`}
              </td></tr>}</tbody>
            </table>
          </div>
        </TabsContent>;
      })}
    </Tabs>
    <Dialog open={!!details || viewingUnlinked} onOpenChange={closeDraft}>
      <DialogContent className="clients-dialog geography-details-dialog" onCloseAutoFocus={restoreFocus}>
        <DialogHeader>
          <DialogTitle>{details ? details.name : "Unlinked client inventory"}</DialogTitle>
          <DialogDescription>{details
            ? [pathName(details), details.archived ? "Archived" : "Active", "Usage across all clients"].filter(Boolean).join(" · ")
            : "Existing client locations without a shared location link, including locations with zero screens."}</DialogDescription>
        </DialogHeader>
        {details && <>
          <p className="geography-detail-total">{totalsFor(details).clients} clients · {totalsFor(details).screens} screens</p>
          <div className="clients-table-wrap">
            <table className="clients-table geography-detail-table" aria-label="Client usage">
              <thead><tr><th>Client</th><th>Status</th><th className="geography-number">Screens</th></tr></thead>
              <tbody>{usageFor(details).map(row => <tr key={row.clientId}><td>{row.clientName}</td><td>{row.clientArchived ? "Archived" : "Active"}</td>
                <td className="geography-number">{row.screens}</td></tr>)}
                {!usageFor(details).length && <tr><td colSpan={3} className="clients-empty">No linked client inventory.</td></tr>}</tbody>
            </table>
          </div>
          {details.type !== "store" && <>
            <h3>Shared locations ({locationsFor(details).length})</h3>
            <div className="clients-table-wrap">
              <table className="clients-table geography-detail-table" aria-label="Shared locations in this place">
                <thead><tr><th>Location</th><th>Region</th><th>Status</th><th className="geography-number">Clients</th><th className="geography-number">Screens</th></tr></thead>
                <tbody>{locationsFor(details).map(location => <tr key={location.id}>
                  <td>{location.name}</td><td>{parentOf(location)?.name}</td><td>{location.archived ? "Archived" : "Active"}</td>
                  <td className="geography-number">{totalsFor(location).clients}</td><td className="geography-number">{totalsFor(location).screens}</td>
                </tr>)}{!locationsFor(details).length && <tr><td colSpan={5} className="clients-empty">No shared locations.</td></tr>}</tbody>
              </table>
            </div>
          </>}
        </>}
        {viewingUnlinked && <>
          <p className="geography-detail-total">{unlinkedLocations} client locations · {unlinkedScreens} screens</p>
          <div className="clients-table-wrap">
            <table className="clients-table geography-detail-table" aria-label="Unlinked client locations">
              <thead><tr><th>Client</th><th>Country / region</th><th>Location</th><th className="geography-number">Screens</th></tr></thead>
              <tbody>{report?.unlinked.map(row => <tr key={JSON.stringify([row.clientId, row.locationId])}>
                <td>{row.clientName}{row.clientArchived && <small>Archived client</small>}</td>
                <td>{[row.countryName, row.regionName].filter(Boolean).join(" · ") || "—"}</td>
                <td>{row.locationName ?? "Location unavailable"}</td><td className="geography-number">{row.screens}</td>
              </tr>)}{!report?.unlinked.length && <tr><td colSpan={4} className="clients-empty">No unlinked client locations or screens.</td></tr>}</tbody>
            </table>
          </div>
        </>}
      </DialogContent>
    </Dialog>
    <Dialog open={!!editor} onOpenChange={closeDraft}>
      <DialogContent className="clients-dialog" onCloseAutoFocus={restoreFocus} showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{editor?.mode === "rename" ? "Rename" : "Add"} {editorLabel}</DialogTitle>
          <DialogDescription>{editor?.mode === "rename" ? "The new name appears in shared choices. Existing client locations keep their own names." : "This place becomes available to select when creating client inventory."}</DialogDescription>
        </DialogHeader>
        {editor && <form className="clients-form" onSubmit={submitEditor}>
          {editor.mode === "create" && editor.type !== "country" && <>
            <LocationPicker label="Country" value={editor.path.countryId} options={activeCountries} disabled={saving}
              placeholder="Select country" onChange={countryId => setDraft({ ...editor, path: { countryId, regionId: "" } })}/>
            {editor.type === "store" && <LocationPicker label="Region" value={editor.path.regionId}
              options={activeRegions.filter(region => region.parentId === editor.path.countryId)} disabled={saving || !editor.path.countryId}
              placeholder="Select region" onChange={regionId => setDraft({ ...editor, path: { ...editor.path, regionId } })}/>}
          </>}
          <label className="clients-field">Name<input value={editor.name} maxLength={80} required disabled={saving} autoFocus
            onChange={event => setDraft({ ...editor, name: event.target.value })}/></label>
          {formError && <p className="clients-error" role="alert">{formError}</p>}
          <div className="clients-form-actions">
            <button type="button" className="adm-secondary-btn" disabled={saving} onClick={() => closeDraft(false)}>Cancel</button>
            <button type="submit" className="adm-primary-btn" disabled={saving || !canSaveName}>{saving ? "Saving…" : editor.mode === "rename" ? "Save name" : `Add ${editorLabel}`}</button>
          </div>
        </form>}
      </DialogContent>
    </Dialog>
    <AlertDialog open={!!statusChange} onOpenChange={closeDraft}>
      <AlertDialogContent className="adm-dialog" onCloseAutoFocus={restoreFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{restoring ? "Restore" : "Archive"} {statusChange?.place.name}?</AlertDialogTitle>
          <AlertDialogDescription>{restoring
            ? restoreParent?.archived ? `Restore ${restoreParent.name} first.` : "This makes the place available in shared choices again."
            : statusChange && `At the last refresh, this place was linked to ${totalsFor(statusChange.place).clients} clients and contained ${totalsFor(statusChange.place).screens} screens (including archived client usage). Archiving removes the place from future shared choices. Existing client inventory stays available.`}</AlertDialogDescription>
        </AlertDialogHeader>
        {formError && <p className="clients-error" role="alert">{formError}</p>}
        <AlertDialogFooter><AlertDialogCancel disabled={saving}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={saving || restoreParent?.archived} onClick={event => {
            event.preventDefault();
            if (statusChange) void save({ action: statusChange.mode, id: statusChange.place.id });
          }}>
            {restoring ? saving ? "Restoring…" : "Restore" : saving ? "Archiving…" : "Archive"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </AdministrationShell>;
}
