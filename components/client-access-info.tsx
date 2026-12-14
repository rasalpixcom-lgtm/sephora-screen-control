"use client";

import { Info } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { roleNames, type ClientAccessUser } from "@/lib/auth-policy";
import { clientFetch } from "@/lib/client-fetch";

export default function ClientAccessInfo({ clientId, clientName, disabled }: {
  clientId: string; clientName: string; disabled: boolean;
}) {
  const [result, setResult] = useState<{ users: ClientAccessUser[] } | { error: string } | null>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function loadUsers() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setResult(null);
    try {
      const response = await clientFetch(`/api/workspaces/users?clientId=${encodeURIComponent(clientId)}`, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        throw new Error(failure?.error || "Could not load the user list. Please try again.");
      }
      const roster: { users: ClientAccessUser[] } = await response.json();
      if (!controller.signal.aborted) setResult(roster);
    } catch (error) {
      if (!controller.signal.aborted) setResult({ error: error instanceof Error ? error.message : "Could not load the user list." });
    }
  }

  return (
    <Dialog onOpenChange={open => {
      if (open) void loadUsers();
      else { request.current?.abort(); setResult(null); }
    }}>
      <DialogTrigger asChild>
        <button type="button" className="client-selection-info" disabled={disabled}
          aria-label={`View users with access to ${clientName}`} title="View users with access">
          <Info size={20} aria-hidden="true"/>
        </button>
      </DialogTrigger>
      <DialogContent className="max-h-[min(80dvh,42rem)] grid-rows-[auto_minmax(0,1fr)] sm:max-w-xl">
        <DialogHeader className="pr-6 text-left">
          <DialogTitle className="leading-snug wrap-anywhere">Users with access to {clientName}</DialogTitle>
          <DialogDescription>Enabled accounts with permission for this client.</DialogDescription>
        </DialogHeader>
        {result === null ? <p role="status" className="text-sm text-muted-foreground">Loading users…</p>
          : "error" in result ? <div className="space-y-3">
            <p role="alert" className="text-sm text-destructive">{result.error}</p>
            <button type="button" className="client-selection-order-button" onClick={() => void loadUsers()}>Retry</button>
          </div>
          : result.users.length === 0 ? <p className="text-sm text-muted-foreground">No enabled users have access to this client.</p>
          : <div role="region" aria-label="Client user list" tabIndex={0} className="min-h-0 space-y-5 overflow-y-auto overscroll-contain rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
            {[false, true].map(allClients => {
              const users = result.users.filter(user => user.allClients === allClients);
              if (!users.length) return null;
              return <div key={String(allClients)}>
                <h3 className="text-sm font-semibold">{allClients ? "Access to all clients" : "Assigned to this client"}</h3>
                <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
                  {users.map(user => <li key={user.email} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-3 py-2.5 text-sm">
                    <div className="min-w-0 wrap-anywhere">
                      <span className="block font-medium">{user.name}</span>
                      <span className="block text-muted-foreground">{user.email}</span>
                    </div>
                    <span className="rounded-full bg-muted px-2.5 py-1 text-xs font-medium">{roleNames[user.role]}</span>
                  </li>)}
                </ul>
              </div>;
            })}
          </div>}
      </DialogContent>
    </Dialog>
  );
}
