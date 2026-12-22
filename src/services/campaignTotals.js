// campaignTotals.js — the arithmetic behind a campaign table's footer.
//
// Every footer total on a campaign table is a sum over rows from
// GET /api/campaigns/insights/bulk/, which the endpoint expects the frontend to
// add up itself. Two properties of that payload break a naive sum, and both are
// permanent:
//
//   1. MONEY ARRIVES AS A STRING. DRF serialises decimals that way, so a row
//      reads spend: "3595.03". `0 + "3595.03"` is the string "03595.03"; the
//      running total stops being a number and every later addition concatenates
//      onto it. The backend keeps sending strings deliberately — moving
//      decimals to floats would change every money value on the platform — so
//      the coercion belongs here, at the one place that does the arithmetic.
//
//   2. A CAMPAIGN WITH NO ACTIVITY HAS NO ROW AT ALL. The endpoint returns rows
//      only for campaigns that delivered: project 175 had 13 rows covering 84
//      campaigns on 21 Sep 2026. Anything that reaches for a value per campaign
//      gets undefined for the other 71, and `undefined + 18` is NaN — which
//      takes out an integer column like leads that never had a type problem of
//      its own.
//
// So: coerce on the way in, treat absent as zero, and never total by reaching
// for a value that may not be there. Extracted from ProjectDetails and imported
// rather than copied, because a footer sum is exactly the three-line derivation
// that reads fine and is wrong — scripts/verify-campaign-totals.mjs asserts THIS
// module against a real day's payload shapes.

// Absent, null, "" and anything unparseable are all zero. A row that carries no
// leads did not deliver any; there is no "unknown" in a sum.
export const toNumber = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// The spend a RAW total adds. Admin/CM rows fetched in preview-as-client mode
// (as_client_id) carry both `spend` — client-facing, markup / fixed-CPL applied
// — and `spend_raw`, the actual Meta charge, so the raw total takes spend_raw
// when it is there. A client's own rows have no spend_raw and their `spend` is
// already the billed figure. Premium/marked-up totals are not built from this;
// they come from the server-computed premium_metrics.
export const rawSpendOf = (row) =>
  toNumber(row?.spend_raw != null ? row.spend_raw : row?.spend);

// Sum a set of insight rows. Takes whatever it is handed — undefined, [], rows
// with keys missing — and always returns four numbers.
export const sumInsightRows = (rows) => {
  const totals = { leads: 0, clicks: 0, reach: 0, spend: 0 };
  for (const row of rows || []) {
    totals.leads += toNumber(row?.leads);
    totals.clicks += toNumber(row?.clicks);
    totals.reach += toNumber(row?.impressions);
    totals.spend += rawSpendOf(row);
  }
  return totals;
};

// CPL is ALWAYS Σ spend ÷ Σ leads — never the mean of the rows' own cpl values.
// Per-campaign lead counts differ by orders of magnitude, so averaging the
// per-row rates weights a campaign that produced one lead the same as one that
// produced two hundred. The endpoint sends a per-row cpl as a string too; it is
// there to display on its own row, not to be added up.
//
// Returns an exact number. Callers round for display — the footer to a fixed-2
// string, the per-row column to a 2dp number — so no total is rounded twice.
export const cplFrom = (spend, leads) => {
  const l = toNumber(leads);
  return l > 0 ? toNumber(spend) / l : 0;
};

// Per-campaign Spend / Leads / CPL / premium over one date window — the admin
// Campaigns list when a range is picked. Same rules as ProjectDetails:
//
//   • spend  = Σ rawSpendOf over the campaign's insight rows in [from, to]
//   • leads  = Σ leads over those rows, with the role's fed-lead contract:
//       admin → rows are Meta delivery only; fed leads come back on standalone
//               is_manual rows, which are DROPPED, and the range-scoped
//               /campaigns/ row's extra_leads is added instead;
//       other → inclusive; every row (is_manual too) counts, nothing added.
//   • cpl    = spend ÷ leads, or null when there are no leads (shown as "—")
//   • pm     = the range-scoped /campaigns/ row's premium_metrics, as served
//
// ids         every campaign on screen (a campaign with no rows gets zeros)
// insightRows bulk-insights rows; filtered to [from, to] again here so an
//             endpoint that ignored the window can't leak lifetime figures
// rangeRows   /campaigns/?start_date&end_date rows (premium_metrics, extra_leads)
// Returns Map<String(id), { spend, leads, cpl, pm }>.
export const rangeMetricsByCampaign = (
  ids,
  insightRows,
  rangeRows,
  { from, to, admin },
) => {
  const sums = new Map();
  for (const row of insightRows || []) {
    if (!row || row.campaign_id == null) continue;
    if (admin && row.is_manual) continue;
    const day = String(row.date ?? "").slice(0, 10);
    if (day && (day < from || day > to)) continue;
    const key = String(row.campaign_id);
    const cur = sums.get(key) || { spend: 0, leads: 0 };
    cur.spend += rawSpendOf(row);
    cur.leads += toNumber(row.leads);
    sums.set(key, cur);
  }

  const byId = new Map();
  for (const c of rangeRows || []) if (c?.id != null) byId.set(String(c.id), c);

  const out = new Map();
  for (const id of ids || []) {
    const key = String(id);
    const s = sums.get(key) || { spend: 0, leads: 0 };
    const rc = byId.get(key);
    const leads = s.leads + (admin ? toNumber(rc?.extra_leads) : 0);
    out.set(key, {
      spend: s.spend,
      leads,
      cpl: leads > 0 ? cplFrom(s.spend, leads) : null,
      pm: rc?.premium_metrics ?? null,
    });
  }
  return out;
};

// Footer totals for the admin Campaigns list: a sum of the figures the rows
// SHOW (lifetime, or one window's from rangeMetricsByCampaign), one per row.
//
//   • spend / leads  = Σ over every row
//   • cpl            = Σ spend ÷ Σ leads, null when there are no leads
//   • premiumSpend   = Σ pm.spend over rows that have one, null when none do
//                      — a retainer campaign has no premium spend, and adding
//                      its absence as ₹0 would still be right, but a total
//                      over NO priced row is "—", not ₹0.00
//   • premiumCpl     = Σ pm.spend ÷ Σ pm.leads_count over rows with both (the
//                      ProjectDetails footer rule), never the mean of pm.cpl
//   • priced         = how many rows carried a premium spend
//
// figs  [{ spend, leads, pm }] — money may be strings; absent is zero.
export const totalCampaignFigures = (figs) => {
  let spend = 0;
  let leads = 0;
  let premiumSpend = 0;
  let priced = 0;
  let pcplSpend = 0;
  let pcplLeads = 0;
  for (const f of figs || []) {
    if (!f) continue;
    spend += toNumber(f.spend);
    leads += toNumber(f.leads);
    const pm = f.pm;
    if (pm?.spend == null || pm.spend === "") continue;
    premiumSpend += toNumber(pm.spend);
    priced++;
    if (pm.leads_count != null && pm.leads_count !== "") {
      pcplSpend += toNumber(pm.spend);
      pcplLeads += toNumber(pm.leads_count);
    }
  }
  return {
    spend,
    leads,
    cpl: leads > 0 ? cplFrom(spend, leads) : null,
    premiumSpend: priced > 0 ? premiumSpend : null,
    premiumCpl: pcplLeads > 0 ? pcplSpend / pcplLeads : null,
    priced,
  };
};
