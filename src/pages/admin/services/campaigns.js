import { api } from "../../../api/api";

// ── Local-safe date string (avoids UTC midnight shift) ─────────────────────
const toLocalYMD = (d) => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};

// Resolve preset keys → { from, to } as YYYY-MM-DD strings.
// Every preset covers exactly the days the same preset covers in the shared
// DateRangeFilter, so picking "Last 7 Days" in the Campaigns start-date dropdown
// and in the reporting-range picker means the same seven days. "Last 3/7 Days"
// therefore END YESTERDAY (complete days); a campaign started today is under
// "Today". Change both together, or the two controls drift apart again.
export const resolveDateRange = (key) => {
  const now = new Date();
  const today = toLocalYMD(now);

  if (key === "today") return { from: today, to: today };

  if (key === "yesterday") {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    const ymd = toLocalYMD(d);
    return { from: ymd, to: ymd };
  }

  if (key === "last3days" || key === "last7days") {
    const end = new Date();
    end.setDate(end.getDate() - 1); // yesterday
    const start = new Date(end);
    start.setDate(start.getDate() - (key === "last3days" ? 2 : 6));
    return { from: toLocalYMD(start), to: toLocalYMD(end) };
  }

  if (key === "thisMonth") {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    return { from: toLocalYMD(start), to: today };
  }

  if (key === "lastMonth") {
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const end = new Date(now.getFullYear(), now.getMonth(), 0);
    return { from: toLocalYMD(start), to: toLocalYMD(end) };
  }

  return { from: "", to: "" };
};

export const fetchCampaigns = async ({
  page = 1,
  pageSize,           // optional — bigger pages → far fewer round-trips
  search = "",
  status = "",
  startedFrom = "",   // YYYY-MM-DD — filters by campaign launch date
  startedTo = "",     // YYYY-MM-DD
  adAccountId = "",
  clientNomenId = "",
  startDate = "",     // YYYY-MM-DD — scopes the server-computed premium_metrics /
  endDate = "",       //   extra_leads to a window (same params ProjectDetails sends)
} = {}) => {
  const params = new URLSearchParams();
  params.append("page", page);
  if (pageSize)                            params.append("page_size", pageSize);
  if (startDate)                           params.append("start_date", startDate);
  if (endDate)                             params.append("end_date", endDate);

  if (search)                              params.append("search", search);
  if (status && status !== "all")          params.append("status", status);
  if (adAccountId && adAccountId !== "all")
                                           params.append("ad_account", adAccountId);
  if (clientNomenId && clientNomenId !== "all")
                                           params.append("client_nomen_id", clientNomenId);

  // ── Campaign launch date filter (started_after / started_before) ──────────
  if (startedFrom) params.append("started_after", startedFrom);
  if (startedTo)   params.append("started_before", startedTo);

  return await api(`/campaigns/?${params.toString()}`, { method: "GET" });
};

// ── Full sweep of every campaign, cached in-memory for a short TTL ───────────
// The /campaigns/ endpoint ignores the ad_account filter, so the Ad Accounts
// pages need the whole set to group locally. Requesting large pages turns what
// used to be dozens of tiny requests into one or two, and the cache means the
// list page → detail page navigation reuses the same data instead of re-sweeping.
let _allCampaigns = null;
let _allCampaignsAt = 0;
const ALL_CAMPAIGNS_TTL = 5 * 60 * 1000;

export const fetchAllAdminCampaigns = async ({ force = false } = {}) => {
  if (!force && _allCampaigns && Date.now() - _allCampaignsAt < ALL_CAMPAIGNS_TTL)
    return _allCampaigns;

  const PAGE_SIZE = 1000;
  const first = await fetchCampaigns({ page: 1, pageSize: PAGE_SIZE });
  const firstRaw =
    first.data?.results ?? (Array.isArray(first.data) ? first.data : []);
  const totalPages =
    first.data?.meta?.pagination?.total_pages ??
    first.meta?.pagination?.total_pages ??
    1;

  let all = [...firstRaw];
  for (let p = 2; p <= totalPages; p += 10) {
    const batch = [];
    for (let b = p; b < p + 10 && b <= totalPages; b++)
      batch.push(fetchCampaigns({ page: b, pageSize: PAGE_SIZE }));
    const results = await Promise.all(batch);
    results.forEach((r) => {
      const raw = r.data?.results ?? (Array.isArray(r.data) ? r.data : []);
      all = all.concat(raw);
    });
  }

  _allCampaigns = all;
  _allCampaignsAt = Date.now();
  return all;
};

// ── Every campaign row, with premium_metrics / extra_leads scoped to a window ──
// Same sweep as above but with start_date/end_date, never cached (a range is a
// one-off view). Pages after the first go out 10 at a time. Throws on failure:
// the caller would rather show "—" than half a range.
export const fetchAllAdminCampaignsInRange = async ({ startDate, endDate }) => {
  const PAGE_SIZE = 1000;
  const rows = (r) =>
    r?.data?.results ?? (Array.isArray(r?.data) ? r.data : null);

  const first = await fetchCampaigns({ page: 1, pageSize: PAGE_SIZE, startDate, endDate });
  const firstRaw = rows(first);
  if (!firstRaw) throw new Error("campaigns range sweep: no rows in response");
  const totalPages =
    first.data?.meta?.pagination?.total_pages ??
    first.meta?.pagination?.total_pages ??
    1;

  let all = [...firstRaw];
  for (let p = 2; p <= totalPages; p += 10) {
    const batch = [];
    for (let b = p; b < p + 10 && b <= totalPages; b++)
      batch.push(fetchCampaigns({ page: b, pageSize: PAGE_SIZE, startDate, endDate }));
    for (const r of await Promise.all(batch)) {
      const raw = rows(r);
      if (!raw) throw new Error("campaigns range sweep: a page came back empty");
      all = all.concat(raw);
    }
  }
  return all;
};

// ── One client's campaign rows with premium_metrics / extra_leads for a window ──
// /campaigns/?client_nomen_id=N&start_date&end_date — the small read the
// Campaigns page makes for just the clients on screen instead of the full sweep.
// If the response carries any other client's campaign, the filter was not
// honoured (it would otherwise be a full sweep per client): that throws with
// `unscoped: true` on the FIRST page, so the caller can fall back to one sweep.
export const fetchAdminClientCampaignsInRange = async ({
  startDate,
  endDate,
  clientNomenId,
}) => {
  const PAGE_SIZE = 1000;
  const want = String(clientNomenId);
  let all = [];
  let page = 1;
  let totalPages = 1;
  do {
    const r = await fetchCampaigns({
      page,
      pageSize: PAGE_SIZE,
      startDate,
      endDate,
      clientNomenId,
    });
    const raw = r?.data?.results ?? (Array.isArray(r?.data) ? r.data : null);
    if (!raw) throw new Error("client campaigns range read: no rows in response");
    if (raw.some((c) => String(c?.client_nomen) !== want)) {
      const err = new Error("client_nomen_id not honoured by /campaigns/");
      err.unscoped = true;
      throw err;
    }
    all = all.concat(raw);
    totalPages =
      r?.data?.meta?.pagination?.total_pages ??
      r?.meta?.pagination?.total_pages ??
      1;
    page += 1;
  } while (page <= totalPages);
  return all;
};

export const invalidateAllAdminCampaigns = () => {
  _allCampaigns = null;
  _allCampaignsAt = 0;
};

// Normalise a Meta account id for comparison: drop the "act_" prefix and any
// surrounding whitespace so "act_10024221334300895" and "10024221334300895"
// compare equal. Returns null for empty/missing values.
export const normAccountId = (v) => {
  if (v == null) return null;
  const s = String(v).trim().replace(/^act_/i, "");
  return s === "" ? null : s;
};

// ── Match a campaign row to an ad-account row ────────────────────────────────
// Match by id, NOT by name — display names are NOT unique (two ad accounts can
// share a name, e.g. "Akhil Patyal"), so name matching pulled the same campaigns
// into every same-named account (the duplicate-list bug).
//
// The catch: the campaign's ad_account_id isn't guaranteed to be the Meta id —
// depending on the endpoint it may be the internal ad-account row id instead. So
// we accept a match against EITHER the internal id (acc.id) or the Meta id
// (acc.meta_account_id). Both are unique per account, so there's no duplication
// and no cross-account collision (row ids are small ints, Meta ids are 16-digit).
// Name is used only as a last resort for campaign rows that carry no id at all.
export const campaignMatchesAccount = (c, acc) => {
  const cId = normAccountId(c.ad_account_id);

  if (cId != null) {
    const accRowId = acc.id != null ? String(acc.id) : null;
    const accMetaId = normAccountId(acc.meta_account_id);
    return cId === accRowId || cId === accMetaId;
  }

  // Campaign has no id → last-resort exact name match.
  return (
    acc.name != null &&
    c.ad_account_name != null &&
    String(acc.name) === String(c.ad_account_name)
  );
};