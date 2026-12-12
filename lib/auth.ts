import { activeClientId, clientDatabaseRole, selectWorkspace, workspaceGrantsSql, workspaceRoleUsableSql } from "@/lib/client-workspace";
import { workspaceCookie, verifyWorkspace } from "@/lib/workspace-cookie";
const env = process.env;
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { parseCookies } from "better-auth/cookies";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { drizzle } from "drizzle-orm/node-postgres";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import * as schema from "@/db/postgres-schema";
import { database } from "@/lib/store";
import { getPool } from "@/lib/database";
import type { ServerDatabase } from "@/lib/database";
import { canAccessClient, canOpen, isFullAdmin, roleHome, roles, singleUploaderClientId, type AuthUser, type Role, type WorkspacePage } from "@/lib/auth-policy";
import { configuredAuthOrigins, matchesAuthOrigin } from "@/lib/network-origin";
import { RequestError } from "@/lib/request";
import { authLog } from "@/lib/auth-log";
import { hashPassword, verifyPassword } from "@/lib/password";

// The database requires a date; this sentinel represents a session without an app deadline.
const persistentSessionEnd = "9999-12-31T23:59:59.000Z";
// Browsers cap the persistent cookie issued at sign-in.
const sessionCookieSeconds = 400 * 24 * 3600;

function authDatabase(transaction?: ServerDatabase): ReturnType<typeof drizzleAdapter> {
  const adapterFactory = drizzleAdapter(drizzle(transaction?.connection ?? getPool("sephora"), { schema }),
    { provider: "pg", schema, transaction: !transaction });
  if (!transaction) return adapterFactory;

  // Rate limits commit independently. Better Auth can retry a duplicate first
  // insert without aborting the credential and session transaction.
  const rateLimitFactory = drizzleAdapter(drizzle(getPool("sephora", "auth-rate-limit"), { schema }),
    { provider: "pg", schema });
  return options => {
    const adapter = adapterFactory(options);
    const limiter = rateLimitFactory(options);
    const forModel = (model: string) => model === "rateLimit" ? limiter : adapter;
    return {
      ...adapter,
      findMany: args => forModel(args.model).findMany(args),
      create: args => forModel(args.model).create(args),
      incrementOne: args => forModel(args.model).incrementOne(args),
      deleteMany: args => forModel(args.model).deleteMany(args),
    };
  };
}

export function assertAuthConfig() {
  if (!env.AUTH_SECRET || env.AUTH_SECRET.length < 32 || !env.AUTH_URL) throw new Error("Authentication environment is not configured.");
  configuredAuthOrigins(env.AUTH_URL, env.AUTH_ADDITIONAL_ORIGINS, env.ALLOW_LAN_HTTP === "true");
}
export function auth(transaction?: ServerDatabase) {
  assertAuthConfig();
  const origins = configuredAuthOrigins(env.AUTH_URL!, env.AUTH_ADDITIONAL_ORIGINS, env.ALLOW_LAN_HTTP === "true");
  return betterAuth({
    appName: "Sephora Screen Control", secret: env.AUTH_SECRET!, baseURL: origins.length === 1 ? origins[0] : { allowedHosts: origins.map(origin => new URL(origin).host), fallback: origins[0], protocol: origins[0].startsWith("https:") ? "https" : "http" },
    logger: { log: authLog },
    database: authDatabase(transaction),
    trustedOrigins: origins,
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 12, maxPasswordLength: 128, password: { hash: hashPassword, verify: verifyPassword } },
    user: { additionalFields: { role: { type: "string", defaultValue: "controller", input: false }, disabled: { type: "boolean", defaultValue: true, input: false } } },
    session: { expiresIn: sessionCookieSeconds, disableSessionRefresh: true, freshAge: 0, cookieCache: { enabled: false } },
    advanced: { trustedProxyHeaders: env.TRUST_PROXY === "true", useSecureCookies: env.AUTH_URL!.startsWith("https:"), ipAddress: { ipAddressHeaders: env.TRUST_PROXY === "true" ? ["x-forwarded-for"] : [] } },
    rateLimit: { enabled: true, storage: "database", window: 60, max: 60, customRules: { "/sign-in/email": { window: 60, max: 5 }, "/change-password": { window: 60, max: 5 } } },
    databaseHooks: { session: { create: { before: async (session) => {
      const user = await (transaction ?? database()).prepare("SELECT role, disabled FROM auth_user WHERE id = ?").bind(session.userId).first<{role:string;disabled:boolean}>();
      if (!user || user.disabled || !roles.includes(user.role as AuthUser["role"])) throw new APIError("UNAUTHORIZED", { message: "Invalid email or password" });
      return { data: { ...session, expiresAt: new Date(persistentSessionEnd) } };
    } } } },
  });
}

export async function sessionUser(requestHeaders: Headers) {
  // A response from an older request must not replace a newer sign-in cookie.
  const result = await auth().api.getSession({ headers: requestHeaders, query: { disableRefresh: true } });
  if (!result) return null;
  // Recheck the session and permissions in one snapshot after Better Auth validates the cookie.
  const db = database();
  const user = await db.prepare(
    'SELECT u.id, u.name, u.email, u.role, u.disabled, u.controller_client_ids AS "clientIds" ' +
    'FROM auth_session s JOIN auth_user u ON u.id = s.user_id ' +
    'WHERE s.id = ? AND s.user_id = ? AND s.expires_at > clock_timestamp()',
  ).bind(result.session.id, result.user.id).first<AuthUser & { disabled: boolean; clientIds: string[] | null }>();
  if (!user || user.disabled || !roles.includes(user.role) || (user.role === "client_uploader" && !user.clientIds?.length)) return null;
  // Upgrade only a still-valid session. Never revive an expired or revoked login.
  if (result.session.expiresAt.toISOString() !== persistentSessionEnd) {
    const updated = await db.prepare("UPDATE auth_session SET expires_at = ? WHERE id = ? AND user_id = ? AND expires_at > clock_timestamp()").bind(new Date(persistentSessionEnd), result.session.id, user.id).run();
    if (!updated.meta.changes) return null;
  }
  return { user: { id: user.id, name: user.name, email: user.email, role: user.role }, sessionId: result.session.id, clientIds: user.clientIds };
}
type StaffSession = NonNullable<Awaited<ReturnType<typeof sessionUser>>>;
type WorkspaceUser = AuthUser & { clientIds: string[] | null; clientId: string; clientName: string; clientLogoKey: string | null };

export async function requireFullAdminSession(requestHeaders: Headers) {
  const session = await sessionUser(requestHeaders);
  if (!session) throw new RequestError("Sign in again.", 401);
  if (!isFullAdmin(session.user.role, session.clientIds)) throw new RequestError("All clients Admin access required.", 403);
  return session;
}
// Acquire the account-management lock before global writes, then check current access.
export async function lockFullAdmin(db: ServerDatabase, userId: string, sessionId: string) {
  await db.prepare("SELECT pg_advisory_xact_lock(724016)").run();
  const account = await db.prepare(
    'SELECT u.role, u.controller_client_ids AS "clientIds" FROM auth_session s JOIN auth_user u ON u.id = s.user_id ' +
    'WHERE s.id = ? AND s.user_id = ? AND s.expires_at > clock_timestamp() AND NOT u.disabled FOR KEY SHARE OF s',
  ).bind(sessionId, userId).first<{ role: Role; clientIds: string[] | null }>();
  if (!account) throw new RequestError("Sign in again.", 401);
  if (!isFullAdmin(account.role, account.clientIds)) throw new RequestError("All clients Admin access required.", 403);
}
// Call after acquiring the write lock, so an operator can lose access while a save is queued.
export async function lockWorkspaceWriter(db: ServerDatabase, session: StaffSession, clientId: string, requiredRole: Role) {
  // Account management locks the account before it revokes its sessions.
  const writer = await db.prepare(
    `SELECT u.role, u.controller_client_ids AS "clientIds"
     FROM auth_user u JOIN clients c ON c.id = ? AND c.archived_at IS NULL
     WHERE u.id = ? AND NOT u.disabled FOR SHARE OF u`,
  ).bind(clientId, session.user.id).first<{ role: Role; clientIds: string[] | null }>();
  const liveSession = writer && await db.prepare(
    "SELECT 1 FROM auth_session WHERE id = ? AND user_id = ? AND expires_at > clock_timestamp() FOR KEY SHARE",
  ).bind(session.sessionId, session.user.id).first();
  if (!writer || !liveSession) throw new RequestError("Sign in again.", 401);
  const hasRole = writer.role === "admin" || (writer.role === requiredRole && (writer.role !== "client_uploader" || !!writer.clientIds?.length));
  if (!hasRole || !canAccessClient(writer.clientIds, clientId)) {
    const access = requiredRole === "client_uploader" ? "Content request access" : requiredRole === "admin" ? "Admin access" : "Controller access";
    throw new RequestError(`${access} to this client is required.`, 403);
  }
}
export async function currentUser(requestHeaders: Headers) {
  const session = await sessionUser(requestHeaders);
  return session ? sessionWorkspaceUser(requestHeaders, session) : null;
}
export async function requireWorkspaceAdminWriter(requestHeaders: Headers) {
  const session = await sessionUser(requestHeaders);
  const user = session ? await sessionWorkspaceUser(requestHeaders, session) : null;
  if (!session || !user) throw new RequestError("Sign in again.", 401);
  if (user.role !== "admin") throw new RequestError("Admin access required.", 403);
  const clientId = activeClientId();
  return { user, lock: (db: ServerDatabase) => lockWorkspaceWriter(db, session, clientId, "admin") };
}
export async function sessionWorkspaceUser(
  requestHeaders: Headers,
  session: StaffSession,
): Promise<WorkspaceUser | null> {
  if (!canOpen(session.user.role, "controller")) throw new RequestError("Screen Control access is required.", 403);
  return resolveWorkspaceUser(requestHeaders, session);
}
export async function requireContentRequestSession(requestHeaders: Headers) {
  const session = await sessionUser(requestHeaders);
  if (!session) throw new RequestError("Sign in again.", 401);
  if (!canOpen(session.user.role, "content-requests")) throw new RequestError("Content request access is required.", 403);
  const user = await resolveWorkspaceUser(requestHeaders, session, true);
  if (!user) throw new RequestError("Choose your client again.", 403);
  return { ...session, user };
}

export async function workspaceRoleReady(clientId: string) {
  // A role's catalog entry is cluster-wide. Confirm the server login can use it
  // and provisioning granted access in this database.
  return !!await database().prepare(`SELECT 1 FROM pg_roles r WHERE r.rolname=?
    AND (${workspaceRoleUsableSql("r")})
    AND (${workspaceGrantsSql("r.oid")})`).bind(clientDatabaseRole(clientId)).first();
}

async function resolveWorkspaceUser(requestHeaders: Headers, session: StaffSession, requireProvisionedRole = false): Promise<WorkspaceUser | null> {
  const assignedClientId = singleUploaderClientId(session.user.role, session.clientIds);
  const value = parseCookies(requestHeaders.get("cookie") || "").get(workspaceCookie);
  const clientId = assignedClientId ?? (value
    ? verifyWorkspace(value, session.user.id, session.sessionId, env.AUTH_SECRET!)
    : session.user.role === "client_uploader" ? null : "sephora");
  if (!clientId) throw new RequestError("Choose your client again.", 403);
  if (!canAccessClient(session.clientIds, clientId)) throw new RequestError("This client is not available to your account. Choose another client.", 403);
  // This header is a stale-tab guard, never a workspace selector.
  if (requestHeaders.has("x-client-id") && requestHeaders.get("x-client-id") !== clientId) throw new RequestError("The client changed in another tab. Reload this page before continuing.", 403);
  const client = await database().prepare(`SELECT c.id,c.name,CASE WHEN l.image IS NOT NULL THEN l.version END AS "logoKey" FROM clients c LEFT JOIN client_logos l ON l.client_id=c.id WHERE c.id=? AND c.archived_at IS NULL`).bind(clientId).first<{ id: string; name: string; logoKey: string | null }>();
  if (!client) return null;
  if (requireProvisionedRole && !await workspaceRoleReady(clientId)) throw new RequestError("This client needs server setup before it can be opened.", 403);
  selectWorkspace(client);
  return { ...session.user, clientIds: session.clientIds, clientId, clientName: client.name, clientLogoKey: client.logoKey };
}
export async function requirePage(page: WorkspacePage) {
  let user: Awaited<ReturnType<typeof currentUser>>;
  const requestHeaders = new Headers(await headers());
  try {
    user = page === "content-requests" ? (await requireContentRequestSession(requestHeaders)).user : await currentUser(requestHeaders);
  } catch (error) {
    if (error instanceof RequestError && (error.status === 403 || (page === "content-requests" && error.status === 401))) redirect("/workspaces");
    throw error;
  }
  if (!user) redirect("/workspaces");
  if (!canOpen(user.role, page)) redirect(roleHome(user.role));
  return user;
}
export function sameOrigin(request: Request) { return !!env.AUTH_URL && matchesAuthOrigin(request, configuredAuthOrigins(env.AUTH_URL, env.AUTH_ADDITIONAL_ORIGINS, env.ALLOW_LAN_HTTP === "true"), env.TRUST_PROXY === "true"); }
export async function tokenHash(token: string) { return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))).map((n) => n.toString(16).padStart(2, "0")).join(""); }
export async function auditUser(action: string, target: string, actor: string, db: ServerDatabase = database()) { await db.prepare("INSERT INTO activity_log (id, action, entity_type, entity_id, entity_name, actor, created_at) VALUES (?, ?, 'user', NULL, ?, ?, ?)").bind(crypto.randomUUID(), action, target, actor, new Date().toISOString()).run(); }
