"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, Check, ChevronRight, Globe2, Layers3, LayoutGrid, MapPin, Monitor, RotateCcw, Search, SlidersHorizontal } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import type { Display, Entity, Member, Selection } from "@/lib/store";
import "./controller-panel.css";
import { screensFor, toggleSelectedScreen } from "@/lib/screens";
import { clientFetch } from "@/lib/client-fetch";
import PreviewIssues, { previewChecksForInventory } from "@/components/preview-issues";
import type { HealthSnapshot } from "@/lib/preview-health";
import ControllerGroupScreens from "@/components/controller-group-screens";

type State = { clientId?: string; entities: Entity[]; members: Member[]; display: Display };
type Props = {
  state: State;
  busy: boolean;
  canManageInventory: boolean;
  onDisplayChange: (selection: Selection) => void;
  onRotationChange: (rotation: Partial<Pick<Display, "autoAdvance" | "intervalSeconds">>) => void;
};

function screenPlace(screen: Entity, entities: Entity[]) {
  const location = entities.find((item) => item.id === screen.parentId);
  const region = entities.find((item) => item.id === location?.parentId);
  return [location?.name, region?.name].filter(Boolean).join(" · ");
}

const voiceSettingsPath = "/api/controller-complaint-voice";

async function readVoiceSetting(response: Response) {
  if (!response.ok) throw new Error("Complaint voice setting is unavailable.");
  const { voiceEnabled } = await response.json() as { voiceEnabled?: unknown };
  if (typeof voiceEnabled !== "boolean") throw new Error("Invalid complaint voice setting.");
  return voiceEnabled;
}

function ComplaintVoiceSwitch() {
  const [voiceEnabled, setVoiceEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    const lifecycle = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let available = true;
    async function refresh() {
      const startedAt = revision.current;
      const isCurrent = () => !lifecycle.signal.aborted && startedAt === revision.current;
      try {
        if (pending.current) return;
        const response = await clientFetch(voiceSettingsPath, { cache: "no-store", signal: lifecycle.signal });
        if (response.status === 404 && isCurrent()) {
          available = false;
          setVoiceEnabled(null);
          setLoadFailed(false);
          setSaveFailed(false);
          return;
        }
        const value = await readVoiceSetting(response);
        if (isCurrent()) {
          setVoiceEnabled(value);
          setLoadFailed(false);
        }
      } catch {
        if (isCurrent()) setLoadFailed(true);
      } finally {
        if (available && !lifecycle.signal.aborted) timer = setTimeout(refresh, 5000);
      }
    }
    void refresh();
    return () => { lifecycle.abort(); clearTimeout(timer); };
  }, []);

  async function save(value: boolean) {
    if (pending.current) return;
    pending.current = true;
    // A read started before this write may contain the previous setting.
    revision.current++;
    setSaving(true);
    setSaveFailed(false);
    try {
      const response = await clientFetch(voiceSettingsPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ voiceEnabled: value }),
      });
      setVoiceEnabled(await readVoiceSetting(response));
      setLoadFailed(false);
    } catch {
      setSaveFailed(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  if (voiceEnabled === null && !loadFailed) return null;
  return <div className="ctrl-voice-control">
    {voiceEnabled !== null && <div className="ctrl-rotation"><span>Complaint voice alerts</span><Switch checked={voiceEnabled} disabled={saving} onCheckedChange={save} aria-label="Complaint voice alerts"/></div>}
    {saveFailed && <span className="ctrl-voice-error" role="alert">Could not confirm the change. Check the switch before trying again.</span>}
    {loadFailed && !saveFailed && <span className="ctrl-voice-error" role="status">Could not load complaint voice alerts. Retrying.</span>}
  </div>;
}

export default function ControllerPanel({ state, busy, canManageInventory, onDisplayChange, onRotationChange }: Props) {
  const locationSetup = canManageInventory
    ? <>Add a screen in <Link href="/admin/screens">Admin → Screens</Link> to make its location available here.</>
    : "Ask an Admin to add screens here.";
  const { entities, members, display } = state;
  const selection = display.selection;
  const selectionMode = selection.groupId ? "groups" : "locations";
  const [browse, setBrowse] = useState<{ scope: string; mode: "locations" | "groups" | "issues" } | null>(null);
  const scope = [selection.groupId, selection.countryId, selection.regionId, selection.storeId].join("|");
  const mode = browse?.mode === "issues" || browse?.scope === scope ? browse.mode : selectionMode;
  const setMode = (next: "locations" | "groups" | "issues") => setBrowse({ scope, mode: next });
  const [query, setQuery] = useState("");
  const [health, setHealth] = useState<HealthSnapshot | null>(null);
  const [healthError, setHealthError] = useState("");
  useEffect(() => {
    let disposed = false, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let checksPaused = false;
      try {
        const response = await clientFetch("/api/preview-health", { cache: "no-store" });
        if (!response.ok) throw new Error(response.status === 401 ? "Your session expired. Sign in again to view preview checks." : "Preview checks could not be loaded. Retrying automatically.");
        const snapshot: HealthSnapshot = await response.json();
        checksPaused = snapshot.automaticChecksPaused === true;
        if (!disposed) { setHealth(snapshot); setHealthError(""); }
      } catch (error) { if (!disposed) setHealthError(error instanceof Error ? error.message : "Preview checks could not be loaded."); }
      finally { if (!disposed && !checksPaused) timer = setTimeout(poll, 5000); }
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [state.clientId]);

  const currentHealth = previewChecksForInventory(entities, health, state.clientId);
  const issueCount = healthError || currentHealth?.inventoryError || !currentHealth?.inventoryAt
    ? null : [...currentHealth.checks.values()].filter(check => check.status === "unavailable").length;
  const countries = entities.filter((item) => item.type === "country");
  const regions = selection.countryId ? entities.filter((item) => item.type === "region" && item.parentId === selection.countryId) : [];
  const locations = selection.regionId ? entities.filter((item) => item.type === "store" && item.parentId === selection.regionId) : [];
  const groups = entities.filter((item) => item.type === "group");
  const screenCounts = useMemo(() => {
    const byId = new Map(entities.map((item) => [item.id, item]));
    const counts = new Map<string, number>();
    for (const screen of entities) {
      if (screen.type !== "screen") continue;
      const location = byId.get(screen.parentId || "");
      const region = byId.get(location?.parentId || "");
      for (const id of [location?.id, region?.id, region?.parentId]) {
        if (id) counts.set(id, (counts.get(id) || 0) + 1);
      }
    }
    return counts;
  }, [entities]);
  const country = countries.find((item) => item.id === selection.countryId);
  const region = regions.find((item) => item.id === selection.regionId);
  const location = locations.find((item) => item.id === selection.storeId);
  const group = groups.find((item) => item.id === selection.groupId);
  const scopeReady = mode === "groups" ? !!selection.groupId : !!selection.storeId && !selection.groupId;
  const availableScreens = useMemo(() => screensFor(state, { ...selection, screenIds: undefined }), [state, selection]);
  const wallScreens = useMemo(() => screensFor(state, selection), [state, selection]);
  const visibleScreens = availableScreens.filter((screen) => `${screen.name} ${screenPlace(screen, entities)}`.toLowerCase().includes(query.trim().toLowerCase()));
  const noScreensSelected = selection.screenIds === null;
  const allScreensSelected = !noScreensSelected && !selection.screenIds?.length;
  const wallLabel = group?.name || [country?.name, region?.name, location?.name].filter(Boolean).join(" / ") || (allScreensSelected ? "All locations" : "Selected screens");
  let screenStatus = "No screens selected for the wall";
  if (selection.screenIds?.length) screenStatus = `${selection.screenIds.length} selected for the wall`;
  else if (allScreensSelected) {
    const count = availableScreens.length;
    screenStatus = count === 1 ? "The screen in this location is on the wall" : `All ${count} screens in this location are on the wall`;
  }

  function selectScreen(id: string) {
    onDisplayChange(toggleSelectedScreen(selection, id));
  }

  function countScreens(scope: Selection) {
    return screenCounts.get(scope.storeId || scope.regionId || scope.countryId || "") || 0;
  }

  return <div className="ctrl">
    <section className="ctrl-live" aria-label="Current wall display">
      <div className="ctrl-live-copy">

        <span className="ctrl-live-kicker"><span className="ctrl-live-dot"/> Current wall view {wallScreens.some((item) => item.isDemo) && <span className="ctrl-demo">SAMPLE DATA</span>}</span>
        <strong>{wallLabel}</strong>
        <span>{wallScreens.length} {wallScreens.length === 1 ? "screen" : "screens"} in this view{selection.screenIds?.length ? ` · ${selection.screenIds.length} individually selected` : ""}</span>
      </div>
      <div className="ctrl-live-actions">

        <div className="ctrl-rotation"><span>Rotate pages</span><Switch checked={display.autoAdvance} disabled={busy} onCheckedChange={(checked) => onRotationChange({ autoAdvance: checked })} aria-label="Auto-rotate wall"/></div>
        <label className="ctrl-interval">Every <select aria-label="Rotation interval" disabled={busy || !display.autoAdvance} value={display.intervalSeconds} onChange={(event) => onRotationChange({ intervalSeconds: Number(event.target.value) })}>{[5, 10, 15, 20, 30, 60].map((seconds) => <option key={seconds} value={seconds}>{seconds}s</option>)}</select></label>
        <ComplaintVoiceSwitch/>
        <Link href="/monitor" className="ctrl-open-wall"><LayoutGrid size={17}/> View monitor <ArrowRight size={16}/></Link>
      </div>
    </section>

    <div className="ctrl-mode" role="tablist" aria-label="Choose how to browse screens">
      <button role="tab" aria-selected={mode === "locations"} className={mode === "locations" ? "active" : ""} onClick={() => { setMode("locations"); setQuery(""); }}><MapPin size={19}/><span><strong>By location</strong><small>Country → region → location</small></span></button>
      <button role="tab" aria-selected={mode === "groups"} className={mode === "groups" ? "active" : ""} onClick={() => { setMode("groups"); setQuery(""); }}><Layers3 size={19}/><span><strong>Groups</strong><small>Screens across locations</small></span><span className="ctrl-mode-count">{groups.length}</span></button>
      <button role="tab" aria-selected={mode === "issues"} className={mode === "issues" ? "active" : ""} onClick={() => setMode("issues")}><AlertTriangle size={19}/><span><strong>Preview issues</strong></span><span className="ctrl-mode-count">{issueCount ?? "—"}</span></button>
    </div>

    {mode === "issues" ? <PreviewIssues clientId={state.clientId} entities={entities} health={health} error={healthError} busy={busy} onDisplayChange={onDisplayChange}/> : <div className="ctrl-grid">
      <section className="ctrl-panel ctrl-browse" aria-label={mode === "locations" ? "Browse by location" : "Browse groups"}>
        <div className="ctrl-panel-head"><div><span className="ctrl-overline">{mode === "locations" ? "Choose a location" : "Choose a group"}</span><h2>{mode === "locations" ? "Browse locations" : "Choose a group"}</h2><p>{mode === "locations" ? "Select a country, then a region and location." : "Show matching screens from multiple locations together."}</p></div><button className="ctrl-reset" disabled={busy} onClick={() => onDisplayChange({})}><RotateCcw size={15}/> Show all</button></div>
        {mode === "locations" ? <>{country && <nav className="ctrl-path" aria-label="Location path"><button disabled={busy} onClick={() => { setQuery(""); onDisplayChange({}); }}>Countries</button>{country && <><ChevronRight size={14}/><button disabled={busy} onClick={() => { setQuery(""); onDisplayChange({ countryId: country.id }); }}>{country.name}</button></>}{region && <><ChevronRight size={14}/><button disabled={busy} onClick={() => { setQuery(""); onDisplayChange({ countryId: selection.countryId, regionId: region.id }); }}>{region.name}</button></>}</nav>}<div className="ctrl-steps">
          {!country && <div className="ctrl-step"><div className="ctrl-step-head"><div><h3>Countries</h3></div><span className="ctrl-step-total">{countries.length}</span></div><div className="ctrl-options">{countries.map((item) => { const count = countScreens({ countryId: item.id }); return <button key={item.id} className={`ctrl-option ${selection.countryId === item.id ? "selected" : ""}`} aria-pressed={selection.countryId === item.id} disabled={busy} onClick={() => { setQuery(""); onDisplayChange({ countryId: item.id }); }}><span className="ctrl-option-icon"><Globe2 size={18}/></span><span className="ctrl-option-name">{item.name}<small>{count} {count === 1 ? "screen" : "screens"}</small></span>{selection.countryId === item.id ? <Check size={17}/> : <ChevronRight size={17}/>}</button>; })}{!countries.length && <div className="ctrl-empty">No countries yet. {locationSetup}</div>}</div></div>}
          {country && !region && <div className="ctrl-step"><div className="ctrl-step-head"><div><h3>Region</h3><p>Only regions in {country.name} appear here.</p></div><span className="ctrl-step-total">{regions.length}</span></div><div className="ctrl-options">{regions.map((item) => { const count = countScreens({ regionId: item.id }); return <button key={item.id} className={`ctrl-option ${selection.regionId === item.id ? "selected" : ""}`} aria-pressed={selection.regionId === item.id} disabled={busy} onClick={() => { setQuery(""); onDisplayChange({ countryId: country.id, regionId: item.id }); }}><span className="ctrl-option-icon"><MapPin size={18}/></span><span className="ctrl-option-name">{item.name}<small>{count} {count === 1 ? "screen" : "screens"}</small></span>{selection.regionId === item.id ? <Check size={17}/> : <ChevronRight size={17}/>}</button>; })}{!regions.length && <div className="ctrl-empty">No regions in {country.name}. {locationSetup}</div>}</div></div>}
          {region && <div className="ctrl-step"><div className="ctrl-step-head"><div><h3>Location or mall</h3><p>Choose where the screens are installed.</p></div><span className="ctrl-step-total">{locations.length}</span></div><div className="ctrl-options">{locations.map((item) => { const count = countScreens({ storeId: item.id }); return <button key={item.id} className={`ctrl-option ${location?.id === item.id ? "selected" : ""}`} aria-pressed={location?.id === item.id} disabled={busy} onClick={() => { setQuery(""); onDisplayChange({ countryId: selection.countryId, regionId: region.id, storeId: item.id }); }}><span className="ctrl-option-icon"><MapPin size={18}/></span><span className="ctrl-option-name">{item.name}<small>{count} {count === 1 ? "screen" : "screens"}</small></span>{location?.id === item.id ? <Check size={17}/> : <ChevronRight size={17}/>}</button>; })}{!locations.length && <div className="ctrl-empty">No locations in {region.name}. {locationSetup}</div>}</div></div>}
        </div></> : <div className="ctrl-steps"><div className="ctrl-step"><div className="ctrl-step-head"><span className="ctrl-step-number"><Layers3 size={18}/></span><div><h3>Available groups</h3><p>Select one to show its screens on the wall.</p></div><span className="ctrl-step-total">{groups.length}</span></div><div className="ctrl-options">{groups.map((item) => { const count = members.filter((member) => member.groupId === item.id).length; return <button key={item.id} className={`ctrl-option ${group?.id === item.id ? "selected" : ""}`} aria-pressed={group?.id === item.id} disabled={busy} onClick={() => { setQuery(""); onDisplayChange({ groupId: item.id }); }}><span className="ctrl-option-icon"><Layers3 size={18}/></span><span className="ctrl-option-name">{item.name}<small>{count} {count === 1 ? "screen" : "screens"} across locations</small></span>{group?.id === item.id ? <Check size={17}/> : <ChevronRight size={17}/>}</button>; })}{!groups.length && <div className="ctrl-empty">No groups yet. {canManageInventory ? <><Link href="/admin/groups">Create a group</Link> in Admin.</> : "Ask an Admin to create a group."}</div>}</div></div></div>}
      </section>

      <section className="ctrl-panel ctrl-screens" aria-label="Screens in selected location or group">
        {scopeReady && mode === "groups" && group ? <ControllerGroupScreens key={group.id} group={group} entities={entities} members={members} selection={selection} wallScreens={wallScreens} busy={busy} onDisplayChange={onDisplayChange} onSelectScreen={selectScreen}/> : <>
        <div className="ctrl-panel-head"><div><span className="ctrl-overline">{mode === "groups" ? "GROUP SCREENS" : "Choose screens"}</span><h2>{scopeReady ? group?.name || location?.name || "Screens" : "Screens"}</h2>{scopeReady && <p>All screens are shown by default. Select screens to show a smaller set.</p>}</div>{scopeReady && <span className="ctrl-screen-count">{availableScreens.length}</span>}</div>
        {scopeReady ? <>
          <div className="ctrl-screen-tools">
            <label className="ctrl-search"><Search size={18}/><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search these screens" aria-label="Search these screens"/></label>
            <button className={`ctrl-all ${allScreensSelected ? "active" : ""}`} disabled={busy} onClick={() => onDisplayChange({ ...selection, screenIds: undefined })}>All screens</button>
          </div>
          <div className="ctrl-screen-list">{visibleScreens.map((screen) => <button key={screen.id} className={`ctrl-screen ${selection.screenIds?.includes(screen.id) ? "selected" : ""}`} aria-pressed={!!selection.screenIds?.includes(screen.id)} disabled={busy} onClick={() => selectScreen(screen.id)}><span className="ctrl-screen-icon"><Monitor size={20}/></span><span className="ctrl-screen-label"><strong>{screen.name}</strong><small>{screenPlace(screen, entities)}</small></span><span className={`ctrl-source ${screen.liveUrl ? "ready" : ""}`}>{screen.liveUrl ? "Preview link" : "No preview link"}</span><span className="ctrl-check">{selection.screenIds?.includes(screen.id) && <Check size={14}/>}</span></button>)}{!visibleScreens.length && <div className="ctrl-empty">{query ? "No screens match this search." : "There are no screens here yet."}</div>}</div>
          <div className="ctrl-screen-foot"><SlidersHorizontal size={16}/>{screenStatus}</div>
        </> : <div className="ctrl-screen-wait"><div className="ctrl-screen-wait-icon"><Monitor size={30}/></div><strong>{mode === "groups" ? "Choose a group to view its screens." : "Choose a location to view its screens."}</strong>{mode === "locations" && <div className="ctrl-wait-steps"><span className={country ? "done" : ""}>Country</span><ChevronRight size={14}/><span className={region ? "done" : ""}>Region</span><ChevronRight size={14}/><span className={location ? "done" : ""}>Location</span><ChevronRight size={14}/><span>Screens</span></div>}</div>}
        </>}
      </section>
    </div>}
  </div>;
}
