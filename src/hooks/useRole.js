import { createSignal } from "solid-js";

const authData = JSON.parse(localStorage.getItem("auth"));

const [userRole] = createSignal(authData?.role ?? "client");
const [clientType] = createSignal(authData?.client_type ?? "retainer");


  export default function useRole() {
    return {
      userRole,
      isAdmin: () => userRole() === "admin",
      isClient: () => userRole() === "client",

    };
  }
   export function clientRole() {
    return {
      clientType,
      isRetainer: () => clientType() === "retainer",
      ishybrid: () => clientType() === "hybrid",
      iscpl: () => clientType() === "cpl",
      isAdmin: () => userRole() === "admin",
    };
  }

// ─── The client a SALES login is looking at ──────────────────────────────────
// A sales login reading one of its own clients gets exactly that client's
// payload from the backend (premium / billed figures, no raw spend or cpl, no
// budget for a CPL client). So on the client dashboard, project page and
// campaign page a sales login takes the CLIENT code path: the client ledger
// reader, the client's campaign names and columns, and the layout of the
// VIEWED client's type. A sales login has no client_type of its own; the type
// comes from the sales roster (/clients/sales/clients/) when they open a client.
//
// Stored with the nomen it belongs to, and only answered while that nomen is
// still the selected client, so a type left over from another client (or an
// earlier login on this browser) never picks the layout for the wrong one.
const TYPE_KEY = "selectedClientType";

const readStoredType = () => {
  try {
    const v = JSON.parse(localStorage.getItem(TYPE_KEY) || "null");
    return v && v.nomen && v.type ? v : null;
  } catch {
    return null;
  }
};

const [viewedType, setViewedType] = createSignal(readStoredType());

// Call wherever a sales login opens a client. type: cpl | hybrid | retainer.
export const setViewedClientType = (nomen, type) => {
  const t = type ? String(type).trim().toLowerCase() : "";
  if (!nomen || !t) {
    clearViewedClientType();
    return;
  }
  const v = { nomen, type: t };
  localStorage.setItem(TYPE_KEY, JSON.stringify(v));
  setViewedType(v);
};

export const clearViewedClientType = () => {
  localStorage.removeItem(TYPE_KEY);
  setViewedType(null);
};

// Read fresh: the module-level userRole() is fixed at import, and a sales login
// can follow another login on the same tab.
const liveRole = () => {
  try {
    return JSON.parse(localStorage.getItem("auth") || "{}")?.role ?? null;
  } catch {
    return null;
  }
};

export const isSalesLogin = () => liveRole() === "sales";

// True when the pages must read the CLIENT-shaped payload and show the client's
// own view: a client's own login, or sales reading one of its clients.
export const seesClientView = () => {
  const r = liveRole();
  return r === "client" || r === "sales";
};

// The viewed client's type for a sales login, "" when not known for the client
// now selected. Matched against selectedClientNomen on every read.
export const salesViewedClientType = () => {
  const v = viewedType();
  if (!v) return "";
  return v.nomen === localStorage.getItem("selectedClientNomen") ? v.type : "";
};

// clientRole() for the client being SHOWN: a sales login gets the viewed
// client's type, everyone else their own, exactly as clientRole() gives it.
export function shownClientRole() {
  const type = () => (isSalesLogin() ? salesViewedClientType() : clientType());
  return {
    clientType: type,
    isRetainer: () => type() === "retainer",
    ishybrid: () => type() === "hybrid",
    iscpl: () => type() === "cpl",
    isAdmin: () => userRole() === "admin",
  };
}
