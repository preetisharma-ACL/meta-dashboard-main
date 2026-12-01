// Header button for a client-side sortable column (see utils/tableSort.js).
// Sits inside the page's own <th>, so it inherits that header's type styles.
export default function SortBtn(props) {
  const active = () => props.sort?.key === props.col;
  return (
    <button
      type="button"
      onClick={() => props.onSort(props.col)}
      title={props.title}
      class={`inline-flex items-center gap-1 uppercase tracking-wider transition-colors hover:text-[#AC2334] dark:hover:text-[#E4566A] ${
        active() ? "text-[#AC2334] dark:text-[#E4566A]" : ""
      }`}
    >
      {props.label}
      <span class={active() ? "" : "text-gray-300 dark:text-gray-500"}>
        {active() ? (props.sort.dir === "asc" ? "↑" : "↓") : "⇅"}
      </span>
    </button>
  );
}
