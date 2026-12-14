import { activeClientId, clientDatabaseRole, runWithWorkspace, workspaceRoleUsableSql } from "./client-workspace";
import { getPool } from "./database";

// Each automatic delivery checks out a workspace connection while it runs.
// Share the limit across workspaces and both providers.
const maxConcurrentAlertWorkers = 8;
type AlertWorkerSlots = { active: number; waiting: Array<() => void> };
const shared = globalThis as typeof globalThis & { pixcomAlertWorkerSlots?: AlertWorkerSlots };

export async function withAlertWorkerSlot<T>(work: () => Promise<T>): Promise<T> {
  const slots = shared.pixcomAlertWorkerSlots ??= { active: 0, waiting: [] };
  if (slots.active < maxConcurrentAlertWorkers) {
    slots.active++;
  } else {
    await new Promise<void>(resolve => slots.waiting.push(resolve));
  }
  try {
    return await work();
  } finally {
    const next = slots.waiting.shift();
    if (next) next();
    else slots.active--;
  }
}

// A worker's timer retains its original request context. Refresh the display
// name for each run so renaming takes effect without restarting its timer.
export async function withCurrentWorkerWorkspace<T>(work: () => Promise<T>) {
  // The workspace's runtime role may have been removed, and delivery can hold application connections.
  const clientId = activeClientId();
  const client = (await getPool("sephora", "worker-discovery").query<{ id: string; name: string }>(
    `SELECT id,name FROM clients WHERE id=$1 AND archived_at IS NULL
      AND EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname=$2 AND (${workspaceRoleUsableSql("r")}))`,
    [clientId, clientDatabaseRole(clientId)],
  )).rows[0];
  if (client) return runWithWorkspace(client, work);
}
