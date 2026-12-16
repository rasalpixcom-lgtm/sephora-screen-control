import { lockWorkspaceWriter, requireContentRequestSession, sameOrigin } from "@/lib/auth";
import { withWorkspace } from "@/lib/client-workspace";
import { contentMediaHeaders } from "@/lib/content-media";
import { createContentFolder, renameContentFolder } from "@/lib/content-media-folders";
import { database } from "@/lib/database";
import { readObject, RequestError, requestFailure } from "@/lib/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withWorkspace(async (request: Request) => {
  try {
    if (!sameOrigin(request)) throw new RequestError("Invalid request origin.", 403);
    const session = await requireContentRequestSession(request.headers);
    const { user } = session;
    if (user.role !== "client_uploader" && user.role !== "admin") throw new RequestError("Content request access required.", 403);
    const { name } = await readObject(request, 4096);
    const folder = await database().transaction(async db => {
      await lockWorkspaceWriter(db, session, user.clientId, user.role);
      const created = await createContentFolder(db, name);
      if (!created) throw new Error("Folder creation returned no folder.");
      return created;
    });
    return Response.json({ folder }, { headers: contentMediaHeaders });
  } catch (error) { return requestFailure(error); }
});

export const PATCH = withWorkspace(async (request: Request) => {
  try {
    if (!sameOrigin(request)) throw new RequestError("Invalid request origin.", 403);
    const session = await requireContentRequestSession(request.headers);
    if (session.user.role !== "admin") throw new RequestError("Admin access required.", 403);
    const { id, name, expectedName } = await readObject(request, 4096);
    const { folder, renamed } = await database().transaction(async db => {
      await lockWorkspaceWriter(db, session, session.user.clientId, "admin");
      return renameContentFolder(db, id, name, expectedName);
    });
    if (!renamed) {
      return Response.json({ folder, error: `The folder is now named “${folder.name}”. Review your entry and save again.` }, { status: 409, headers: contentMediaHeaders });
    }
    return Response.json({ folder }, { headers: contentMediaHeaders });
  } catch (error) { return requestFailure(error); }
});
