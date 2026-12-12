import { lockWorkspaceWriter, requireContentRequestSession, sameOrigin } from "@/lib/auth";
import { withWorkspace } from "@/lib/client-workspace";
import { contentMediaHeaders, listContentMedia, readContentUpload, startContentUpload } from "@/lib/content-media";
import { readObject, RequestError, requestFailure } from "@/lib/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withWorkspace(async (request: Request) => {
  try {
    const { user } = await requireContentRequestSession(request.headers);
    const folder = new URL(request.url).searchParams.get("folder") ?? undefined;
    return Response.json(await listContentMedia(user.id, user.role === "admin", folder), { headers: contentMediaHeaders });
  } catch (error) { return requestFailure(error); }
});

export const POST = withWorkspace(async (request: Request) => {
  try {
    if (!sameOrigin(request)) throw new RequestError("Invalid request origin.", 403);
    const session = await requireContentRequestSession(request.headers);
    const { user } = session;
    if (user.role !== "client_uploader") throw new RequestError("Uploader access required.", 403);
    const upload = readContentUpload(await readObject(request, 4096));
    const result = await startContentUpload(user.clientId, user.id, upload,
      db => lockWorkspaceWriter(db, session, user.clientId, "client_uploader"));
    return Response.json(result, { headers: contentMediaHeaders });
  } catch (error) { return requestFailure(error); }
});
