import { lockWorkspaceWriter, requireContentRequestSession, sameOrigin } from "@/lib/auth";
import { withWorkspace } from "@/lib/client-workspace";
import { appendContentChunk, archiveContentUpload, contentMediaHeaders, contentVideoReferences, discardContentUpload, readContentVideoChunk, serveContentVideo } from "@/lib/content-media";
import { validContentMediaId } from "@/lib/content-media-storage";
import { RequestError, requestFailure } from "@/lib/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

async function readVideo(request: Request, { params }: Context, head = false) {
  try {
    const { user } = await requireContentRequestSession(request.headers);
    const { id } = await params;
    if (!validContentMediaId(id)) throw new RequestError("Video not found.", 404);
    if (!head && new URL(request.url).searchParams.get("usage") === "1") {
      if (user.role !== "admin") throw new RequestError("Admin access required.", 403);
      return Response.json({ references: await contentVideoReferences(id) }, { headers: contentMediaHeaders });
    }
    return await serveContentVideo(request, user.clientId, id, head);
  } catch (error) { return requestFailure(error); }
}

export const GET = withWorkspace((request: Request, context: Context) => readVideo(request, context));
export const HEAD = withWorkspace((request: Request, context: Context) => readVideo(request, context, true));

export const POST = withWorkspace(async (request: Request, { params }: Context) => {
  try {
    if (!sameOrigin(request)) throw new RequestError("Invalid request origin.", 403);
    const session = await requireContentRequestSession(request.headers);
    const { user } = session;
    if (user.role !== "admin") throw new RequestError("Admin access required.", 403);
    const { id } = await params;
    if (!validContentMediaId(id)) throw new RequestError("Video not found.", 404);
    const asset = await archiveContentUpload(user.clientId, id, user.email,
      db => lockWorkspaceWriter(db, session, user.clientId, "admin"));
    return Response.json({ asset }, { headers: contentMediaHeaders });
  } catch (error) { return requestFailure(error); }
});

export const PATCH = withWorkspace(async (request: Request, { params }: Context) => {
  try {
    if (!sameOrigin(request)) throw new RequestError("Invalid request origin.", 403);
    const session = await requireContentRequestSession(request.headers);
    const { user } = session;
    if (user.role !== "client_uploader") throw new RequestError("Uploader access required.", 403);
    const { id } = await params;
    if (!validContentMediaId(id)) throw new RequestError("Video not found.", 404);
    const { offset, bytes } = await readContentVideoChunk(request);
    const { asset, conflict } = await appendContentChunk(user.clientId, user.id, id, offset, bytes,
      db => lockWorkspaceWriter(db, session, user.clientId, "client_uploader"));
    return Response.json(conflict ? { asset, error: "The upload offset changed. Resume from the saved offset." } : { asset }, {
      status: conflict ? 409 : 200,
      headers: { ...contentMediaHeaders, "Upload-Offset": String(asset.receivedBytes) },
    });
  } catch (error) { return requestFailure(error); }
});

export const DELETE = withWorkspace(async (request: Request, { params }: Context) => {
  try {
    if (!sameOrigin(request)) throw new RequestError("Invalid request origin.", 403);
    const session = await requireContentRequestSession(request.headers);
    const { user } = session;
    const { id } = await params;
    const role = user.role;
    if (role !== "admin" && role !== "client_uploader") throw new RequestError("Content request access required.", 403);
    if (validContentMediaId(id)) await discardContentUpload(user.clientId, user.id, id, role === "admin",
      db => lockWorkspaceWriter(db, session, user.clientId, role));
    return new Response(null, { status: 204, headers: contentMediaHeaders });
  } catch (error) { return requestFailure(error); }
});
