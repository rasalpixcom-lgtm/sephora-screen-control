// Existing incident deliveries require a recent observation from the same source.
export const RESULT_MAX_AGE_MS = 180000;

export type PreviewHealthStatus = "available" | "unavailable" | "checking" | "unknown" | "no_link" | "unsupported";
export type PreviewHealth = { screenId: string; sourceFingerprint: string | null; status: PreviewHealthStatus; lastImageAt: string | null; checkedAt: string | null };
export type HealthSnapshot = {
  clientId: string;
  checks: PreviewHealth[];
  automaticChecksPaused?: boolean;
  inventoryAt: string | null;
  inventoryError: boolean;
  persistenceError: boolean;
  checkedAt: string;
};
