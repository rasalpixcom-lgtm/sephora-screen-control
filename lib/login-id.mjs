import { z } from "zod";

// Login IDs must work in both Better Auth and the browser's sign-in form.
const email = z.email().regex(z.regexes.html5Email).max(254);

/** @param {unknown} value */
export function parseLoginId(value) {
  if (typeof value !== "string") return null;
  const result = email.safeParse(value.trim().toLowerCase());
  return result.success ? result.data : null;
}
