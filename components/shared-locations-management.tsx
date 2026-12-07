"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Plus, RefreshCw } from "lucide-react";
import AdministrationShell from "@/components/administration-shell";
import LocationPicker from "@/components/location-picker";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { clientFetch } from "@/lib/client-fetch";
import type { SharedGeographyPlace as Place, SharedPlaceType as PlaceType } from "@/lib/shared-geography";
import "./shared-locations-management.css";

const sections = {
  country: { title: "Countries", singular: "country" },
  region: { title: "Regions", singular: "region" },
  store: { title: "Locations", singular: "location" },
} as const;

type Filters = { countryId: string; regionId: string };
type Draft = { mode: "create"; type: PlaceType; name: string; path: Filters }
  | { mode: "rename"; place: Place; name: string }
  | { mode: "archive" | "restore"; place: Place };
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

async function listPlaces(signal?: AbortSignal): Promise<Place[]> {
  const response = await clientFetch("/api/geography?manage=1", { cache: "no-store", signal });
  await checkResponse(response, "Shared locations could not be loaded.");
  const { places } = await response.json() as { places: Place[] };
  return places;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "Please try again.";
}

export default function SharedLocationsManagement({ email }: { email: string }) {
  const [tab, setTab] = useState<PlaceType>("country");
  const [places, setPlaces] = useState<Place[]>([]);
  const [filters, setFilters] = useState(emptyFilters);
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
      if (!controller.signal.aborted) setPlaces(next);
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
  const activeCountries = countries.filter(place => !place.archived);
  const activeRegions = regions.filter(place => !place.archived && !!place.parentId && byId.get(place.parentId)?.archived === false);
  const parentOf = (place: Place) => place.parentId ? byId.get(place.parentId) : undefined;
  const filterOptions = (options: Place[]) => options.map(place => {
    const label = place.archived ? `${place.name} (archived)` : place.name;
    const country = place.type === "region" && !filters.countryId ? parentOf(place) : undefined;
    return { id: place.id, name: country ? `${label} · ${country.name}` : label };
  });

  function filteredPlaces(type: PlaceType) {
    return sorted.filter(place => {
      if (place.type !== type) return false;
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
    try { setPlaces(await listPlaces()); }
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
      try { setPlaces(await listPlaces()); }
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
    <Tabs value={tab} onValueChange={value => setTab(value as PlaceType)}>
      <TabsList aria-label="Shared locations categories" className="geography-tabs">
        {placeTypes.map(type => <TabsTrigger key={type} value={type}>{sections[type].title}</TabsTrigger>)}
      </TabsList>
      {placeTypes.map(type => {
        const visible = filteredPlaces(type);
        return <TabsContent key={type} value={type} className="clients-card" aria-busy={loading}>
          {type !== "country" && <div className="geography-filters">
            <LocationPicker label="Country" value={filters.countryId} options={[allCountries, ...filterOptions(countries)]}
              placeholder="All countries" onChange={countryId => setFilters({ countryId, regionId: "" })}/>
            {type === "store" && <LocationPicker label="Region" value={filters.regionId}
              options={[allRegions, ...filterOptions(regions.filter(region => !filters.countryId || region.parentId === filters.countryId))]}
              placeholder="All regions" onChange={regionId => setFilters(previous => ({ ...previous, regionId }))}/>}
          </div>}
          <div className="clients-table-wrap">
            <table className="clients-table geography-table" aria-label={`Shared ${sections[type].title.toLowerCase()}`}>
              <thead><tr><th>Name</th>{type !== "country" && <th>{type === "region" ? "Country" : "Country and region"}</th>}<th>Status</th><th>Actions</th></tr></thead>
              <tbody>{visible.map(place => {
                const parent = parentOf(place);
                const ancestor = parent && parentOf(parent);
                const archived = place.archived || !!parent?.archived || !!ancestor?.archived;
                return <tr key={place.id}>
                  <td><strong>{place.name}</strong></td>
                  {type !== "country" && <td>{[ancestor?.name, parent?.name].filter(Boolean).join(" · ") || "—"}</td>}
                  <td>{archived ? "Archived" : "Active"}</td>
                  <td>{place.archived && <div className="clients-row-actions geography-row-actions">
                    <button type="button" className="adm-secondary-btn" disabled={loading || saving || !!error} aria-label={`Restore ${place.name}`}
                      onClick={event => openDraft({ mode: "restore", place }, event.currentTarget)}>Restore</button>
                  </div>}{!archived && <div className="clients-row-actions geography-row-actions">
                    <button type="button" className="adm-secondary-btn" disabled={loading || saving || !!error} aria-label={`Rename ${place.name}`}
                      onClick={event => openDraft({ mode: "rename", place, name: place.name }, event.currentTarget)}>Rename</button>
                    <button type="button" className="adm-secondary-btn adm-danger-btn" disabled={loading || saving || !!error} aria-label={`Archive ${place.name}`}
                      onClick={event => openDraft({ mode: "archive", place }, event.currentTarget)}>Archive</button>
                  </div>}</td>
                </tr>;
              })}{!visible.length && <tr><td className="clients-empty" colSpan={type === "country" ? 3 : 4}>
                {loading ? "Loading shared locations…" : error ? "Refresh the directory to try again." : `No shared ${sections[type].title.toLowerCase()} match this view.`}
              </td></tr>}</tbody>
            </table>
          </div>
        </TabsContent>;
      })}
    </Tabs>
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
            : "This removes the place from future shared choices. Existing client inventory stays available."}</AlertDialogDescription>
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
