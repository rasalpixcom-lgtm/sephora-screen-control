import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { sessionUser, workspaceRoleReady } from "@/lib/auth";
import { database } from "@/lib/database";
import { withWorkspace } from "@/lib/client-workspace";
import ClientSelection from "@/components/client-selection";
import { getClientCardOrder } from "@/lib/client-card-order";
import { canAccessClient, isFullAdmin, roleHome, singleUploaderClientId } from "@/lib/auth-policy";
export const dynamic = "force-dynamic";
export default withWorkspace(async function Page() {
  const session = await sessionUser(new Headers(await headers()));
  if (!session) redirect("/login");
  const db = database();
  const { results } = await db.prepare(`SELECT c.id,c.name,CASE WHEN l.image IS NOT NULL THEN l.version END AS "logoKey",CASE WHEN b.image IS NOT NULL THEN b.version END AS "backgroundKey" FROM clients c LEFT JOIN client_logos l ON l.client_id=c.id LEFT JOIN client_backgrounds b ON b.client_id=c.id WHERE c.archived_at IS NULL ORDER BY lower(c.name),c.id`).all<{ id: string; name: string; logoKey: string | null; backgroundKey: string | null }>();
  const clients = results.filter(client => canAccessClient(session.clientIds, client.id));
  const assignedClientId = singleUploaderClientId(session.user.role, session.clientIds);
  if (assignedClientId && clients.some(client => client.id === assignedClientId) && await workspaceRoleReady(assignedClientId)) {
    redirect(roleHome(session.user.role));
  }
  const admin = isFullAdmin(session.user.role, session.clientIds);
  const [preference, { results: adminUsers }] = await Promise.all([
    getClientCardOrder(session.user.id, session.clientIds),
    admin ? db.prepare(`
      SELECT id, name, email, controller_client_ids AS "clientIds"
      FROM auth_user WHERE role = 'admin' AND NOT disabled
      ORDER BY lower(name), email
    `).all<{ id: string; name: string; email: string; clientIds: string[] | null }>() : { results: [] },
  ]);
  const nameCounts = new Map<string, number>();
  for (const { name } of adminUsers) {
    const key = name.toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  const activeClientIds = new Set(clients.map(({ id }) => id));
  const adminOptions = adminUsers.map(({ id, name, email, clientIds }) => ({
    id,
    label: nameCounts.get(name.toLowerCase()) === 1 ? name : `${name} (${email})`,
    clientIds: clientIds?.filter(clientId => activeClientIds.has(clientId)) ?? null,
  }));
  return <ClientSelection key={`${session.user.id}:${preference.version ?? "default"}`} clients={clients.map(client => ({ ...client, role: session.user.role }))} initialOrder={preference.order} orderVersion={preference.version} orderUserId={session.user.id} email={session.user.email} admin={admin} adminOptions={adminOptions}/>;
});
