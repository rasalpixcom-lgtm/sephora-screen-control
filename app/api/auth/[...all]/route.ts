import { withWorkspace } from "@/lib/client-workspace";
import { auth, currentUser, sameOrigin, sessionUser } from "@/lib/auth";
import { passwordValidationMessage, roles, validPassword } from "@/lib/auth-policy";
import { getPool, ServerDatabase } from "@/lib/database";
import { readObject, RequestError, requestFailure } from "@/lib/request";
export const runtime = "nodejs";
async function GETHandler() {
  return Response.json({ error: "Not found" }, { status: 404 });
}

const signedOut = () => Response.json({ error: "Sign in again." }, { status: 401 });

async function changePassword(request: Request, session: NonNullable<Awaited<ReturnType<typeof sessionUser>>>) {
  return new ServerDatabase(getPool("sephora")).transaction(async db => {
    // Account updates and administrator password resets take the same lock.
    await db.prepare("SELECT pg_advisory_xact_lock(724016)").run();
    const user = await db.prepare(`SELECT id FROM auth_user WHERE id = ? AND NOT disabled
      AND role = ANY(?::text[]) FOR UPDATE`).bind(session.user.id, roles).first();
    if (!user || !await db.prepare(`SELECT id FROM auth_session WHERE id = ? AND user_id = ?
      AND expires_at > clock_timestamp() FOR KEY SHARE`).bind(session.sessionId, session.user.id).first()) return signedOut();
    // Keep Better Auth's password checks, rate limit and rotation on this connection.
    const response = await auth(db).handler(request);
    if (response.status >= 500) throw new Error("Could not complete the password change.");
    return response;
  });
}

async function signIn(request: Request) {
  return new ServerDatabase(getPool("sephora")).transaction(async db => {
    // Order credential verification and session issuance together against resets.
    await db.prepare("SELECT pg_advisory_xact_lock_shared(724016)").run();
    const response = await auth(db).handler(request);
    if (response.status >= 500) throw new Error("Could not complete sign-in.");
    return response;
  });
}

async function POSTHandler(request: Request) {
  const path = new URL(request.url).pathname;
  if (!["/api/auth/sign-in/email", "/api/auth/sign-out", "/api/auth/change-password"].includes(path)) return Response.json({ error: "Not found" }, { status: 404 });
  if (!sameOrigin(request)) return Response.json({ error: "Invalid request origin." }, { status: 403 });
  try {
    const changingPassword = path === "/api/auth/change-password";
    const session = changingPassword ? await sessionUser(request.headers) : null;
    if (changingPassword && (!session || ((session.clientIds === null || request.headers.has("x-client-id")) && !await currentUser(request.headers)))) {
      return signedOut();
    }
    const body = await readObject(request);
    if (changingPassword && !validPassword(body.newPassword)) throw new RequestError(passwordValidationMessage);
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    request = new Request(request.url, { method: "POST", headers, body: JSON.stringify(changingPassword ? { ...body, revokeOtherSessions: true } : body) });
    const response = session ? await changePassword(request, session)
      : path === "/api/auth/sign-in/email" ? await signIn(request) : await auth().handler(request);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) { return requestFailure(error); }
}

export const GET = withWorkspace(GETHandler);

export const POST = withWorkspace(POSTHandler);
