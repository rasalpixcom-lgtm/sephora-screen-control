import { withWorkspace } from "@/lib/client-workspace";
import { currentUser, requireWorkspaceAdminWriter, sameOrigin } from "@/lib/auth";
import { readObject, RequestError, requestFailure } from "@/lib/request";
import { validAlertSettingsRevision } from "@/lib/email-alert-shared";
import { EmailAlertServiceError, previewManualAlert, sendManualAlert } from "@/lib/email-alert-server";
export const runtime="nodejs";
const headers={"Cache-Control":"no-store",Vary:"Cookie"};
async function admin(request:Request){
  const user=await currentUser(request.headers);
  if(!user)return Response.json({error:"Sign in again."},{status:401,headers});
  if(user.role!=="admin")return Response.json({error:"Admin access required."},{status:403,headers});
  return user;
}
function failure(error:unknown){
  if (error instanceof EmailAlertServiceError) return Response.json({error:error.message,code:error.code},{status:error.status,headers});
  if (error instanceof RequestError) return Response.json({error:error.message},{status:error.status,headers});
  return requestFailure(error);
}
async function GETHandler(request:Request){
  try {
    const user=await admin(request);if(user instanceof Response)return user;
    const revisions = new URL(request.url).searchParams.getAll("revision");
    const [revision] = revisions;
    if (revisions.length!==1 || !validAlertSettingsRevision(revision)) return Response.json({error:"Reload the alert settings and try again."},{status:400,headers});
    return Response.json(await previewManualAlert({revision}),{headers});
  }
  catch(error){return failure(error);}
}
async function POSTHandler(request:Request){
  if(!sameOrigin(request))return Response.json({error:"Invalid request origin."},{status:403,headers});
  try{
    const {lock}=await requireWorkspaceAdminWriter(request.headers);
    const body=await readObject(request);
    if(Object.keys(body).length!==1||typeof body.confirmationToken!=="string"||!/^[a-f0-9]{64}$/.test(body.confirmationToken))return Response.json({error:"Review the current alerts before sending."},{status:400,headers});
    const result=await sendManualAlert(body.confirmationToken,{lock});
    return Response.json({status:result.status,screenCount:result.screenCount},{headers});
  }catch(error){return failure(error);}
}

export const GET = withWorkspace(GETHandler);

export const POST = withWorkspace(POSTHandler);
