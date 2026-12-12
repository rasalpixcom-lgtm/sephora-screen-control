import { activeClientId, activeWorkspace, runWithWorkspace } from "./client-workspace";
import { withCurrentWorkerWorkspace } from "./client-worker-scope";
import { database } from "./database";
import { CHECK_TICK_MS, PreviewHealthChecker, type PreviewObservation } from "./preview-health";
import { probePreview } from "./preview-probe";
import { previewFingerprintForLink, previewSourceFingerprint } from "./preview-source";
import { reconcilePreviewInventory, recordPreviewResult } from "./preview-incidents";

type Service = { checker: PreviewHealthChecker; inventoryAt: number | null; inventoryError: boolean; persistenceError: boolean; timer?: ReturnType<typeof setTimeout> };
const shared = globalThis as typeof globalThis & { pixcomPreviewHealth?: Map<string,Service> };
const disabledService: Service = {
  checker: new PreviewHealthChecker(probePreview), inventoryAt: null, inventoryError: false, persistenceError: false,
};
const INVENTORY_REFRESH_MS = 15000;
const previewDisabled = () => process.env.PREVIEW_WORKER_DISABLED === "true" || process.env.PREVIEW_HEALTH_DISABLED === "true";

function stopPreviewService(services: Map<string, Service>, clientId: string, service: Service) {
  if (services.get(clientId) !== service) return;
  services.delete(clientId);
  clearTimeout(service.timer);
  service.timer = undefined;
  service.checker.stop();
  service.inventoryAt = null;
}

function startPreviewHealthChecksInScope() {
  const services = shared.pixcomPreviewHealth ??= new Map();
  const clientId = activeClientId();
  const existing = services.get(clientId);
  if (previewDisabled()) {
    if (existing) stopPreviewService(services, clientId, existing);
    return disabledService;
  }
  if (existing) return existing;
  const pendingWrites = new Map<string, PreviewObservation>();
  const failedWrites = new Map<string, string>();
  let reconciliationFailed = false;
  const active = () => services.get(clientId) === service;
  const updatePersistenceError = () => { service.persistenceError = reconciliationFailed || failedWrites.size > 0; };
  const checker = new PreviewHealthChecker(probePreview, Date.now, result => {
    pendingWrites.set(result.screenId, result);
    const recordOutcome = (failed: boolean) => {
      if (!active() || pendingWrites.get(result.screenId) !== result) return;
      pendingWrites.delete(result.screenId);
      if (failed) {
        if (!failedWrites.has(result.screenId)) console.error("Preview incident persistence failed");
        failedWrites.set(result.screenId, previewSourceFingerprint(result.token));
      } else failedWrites.delete(result.screenId);
      updatePersistenceError();
    };
    void recordPreviewResult(result).then(() => recordOutcome(false), () => recordOutcome(true));
  });
  const service: Service = { checker, inventoryAt: null, inventoryError: false, persistenceError: false };
  services.set(clientId, service);
  let refreshing = false;
  let reconciling = false;
  let nextRefreshAt = 0;

  async function reconcile() {
    reconciling = true;
    try {
      await reconcilePreviewInventory(new Date(), active);
      reconciliationFailed = false;
    } catch {
      if (active() && !reconciliationFailed) console.error("Preview incident reconciliation failed");
      reconciliationFailed = true;
    } finally {
      reconciling = false;
      if (active()) updatePersistenceError();
    }
  }

  async function refreshInventory() {
    refreshing = true;
    try {
      const found = await withCurrentWorkerWorkspace(async () => {
        if (!active()) return;
        const screens = await database().prepare('SELECT id, live_url AS "liveUrl" FROM entities WHERE type = \'screen\' ORDER BY created_at, id')
          .all<{ id: string; liveUrl: string | null }>();
        if (!active()) return;
        checker.sync(screens.results);
        const fingerprints = new Map(screens.results.map(screen => [screen.id, previewFingerprintForLink(screen.liveUrl)]));
        for (const [id, observation] of pendingWrites) {
          if (fingerprints.get(id) !== previewSourceFingerprint(observation.token)) pendingWrites.delete(id);
        }
        for (const [id, fingerprint] of failedWrites) {
          if (fingerprints.get(id) !== fingerprint) failedWrites.delete(id);
        }
        updatePersistenceError();
        service.inventoryAt = Date.now();
        service.inventoryError = false;
        checker.pump();
        if (!reconciling) void reconcile();
        return true;
      });
      if (!found) stopPreviewService(services, clientId, service);
    } catch {
      if (active()) service.inventoryError = true;
    } finally {
      refreshing = false;
      nextRefreshAt = Date.now() + INVENTORY_REFRESH_MS;
    }
  }

  const tick = () => {
    if (!active()) return;
    if (previewDisabled()) {
      stopPreviewService(services, clientId, service);
      return;
    }
    checker.pump();
    if (!refreshing && Date.now() >= nextRefreshAt) void refreshInventory();
    service.timer = setTimeout(tick, CHECK_TICK_MS);
    service.timer.unref();
  };
  tick();
  return service;
}

export function previewHealthSnapshot() {
  const service = startPreviewHealthChecks();
  return { clientId: activeClientId(), checks: service.checker.snapshot(), inventoryAt: service.inventoryAt === null ? null : new Date(service.inventoryAt).toISOString(), inventoryError: service.inventoryError, persistenceError: service.persistenceError, checkedAt: new Date().toISOString() };
}

export function startPreviewHealthChecks() { return runWithWorkspace(activeWorkspace(), startPreviewHealthChecksInScope); }
