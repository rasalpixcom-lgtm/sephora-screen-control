import { FRAME_TIMEOUT_MS, onSignToken } from "./onsign-stream";
import { previewSourceFingerprint } from "./preview-source";

export const CHECK_INTERVAL_MS = 60000;
export const RESULT_MAX_AGE_MS = 180000;
export const CHECK_TICK_MS = 1000;
export const MAX_CHECK_CONCURRENCY = 48;
const MIN_CHECK_CONCURRENCY = 3;
const PROBE_WAVE_MS = FRAME_TIMEOUT_MS + CHECK_TICK_MS;
const CHECK_BUDGET_MS = RESULT_MAX_AGE_MS - 5 * CHECK_TICK_MS;
const regularWaves = Math.floor((CHECK_BUDGET_MS - CHECK_INTERVAL_MS) / PROBE_WAVE_MS);
export type PreviewHealthStatus = "available" | "unavailable" | "checking" | "unknown" | "no_link" | "unsupported";
export type PreviewHealth = { screenId: string; sourceFingerprint: string | null; status: PreviewHealthStatus; lastImageAt: string | null; checkedAt: string | null };
type Screen = { id: string; liveUrl: string | null };
type Result = { received: boolean; at: number };
type Probe = (token: string) => { result: Promise<Result>; cancel: () => void };
type Entry = { token: string | null; sourceFingerprint: string | null; status: PreviewHealthStatus; lastImageAt: number | null; checkedAt: number | null; due: number };
export type PreviewObservation = { screenId:string; token:string; received:boolean; checkedAt:number };

// One queue per client, independent of wall selection and connected browsers.
export class PreviewHealthChecker {
  private entries = new Map<string, Entry>();
  private active = new Map<string, { entry: Entry; cancel: () => void }>();
  private concurrency = MIN_CHECK_CONCURRENCY;
  private recheckInterval = CHECK_INTERVAL_MS;
  constructor(private probe: Probe, private now: () => number = Date.now, private onResult?: (result:PreviewObservation) => void) {}

  sync(screens: Screen[]) {
    const now = this.now();
    const ids = new Set(screens.map(screen => screen.id));
    for (const [id, entry] of this.entries) {
      if (!ids.has(id)) { this.entries.delete(id); this.active.get(id)?.cancel(); this.active.delete(id); }
      else if (entry.checkedAt !== null && entry.checkedAt > now) entry.due = now;
    }
    for (const screen of screens) {
      const token = screen.liveUrl ? onSignToken(screen.liveUrl) : null;
      const initial: PreviewHealthStatus = !screen.liveUrl ? "no_link" : !token ? "unsupported" : "unknown";
      const old = this.entries.get(screen.id);
      if (old && old.token === token && (token || old.status === initial)) continue;
      this.active.get(screen.id)?.cancel(); this.active.delete(screen.id);
      this.entries.set(screen.id, { token, sourceFingerprint: token ? previewSourceFingerprint(token) : null, status: initial, checkedAt: null, lastImageAt: null, due: now });
    }
    // Budget for full-length probes before tightening the normal recheck interval.
    const sourceCount = [...this.entries.values()].filter(entry => entry.token).length;
    this.concurrency = Math.min(MAX_CHECK_CONCURRENCY, Math.max(MIN_CHECK_CONCURRENCY, Math.ceil(sourceCount / regularWaves)));
    const sweepTime = Math.ceil(sourceCount / this.concurrency) * PROBE_WAVE_MS;
    const recheckInterval = Math.min(CHECK_INTERVAL_MS, Math.max(CHECK_TICK_MS, CHECK_BUDGET_MS - sweepTime));
    if (recheckInterval < this.recheckInterval) {
      for (const entry of this.entries.values()) {
        if (entry.checkedAt !== null) entry.due = Math.min(entry.due, entry.checkedAt + recheckInterval);
      }
    }
    this.recheckInterval = recheckInterval;
  }

  pump() {
    const due = [...this.entries].filter(([id, entry]) => entry.token && entry.due <= this.now() && !this.active.has(id)).sort((a, b) => a[1].due - b[1].due);
    for (const [id, entry] of due) {
      if (this.active.size >= this.concurrency) break;
      const task = this.probe(entry.token!);
      this.active.set(id, { entry, cancel: task.cancel });
      if (entry.checkedAt === null) entry.status = "checking";
      const finish = (result: Result) => {
        if (this.entries.get(id) !== entry || this.active.get(id)?.entry !== entry) return;
        this.active.delete(id);
        entry.status = result.received ? "available" : "unavailable";
        entry.checkedAt = result.at;
        if (result.received) entry.lastImageAt = result.at;
        entry.due = this.now() + this.recheckInterval;
        this.onResult?.({ screenId:id, token:entry.token!, received:result.received, checkedAt:result.at });
      };
      void task.result.then(finish, () => finish({ received: false, at: this.now() }));
    }
  }

  snapshot(): PreviewHealth[] {
    return [...this.entries].map(([screenId, entry]) => ({
      screenId,
      sourceFingerprint: entry.sourceFingerprint,
      status: entry.checkedAt !== null && this.now() - entry.checkedAt > RESULT_MAX_AGE_MS ? "unknown" : entry.status,
      lastImageAt: entry.lastImageAt === null ? null : new Date(entry.lastImageAt).toISOString(),
      checkedAt: entry.checkedAt === null ? null : new Date(entry.checkedAt).toISOString(),
    }));
  }

  snapshotFor(screens: Screen[]): PreviewHealth[] {
    const checks = new Map(this.snapshot().map(check => [check.screenId, check]));
    return screens.map(screen => {
      const token = screen.liveUrl ? onSignToken(screen.liveUrl) : null;
      const status: PreviewHealthStatus = !screen.liveUrl ? "no_link" : !token ? "unsupported" : "unknown";
      const entry = this.entries.get(screen.id);
      return entry && entry.token === token && (token || entry.status === status)
        ? checks.get(screen.id)!
        : { screenId: screen.id, sourceFingerprint: null, status, lastImageAt: null, checkedAt: null };
    });
  }

  stop() { this.entries.clear(); for (const task of this.active.values()) task.cancel(); this.active.clear(); }
}
