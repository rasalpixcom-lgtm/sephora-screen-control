import { withWorkspace } from "@/lib/client-workspace";
import { requireWorkspaceAdminWriter, sameOrigin } from "@/lib/auth";
import { readObject, RequestError, requestFailure } from "@/lib/request";
import { validAlertSettingsRevision } from "@/lib/email-alert-shared";
import { EmailAlertServiceError, sendTestAlert } from "@/lib/email-alert-server";
export const runtime="nodejs";
async function POSTHandler(request:Request) {
  const headers={"Cache-Control":"no-store",Vary:"Cookie"};
  if(!sameOrigin(request))return Response.json({error:"Invalid request origin."},{status:403,headers});
  try {
    const {lock}=await requireWorkspaceAdminWriter(request.headers);
    const body=await readObject(request);
    if(Object.keys(body).length!==1 || !validAlertSettingsRevision(body.revision))return Response.json({error:"Reload the alert settings and try again."},{status:400,headers});
    const result=await sendTestAlert(lock,body.revision);
    return Response.json({status:result.status},{headers});
  } catch(error) {
    if(error instanceof EmailAlertServiceError)return Response.json({error:error.message,code:error.code},{status:error.status,headers});
    if(error instanceof RequestError)return Response.json({error:error.message},{status:error.status,headers});
    return requestFailure(error);
  }
}

export const POST = withWorkspace(POSTHandler);
