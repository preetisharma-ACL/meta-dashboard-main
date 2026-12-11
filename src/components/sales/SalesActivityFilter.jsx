import { createSignal, createMemo, For, Show } from "solid-js";
import {
  ACTIVITY_RUNNING,
  ACTIVITY_PAUSED,
  ACTIVITY_UNKNOWN,
  normaliseActivity,
} from "../../services/campaignActivity";
import { fmtNum } from "./salesFormat";

// Active / Inactive filter over the sales roster (/clients/sales/clients/),
// shared by the sales home and the sales Clients page. Default: Active.
//
// "Active" = campaign_activity "running" (at least one live campaign), the
// DERIVED fact, not the manual engagement_status label. A row without the field
// is UNKNOWN and is never counted as inactive (see services/campaignActivity).
// If no row carries the field at all, the roster predates it: `hasField()` is
// false, `matches()` passes every row, and the page shows a note instead of
// pills, rather than an empty "Active" list.
export const SALES_ACTIVITY_DEFAULT = ACTIVITY_RUNNING;

export function createSalesActivityFilter(clients) {
  const [filter, setFilter] = createSignal(SALES_ACTIVITY_DEFAULT);

  const hasField = createMemo(() =>
    clients().some((c) => c?.campaign_activity != null),
  );

  const pills = createMemo(() => {
    const n = { [ACTIVITY_RUNNING]: 0, [ACTIVITY_PAUSED]: 0, [ACTIVITY_UNKNOWN]: 0 };
    for (const c of clients()) n[normaliseActivity(c?.campaign_activity)] += 1;
    const out = [
      { key: ACTIVITY_RUNNING, label: "Active", count: n[ACTIVITY_RUNNING] },
      { key: ACTIVITY_PAUSED, label: "Inactive", count: n[ACTIVITY_PAUSED] },
    ];
    if (n[ACTIVITY_UNKNOWN] > 0)
      out.push({ key: ACTIVITY_UNKNOWN, label: "Unknown", count: n[ACTIVITY_UNKNOWN] });
    out.push({ key: "all", label: "All", count: clients().length });
    return out;
  });

  const matches = (c) =>
    !hasField() ||
    filter() === "all" ||
    normaliseActivity(c?.campaign_activity) === filter();

  // True when the user has moved off the default (for "Clear filters").
  const isChanged = () => hasField() && filter() !== SALES_ACTIVITY_DEFAULT;
  const reset = () => setFilter(SALES_ACTIVITY_DEFAULT);

  return { filter, setFilter, hasField, pills, matches, isChanged, reset };
}

// Dot + selected-count tone per bucket, for the segmented control.
const SEG_TONE = {
  [ACTIVITY_RUNNING]: { dot: "bg-[#15966A]", count: "bg-[#E9F7F1] text-[#15966A] dark:bg-green-900/40 dark:text-green-300" },
  [ACTIVITY_PAUSED]: { dot: "bg-[#8593A8]", count: "bg-[#F1F4F9] text-[#54657E] dark:bg-gray-700 dark:text-gray-300" },
  [ACTIVITY_UNKNOWN]: { dot: "bg-[#D9A23A]", count: "bg-[#FBF3E2] text-[#B07A14] dark:bg-yellow-900/30 dark:text-yellow-300" },
  all: { dot: null, count: "bg-[#14233A] text-white dark:bg-gray-200 dark:text-gray-900" },
};

// Segmented control: one track, the chosen bucket raised. Used where the
// filter sits in a toolbar (sales Clients page). Same `f` as the pills.
export function SalesActivitySegmented(props) {
  return (
    <Show
      when={props.f.hasField()}
      fallback={
        <p class="text-sm text-[#8593A8] dark:text-gray-400">
          Activity status isn't available yet. Showing all clients.
        </p>
      }
    >
      <div
        role="group"
        aria-label="Filter by activity"
        class="flex w-full sm:inline-flex sm:w-auto sm:self-start xl:self-auto p-1 rounded-xl bg-[#EEF2F7] dark:bg-gray-900 border border-[#E2E8F1] dark:border-gray-700"
      >
        <For each={props.f.pills()}>
          {(p) => {
            const on = () => props.f.filter() === p.key;
            const tone = SEG_TONE[p.key] ?? SEG_TONE.all;
            return (
              <button
                onClick={() => props.f.setFilter(p.key)}
                aria-pressed={on()}
                class={`flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 sm:gap-2 h-9 px-2 sm:px-3.5 rounded-lg text-sm font-semibold whitespace-nowrap transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#AC2334]/30 ${
                  on()
                    ? "bg-white dark:bg-gray-700 text-[#14233A] dark:text-white shadow-[0_1px_2px_rgba(16,29,49,.08),0_2px_6px_rgba(16,29,49,.06)]"
                    : "text-[#54657E] dark:text-gray-400 hover:text-[#14233A] dark:hover:text-white"
                }`}
              >
                <Show when={tone.dot}>
                  <span class={`w-2 h-2 rounded-full ${tone.dot}`} />
                </Show>
                {p.label}
                <span
                  class={`min-w-[1.75rem] px-1.5 py-0.5 rounded-md text-xs font-bold tabular-nums text-center ${
                    on() ? tone.count : "bg-[#E2E8F1] text-[#54657E] dark:bg-gray-800 dark:text-gray-400"
                  }`}
                >
                  {fmtNum(p.count)}
                </span>
              </button>
            );
          }}
        </For>
      </div>
    </Show>
  );
}

// The pills (or, when the roster has no activity field, the note).
// props: { f: createSalesActivityFilter(...), label?: string, class?: string }
export function SalesActivityPills(props) {
  return (
    <Show
      when={props.f.hasField()}
      fallback={
        <p class={`text-sm text-[#8593A8] dark:text-gray-400 ${props.class ?? ""}`}>
          Activity status isn't available for these clients yet. Showing all clients.
        </p>
      }
    >
      <div class={`flex flex-wrap items-center gap-2 ${props.class ?? ""}`}>
        <Show when={props.label}>
          <span class="text-[11px] font-bold uppercase tracking-wider text-[#8593A8] dark:text-gray-400 mr-1">
            {props.label}
          </span>
        </Show>
        <For each={props.f.pills()}>
          {(p) => (
            <button
              onClick={() => props.f.setFilter(p.key)}
              aria-pressed={props.f.filter() === p.key}
              class={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full text-sm font-medium transition-all duration-200 border ${
                props.f.filter() === p.key
                  ? "bg-[#AC2334] text-white border-[#AC2334] shadow-md"
                  : "bg-gray-50 text-[#54657E] border-[#E2E8F1] hover:border-[#AC2334]/40 hover:text-[#AC2334] dark:bg-gray-800 dark:text-gray-300 dark:border-gray-600 dark:hover:bg-gray-700 dark:hover:text-white"
              }`}
            >
              {p.label}
              <span class="font-bold">{fmtNum(p.count)}</span>
            </button>
          )}
        </For>
      </div>
    </Show>
  );
}
