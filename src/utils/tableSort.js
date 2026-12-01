// ─── Client-side table sort ───────────────────────────────────────────────────
// The FundRequests pattern, shared: a column map of { get, first }, where get(row)
// returns a number, a string, or null for "nothing recorded", and first is the
// direction of the first click ("asc" | "desc"). Clicks cycle first → other →
// off, and off hands back the server's own order. Empty values always sink to
// the bottom in either direction; ties keep the server's order (stable sort).

export const numOrNull = (v) =>
  v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v);

export const strOrNull = (v) => {
  const s = v == null ? "" : String(v).trim();
  return s ? s : null;
};

// ISO date / datetime → epoch ms, so sorting never depends on display format.
export const dateOrNull = (v) => {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};

export const sortRows = (list, sort, cols) => {
  if (!sort || !cols[sort.key]) return list;
  const get = cols[sort.key].get;
  const mul = sort.dir === "asc" ? 1 : -1;
  return list
    .map((r, i) => ({ r, i, v: get(r) }))
    .sort((a, b) => {
      if (a.v == null || b.v == null) {
        if (a.v == null && b.v == null) return a.i - b.i;
        return a.v == null ? 1 : -1;
      }
      const c =
        typeof a.v === "number" && typeof b.v === "number"
          ? a.v - b.v
          : String(a.v).localeCompare(String(b.v), undefined, {
              sensitivity: "base",
              numeric: true,
            });
      return c !== 0 ? c * mul : a.i - b.i;
    })
    .map((x) => x.r);
};

export const nextSort = (cur, key, cols) => {
  const first = cols[key]?.first ?? "asc";
  if (cur?.key !== key) return { key, dir: first };
  if (cur.dir === first) return { key, dir: first === "asc" ? "desc" : "asc" };
  return null;
};
