"use client";

import { useEffect, useState } from "react";
import { clientFetch } from "@/lib/client-fetch";

type Screen = { id: string; name: string; location: string | null; lastService: string | null; nextService: string | null; repairOwner: string | null; status: string | null };
type Maintenance = { screens: Screen[]; today: string };

export default function MaintenanceReportPanel({ refreshKey }: { refreshKey: number }) {
  const [data, setData] = useState<Maintenance | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void clientFetch("/api/reports/maintenance", { cache: "no-store", signal }).then(async response => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not load maintenance records.");
      if (!signal.aborted) { setData(result); setError(""); }
    }).catch(cause => {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load maintenance records.");
    });
    return () => controller.abort();
  }, [refreshKey, retry]);
  const overdue = (screen: Screen) => Boolean(screen.nextService && data && screen.nextService < data.today);
  const rows = data?.screens.filter(screen => filter === "overdue" ? overdue(screen) : filter === "followUp" ? ["Fail", "Follow-up"].includes(screen.status ?? "") : true);
  return <section className="adm-panel adm-report-panel" aria-label="Screen maintenance">
    <div className="adm-report-intro"><h2>Screen maintenance</h2><label>Show <select value={filter} onChange={event => setFilter(event.target.value)}>
      <option value="">All inspections</option><option value="overdue">Overdue</option><option value="followUp">Needs follow-up</option>
    </select></label></div>
    {error ? <div className="adm-error" role="alert">{error}<button type="button" onClick={() => { setError(""); setData(null); setRetry(value => value + 1); }}>Retry</button></div>
      : !rows ? <p className="adm-empty" role="status">Loading maintenance records…</p>
      : !rows.length ? <p className="adm-empty">No maintenance records match.</p>
      : <div className="adm-table-wrap"><table className="adm-table"><thead><tr><th>Screen</th><th>Last inspection</th><th>Next inspection</th><th>Repair owner</th><th>Status</th></tr></thead><tbody>
        {rows.map(screen => <tr key={screen.id}><td><a href={`/admin/screens/${encodeURIComponent(screen.id)}`}>{screen.name}</a>{screen.location && <small> · {screen.location}</small>}</td>
          <td>{screen.lastService || "—"}</td><td>{screen.nextService || "—"}{overdue(screen) && <small className="adm-report-delayed"> · Overdue</small>}</td>
          <td>{screen.repairOwner || "Unassigned"}</td><td>{screen.status || "—"}</td></tr>)}
      </tbody></table></div>}
  </section>;
}
