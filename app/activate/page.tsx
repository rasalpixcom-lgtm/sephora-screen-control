import Link from "next/link";
import AuthForm from "@/components/auth-form";
import { database } from "@/lib/database";
import { parseLoginId } from "@/lib/login-id.mjs";

export const dynamic = "force-dynamic";
function bootstrapConfigured() {
  return /^[a-f0-9]{64}$/.test(process.env.AUTH_BOOTSTRAP_HASH ?? "")
    && Number(process.env.AUTH_BOOTSTRAP_EXPIRES) > Date.now()
    && parseLoginId(process.env.AUTH_ADMIN_EMAIL) !== null;
}

export default async function Page() {
  const available = bootstrapConfigured() && await database().prepare(`SELECT 1
    WHERE NOT EXISTS (SELECT 1 FROM auth_bootstrap WHERE id = 'main')
      AND NOT EXISTS (SELECT 1 FROM auth_user)`).first();
  if (available) return <AuthForm mode="activate"/>;

  return <main className="auth-screen"><section className="auth-card">
    <h1>First Admin setup unavailable</h1>
    <Link className="primary-button auth-submit" href="/login">Go to sign in</Link>
  </section></main>;
}
