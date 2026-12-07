import { headers } from "next/headers";
import { redirect } from "next/navigation";
import SharedLocationsManagement from "@/components/shared-locations-management";
import { sessionUser } from "@/lib/auth";
import { isFullAdmin } from "@/lib/auth-policy";
import { withWorkspace } from "@/lib/client-workspace";

export const dynamic = "force-dynamic";

export default withWorkspace(async function Page() {
  const session = await sessionUser(new Headers(await headers()));
  if (!session) redirect("/login?next=/admin/geography");
  if (!isFullAdmin(session.user.role, session.clientIds)) redirect("/workspaces");
  return <SharedLocationsManagement email={session.user.email}/>;
});
