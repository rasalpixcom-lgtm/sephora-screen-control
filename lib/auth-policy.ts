export type Role = "admin" | "controller" | "client_uploader";
export type WorkspacePage = "admin" | "controller" | "monitor" | "content-requests";
export type AuthUser = { id: string; name: string; email: string; role: Role; clientId?: string; clientName?: string; clientLogoKey?: string | null };
export const roles: Role[] = ["admin", "controller", "client_uploader"];
export const roleNames: Record<Role, string> = { admin: "Admin", controller: "Controller", client_uploader: "Client Uploader" };
export function canAccessClient(clientIds: readonly string[] | null, clientId: string) { return clientIds === null || clientIds.includes(clientId); }
export function isFullAdmin(role: Role, clientIds: readonly string[] | null) { return role === "admin" && clientIds === null; }
export function singleUploaderClientId(role: Role, clientIds: readonly string[] | null) {
  return role === "client_uploader" && clientIds?.length === 1 ? clientIds[0] : null;
}
export function roleHome(role: Role) {
  if (role === "client_uploader") return "/content-requests";
  return role === "admin" ? "/admin" : "/controller";
}
export function canOpen(role: Role, page: WorkspacePage) {
  if (page === "admin") return role === "admin";
  if (page === "content-requests") return role === "admin" || role === "client_uploader";
  return role === "admin" || role === "controller";
}
export function canMutate(role: Role, action: unknown) { return role === "admin" || role === "controller" && action === "display"; }
export function safeReturnTo(value: string | null, role: Role) {
  if (!value || !/^\/(admin(?:\/(?:[a-z]+|content-requests))?|controller|monitor|content-requests)$/.test(value)) return roleHome(role);
  const page = value.startsWith("/admin") ? "admin" : value.slice(1) as WorkspacePage;
  return canOpen(role, page) ? value : roleHome(role);
}
export const passwordValidationMessage = "Use a password between 12 and 128 characters with valid Unicode.";
export function validPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 12 && value.length <= 128 && value.isWellFormed();
}
