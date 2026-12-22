import {
  createSignal,
  createMemo,
  createEffect,
  untrack,
  onMount,
  For,
  Show,
} from "solid-js";
import { A } from "@solidjs/router";
import {
  fetchCampaigns,
  fetchAllAdminCampaignsInRange,
  fetchAdminClientCampaignsInRange,
  resolveDateRange,
} from "../services/campaigns";
import { fetchBulkCampaignInsights } from "../../../services/campaigns";
import {
  rangeMetricsByCampaign,
  totalCampaignFigures,
} from "../../../services/campaignTotals";
import Avatar from "../../../components/common/Avatar";
import { DateRangeFilter } from "../../../components/DateRangeFilter";
import RowsPerPageSelect from "../../../components/common/RowsPerPageSelect";
import CampaignStatusControl from "../../../components/CampaignStatusControl";
import CampaignOwnershipControl from "../../../components/campaignOwnership/CampaignOwnershipControl";
import {
  canWriteCampaigns,
  canReassignCampaigns,
  canSeeOwnershipHistory,
} from "../../../stores/currentUser";

// The Actions column appears for anyone who has SOMETHING to do in it, which is
// no single one of the three gates inside it — they genuinely differ:
//
//   pause/resume  admin, COORDINATION, tier-1 CM   (canWriteCampaigns — which
//                 deliberately drops ACCOUNTS, whom the backend would allow)
//   Move          admin, tier-1 CM                 (no coordination: no CM profile)
//   History       admin, ANY CM incl. tier-2       (information, not an action)
//
// So the column is the union. Gating it on the write gate alone hid the ownership
// trail from the tier-2 managers most likely to be asking why a month's leads
// moved; gating it on the ownership gates alone would have taken pause/resume
// away from coordination, who may still use it. Each control keeps its own gate,
// so a reader sees History by itself and coordination sees no Move.
const showActions = () =>
  canWriteCampaigns() || canReassignCampaigns() || canSeeOwnershipHistory();

// 14 data columns, plus Actions when it's shown. Kept in one place so the
// skeleton rows and the empty state can't drift apart from the header.
const COL_COUNT = () => (showActions() ? 15 : 14);
// The totals footer's label spans the 8 columns before the first figure (ID …
// Stop Date); CPL is the 9th. Move a column in the header → move it here too.
const LABEL_COLS = 8;

// ─── Helpers ──────────────────────────────────────────────────────────────────
const formatDate = (iso) => {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-IN", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
};

// Always exactly 2 decimals: a range CPL is computed (1644.30 / 22 = 74.7409…)
// and toLocaleString's default 3-digit maximum printed it as ₹74.741.
const formatCPL = (val) => {
  if (val == null || val === "") return "—";
  return `₹${parseFloat(val).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

const STATUS_COLORS = {
  active: "bg-green-100 text-green-700 ring-1 ring-green-300",
  paused: "bg-amber-100 text-amber-700 ring-1 ring-amber-300",
  completed: "bg-gray-100  text-gray-600  ring-1 ring-gray-300",
};

// Preset options shown in the Start Date dropdown
const DATE_OPTIONS = [
  { label: "Today", value: "today" },
  { label: "Yesterday", value: "yesterday" },
  { label: "Last 3 Days", value: "last3days" },
  { label: "Last 7 Days", value: "last7days" },
  { label: "This Month", value: "thisMonth" },
  { label: "Last Month", value: "lastMonth" },
];

const DEFAULT_PAGE_SIZE = 20;

// "2026-12-01" → "01 Dec 2026", read as a LOCAL date (a bare ISO date parses as
// UTC midnight, which is the previous day west of Greenwich).
const formatYMD = (ymd) =>
  new Date(`${ymd}T00:00:00`).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });

// ─── Range figures: fetched on demand, cached per window ─────────────────────
// Re-scoping every one of ~6.5k campaigns on each pick took about a minute
// (~14 bulk-insights calls plus a full /campaigns/ sweep with premium computed
// for the window) BEFORE any row showed. The page on screen now goes first:
//
//   • the rows on the current page → bulk insights for just those ids, and
//     premium/extra_leads through /campaigns/?client_nomen_id=…&start_date
//     &end_date for just their clients — so the rows fill in quickly;
//   • then every other matching row, which the footer totals (and a sort by
//     a figure column) need: the rest of the ids in bulk calls, and premium
//     per client when the matches span few clients, else one full sweep.
//
// What has been fetched for a window is kept for RANGE_TTL, so paging back,
// re-picking the range or returning to the page doesn't refetch it.
const BULK_CHUNK = 500; // bulk-insights cap on campaign_ids per call
const BULK_PARALLEL = 6;
const PER_CLIENT_MAX = 40; // more clients than this → one full sweep instead
const PER_CLIENT_PARALLEL = 8;
const RANGE_TTL = 5 * 60 * 1000;
const RANGE_CACHE_MAX = 6;

// windowKey "from|to" → what has been fetched for that window. Plain mutable
// objects; the page bumps a version signal whenever one changes.
const rangeCache = new Map();
// Set for the rest of the session once /campaigns/ is seen to ignore
// client_nomen_id: every later window goes straight to the one sweep instead
// of paying for a round of unscoped per-client reads first.
let perClientUnsupported = false;
const rangeStoreFor = (from, to) => {
  const key = `${from}|${to}`;
  let s = rangeCache.get(key);
  if (!s || Date.now() - s.at > RANGE_TTL) {
    s = {
      at: Date.now(),
      insightRows: [], // bulk-insights rows, every fetched id's
      insightIds: new Set(), // ids whose bulk rows are in
      rangeById: new Map(), // id → range-scoped /campaigns/ row
      nomens: new Set(), // client nomens whose range read is in
      all: false, // the full range sweep is in
      pendingIds: new Set(),
      pendingNomens: new Set(),
      pendingAll: false,
      inflight: 0,
      failed: false,
    };
    rangeCache.delete(key);
    rangeCache.set(key, s);
    while (rangeCache.size > RANGE_CACHE_MAX)
      rangeCache.delete(rangeCache.keys().next().value);
  }
  return s;
};

// Premium / extra_leads for a row are in once its client's range read (or the
// full sweep) has landed. A row with no client nomen needs the full sweep.
const premiumCovered = (s, c) =>
  s.all || (c.client_nomen != null && s.nomens.has(String(c.client_nomen)));

// Run async jobs with at most n in flight.
const runPool = async (jobs, n) => {
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) await jobs[next++]();
  };
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, worker));
};

// The fed-lead contract of the bulk endpoint differs for admin (see
// rangeMetricsByCampaign). Read from the same auth blob ProjectDetails' isAdmin
// reads, so the two pages can't apply different rules to the same rows.
const isAdminLogin = () => {
  try {
    return JSON.parse(localStorage.getItem("auth") || "{}")?.role === "admin";
  } catch {
    return false;
  }
};

// ─── SearchableSelect ─────────────────────────────────────────────────────────
function SearchableSelect(props) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");

  const visible = createMemo(() => {
    const q = query().toLowerCase();
    return props.options.filter((o) => o.name.toLowerCase().includes(q));
  });

  const close = () => {
    setOpen(false);
    setQuery("");
  };

  const selectedName = createMemo(() => {
    if (props.value === "all") return null;
    return props.options.find((o) => o.id === props.value)?.name ?? null;
  });

  return (
    <div class="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        class="flex items-center justify-between gap-2 px-3 py-2 text-sm rounded-lg
               border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800
               text-gray-700 dark:text-gray-300 min-w-[180px]
               focus:outline-none focus:ring-2 focus:ring-purple-400 cursor-pointer"
      >
        <span class="truncate">{selectedName() ?? props.placeholder}</span>
        <svg
          class={`w-4 h-4 text-gray-400 flex-shrink-0 transition-transform ${open() ? "rotate-180" : ""}`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="2"
        >
          <path d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      <Show when={open()}>
        <div class="fixed inset-0 z-40" onClick={close} />
        <div
          class="absolute z-50 mt-1 w-full min-w-[260px] max-w-[22rem] bg-white dark:bg-gray-800
                    rounded-xl border border-gray-200 dark:border-gray-700 shadow-xl overflow-hidden"
        >
          <div class="p-2 border-b border-gray-100 dark:border-gray-700">
            <input
              type="text"
              placeholder="Search…"
              value={query()}
              onInput={(e) => setQuery(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              class="w-full px-3 py-1.5 text-sm rounded-lg border border-gray-200
                     dark:border-gray-700 dark:bg-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-purple-400"
            />
          </div>
          <ul class="max-h-52 overflow-y-auto">
            <li
              onClick={() => {
                props.onChange("all");
                close();
              }}
              class={`px-3 py-2 text-sm cursor-pointer truncate hover:bg-purple-50 dark:hover:bg-purple-900/20
                      ${props.value === "all" ? "text-purple-600 font-semibold bg-purple-50 dark:bg-purple-900/20" : "text-gray-700 dark:text-gray-300"}`}
            >
              {props.placeholder}
            </li>
            <For each={visible()}>
              {(opt) => (
                <li
                  title={opt.name}
                  onClick={() => {
                    props.onChange(opt.id);
                    close();
                  }}
                  class={`px-3 py-2 text-sm cursor-pointer truncate hover:bg-purple-50 dark:hover:bg-purple-900/20
                          ${props.value === opt.id ? "text-purple-600 font-semibold bg-purple-50 dark:bg-purple-900/20" : "text-gray-700 dark:text-gray-300"}`}
                >
                  {opt.name}
                </li>
              )}
            </For>
            <Show when={visible().length === 0}>
              <li class="px-3 py-4 text-sm text-center text-gray-400">
                No results
              </li>
            </Show>
          </ul>
        </div>
      </Show>
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────
export default function Campaigns() {
  const [allCampaigns, setAllCampaigns] = createSignal([]);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal(null);
  // False while later pages are still streaming in (see loadAll): a total over
  // a half-loaded list would be a wrong number, so the footer waits for it.
  const [listComplete, setListComplete] = createSignal(false);

  // Campaign Name column is drag-resizable from its right-edge divider so
  // long names can be read in full; width is remembered per browser.
  const NAME_COL_KEY = "campaigns.nameColWidth";
  const NAME_COL_MIN = 160;
  const NAME_COL_MAX = 900;
  const NAME_COL_DEFAULT = 220;
  const readNameColWidth = () => {
    try {
      const v = Number(localStorage.getItem(NAME_COL_KEY));
      return v >= NAME_COL_MIN && v <= NAME_COL_MAX ? v : NAME_COL_DEFAULT;
    } catch {
      return NAME_COL_DEFAULT;
    }
  };
  const [nameColWidth, setNameColWidth] = createSignal(readNameColWidth());
  const [resizingName, setResizingName] = createSignal(false);
  const saveNameColWidth = (w) => {
    try {
      localStorage.setItem(NAME_COL_KEY, String(w));
    } catch {
      /* storage unavailable — width just won't persist */
    }
  };
  const startNameColResize = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = nameColWidth();
    setResizingName(true);
    const onMove = (ev) => {
      const w = Math.min(
        NAME_COL_MAX,
        Math.max(NAME_COL_MIN, startW + ev.clientX - startX),
      );
      setNameColWidth(w);
    };
    const onUp = () => {
      setResizingName(false);
      saveNameColWidth(nameColWidth());
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };
  // Double-click the divider: toggle between default and wide.
  const toggleNameColWidth = (e) => {
    e.stopPropagation();
    const w = nameColWidth() > NAME_COL_DEFAULT ? NAME_COL_DEFAULT : 520;
    setNameColWidth(w);
    saveNameColWidth(w);
  };
  const nameColStyle = () => ({
    width: `${nameColWidth()}px`,
    "min-width": `${nameColWidth()}px`,
    "max-width": `${nameColWidth()}px`,
  });
  const NAME_COL_DIVIDER =
    "border-r border-gray-200 dark:border-gray-700 shadow-[6px_0_8px_-6px_rgba(0,0,0,0.18)]";

  // Filters
  const [search, setSearch] = createSignal("");
  const [statusFilter, setStatusFilter] = createSignal("all");
  // Campaign START-date preset (dropdown). Narrows which campaigns are listed;
  // independent of the reporting window below, which only re-scopes figures.
  const [startDatePreset, setStartDatePreset] = createSignal("all");
  // Reporting window (YYYY-MM-DD, inclusive) from the shared DateRangeFilter —
  // the same calendar as the dashboard / project details. No range → every
  // figure is the lifetime value off the /campaigns/ row. A range → Spend,
  // Leads, CPL and the premium columns are all re-scoped to it (rangeMetrics).
  // It does NOT hide rows: a campaign idle in the window shows ₹0 / 0.
  const [rangeFrom, setRangeFrom] = createSignal("");
  const [rangeTo, setRangeTo] = createSignal("");
  const rangeOn = () => !!(rangeFrom() && rangeTo());

  // The window's store (rangeStoreFor) — null with no range. The store is a
  // plain object, so two version signals stand in for its reactivity:
  //   data   — rows landed (figures can change)
  //   status — a request started / finished / failed, or Retry was pressed
  const rangeStore = createMemo(() =>
    rangeOn() ? rangeStoreFor(rangeFrom(), rangeTo()) : null,
  );
  const [rangeDataV, setRangeDataV] = createSignal(0);
  const [rangeStatusV, setRangeStatusV] = createSignal(0);
  const bumpData = () => setRangeDataV((v) => v + 1);
  const bumpStatus = () => setRangeStatusV((v) => v + 1);
  const rangeLoading = () => {
    rangeStatusV();
    return (rangeStore()?.inflight ?? 0) > 0;
  };
  const rangeFailed = () => {
    rangeStatusV();
    return !!rangeStore()?.failed;
  };
  const [adAccountFilter, setAdAccountFilter] = createSignal("all");
  const [clientNomenFilter, setClientNomenFilter] = createSignal("all");
  const [allAdAccountOptions, setAllAdAccountOptions] = createSignal([]);
  const [allClientNomenOptions, setAllClientNomenOptions] = createSignal([]);

  // Sort
  const [sortKey, setSortKey] = createSignal("id");
  const [sortDir, setSortDir] = createSignal("desc");

  // Pagination (client-side) — every row is already loaded, so a size change
  // only re-slices.
  const [page, setPage] = createSignal(1);
  const [pageSize, setPageSize] = createSignal(
    Number(localStorage.getItem("adminCampaignsRowsPerPage")) ||
      DEFAULT_PAGE_SIZE,
  );

  const changePageSize = (size) => {
    setPageSize(size);
    localStorage.setItem("adminCampaignsRowsPerPage", String(size));
    setPage(1); // the old page number can be past the end once rows grow
  };

  // Pull the row array out of a response, tolerating both the flat envelope
  // ({ data: [...] }) and the older nested one ({ data: { results: [...] } }).
  // Guards against a null/undefined response (api() returns undefined on an
  // auth-refresh bail) so one bad page can't throw the whole load.
  const rawRows = (r) =>
    r?.data?.results ?? (Array.isArray(r?.data) ? r.data : []);

  // Rebuild the Ad-Account / Client-Nomen dropdown options from whatever rows
  // we have so far (called again as more pages stream in).
  const rebuildOptions = (rows) => {
    const adSeen = new Map();
    const clientSeen = new Map();
    rows.forEach((c) => {
      if (c.ad_account_id && c.ad_account_name)
        adSeen.set(c.ad_account_id, c.ad_account_name);
      if (c.client_nomen && c.client_nomen_name)
        clientSeen.set(c.client_nomen, c.client_nomen_name);
    });
    setAllAdAccountOptions(
      [...adSeen.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
    setAllClientNomenOptions(
      [...clientSeen.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
  };

  // ── Render the FIRST page immediately, then stream the rest in the background.
  // The old version awaited a full sweep of every page (6,590 rows / 330 pages
  // at the default 20-per-page, since it never passed page_size) BEFORE clearing
  // the loading flag — so the table sat on skeleton rows and "0 results" for the
  // whole multi-minute sweep. We now show page 1 the moment it arrives and append
  // the remaining pages as they load. A large page_size (already used by the
  // Ad-Accounts sweep against this same endpoint) collapses the round-trips when
  // the backend honours it, and falls back safely to 20/page if it doesn't —
  // either way the UI is unblocked after the first request. Filtering/sorting/
  // pagination stay client-side (they work once the rows are in memory).
  const loadAll = async () => {
    try {
      setError(null);
      setLoading(true);
      setListComplete(false);

      const first = await fetchCampaigns({ page: 1, pageSize: 1000 });
      const firstRaw = rawRows(first);
      const srvTotalPages =
        first?.data?.meta?.pagination?.total_pages ??
        first?.meta?.pagination?.total_pages ??
        1;

      setAllCampaigns(firstRaw);
      rebuildOptions(firstRaw);
      setLoading(false); // unblock the UI as soon as the first page is in

      // Stream the remaining pages in the background — this does NOT gate render.
      for (let p = 2; p <= srvTotalPages; p += 10) {
        const batch = [];
        for (let b = p; b < p + 10 && b <= srvTotalPages; b++)
          batch.push(fetchCampaigns({ page: b, pageSize: 1000 }));
        const more = (await Promise.all(batch)).flatMap(rawRows);
        if (more.length) {
          setAllCampaigns((prev) => {
            const merged = prev.concat(more);
            rebuildOptions(merged);
            return merged;
          });
        }
      }
    } catch (err) {
      console.error(err);
      // Only surface a blocking error if we have nothing to show; a failure
      // part-way through the background stream shouldn't wipe rendered rows.
      if (allCampaigns().length === 0)
        setError("Failed to load campaigns. Please try again.");
    } finally {
      setLoading(false);
      setListComplete(true);
    }
  };

  onMount(() => {
    loadAll();
  });

  // ── Range figures ─────────────────────────────────────────────────────────
  // Two reads per window, as on ProjectDetails:
  //   • bulk insights → raw spend + leads per campaign (unscoped: clientNomen
  //     null, so a stale selectedClientNomen can't zero out other clients)
  //   • /campaigns/?start_date&end_date → premium_metrics + extra_leads
  // Both go only to the rows that need them (see rangeNeed below); what has
  // landed lives in the window's store and is folded here.
  //
  // Map<String(id), { spend, leads, cpl, pm }> over every id whose bulk rows
  // are in. A row is SHOWN only once its premium read is in too (metricsOf).
  const rangeMetrics = createMemo(() => {
    rangeDataV();
    const s = rangeStore();
    if (!s) return null;
    return rangeMetricsByCampaign(
      [...s.insightIds],
      s.insightRows,
      [...s.rangeById.values()],
      { from: rangeFrom(), to: rangeTo(), admin: isAdminLogin() },
    );
  });
  const rangeEntry = (c) => rangeMetrics()?.get(String(c.id)) ?? null;

  // The figures a row shows: lifetime off the row itself with no range; the
  // window's figures with one; null while those are loading or failed.
  const metricsOf = (c) => {
    if (!rangeOn()) {
      return {
        spend: c.spend,
        leads: c.leads_count ?? 0,
        cpl: c.cpl,
        pm: c.premium_metrics,
      };
    }
    const e = rangeEntry(c);
    return e && premiumCovered(rangeStore(), c) ? e : null;
  };

  const failRange = (s, err) => {
    console.error("Failed to load range figures:", err);
    s.failed = true;
  };

  // Bulk insights for these ids, 500 a call, BULK_PARALLEL at a time. Every
  // call is counted in-flight up front so the loading state can't flicker off
  // between two calls.
  const fetchInsightsFor = (s, ids, from, to) => {
    for (const id of ids) s.pendingIds.add(String(id));
    const chunks = [];
    for (let i = 0; i < ids.length; i += BULK_CHUNK)
      chunks.push(ids.slice(i, i + BULK_CHUNK));
    s.inflight += chunks.length;
    bumpStatus();
    runPool(
      chunks.map((chunk) => () =>
        fetchBulkCampaignInsights(chunk, {
          startDate: from,
          endDate: to,
          clientNomen: null,
        })
          .then((r) => {
            for (const row of r?.data || []) s.insightRows.push(row);
            for (const id of chunk) s.insightIds.add(String(id));
            bumpData();
          })
          .catch((err) => failRange(s, err))
          .finally(() => {
            for (const id of chunk) s.pendingIds.delete(String(id));
            s.inflight--;
            bumpStatus();
          }),
      ),
      BULK_PARALLEL,
    );
  };

  // Premium for a few clients: one small /campaigns/ read each. If the server
  // turns out not to honour client_nomen_id, switch this window to the sweep.
  const fetchPremiumForNomens = (s, nomens, from, to) => {
    for (const n of nomens) s.pendingNomens.add(n);
    s.inflight += nomens.length;
    bumpStatus();
    runPool(
      nomens.map((n) => () =>
        fetchAdminClientCampaignsInRange({
          startDate: from,
          endDate: to,
          clientNomenId: n,
        })
          .then((rows) => {
            for (const c of rows)
              if (c?.id != null) s.rangeById.set(String(c.id), c);
            s.nomens.add(n);
            bumpData();
          })
          .catch((err) => {
            if (err?.unscoped) perClientUnsupported = true;
            else failRange(s, err);
          })
          .finally(() => {
            s.pendingNomens.delete(n);
            s.inflight--;
            bumpStatus();
          }),
      ),
      PER_CLIENT_PARALLEL,
    );
  };

  // Premium for everything: the full range sweep (only when ranking by a
  // figure that needs it, or too many clients are on screen).
  const fetchPremiumAll = (s, from, to) => {
    s.pendingAll = true;
    s.inflight++;
    bumpStatus();
    fetchAllAdminCampaignsInRange({ startDate: from, endDate: to })
      .then((rows) => {
        for (const c of rows) if (c?.id != null) s.rangeById.set(String(c.id), c);
        s.all = true;
        bumpData();
      })
      .catch((err) => failRange(s, err))
      .finally(() => {
        s.pendingAll = false;
        s.inflight--;
        bumpStatus();
      });
  };

  const retryRange = () => {
    const s = rangeStore();
    if (!s) return;
    s.failed = false;
    bumpStatus();
  };

  // What a figure cell shows when its range figures aren't in: a pulse while
  // loading, "—" if the load failed.
  const pendingMark = () =>
    rangeLoading() ? (
      <span class="inline-block h-3 w-12 rounded bg-gray-200 dark:bg-gray-700 animate-pulse align-middle" />
    ) : (
      <span class="text-gray-400">—</span>
    );

  const rangeLabel = () => {
    if (!rangeOn()) return "";
    return rangeFrom() === rangeTo()
      ? formatYMD(rangeFrom())
      : `${formatYMD(rangeFrom())} → ${formatYMD(rangeTo())}`;
  };

  // Reflect a confirmed pause/resume on the row without a full refetch.
  const applyStatusChange = (id, newStatus) =>
    setAllCampaigns((rows) =>
      rows.map((c) =>
        c.id === id
          ? { ...c, status: newStatus, status_label: newStatus === "active" ? "Active" : "Paused" }
          : c,
      ),
    );

  // Reflect a confirmed reassignment on the row without a full refetch — the
  // load here is a multi-page sweep, so re-running it to change one cell would
  // blank a table the operator is reading.
  //
  // The NAME is only adopted when Meta actually accepted the rename (the modal
  // passes null when it refused). Writing the intended name onto the row after a
  // refused rename would show a label that exists neither on Meta nor in the
  // next sync — and the stale label is precisely the thing the operator has just
  // been warned to go and fix.
  //
  // The client-nomen dropdown options are rebuilt too: the row has moved, so the
  // old owner may no longer have any campaign left to keep it in the filter list.
  const applyReassign = (id, { clientNomenId, clientNomenName, newName }) =>
    setAllCampaigns((rows) => {
      const next = rows.map((c) =>
        c.id === id
          ? {
              ...c,
              client_nomen: clientNomenId,
              client_nomen_name: clientNomenName,
              ...(newName ? { name: newName } : {}),
            }
          : c,
      );
      rebuildOptions(next);
      return next;
    });

  // ── Filter helpers (client-side; just set the signal + reset to page 1) ────
  const applyFilter = (setter, value) => {
    setter(value);
    setPage(1);
  };

  const clearAllFilters = () => {
    setSearch("");
    setStatusFilter("all");
    setStartDatePreset("all");
    setRangeFrom("");
    setRangeTo("");
    setAdAccountFilter("all");
    setClientNomenFilter("all");
    setPage(1);
  };

  const activeFilterCount = createMemo(
    () =>
      [
        search(),
        statusFilter() !== "all" ? statusFilter() : "",
        startDatePreset() !== "all" ? startDatePreset() : "",
        rangeOn() ? "range" : "",
        adAccountFilter() !== "all" ? adAccountFilter() : "",
        clientNomenFilter() !== "all" ? clientNomenFilter() : "",
      ].filter(Boolean).length,
  );

  // ── Sort ──────────────────────────────────────────────────────────────────
  const toggleSort = (key) => {
    if (sortKey() === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir("desc");
    }
    setPage(1);
  };
  const sortIcon = (key) => {
    if (sortKey() !== key) return <span class="text-gray-300 ml-1">⇅</span>;
    return (
      <span class="ml-1 text-purple-600">
        {sortDir() === "asc" ? "↑" : "↓"}
      </span>
    );
  };

  // ── Derived: filter → sort → paginate (all client-side) ────────────────────
  const NUMERIC_KEYS = new Set([
    "id",
    "cpl",
    "spend",
    "leads_count",
    "premium_cpl",
    "premium_spend",
  ]);

  // Figures sort on what the row SHOWS (lifetime, or the range's), so a sort
  // by Spend under "Last 7 days" ranks by last week's spend.
  //
  // Under a range, raw spend needs only the bulk rows, so it ranks off the
  // bulk entry without waiting for every client's premium read. Leads (and so
  // CPL) need premium too for an admin — the fed leads come from extra_leads —
  // but not for anyone else.
  const rawFig = (c) => (rangeOn() ? rangeEntry(c) : metricsOf(c));
  const leadsFig = (c) =>
    rangeOn() && !isAdminLogin() ? rangeEntry(c) : metricsOf(c);
  const sortValue = (c, key) => {
    switch (key) {
      case "premium_cpl":
        return parseFloat(metricsOf(c)?.pm?.cpl);
      case "premium_spend":
        return parseFloat(metricsOf(c)?.pm?.spend);
      case "id":
        return Number(c.id);
      case "cpl":
        return parseFloat(leadsFig(c)?.cpl);
      case "spend":
        return parseFloat(rawFig(c)?.spend);
      case "leads_count":
        return Number(leadsFig(c)?.leads);
      default:
        return c[key];
    }
  };

  // The rows the filters keep, unsorted — kept apart from the sort so that
  // "every matching row" (rangeNeed) never depends on range figures.
  const matching = createMemo(() => {
    const q = search().trim().toLowerCase();
    const status = statusFilter();
    const preset = startDatePreset();
    const { from, to } =
      preset && preset !== "all" ? resolveDateRange(preset) : { from: "", to: "" };
    const adId = adAccountFilter();
    const nomen = clientNomenFilter();

    return allCampaigns().filter((c) => {
      if (q) {
        const hay = `${c.id ?? ""} ${c.name ?? ""} ${c.project_name ?? ""} ${c.client_nomen_name ?? ""} ${c.ad_account_name ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (status && status !== "all" && c.status !== status) return false;
      if (from && to) {
        const sd = (c.start_date ?? "").slice(0, 10);
        if (!sd || sd < from || sd > to) return false;
      }
      if (adId && adId !== "all" && c.ad_account_id !== adId) return false;
      if (nomen && nomen !== "all" && c.client_nomen !== nomen) return false;
      return true;
    });
  });

  const filtered = createMemo(() => {
    const key = sortKey();
    const dir = sortDir() === "asc" ? 1 : -1;
    return [...matching()].sort((a, b) => {
      let av = sortValue(a, key);
      let bv = sortValue(b, key);
      if (NUMERIC_KEYS.has(key)) {
        av = isFinite(av) ? av : -Infinity;
        bv = isFinite(bv) ? bv : -Infinity;
        return (av - bv) * dir;
      }
      return String(av ?? "").localeCompare(String(bv ?? "")) * dir;
    });
  });

  const total = createMemo(() => filtered().length);
  const totalPages = createMemo(() =>
    Math.max(1, Math.ceil(total() / pageSize())),
  );
  const campaigns = createMemo(() => {
    const p = Math.min(page(), totalPages());
    const start = (p - 1) * pageSize();
    return filtered().slice(start, start + pageSize());
  });

  // ── Which rows need range figures right now ────────────────────────────────
  // Every matching row — the footer totals add them all up — but the page on
  // screen is asked for first so its rows don't queue behind thousands.
  const rangeNeed = createMemo(() =>
    rangeOn() ? { page: campaigns(), all: matching() } : null,
  );

  // Fetch whatever the needed rows are missing. Re-runs when the need changes
  // (page, filter, window) and whenever a request lands; the store's pending
  // sets keep a row from being asked for twice.
  createEffect(() => {
    const need = rangeNeed();
    const s = rangeStore();
    rangeDataV();
    rangeStatusV();
    if (!need || !s || s.failed) return;
    const from = rangeFrom();
    const to = rangeTo();

    untrack(() => {
      // Bulk insights: the page's missing ids in their own call(s), then the
      // rest (the page's are pending by then, so they aren't asked twice).
      const missingIds = (rows) => {
        const out = [];
        for (const c of rows) {
          if (c.id == null) continue;
          const k = String(c.id);
          if (!s.insightIds.has(k) && !s.pendingIds.has(k)) out.push(c.id);
        }
        return out;
      };
      const pageIds = missingIds(need.page);
      if (pageIds.length) fetchInsightsFor(s, pageIds, from, to);
      const restIds = missingIds(need.all);
      if (restIds.length) fetchInsightsFor(s, restIds, from, to);

      // Premium / extra_leads.
      if (s.all) return;
      const uncovered = (rows) => {
        const nomens = new Set();
        let nomenless = false;
        for (const c of rows) {
          if (premiumCovered(s, c)) continue;
          if (c.client_nomen == null) nomenless = true;
          else nomens.add(String(c.client_nomen));
        }
        return { nomens, nomenless };
      };
      const all = uncovered(need.all);
      if (!all.nomenless && all.nomens.size === 0) return;
      const pageNeed = uncovered(need.page);
      // The page's clients first, so their rows fill in before the others.
      const freshNomens = (nomens) =>
        [...nomens]
          .filter((n) => !s.pendingNomens.has(n))
          .sort((a, b) => pageNeed.nomens.has(b) - pageNeed.nomens.has(a));

      // Few clients across every match → one small read each covers it all.
      // Not once a sweep is running, though: it covers them already, and
      // starting per-client reads as the uncovered count drops under the cap
      // would fetch most of it twice.
      if (
        !s.pendingAll &&
        !perClientUnsupported &&
        !all.nomenless &&
        all.nomens.size <= PER_CLIENT_MAX
      ) {
        const fresh = freshNomens(all.nomens);
        if (fresh.length) fetchPremiumForNomens(s, fresh, from, to);
        return;
      }
      // Too many: one full sweep for the totals. The page's own clients still
      // get their small reads so its rows don't wait on the sweep.
      if (!s.pendingAll) fetchPremiumAll(s, from, to);
      if (!perClientUnsupported && pageNeed.nomens.size <= PER_CLIENT_MAX) {
        const fresh = freshNomens(pageNeed.nomens);
        if (fresh.length) fetchPremiumForNomens(s, fresh, from, to);
      }
    });
  });

  // ── Footer totals ─────────────────────────────────────────────────────────
  // Over EVERY matching campaign (all pages), summing what the rows show —
  // lifetime, or the window's. Null until every one of those figures is in
  // (and the list itself has finished loading): a total over part of the rows
  // would be a believable wrong number.
  const footerTotals = createMemo(() => {
    if (!listComplete()) return null;
    const figs = [];
    for (const c of matching()) {
      const m = metricsOf(c);
      if (!m) return null;
      figs.push(m);
    }
    return totalCampaignFigures(figs);
  });

  // A footer figure: the total once every row's figure is in; a pulse while
  // they load; "—" if the range load failed.
  const totalCell = (render) => {
    const t = footerTotals();
    if (t) return render(t);
    if (rangeOn() && rangeFailed())
      return <span class="text-gray-400">—</span>;
    return (
      <span
        class="inline-block h-3 w-14 rounded bg-purple-200 dark:bg-gray-600 animate-pulse align-middle"
        title="Adding up every matching campaign…"
      />
    );
  };
  // Says when some campaigns carry no premium spend, so a premium total
  // smaller than expected isn't read as a broken sum.
  const premiumTitle = () => {
    const t = footerTotals();
    if (!t) return undefined;
    const unpriced = total() - t.priced;
    return unpriced > 0
      ? `${unpriced} of ${total()} campaigns have no premium spend (retainer or not priced) and add nothing here`
      : undefined;
  };

  // Some row on the page is still waiting for its window figures.
  const pageLoading = () =>
    rangeOn() && rangeLoading() && campaigns().some((c) => !metricsOf(c));

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div class="min-h-screen bg-gray-50 dark:bg-gray-900 p-3 lg:p-8">
      {/* Page Header */}
      <div class="flex items-center justify-between mb-6 flex-wrap gap-3">
        <div>
          {/* Same heading treatment as Client Nomenclatures / the dashboard:
              crimson→gold tile, gradient wordmark, description indented by
              tile (36px) + gap (10px). */}
          <h1 class="flex items-center gap-2.5 text-2xl font-semibold tracking-tight">
            <span class="inline-flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#7E1522] via-[#AC2334] via-70% to-[#C4802B] text-white shadow-[0_2px_8px_rgba(126,21,34,.32)]">
              <svg
                class="w-5 h-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M11 5.882V19.24a1.76 1.76 0 01-3.417.592l-2.147-6.15M18 13a3 3 0 100-6M5.436 13.683A4.001 4.001 0 017 6h1.832c4.1 0 7.625-1.234 9.168-3v14c-1.543-1.766-5.067-3-9.168-3H7a3.988 3.988 0 01-1.564-.317z"
                />
              </svg>
            </span>
            <span class="inline-block pb-0.5 leading-tight bg-gradient-to-r from-[#7E1522] via-[#AC2334] via-72% to-[#C4802B] dark:from-[#D9455E] dark:via-[#E4566A] dark:to-[#E9AE5C] bg-clip-text text-transparent">
              Campaigns
            </span>
          </h1>
          <p class="pl-[46px] text-sm text-gray-500 dark:text-gray-400 mt-0.5">
            {total()} matching campaigns
            {" · "}
            <Show when={rangeOn()} fallback={<>lifetime figures</>}>
              <span class="text-purple-600 dark:text-purple-400">
                spend, leads &amp; CPL for {rangeLabel()}
              </span>
              {/* Only while the PAGE is waiting; the totals' longer load
                  shows in the footer itself. */}
              <Show when={pageLoading()}>
                <span class="animate-pulse"> · loading…</span>
              </Show>
            </Show>
          </p>
        </div>
        <Show when={activeFilterCount() > 0}>
          <button
            onClick={clearAllFilters}
            class="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg
                   border border-red-200 text-red-600 hover:bg-red-50 transition-colors"
          >
            <svg
              class="w-3.5 h-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="2"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
            Clear filters
            <span class="bg-red-100 text-red-600 text-xs font-bold px-1.5 rounded-full">
              {activeFilterCount()}
            </span>
          </button>
        </Show>
      </div>

      {/* Filters Bar */}
      <div class="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-700 p-4 mb-4 flex flex-wrap items-center gap-3">
        {/* Search */}
        <div class="relative flex-1 min-w-[220px]">
          <svg
            class="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-width="2"
          >
            <circle cx="11" cy="11" r="8" />
            <path d="M21 21l-4.35-4.35" />
          </svg>
          <input
            type="text"
            placeholder="Search by ID, name, project or client…"
            value={search()}
            onInput={(e) => applyFilter(setSearch, e.target.value, "search")}
            class="w-full pl-9 pr-3 py-2 text-sm rounded-lg border border-gray-200
                   dark:border-gray-700 dark:bg-gray-800 dark:text-white
                   focus:outline-none focus:ring-2 focus:ring-purple-400"
          />
        </div>

        {/* Status */}
        <select
          value={statusFilter()}
          onChange={(e) =>
            applyFilter(setStatusFilter, e.target.value, "status")
          }
          class="px-3 py-2 text-sm rounded-lg border border-gray-200 dark:border-gray-700
                 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300
                 focus:outline-none focus:ring-2 focus:ring-purple-400 cursor-pointer"
        >
          <option value="all">All Status</option>
          <option value="active">Active</option>
          <option value="paused">Paused</option>
          <option value="completed">Completed</option>
        </select>

        {/* Start Date — preset dropdown; narrows the list to campaigns that
            STARTED in that period */}
        <select
          value={startDatePreset()}
          onChange={(e) => applyFilter(setStartDatePreset, e.target.value)}
          title="Filter by campaign start date"
          class="px-3 py-2 text-sm rounded-lg border border-gray-200 dark:border-gray-700
                 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300
                 focus:outline-none focus:ring-2 focus:ring-purple-400 cursor-pointer"
        >
          <option value="all">All Start Dates</option>
          <For each={DATE_OPTIONS}>
            {(o) => <option value={o.value}>{o.label}</option>}
          </For>
        </select>

        {/* Reporting window — the shared calendar (presets + custom range)
            used on the dashboard and project details. Re-scopes Spend, Leads,
            CPL and the premium columns; it does not hide campaigns. */}
        <DateRangeFilter
          fromDate={rangeFrom}
          toDate={rangeTo}
          setFromDate={(v) => applyFilter(setRangeFrom, v)}
          setToDate={(v) => applyFilter(setRangeTo, v)}
        />

        {/* Ad Account */}
        <SearchableSelect
          placeholder="All Ad Accounts"
          value={adAccountFilter()}
          options={allAdAccountOptions()}
          onChange={(v) => applyFilter(setAdAccountFilter, v, "adAccountId")}
        />

        {/* Client Nomen */}
        <SearchableSelect
          placeholder="All Client Nomens"
          value={clientNomenFilter()}
          options={allClientNomenOptions()}
          onChange={(v) =>
            applyFilter(setClientNomenFilter, v, "clientNomenId")
          }
        />

        <span class="ml-auto text-sm text-gray-400 dark:text-gray-500 whitespace-nowrap">
          {total()} result{total() !== 1 ? "s" : ""}
        </span>
      </div>

      {/* Error */}
      <Show when={error()}>
        <div
          class="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800
                    rounded-xl p-4 mb-4 text-sm text-red-600 dark:text-red-400 flex items-center gap-2"
        >
          <svg
            class="w-4 h-4 flex-shrink-0"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="2"
              d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"
            />
          </svg>
          {error()}
        </div>
      </Show>

      {/* Range figures failed — cells read "—" until a retry succeeds */}
      <Show when={rangeOn() && rangeFailed()}>
        <div
          class="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800
                    rounded-xl p-4 mb-4 text-sm text-red-600 dark:text-red-400 flex items-center gap-3"
        >
          <span class="flex-1">
            Couldn't load spend, leads and CPL for this date range.
          </span>
          <button
            onClick={retryRange}
            class="px-3 py-1 text-sm rounded-lg border border-red-300 dark:border-red-700
                   hover:bg-red-100 dark:hover:bg-red-900/40 transition-colors"
          >
            Retry
          </button>
        </div>
      </Show>

      {/* Table */}
      <div class="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-700 overflow-auto max-h-[calc(100vh-14rem)]">
        <table class="min-w-full text-sm">
          <thead class="sticky top-0 z-30 bg-gray-50 dark:bg-gray-800 shadow-[0_1px_0_0_rgb(229,231,235)] dark:shadow-[0_1px_0_0_rgb(55,65,81)]">
            <tr
              class="border-b border-gray-200 dark:border-gray-700 bg-gray-50
                       dark:bg-gray-800/60 text-gray-500 dark:text-gray-400 uppercase text-xs tracking-wider"
            >
              <th
                class="p-3 text-left cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("id")}
              >
                ID {sortIcon("id")}
              </th>
              <th
                class={`p-3 text-left cursor-pointer hover:text-purple-600 whitespace-nowrap relative ${NAME_COL_DIVIDER}`}
                style={nameColStyle()}
                onClick={() => toggleSort("name")}
              >
                Campaign Name {sortIcon("name")}
                <span
                  role="separator"
                  aria-orientation="vertical"
                  title="Drag to resize · double-click to toggle width"
                  class={`absolute top-0 -right-1.5 h-full w-3 z-10 cursor-col-resize group flex justify-center`}
                  onPointerDown={startNameColResize}
                  onClick={(e) => e.stopPropagation()}
                  onDblClick={toggleNameColWidth}
                >
                  <span
                    class={`h-full w-0.5 transition-colors ${resizingName() ? "bg-purple-500" : "bg-transparent group-hover:bg-purple-400"}`}
                  />
                </span>
              </th>
              <th
                class="p-3 text-left cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("client_nomen_name")}
              >
                Client Nomen {sortIcon("client_nomen_name")}
              </th>
              <th
                class="p-3 text-left cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("project_name")}
              >
                Project {sortIcon("project_name")}
              </th>
              <th
                class="p-3 text-left cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("ad_account_name")}
              >
                Ad Account {sortIcon("ad_account_name")}
              </th>
              <th
                class="p-3 text-center cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("status")}
              >
                Status {sortIcon("status")}
              </th>
              <th
                class="p-3 text-left cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("start_date")}
              >
                Start Date {sortIcon("start_date")}
              </th>
              <th
                class="p-3 text-left cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("stop_date")}
              >
                Stop Date {sortIcon("stop_date")}
              </th>
              <th
                class="p-3 text-right cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("cpl")}
              >
                CPL {sortIcon("cpl")}
              </th>
              <th
                class="p-3 text-right cursor-pointer hover:text-purple-600 whitespace-nowrap text-purple-600"
                onClick={() => toggleSort("premium_cpl")}
              >
                Premium CPL {sortIcon("premium_cpl")}
              </th>
              <th class="p-3 text-center whitespace-nowrap text-purple-600">
                Rule
              </th>
              <th
                class="p-3 text-right cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("spend")}
              >
                Spend {sortIcon("spend")}
              </th>
              <th
                class="p-3 text-right cursor-pointer hover:text-purple-600 whitespace-nowrap text-purple-600"
                onClick={() => toggleSort("premium_spend")}
              >
                Premium Spend {sortIcon("premium_spend")}
              </th>
              <th
                class="p-3 text-right cursor-pointer hover:text-purple-600 whitespace-nowrap"
                onClick={() => toggleSort("leads_count")}
              >
                Leads {sortIcon("leads_count")}
              </th>
              <Show when={showActions()}>
                <th
                  class="p-3 text-center whitespace-nowrap sticky right-0 z-20
                         bg-gray-50 dark:bg-gray-800
                         shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.18)]"
                >
                  Actions
                </th>
              </Show>
            </tr>
          </thead>

          <Show
            when={!loading()}
            fallback={
              <tbody>
                <For each={Array(8).fill(0)}>
                  {() => (
                    <tr class="border-b border-gray-100 dark:border-gray-800 animate-pulse bg-white dark:bg-gray-900">
                      {Array(COL_COUNT())
                        .fill(0)
                        .map((_, idx, arr) => {
                          const isActions =
                            showActions() && idx === arr.length - 1;
                          return (
                            <td
                              class={`p-3 ${isActions ? "sticky right-0 z-10 bg-white dark:bg-gray-900 shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.18)]" : ""} ${idx === 1 ? NAME_COL_DIVIDER : ""}`}
                              style={idx === 1 ? nameColStyle() : undefined}
                            >
                              <div
                                class={`h-3 bg-gray-200 dark:bg-gray-700 rounded ${idx === 1 ? "w-48" : idx === 5 ? "w-16" : "w-20"} ${isActions ? "mx-auto" : ""}`}
                              />
                            </td>
                          );
                        })}
                    </tr>
                  )}
                </For>
              </tbody>
            }
          >
            <tbody>
              <For each={campaigns()}>
                {(c, i) => {
                  // Lifetime or range figures; while a range is loading (or
                  // failed) every figure cell shows the pending mark instead.
                  const m = () => metricsOf(c);
                  const fig = (render) => (m() ? render(m()) : pendingMark());
                  return (
                    <tr
                      class={`border-b border-gray-100 dark:border-gray-800 transition-colors
                                ${i() % 2 === 0 ? "bg-white dark:bg-gray-900" : "bg-gray-50/60 dark:bg-gray-800/30"}`}
                    >
                      <td class="p-3 text-purple-700 dark:text-gray-300 font-medium text-sm whitespace-nowrap">
                        {c.id}
                      </td>

                      <td class={`p-3 ${NAME_COL_DIVIDER}`} style={nameColStyle()}>
                        <div class="flex items-center gap-4">
                          <div class="flex-shrink-0">
                            <Avatar name={c.name} />
                          </div>
                          <A
                            href={`/campaign/${c.id}`}
                            class="text-purple-700 dark:text-gray-300 font-medium line-clamp-2 hover:underline"
                            title={c.name}
                          >
                            {c.name}
                          </A>
                        </div>
                      </td>
                      <td class="p-3 text-gray-600 dark:text-gray-400 whitespace-nowrap">
                        {c.client_nomen_name ?? "—"}
                      </td>
                      <td class="p-3 text-gray-600 dark:text-gray-400 whitespace-nowrap">
                        {c.project_name ?? "—"}
                      </td>
                      <td class="p-3 text-gray-600 dark:text-gray-400 whitespace-nowrap">
                        {c.ad_account_name ?? "—"}
                      </td>
                      <td class="p-3 text-center">
                        <span
                          class={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold
                                      ${STATUS_COLORS[c.status] ?? "bg-gray-100 text-gray-600"}`}
                        >
                          <span
                            class={`w-1.5 h-1.5 rounded-full inline-block
                                        ${c.status === "active" ? "bg-green-500" : c.status === "paused" ? "bg-amber-500" : "bg-gray-400"}`}
                          />
                          {c.status_label ?? c.status}
                        </span>
                      </td>
                      <td class="p-3 text-gray-500 dark:text-gray-400 whitespace-nowrap">
                        {formatDate(c.start_date)}
                      </td>
                      <td class="p-3 text-gray-500 dark:text-gray-400 whitespace-nowrap">
                        {formatDate(c.stop_date)}
                      </td>
                      <td class="p-3 text-right text-gray-700 dark:text-gray-300 font-medium whitespace-nowrap">
                        {fig((x) => formatCPL(x.cpl))}
                      </td>
                      <td class="p-3 text-right font-medium whitespace-nowrap">
                        <span class="text-purple-600 dark:text-purple-400">
                          {fig((x) => formatCPL(x.pm?.cpl))}
                        </span>
                      </td>
                      <td class="p-3 text-center whitespace-nowrap">
                        {fig((x) =>
                          x.pm?.markup_rule?.label ? (
                            <span
                              class="inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold
                                         bg-purple-100 text-purple-700 ring-1 ring-purple-300"
                            >
                              {x.pm.markup_rule.label}
                            </span>
                          ) : (
                            <span class="text-gray-400">—</span>
                          ),
                        )}
                      </td>
                      <td class="p-3 text-right text-gray-700 dark:text-gray-300 font-medium whitespace-nowrap">
                        {fig((x) => formatCPL(x.spend))}
                      </td>
                      <td class="p-3 text-right font-medium whitespace-nowrap">
                        <span class="text-purple-600 dark:text-purple-400">
                          {fig((x) => formatCPL(x.pm?.spend))}
                        </span>
                      </td>
                      <td class="p-3 text-right text-gray-700 dark:text-gray-300 whitespace-nowrap">
                        {fig((x) => x.leads ?? 0)}
                      </td>
                      <Show when={showActions()}>
                        <td
                          class={`p-3 text-center whitespace-nowrap sticky right-0 z-10
                                  shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.18)]
                                  ${i() % 2 === 0 ? "bg-white dark:bg-gray-900" : "bg-gray-50 dark:bg-gray-800"}`}
                        >
                          <div class="inline-flex items-center justify-center gap-2">
                            <CampaignStatusControl
                              campaignId={c.id}
                              campaignName={c.name}
                              status={c.status}
                              size="sm"
                              onChanged={(s) => applyStatusChange(c.id, s)}
                            />
                            {/* The client nomen id is carried on the row as
                                `client_nomen` (the NAME is client_nomen_name) —
                                hierarchy's client_nomen_id and admin's
                                client_nomen are the same id, and the reassign
                                endpoint keys on it. */}
                            <CampaignOwnershipControl
                              size="sm"
                              campaign={{
                                id: c.id,
                                name: c.name,
                                clientNomenId: c.client_nomen,
                                clientNomenName: c.client_nomen_name,
                              }}
                              onReassigned={(change) =>
                                applyReassign(c.id, change)
                              }
                            />
                          </div>
                        </td>
                      </Show>
                    </tr>
                  );
                }}
              </For>

              <Show when={campaigns().length === 0}>
                <tr>
                  <td
                    colspan={COL_COUNT()}
                    class="py-16 text-center text-gray-400 dark:text-gray-500"
                  >
                    <svg
                      class="w-10 h-10 mx-auto mb-3 opacity-30"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                    >
                      <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="1.5"
                        d="M11 3.055A9.001 9.001 0 1020.945 13H11V3.055z"
                      />
                      <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="1.5"
                        d="M20.488 9H15V3.512A9.025 9.025 0 0120.488 9z"
                      />
                    </svg>
                    No campaigns match your filters
                  </td>
                </tr>
              </Show>
            </tbody>
          </Show>

          {/* Totals over every matching campaign (all pages), pinned to the
              bottom of the scroll box like the header is to the top. */}
          <tfoot class="sticky bottom-0 z-30 bg-purple-50 dark:bg-gray-800">
            <tr class="bg-purple-50 dark:bg-gray-800 font-semibold shadow-[0_-1px_0_0_rgb(216,180,254)] dark:shadow-[0_-1px_0_0_rgb(75,85,99)]">
              <td
                colspan={LABEL_COLS}
                class="p-3 text-left whitespace-nowrap"
              >
                <span class="px-2.5 py-1 bg-purple-600 text-white rounded-md text-xs font-bold tracking-wide">
                  TOTAL
                </span>
                <span class="ml-2 text-xs font-medium text-gray-500 dark:text-gray-400">
                  {total()} campaign{total() !== 1 ? "s" : ""}
                  {totalPages() > 1 ? " · all pages" : ""}
                  {" · "}
                  {rangeOn() ? rangeLabel() : "lifetime"}
                </span>
              </td>
              <td class="p-3 text-right whitespace-nowrap text-gray-800 dark:text-gray-200">
                {totalCell((t) => formatCPL(t.cpl))}
              </td>
              <td
                class="p-3 text-right whitespace-nowrap text-purple-700 dark:text-purple-300"
                title={premiumTitle()}
              >
                {totalCell((t) => formatCPL(t.premiumCpl))}
              </td>
              <td class="p-3" />
              <td class="p-3 text-right whitespace-nowrap text-gray-800 dark:text-gray-200">
                {totalCell((t) => formatCPL(t.spend))}
              </td>
              <td
                class="p-3 text-right whitespace-nowrap text-purple-700 dark:text-purple-300"
                title={premiumTitle()}
              >
                {totalCell((t) => formatCPL(t.premiumSpend))}
              </td>
              <td class="p-3 text-right whitespace-nowrap text-gray-800 dark:text-gray-200">
                {totalCell((t) => t.leads.toLocaleString("en-IN"))}
              </td>
              <Show when={showActions()}>
                <td class="p-3 sticky right-0 z-10 bg-purple-50 dark:bg-gray-800 shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.18)]" />
              </Show>
            </tr>
          </tfoot>
        </table>
      </div>

      {/* Pagination */}
      <div class="flex items-center justify-between mt-5 flex-wrap gap-3">
        <div class="flex items-center gap-3">
          <span class="text-sm text-gray-500 dark:text-gray-400">
            {campaigns().length === 0
              ? "No results"
              : `Showing ${(page() - 1) * pageSize() + 1}–${Math.min(page() * pageSize(), total())} of ${total()} campaigns`}
          </span>

          <RowsPerPageSelect value={pageSize()} onChange={changePageSize} />
        </div>
        <div class="flex items-center gap-2">
          <button
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page() <= 1 || loading()}
            class="flex items-center gap-1.5 px-4 h-9 text-sm rounded-lg border
                   border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900
                   text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800
                   disabled:opacity-35 disabled:cursor-default transition-colors"
          >
            <svg
              class="w-3.5 h-3.5"
              fill="none"
              viewBox="0 0 16 16"
              stroke="currentColor"
              stroke-width="1.8"
            >
              <path d="M10 12L6 8l4-4" />
            </svg>
            Prev
          </button>
          <span class="text-sm text-gray-500 dark:text-gray-400 px-1">
            Page {page()} of {totalPages()}
          </span>
          <button
            onClick={() => setPage((p) => Math.min(totalPages(), p + 1))}
            disabled={page() >= totalPages() || loading()}
            class="flex items-center gap-1.5 px-4 h-9 text-sm rounded-lg
                   bg-red-800 border border-red-700 text-white
                   hover:bg-red-700 disabled:opacity-35 disabled:cursor-default transition-colors"
          >
            Next
            <svg
              class="w-3.5 h-3.5"
              fill="none"
              viewBox="0 0 16 16"
              stroke="currentColor"
              stroke-width="1.8"
            >
              <path d="M6 4l4 4-4 4" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
