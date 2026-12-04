import { api } from "../api/api";
import {
  isSalesLogin,
  salesViewedClientType,
  setViewedClientType,
} from "../hooks/useRole";

// ─── Sales Manager service layer ──────────────────────────────────────────────
// Sales tokens are scoped server-side to the manager's own onboarded clients.
// We never filter by role on the frontend — these calls just hit the sales
// roster + the shared dashboard summary, and the backend merges/intersects to
// the manager's book.

// Roster of the sales manager's onboarded clients.
//   id                → Client PK
//   client_nomen      → nomen id
//   client_nomen_name → display name (what the client route slug is built from)
//   client_type       → cpl | hybrid | retainer (badge)
// The backend already scopes this to the caller's onboarded clients, so no
// pagination params are needed for v1 (the roster is small per manager); we
// still return the flat data array so callers stay envelope-agnostic.
export const fetchSalesClients = async () => {
  const res = await api(`/clients/sales/clients/`, { method: "GET" });
  return Array.isArray(res?.data) ? res.data : res?.data?.results ?? [];
};

// Open one of the rep's clients: the scope keys every client page reads, plus
// the client's type, which picks the client layout (CPL / hybrid / retainer).
// Sales scope purely by nomen — never selectedClientId, the Client PK behind
// as_client_id, which is admin-only.
export const selectSalesClient = (client) => {
  const name = client?.client_nomen_name;
  if (!name) return null;
  localStorage.setItem("selectedClientNomen", name);
  localStorage.setItem("selectedClientNomenId", client.client_nomen);
  localStorage.setItem("selectedClientName", name);
  setViewedClientType(name, client.client_type);
  return name;
};

// A sales login on a client page whose type isn't known yet (the URL was
// opened directly, or before this was stored): look the selected client up in
// the roster and record its type. No-op for every other role, or when known.
export const ensureSalesViewedClientType = async () => {
  if (!isSalesLogin() || salesViewedClientType()) return;
  const nomen = localStorage.getItem("selectedClientNomen");
  if (!nomen) return;
  try {
    const roster = await fetchSalesClients();
    const match = roster.find((c) => c.client_nomen_name === nomen);
    if (match) setViewedClientType(nomen, match.client_type);
  } catch (err) {
    console.error("sales: could not resolve the viewed client's type", err);
  }
};

// Summary across ALL of the sales manager's onboarded clients. With no client
// in scope the backend sends sales NO money fields (no total_spend, avg_cpl or
// total_budget) — only counts: total_leads, total_impressions, total_clicks,
// active_campaigns, project_status_summary. Money for a sales login only ever
// comes per client, in that client's own shape.
// Returns the full envelope so callers can read res.data / res.meta.
export const fetchSalesSummary = async (startDate, endDate) => {
  let url = `/dashboard/summary/?1=1`;
  if (startDate) url += `&start_date=${startDate}`;
  if (endDate) url += `&end_date=${endDate}`;
  return await api(url, { method: "GET" });
};

// Admin-only roster of sales managers and the clients each has onboarded.
// GET /clients/admin/sales-managers/ (admin token). Per manager:
//   { user_id, name, email, role, client_count, client_ids[],
//     clients: [{ id, client_nomen_name, client_type,
//                 campaign_managers: [{ name, email, tier }] }] }
// Returns the flat manager array. Server order preserved (count desc);
// zero-client managers are still listed.
export const fetchSalesManagers = async () => {
  const res = await api(`/clients/admin/sales-managers/`, { method: "GET" });
  return Array.isArray(res?.data) ? res.data : res?.data?.results ?? [];
};

// Per-client payments overview for a month, scoped server-side to the sales
// manager's onboarded book. The path carries "admin/" for historical reasons
// but the backend sales-scopes it (verified live). Returns the full envelope;
// callers read res.data = { month, totals, clients[] }.
//   month  → "YYYY-MM" (omit to let the server default to the current month)
//   refresh→ true ONLY from an explicit Refresh button — bypasses the server's
//            10-min cache and forces a ~6s recompute.
//   dead   → true sends dead=only: dead clients ONLY, and the totals then cover
//            only them. Omitted, the server hides dead clients.
export const fetchSalesPayments = async (
  month = "",
  refresh = false,
  dead = false,
) => {
  let url = `/billing/admin/payments-overview/`;
  const params = [];
  if (month) params.push(`month=${encodeURIComponent(month)}`);
  if (refresh) params.push(`refresh=1`);
  if (dead) params.push(`dead=only`);
  if (params.length) url += `?${params.join("&")}`;
  return await api(url, { method: "GET" });
};
