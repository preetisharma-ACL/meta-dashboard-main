import { Show } from "solid-js";

// ─── Lead replacement breakdown ───────────────────────────────────────────────
// The one place the Generated → Replaced → Billable progression is drawn, so it
// reads identically on the dashboard, the billing overview and the daily report.
//
// It is a PROGRESSION, not three unrelated stats: what Meta delivered, what we
// credited back, and what the client actually pays for. The arrows between the
// columns carry that meaning, so every term that moves the number has to be on
// screen — an arrow between 86 and 0 with nothing between them reads as a bug.
//
// UNCOVERED is the fourth leg, and it is deliberately NOT crimson. Crimson means
// a credit: leads we agreed to replace and owe back. Uncovered leads were
// delivered on days no contracted rate covered them, so they are simply never
// billed — nothing was agreed and nothing is owed. Amber says "unbilled,
// someone should look at this", which is what it is.
//
// The leg only renders when there ARE uncovered leads. A client's generated
// count is already the covered one, so their progression closes at 0 → 0 → 0 on
// its own, and a fourth zero would introduce a concept they never encounter.
//
// AAJneeti brand: navy #14233A · crimson #AC2334 · line #E2E8F1 · muted #54657E
// · faint #8593A8 · green #15966A.

const n = (v) => (v == null ? "—" : Number(v).toLocaleString("en-IN"));

const Arrow = () => (
  <span
    aria-hidden="true"
    class="hidden sm:flex items-center justify-center text-[#C8D2E0] dark:text-gray-400 select-none px-1"
  >
    <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
      <path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5-5 5M6 7l5 5-5 5" />
    </svg>
  </span>
);

function Leg(props) {
  return (
    <div class="min-w-0 flex-1 py-1">
      <p
        class={`text-[11px] font-bold uppercase tracking-wider ${
          props.tone === "credit"
            ? "text-[#AC2334] dark:text-red-400"
            : "text-[#8593A8] dark:text-gray-400"
        }`}
      >
        {props.label}
      </p>
      <p
        class={`font-bold tabular-nums mt-1 ${props.size || "text-2xl"} ${
          props.tone === "credit"
            ? "text-[#AC2334] dark:text-red-400"
            : props.tone === "unbilled"
              ? "text-[#B0740F] dark:text-amber-400"
              : props.tone === "final"
                ? "text-[#14233A] dark:text-white"
                : "text-[#54657E] dark:text-gray-300"
        }`}
      >
        {/* Both deductions carry the minus — it is what makes the row read as
            arithmetic rather than as four separate counts. */}
        {(props.tone === "credit" || props.tone === "unbilled") && props.value > 0
          ? "−"
          : ""}
        {n(props.value)}
      </p>
      <Show when={props.sub}>
        <p class="text-xs text-[#8593A8] dark:text-gray-400 mt-0.5">{props.sub}</p>
      </Show>
    </div>
  );
}

// Props:
//   breakdown  { generated, replaced, uncovered, billable, billedAmount, adSpend } | null
//   title?     section heading (omit for a bare strip)
//   note?      trailing caption under the strip
//   compact?   smaller figures, for use inside an existing card
//   class?     extra classes on the wrapper
//   creditNotes? hybrid months on Credit Notes (from 2026-09): replaced leads
//              no longer reduce the bill, so Billable = Generated. Replaced is
//              shown as INFO — no minus, no arrows — because drawn as a
//              deduction the row reads 100 → −10 → 100, arithmetic that fails.
//   creditSub? caption under Replaced in that mode (e.g. the credit amount)
//   billableSub? caption under Billable, overriding the default. CPL from Oct
//              2026 bills qualified ÷ promise %, so Billable no longer closes
//              the arrows and must say what it is instead.
//   disqualified? CPL: the month's disqualified leads. When given, a
//              Disqualified leg takes Replaced's place, and Replaced stays only
//              if the month has replaced > 0 (older months). CPL bad leads are
//              recorded as Disqualified since backend b80ac53, so a Replaced leg
//              would otherwise read 0 every month. Drawn neutral, without the
//              minus: from Oct 2026 disqualified leads within the promised rate
//              are still billed, so it is not a straight deduction.
export default function LeadBreakdown(props) {
  const b = () => props.breakdown || {};
  const size = () => (props.compact ? "text-xl" : "text-2xl");
  const showDisqualified = () => props.disqualified != null;
  const showReplaced = () => !showDisqualified() || b().replaced > 0;

  return (
    <div
      class={`rounded-xl border border-[#E2E8F1] dark:border-gray-700 bg-white dark:bg-gray-800/70 ${
        props.compact ? "p-4" : "p-5"
      } ${props.class || ""}`}
    >
      <Show when={props.title}>
        <div class="flex flex-wrap items-baseline justify-between gap-2 mb-3">
          <p class="text-xs font-bold uppercase tracking-wider text-[#8593A8] dark:text-gray-400">
            {props.title}
          </p>
          <Show when={b().replaced > 0}>
            <span class="inline-flex items-center rounded-full bg-[#FBEEF0] dark:bg-red-900/30 px-2.5 py-0.5 text-[11px] font-bold text-[#AC2334] dark:text-red-300">
              {n(b().replaced)} replaced
            </span>
          </Show>
        </div>
      </Show>

      <div class="flex flex-col sm:flex-row sm:items-start divide-y sm:divide-y-0 sm:divide-x divide-[#E2E8F1] dark:divide-gray-700">
        <div class="sm:pr-4 flex-1 min-w-0">
          <Leg label="Leads Generated" value={b().generated} size={size()} />
        </div>
        <Show when={showReplaced()}>
          <Show when={!props.creditNotes}>
            <Arrow />
          </Show>
          <div class="sm:px-4 flex-1 min-w-0">
            <Show
              when={props.creditNotes}
              fallback={
                <Leg
                  label="Replaced"
                  value={b().replaced}
                  tone="credit"
                  size={size()}
                  sub={
                    b().billedAmount != null && b().adSpend != null
                      ? `₹${Math.round(Math.max(0, b().adSpend - b().billedAmount)).toLocaleString("en-IN")} credited`
                      : null
                  }
                />
              }
            >
              <Leg
                label="Replaced"
                value={b().replaced}
                size={size()}
                sub={props.creditSub ?? "added to Replaced Credit Notes"}
              />
            </Show>
          </div>
        </Show>
        <Show when={showDisqualified()}>
          <Arrow />
          <div class="sm:px-4 flex-1 min-w-0">
            <Leg
              label="Disqualified"
              value={props.disqualified}
              size={size()}
            />
          </div>
        </Show>
        <Show when={b().uncovered > 0}>
          <Arrow />
          <div class="sm:px-4 flex-1 min-w-0">
            <Leg
              label="Uncovered"
              value={b().uncovered}
              tone="unbilled"
              size={size()}
              sub="no rate in force that day"
            />
          </div>
        </Show>
        <Show when={!props.creditNotes}>
          <Arrow />
        </Show>
        <div class="sm:pl-4 flex-1 min-w-0">
          <Leg
            label="Billable"
            value={b().billable}
            tone="final"
            size={size()}
            sub={
              props.billableSub ??
              (props.creditNotes ? "= generated" : "charged to the client")
            }
          />
        </div>
      </div>

      <Show when={props.note}>
        <p class="mt-3 text-xs text-[#54657E] dark:text-gray-400">{props.note}</p>
      </Show>
    </div>
  );
}
