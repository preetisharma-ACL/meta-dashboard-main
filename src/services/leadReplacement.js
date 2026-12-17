import { api } from "../api/api";
import { scopeQuery, applyMeta } from "../stores/cmScope";
import { fetchAllAdminClients } from "../pages/admin/services/fetchClients";
import { fetchHierarchyClients } from "./cm";

// ─── Lead Replacement service ─────────────────────────────────────────────────
// A "replacement batch" records leads the agency has agreed to replace for a
// client: N leads worth ₹X are credited back, so the client is billed for
// (generated − replaced) leads instead of everything Meta delivered.
//
// The backend surfaces the resulting breakdown in three places — the dashboard
// summary, the monthly billing overview, and the per-project billing block —
// always as the same set of fields:
//
//     generated_leads  → what Meta (+ fed) actually delivered
//     replaced_leads   → what we agreed to replace
//     uncovered_leads  → delivered on days no contracted rate covered, so never
//                        billed at all. NOT a replacement and not a credit —
//                        nothing was agreed and nothing is owed back.
//     billable_leads   → generated − replaced − uncovered, i.e. what the client
//                        pays for
//
// The uncovered term is new: billing used to charge a project's latest known
// rate whatever day a lead arrived, and now a lead bills at the rate in force
// on its own day or not at all. Anything deriving one leg from the others has
// to carry all four, or it hands the uncovered leads to the wrong column.
//
// Every read here goes through readLeadBreakdown(), which returns `null` when
// the block is genuinely absent (retainer clients have no replacement concept)
// rather than a confident set of zeros. A zeroed breakdown and a missing one
// look identical downstream otherwise, and "Replaced: 0" on a client that can
// never have replacements is noise, not information.
//
// ENVELOPE: every endpoint answers { success, message, data } — read `.data`.

// ── Breakdown reader ─────────────────────────────────────────────────────────

const int = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};

const money = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// Pull { generated, replaced, billable } off any block that carries them.
// Returns null when the block carries none of the three (retainer / older
// payload) so callers can hide the columns instead of printing zeros.
export const readLeadBreakdown = (block) => {
  if (!block || typeof block !== "object") return null;

  const generated = int(block.generated_leads);
  const replaced = int(block.replaced_leads);
  const billable = int(block.billable_leads);
  // The FOURTH leg: leads delivered on days no rate covered. Not billed, and
  // neither a replacement nor a disqualification — a lead bills at the rate in
  // force on the day it arrived, and on those days there wasn't one. Same field
  // name as the per-project row on the billing table, because it is the same
  // concept counted at two levels.
  //
  // Zero for a client, whose generated_leads is already the covered count, so
  // their progression still closes on its own.
  const uncovered = int(block.uncovered_leads);

  if (generated == null && replaced == null && billable == null) return null;

  // The identity is generated − replaced − uncovered = billable. It gained the
  // uncovered term when billing started gating leads by config coverage, and
  // every derivation below uses the WHOLE of it — a derivation on the old
  // three-term identity now attributes uncovered leads to whichever leg it was
  // solving for.
  const u = uncovered ?? 0;
  const g =
    generated ?? (billable != null && replaced != null ? billable + replaced + u : null);
  // REPLACED IS NEVER DERIVED. It was previously solved as generated − billable,
  // which is now the uncovered gap: Gaurav's August would have rendered 86
  // replaced leads in credit crimson on a client-facing statement, a refund
  // nobody agreed to. The field is present on every month_spend payload, so this
  // fallback never fired in practice — and the one case where it would is
  // exactly the case where it invents money. A genuinely absent value reads "—".
  const r = replaced;
  const b = billable ?? (generated != null && r != null ? generated - r - u : null);

  return {
    generated: g,
    replaced: r,
    uncovered: uncovered,
    billable: b,
    // The credited amount actually billed to the client. Distinct from
    // total_spent (true ad spend) — utilization % and CPL stay on total_spent.
    // Named billed_amount on the monthly billing block and billed_spend on the
    // range-scoped report's lead_breakdown; both mean the same figure.
    billedAmount: money(block.billed_amount) ?? money(block.billed_spend),
    adSpend: money(block.total_spent),
  };
};

// A CPL/hybrid client always sees the progression (it's how they're billed,
// even at zero replacements). Everyone else only sees it once a replacement
// has actually happened. Retainer clients never see it.
export const showsReplacement = (breakdown, clientType) => {
  if (!breakdown) return false;
  const type = String(clientType || "").toLowerCase();
  if (type === "retainer") return false;
  if (type === "cpl" || type === "hybrid") return true;
  return (breakdown.replaced ?? 0) > 0;
};

// ── Dashboard summary ────────────────────────────────────────────────────────
// GET /dashboard/summary/ — totals now carry the lead breakdown alongside the
// existing leads/spend. Scoped exactly the way the rest of the app scopes a
// dashboard read: the selected client nomen for admin/CM/sales (the backend
// intersects it with what the caller may see, so it can never widen), nothing
// at all for a client's own login (server-scoped by their token).
const dashboardClientNomen = () => {
  try {
    const auth = JSON.parse(localStorage.getItem("auth") || "{}");
    if (
      auth?.role === "admin" ||
      auth?.role === "campaign_manager" ||
      auth?.role === "sales" ||
      // Coordination previews clients exactly as admin does.
      auth?.role === "coordination"
    ) {
      return localStorage.getItem("selectedClientNomen") || null;
    }
    return auth?.clientNomen || null;
  } catch {
    return null;
  }
};

export const fetchDashboardSummary = async ({ startDate, endDate } = {}) => {
  let url = `/dashboard/summary/?1=1`;
  if (startDate) url += `&start_date=${encodeURIComponent(startDate)}`;
  if (endDate) url += `&end_date=${encodeURIComponent(endDate)}`;
  const nomen = dashboardClientNomen();
  if (nomen) url += `&client_nomen=${encodeURIComponent(nomen)}`;
  url += scopeQuery();

  const res = await api(url, { method: "GET" });
  applyMeta(res?.meta);
  return res;
};

// The summary's totals block sits at data.totals on the documented shape, but
// some dashboard endpoints here answer the totals flat on `data`. Try both
// rather than guess — a wrong path reads as "no replacements", which is
// indistinguishable from a healthy client.
export const summaryLeadBreakdown = (res) => {
  const data = res?.data ?? {};
  return (
    readLeadBreakdown(data.totals) ??
    readLeadBreakdown(data.summary) ??
    readLeadBreakdown(data)
  );
};

// ── Replacement batches ──────────────────────────────────────────────────────

// POST /leads/replacement-batches/ — record a replacement.
// Body: { target_client_id, project_id, replaced_count, replaced_cost,
//         received_date?, notes, confirm? }
// The note is compulsory (422 validation_error, fields.notes). A hybrid batch
// may answer 409 needs_confirmation with fields.warnings; the caller confirms
// and resends the same body with confirm: true.
// 201 on success. The caller handles the documented validation failures:
//   400 — client is on a retainer
//   400 — client is CPL ("CPL clients: record bad leads as Disqualified, not
//         Replaced.")
//   PATCH on a CPL batch 422s ("This replacement can only be revoked."); this
//   frontend never PATCHes a batch, and revoke still works for CPL batches.
//   400 — replaced_count > generated leads (message states the max allowed)
//   403 — a tier-1 CM picked a client outside their book
// api() throws with .status and .message already lifted off the envelope.
export const createReplacementBatch = async (payload) => {
  return await api(`/leads/replacement-batches/`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
};

// GET /leads/replacement-batches/ — list. Server-scoped: an admin sees every
// batch, a CM sees their own + their team's. Paginated the same way the manual
// (fed) batches list is, and unwrapped the same way — results may arrive nested
// under data.results or flat on data.
export const fetchReplacementBatches = async ({
  page = 1,
  pageSize = 20,
  clientNomen,
} = {}) => {
  let url = `/leads/replacement-batches/?page=${page}&page_size=${pageSize}`;
  if (clientNomen) url += `&client_nomen=${encodeURIComponent(clientNomen)}`;
  url += scopeQuery();

  const res = await api(url, { method: "GET" });
  const rows = Array.isArray(res?.data?.results)
    ? res.data.results
    : Array.isArray(res?.data)
      ? res.data
      : [];
  return { rows, pagination: res?.meta?.pagination ?? null };
};

// Sweep every page — used where a roll-up needs the whole set rather than one
// screen of it. The cap is a runaway guard, not an expected limit.
const MAX_PAGES = 50;
export const fetchAllReplacementBatches = async ({ clientNomen } = {}) => {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { rows, pagination } = await fetchReplacementBatches({
      page,
      pageSize: 200,
      clientNomen,
    });
    all.push(...rows);
    if (rows.length === 0 || !pagination?.has_next) break;
  }
  return all;
};

// GET /leads/my-replacements/ — the CLIENT-safe list.
//
// /leads/replacement-batches/ above is admin/CM-only, so a client login reading
// it got nothing and their ledger's Replaced/Billable columns stayed empty.
// This endpoint returns the logged-in client's OWN batches and nothing else:
// id, project, project_name, replaced_count, received_date, recorded_at — no
// cost, no notes, no internal fields. It is also pre-filtered to non-revoked
// batches, so rows carry no is_revoked flag; isLiveReplacement() reads a
// missing flag as live, which is exactly right here.
//
// The row shape (project id + replaced_count + received_date) is what
// replacedLeadsByProject() already consumes, so the two sources are
// interchangeable at the aggregator.
export const fetchMyReplacements = async () => {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const res = await api(`/leads/my-replacements/?page=${page}&page_size=200`, {
      method: "GET",
    });
    const rows = Array.isArray(res?.data?.results)
      ? res.data.results
      : Array.isArray(res?.data)
        ? res.data
        : [];
    all.push(...rows);
    // Stop on the last page, on an empty page, or when the envelope carries no
    // pagination block at all (unpaginated response → the first page is all).
    if (rows.length === 0 || !res?.meta?.pagination?.has_next) break;
  }
  return all;
};

// ── Per-project roll-up (mirrors fedLeadsByProject) ──────────────────────────
// Replacements are recorded against a PROJECT, exactly like fed batches, so the
// project ledger is the level they can be shown at truthfully. These two
// helpers deliberately mirror services/fedLeads.js one for one — same day rule,
// same open-range convention, same revoked rule — so a batch can't land on a
// different day here than it does in the fed column beside it.

// The day a batch belongs to. received_date is what the operator recorded the
// replacement against; created_at / recorded_at are merely when they typed it
// in, so they are the fallback, never the primary. (The admin/CM list names that
// timestamp created_at, the client-safe list names it recorded_at — same field,
// so both are read here and a batch lands on the same day for either viewer.)
export const replacementDay = (b) =>
  b?.received_date ||
  b?.created_at?.split("T")[0] ||
  b?.recorded_at?.split("T")[0] ||
  null;

// A revoked batch was reversed: its leads go back to being billable and must
// not be counted anywhere. Compared against `true` rather than truthiness — a
// MISSING flag must not read as revoked.
export const isLiveReplacement = (b) => b?.is_revoked !== true;

// True when a batch's effective day falls inside [from, to] (inclusive, both
// "YYYY-MM-DD"). An open range (either bound missing) means "no date filter" —
// the same convention the dashboards use for an un-set calendar picker.
const replacementInRange = (b, from, to) => {
  if (!from || !to) return true;
  const day = replacementDay(b);
  return !!day && day >= from && day <= to;
};

// { [projectId]: replacedLeads } for the range. Revoked batches excluded.
// Keys are strings — read them with String(projectId).
export const replacedLeadsByProject = (batches, from, to) => {
  const out = {};
  for (const b of batches ?? []) {
    if (!isLiveReplacement(b) || !replacementInRange(b, from, to)) continue;
    const pid = b?.project ?? b?.project_id;
    if (pid == null) continue;
    const key = String(pid);
    out[key] = (out[key] || 0) + (Number(b.replaced_count) || 0);
  }
  return out;
};

// POST /leads/replacement-batches/{id}/revoke/ — admin only.
export const revokeReplacementBatch = async (id, revokeReason) => {
  return await api(`/leads/replacement-batches/${id}/revoke/`, {
    method: "POST",
    body: JSON.stringify({ revoke_reason: revokeReason }),
  });
};

// GET /leads/replacement-batches/{id}/audit-log/ — admin only.
export const fetchReplacementAuditLog = async (id) => {
  const res = await api(`/leads/replacement-batches/${id}/audit-log/`, {
    method: "GET",
  });
  return Array.isArray(res?.data?.results)
    ? res.data.results
    : Array.isArray(res?.data)
      ? res.data
      : [];
};

// ── Range-scoped per-project breakdown ───────────────────────────────────────
// GET /reports/project/{id}/?start_date&end_date — the project/daily report.
// Its top-level `lead_breakdown` block is scoped to the SELECTED DATE RANGE, so
// the daily report's Replaced / Billable / Billed columns line up with the
// Leads / CPL / spend columns beside them (and roll up to the monthly invoice).
// The monthly billing block is the invoice's source and stays where it belongs,
// on the Billing page.
//
// Returns null when the report carries no breakdown (retainer client, or no
// activity in the range) so callers hide the columns rather than print zeros.
//
// asClientId (the Client PK) is REQUIRED whenever the caller is showing one
// client's numbers: a project shared by two clients answers the PROJECT-WIDE
// breakdown without it, so Billable/Replaced would sum both clients while the
// leads column beside them (bulk-insights, which does send as_client_id) shows
// only the selected one — billable then reads higher than generated. Omit it
// only for a genuinely all-clients view, where the project-wide numbers are the
// right ones.
export const fetchProjectLeadBreakdown = async (
  projectId,
  { startDate, endDate, asClientId } = {},
) => {
  let url = `/reports/project/${projectId}/?1=1`;
  if (startDate) url += `&start_date=${encodeURIComponent(startDate)}`;
  if (endDate) url += `&end_date=${encodeURIComponent(endDate)}`;
  if (asClientId != null && asClientId !== "")
    url += `&as_client_id=${encodeURIComponent(asClientId)}`;
  url += scopeQuery();

  const res = await api(url, { method: "GET" });
  applyMeta(res?.meta);
  // "Top-level" on the report payload — which is data.lead_breakdown inside the
  // standard envelope. Also accept it on the envelope root so a flat response
  // doesn't silently read as "no replacements".
  return (
    readLeadBreakdown(res?.data?.lead_breakdown) ??
    readLeadBreakdown(res?.lead_breakdown)
  );
};

// ── Client picker source (hybrid only) ───────────────────────────────────────
// The form's target_client_id is the CLIENT PK — the same id the fed-leads
// ("Lead Feeding") form sends, and NOT the client nomen id; the two differ for
// all but one client, and sending a nomen there resolves to the wrong client or
// 404s.
//
// /clients/admin/clients/ carries the PK as `id` and is the primary source. It
// 403s campaign managers, so a tier-1 CM falls back to the CM-scoped hierarchy,
// which serves the PK as `client_id` alongside the `client_nomen_id` it keys
// its own rows by. Both paths therefore yield a real PK.
const REPLACEABLE_TYPES = new Set(["hybrid"]);

const normaliseAdminClient = (c) => ({
  id: c.id, // Client PK — what target_client_id expects
  nomenId: c.client_nomen ?? null,
  name: c.client_nomen_name || c.organization_name || `Client #${c.id}`,
  email: c.email ?? null,
  clientType: (c.client_type || "").toLowerCase() || null,
});

const normaliseHierarchyClient = (c) => ({
  id: c.client_id, // Client PK — NOT client_nomen_id, which keys the row
  nomenId: c.client_nomen_id ?? null,
  name: c.client_name || c.client_nomen_name || `Client #${c.client_nomen_id}`,
  email: c.email ?? null,
  clientType: (c.client_type || "").toLowerCase() || null,
});

// Roster for a lead-action client picker, A→Z, restricted to `allowedTypes`.
// Shared with the disqualification picker (see services/leadDisqualification.js)
// and the campaign-reassignment picker (services/campaignReassign.js) so the
// admin→hierarchy fallback and the PK-vs-nomen normalisation above exist in
// exactly one place — those are the parts that have been got wrong before.
// Clients whose type the roster doesn't report are kept (the backend remains
// the authority) so a missing field can't empty the picker.
//
// `allowedTypes` may be null/omitted for callers where every client type is
// valid (campaign ownership is one — any type can own a campaign). A null set is
// NOT the same as an empty one: empty would filter the roster down to nothing.
// The same roster, with WHY it is empty. An empty picker has two very different
// causes — this caller genuinely holds no matching clients, or BOTH sources
// refused them — and a picker that says "no clients" for the second case sends
// someone looking at the client instead of at their own access. Only the
// additional-services screen needs the distinction so far (the accounts desk
// works from it, and whether /clients/admin/clients/ serves that role is not
// something the frontend can know); every other caller keeps the plain list.
//
// `failed` is true only when both sources threw. A source that answers an empty
// list has answered, so `failed` stays false.
export const fetchClientRosterWithStatus = async (allowedTypes) => {
  let rows = [];
  let failed = false;
  try {
    rows = (await fetchAllAdminClients()).map(normaliseAdminClient);
  } catch {
    try {
      const res = await fetchHierarchyClients();
      rows = (Array.isArray(res?.data) ? res.data : []).map(
        normaliseHierarchyClient,
      );
    } catch {
      rows = [];
      failed = true;
    }
  }

  return {
    failed,
    rows: rows
      .filter((c) => c.id != null)
      .filter(
        (c) => !allowedTypes || !c.clientType || allowedTypes.has(c.clientType),
      )
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      ),
  };
};

export const fetchClientsForLeadAction = async (allowedTypes) =>
  (await fetchClientRosterWithStatus(allowedTypes)).rows;

// Clients a replacement may be booked against. Hybrid only — the backend 400s
// a retainer client, and (since b80ac53) a CPL client too: a CPL client's bad
// leads are recorded as Disqualified, which bills the same way for CPL since
// the October rule. Offering either is offering a guaranteed failure.
export const fetchReplaceableClients = async () =>
  await fetchClientsForLeadAction(REPLACEABLE_TYPES);
