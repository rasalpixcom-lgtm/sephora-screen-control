import { redirect } from "next/navigation";
import { requirePage } from "@/lib/auth";
import { singleUploaderClientId } from "@/lib/auth-policy";
import { withWorkspace } from "@/lib/client-workspace";
import ContentRequestsWorkspace from "@/components/content-requests-workspace";

export const dynamic = "force-dynamic";

export default withWorkspace(async function Page() {
  const account = await requirePage("content-requests");
  if (account.role === "admin") redirect("/admin/content-requests");
  return <ContentRequestsWorkspace clientId={account.clientId} clientName={account.clientName} clientLogoKey={account.clientLogoKey}
    accountEmail={account.email} canSwitchClient={singleUploaderClientId(account.role, account.clientIds) === null}/>;
});
