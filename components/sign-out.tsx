"use client";
import { clientFetch } from "@/lib/client-fetch";
import { checkSignOut, navigateAfterSignOut } from "@/hooks/use-unsaved-work";
import { useEffect, useRef, useState } from "react";
import { LogOut } from "lucide-react";
export default function SignOut({ className = "outline-button", compact = false }: { className?: string; compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const progress = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!busy && error) trigger.current?.focus();
  }, [busy, error]);

  async function signOut() {
    const dialog = progress.current;
    if (busy || !dialog || dialog.open) return;
    setError("");
    const decision = checkSignOut();
    if (decision === "busy") {
      setError("Wait for the current operation to finish, then sign out.");
      return;
    }
    if (decision === "canceled") return;
    try {
      // Make the page inert before the request can revoke the session.
      dialog.showModal();
      setBusy(true);
      const response = await clientFetch("/api/auth/sign-out", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (!response.ok) throw new Error();
      navigateAfterSignOut();
    } catch {
      if (dialog.open) dialog.close();
      setError("Could not sign out. Try again.");
      setBusy(false);
    }
  }
  return (
    <>
      <button ref={trigger} type="button" className={className} disabled={busy} aria-label="Sign out" title="Sign out" onClick={signOut}>
        <LogOut size={17} />
        {!compact && (busy ? "Signing out…" : "Sign out")}
      </button>
      {error && <span role="alert">{error}</span>}
      <dialog
        ref={progress}
        aria-label="Signing out"
        className="fixed inset-0 m-auto w-fit max-w-[calc(100%-2rem)] rounded-lg border border-border bg-card px-6 py-4 text-sm font-semibold text-card-foreground shadow-lg backdrop:bg-black/50"
        onCancel={event => event.preventDefault()}
      >
        Signing out…
      </dialog>
    </>
  );
}
