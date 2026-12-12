import { activeClientId, clientDatabaseRole, runWithWorkspace, workspaceRoleUsableSql } from "./client-workspace";
import { getPool } from "./database";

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
