import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

export type ClientWorkspace = { id: string; name: string };
const fallback: ClientWorkspace = Object.freeze({ id: "sephora", name: "Sephora" });
// Share one context across separately bundled Next.js route modules.
const shared = globalThis as typeof globalThis & { pixcomWorkspaceContext?: AsyncLocalStorage<ClientWorkspace> };
const context = shared.pixcomWorkspaceContext ??= new AsyncLocalStorage<ClientWorkspace>();
export const validClientId = (id: string) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) && id.length <= 64;
export function activeWorkspace(): ClientWorkspace { return { ...(context.getStore() || fallback) }; }
export function activeClientId() { return activeWorkspace().id; }
export function activeClientName() { return activeWorkspace().name; }
export function clientDatabaseRole(id: string) {
  if (!validClientId(id)) throw new Error("Invalid client workspace.");
  return id === "sephora" ? "pixcom_sephora_runtime" : "pixcom_client_" + createHash("md5").update(id).digest("hex");
}
export function workspaceRoleUsableSql(role: "r" | "runtime_role") {
  return `NOT ${role}.rolsuper AND NOT ${role}.rolbypassrls AND NOT ${role}.rolcanlogin
    AND NOT ${role}.rolcreaterole AND NOT ${role}.rolcreatedb AND NOT ${role}.rolinherit AND NOT ${role}.rolreplication
    AND pg_has_role(session_user, ${role}.oid, 'SET')`;
}
export function workspaceHasLocalGrantsSql(role: "r.oid" | "runtime_role.oid") {
  // Roles are cluster-wide. Local table ACLs still identify a partially provisioned role when both base reads are gone.
  return `(
    has_table_privilege(${role}, 'public.clients', 'SELECT')
    OR has_table_privilege(${role}, 'public.server_migrations', 'SELECT')
    OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_class relation
      CROSS JOIN LATERAL pg_catalog.aclexplode(relation.relacl) AS grant_entry
      WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
        AND relation.relkind IN ('r', 'p') AND grant_entry.grantee = ${role}
    )
  )`;
}
export function workspaceGrantsSql(role: "current_user" | "r.oid" | "runtime_role.oid") {
  return `has_schema_privilege(${role}, 'public', 'USAGE')
    AND has_table_privilege(${role}, 'public.clients', 'SELECT')
    AND has_table_privilege(${role}, 'public.server_migrations', 'SELECT')
    AND has_table_privilege(${role}, 'public.entities', 'SELECT')
    AND has_table_privilege(${role}, 'public.content_requests', 'SELECT')
    AND has_table_privilege(${role}, 'public.content_requests', 'INSERT')
    AND has_table_privilege(${role}, 'public.content_requests', 'UPDATE')
    AND has_table_privilege(${role}, 'public.content_media', 'SELECT')
    AND has_table_privilege(${role}, 'public.content_media', 'INSERT')
    AND has_table_privilege(${role}, 'public.content_media', 'UPDATE')
    AND has_table_privilege(${role}, 'public.content_media', 'DELETE')
    AND has_table_privilege(${role}, 'public.content_request_cms_targets', 'SELECT')
    AND has_table_privilege(${role}, 'public.content_request_cms_targets', 'INSERT')
    AND has_table_privilege(${role}, 'public.content_request_cms_targets', 'DELETE')
    AND has_table_privilege(${role}, 'public.content_media_folders', 'SELECT')
    AND has_table_privilege(${role}, 'public.content_media_folders', 'INSERT')
    AND has_column_privilege(${role}, 'public.content_media_folders', 'name', 'UPDATE')
    AND has_table_privilege(${role}, 'public.content_media_folder_entries', 'SELECT')
    AND has_table_privilege(${role}, 'public.content_media_folder_entries', 'INSERT')
    AND has_table_privilege(${role}, 'public.cms_change_history', 'SELECT')
    AND NOT has_table_privilege(${role}, 'public.cms_change_history', 'INSERT,UPDATE,DELETE,TRUNCATE')`;
}
export function runWithWorkspace<T>(workspace: ClientWorkspace, work: () => T): T {
  if (!validClientId(workspace.id)) throw new Error("Invalid client workspace.");
  return context.run({ ...workspace }, work);
}
// Only call after validating an enabled account or a monitor capability.
export function selectWorkspace(workspace: ClientWorkspace) {
  const scope = context.getStore();
  if (!scope || !validClientId(workspace.id)) throw new Error("Workspace context is unavailable.");
  scope.id = workspace.id; scope.name = workspace.name;
}
// Each route/page gets a fresh holder before its first asynchronous operation.
export function withWorkspace<A extends unknown[], R>(handler: (...args: A) => R): (...args: A) => R {
  return (...args) => runWithWorkspace(fallback, () => handler(...args));
}
export function inventoryLockSql() { return `SELECT pg_advisory_xact_lock(724017,hashtext('${activeClientId()}'))`; }
