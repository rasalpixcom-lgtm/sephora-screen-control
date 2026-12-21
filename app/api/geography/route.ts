import { currentUser, lockFullAdmin, requireFullAdminSession, sameOrigin } from "@/lib/auth";
import { withWorkspace } from "@/lib/client-workspace";
import { database, getPool, ServerDatabase } from "@/lib/database";
import { RequestError, readObject, requestFailure } from "@/lib/request";
import { getSharedGeographyUsage, listSharedGeography, saveSharedPlace, sharedPlaceMutation } from "@/lib/shared-geography";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

const geographyFailure = (error: unknown) => {
  switch ((error as { code?: string })?.code) {
    case "42501": return requestFailure(new RequestError("All clients Admin access required.", 403));
    case "23505": return requestFailure(new RequestError("A shared place with this name already exists here.", 409));
    case "23503": return requestFailure(new RequestError("Choose an active parent of the correct type.", 409));
    case "23514": return requestFailure(new RequestError("Check the shared place details or archive its active child places first.", 409));
    case "P0002": return requestFailure(new RequestError("That shared place is unavailable.", 404));
    default: return requestFailure(error);
  }
};

export const GET = withWorkspace(async (request: Request) => {
  try {
    if (new URL(request.url).searchParams.get("manage") === "1") {
      const admin = await requireFullAdminSession(request.headers);
      return Response.json(await getSharedGeographyUsage(new ServerDatabase(getPool("sephora")), admin), { headers });
    }
    const user = await currentUser(request.headers);
    if (!user) throw new RequestError("Sign in again.", 401);
    if (user.role !== "admin") throw new RequestError("Admin access required.", 403);
    return Response.json(await listSharedGeography(database()), { headers });
  } catch (error) {
    return geographyFailure(error);
  }
});

export const POST = withWorkspace(async (request: Request) => {
  try {
    if (!sameOrigin(request)) throw new RequestError("Invalid request origin.", 403);
    const admin = await requireFullAdminSession(request.headers);
    const input = sharedPlaceMutation(await readObject(request, 4096));
    const result = await new ServerDatabase(getPool("sephora")).transaction(async (db) => {
      await lockFullAdmin(db, admin.user.id, admin.sessionId);
      return saveSharedPlace(db, admin, input);
    });
    return Response.json(result, { headers, status: input.action === "create" ? 201 : 200 });
  } catch (error) {
    return geographyFailure(error);
  }
});
