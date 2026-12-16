"use client";

import { useEffect, useState } from "react";
import { clientFetch } from "@/lib/client-fetch";
import { formatContentStorage, type ContentStorageUsage } from "@/lib/content-requests";

type Client = { id: string; name: string; attention: { starting: number; overdue: number; recurring: number } | null; storage: ContentStorageUsage | null };

export default function ClientAttentionOverview() {
  const [clients, setClients] = useState<Client[] | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await clientFetch("/api/clients/overview", { cache: "no-store", signal: controller.signal });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Could not load the overview.");
        if (!controller.signal.aborted) setClients(result.clients);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load the overview.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [refresh]);

  return <section className="clients-card" aria-label="All Clients overview">
    <div className="clients-list-tools">
      <span>Upcoming campaigns and repeat preview issues cover 7 days.</span>
      <button type="button" className="adm-secondary-btn" disabled={loading} onClick={() => {
        setLoading(true);
        setError("");
        setRefresh(value => value + 1);
      }}>Refresh overview</button>
    </div>
    {error && <p className="clients-error" role="alert">{error}</p>}
    {loading && <p className="clients-empty" role="status">Loading client overview…</p>}
    {!loading && !error && clients?.length === 0 && <p className="clients-empty">No client workspaces.</p>}
    {clients && clients.length > 0 && <div className="clients-table-wrap"><table className="clients-table clients-overview-table">
      <thead><tr><th>Client</th><th>Campaigns starting soon</th><th>Overdue inspections</th><th>Screens with repeat preview issues</th><th>Video storage used</th></tr></thead>
      <tbody>{clients.map(client => <tr key={client.id}><td>{client.name}</td>{client.attention && client.storage ? <>
        <td>{client.attention.starting}</td><td>{client.attention.overdue}</td><td>{client.attention.recurring}</td>
        <td>{formatContentStorage(client.storage.usedBytes)} of {formatContentStorage(client.storage.limitBytes)}</td>
      </> : <td colSpan={4}>Overview unavailable</td>}</tr>)}</tbody>
    </table></div>}
  </section>;
}
