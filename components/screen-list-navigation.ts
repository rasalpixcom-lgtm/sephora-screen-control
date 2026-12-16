import { useEffect, useMemo, useRef, useSyncExternalStore, type MouseEvent, type RefObject } from "react";
import { emptyOnSignScreenFilters, validOnSignScreenFilters } from "@/lib/onsign-screen-filters";

const screensPath = "/admin/screens";
const filterChangeEvent = "screen-list-filter-change";
const emptyFragment = () => "";
const readFragment = () => window.location.hash;
const skipSubscription = () => () => {};
const positionKeys = ["scroll", "row", "offset", "left"] as const;

type ScreenListPosition = { top: number; left: number; row: string | null; offset: number };

function subscribe(listener: () => void) {
  window.addEventListener(filterChangeEvent, listener);
  window.addEventListener("hashchange", listener);
  window.addEventListener("popstate", listener);
  return () => {
    window.removeEventListener(filterChangeEvent, listener);
    window.removeEventListener("hashchange", listener);
    window.removeEventListener("popstate", listener);
  };
}

function screenListHref(path: string, params: URLSearchParams) {
  const fragment = params.toString();
  return fragment ? `${path}#${fragment}` : path;
}

function workspaceParams(fragment: string, clientId: string | null) {
  const params = new URLSearchParams(fragment.slice(1));
  return clientId && params.get("client") === clientId ? params : new URLSearchParams();
}

function replaceListLocation(params: URLSearchParams) {
  window.history.replaceState(window.history.state, "", screenListHref(screensPath, params));
}

function savedScroll(params: URLSearchParams, key: "scroll" | "left") {
  const value = params.get(key);
  return value !== null && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

// The fragment keeps local filters, including Wi-Fi names, out of HTTP requests.
export function useScreenListNavigation(clientId: string | null) {
  const fragment = useSyncExternalStore(clientId ? subscribe : skipSubscription, clientId ? readFragment : emptyFragment, emptyFragment);
  useEffect(() => {
    if (!clientId || !fragment || window.location.pathname !== screensPath) return;
    const current = readFragment();
    if (!current || workspaceParams(current, clientId).size) return;
    replaceListLocation(new URLSearchParams());
    window.dispatchEvent(new Event(filterChangeEvent));
  }, [clientId, fragment]);
  return useMemo(() => {
    const params = workspaceParams(fragment, clientId);
    const backHref = screenListHref(screensPath, params);
    const top = savedScroll(params, "scroll");
    const position: ScreenListPosition | null = top === null ? null
      : { top, left: savedScroll(params, "left") ?? 0, row: params.get("row"), offset: Number(params.get("offset")) };
    for (const key of positionKeys) params.delete(key);
    if (params.size === 1) params.delete("client");
    const geography = { countryId: params.get("countryId") ?? "", regionId: params.get("regionId") ?? "", storeId: params.get("storeId") ?? "" };
    const onSign = { connectivity: params.get("connectivity") ?? "", ssid: params.get("ssid") ?? "", os: params.get("os") ?? "" };
    return {
      search: (params.get("search") ?? "").slice(0, 200),
      geography,
      needsPlaybackResolution: params.get("needsPlaybackResolution") === "1",
      onSign: validOnSignScreenFilters(onSign) ? onSign : emptyOnSignScreenFilters(),
      position,
      backHref,
      detailsHref: (id: string) => screenListHref(`${screensPath}/${encodeURIComponent(id)}`, params),
    };
  }, [clientId, fragment]);
}

export type ScreenListFilterChanges = Partial<Record<"search" | "countryId" | "regionId" | "storeId" | "connectivity" | "ssid" | "os" | "needsPlaybackResolution", string>>;

export function updateScreenListFilters(clientId: string, changes: ScreenListFilterChanges) {
  const params = workspaceParams(readFragment(), clientId);
  for (const key of positionKeys) params.delete(key);
  params.delete("client");
  for (const [key, value] of Object.entries(changes)) {
    if (value) params.set(key, value);
    else params.delete(key);
  }
  if (params.size) params.set("client", clientId);
  replaceListLocation(params);
  window.dispatchEvent(new Event(filterChangeEvent));
}

export function rememberScreenListPosition(event: MouseEvent<HTMLAnchorElement>, clientId: string) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.currentTarget;
  const params = workspaceParams(link.hash, clientId);
  params.set("client", clientId);
  params.set("scroll", String(Math.max(0, Math.round(window.scrollY))));
  const table = link.closest<HTMLDivElement>(".adm-table-wrap");
  params.set("left", String(Math.max(0, Math.round(table?.scrollLeft ?? 0))));
  const row = link.closest("tr");
  if (row?.id) {
    params.set("row", row.id);
    params.set("offset", String(Math.round(row.getBoundingClientRect().top)));
  }
  replaceListLocation(params);
  link.hash = params.toString();
}

export function useRestoreScreenListPosition(position: ScreenListPosition | null, table: RefObject<HTMLDivElement | null>, ready: boolean) {
  const restored = useRef<typeof position>(null);
  useEffect(() => {
    if (!ready || !position || restored.current === position) return;
    const frame = window.requestAnimationFrame(() => {
      restored.current = position;
      table.current?.scrollTo({ left: position.left, behavior: "instant" });
      const row = position.row && document.getElementById(position.row);
      const top = row && Number.isFinite(position.offset)
        ? window.scrollY + row.getBoundingClientRect().top - position.offset
        : position.top;
      window.scrollTo({ top, behavior: "instant" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [position, ready, table]);
}
