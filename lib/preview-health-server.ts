import { activeClientId } from "./client-workspace";
import type { HealthSnapshot } from "./preview-health";

export function previewHealthSnapshot(): HealthSnapshot {
  return {
    clientId: activeClientId(),
    checks: [],
    automaticChecksPaused: true,
    inventoryAt: null,
    inventoryError: false,
    persistenceError: false,
    checkedAt: new Date().toISOString(),
  };
}
