import {
    switchParams,
    asTeamMemberId,
    setTeamScope,
    SCOPE_REVOKED_EVENT,
} from "../stores/cmScope";

export const BASE_URL = "https://metadashboard.aajneeticonnectltd.com/api";

const DEPLOY_STAMP = "v1.0.1";

const getTokenExpiry = (token) => {
    try {
        const payload = JSON.parse(atob(token.split(".")[1]));
        return payload.exp * 1000;
    } catch {
        return null;
    }
};

const isTokenExpiredOrExpiringSoon = (auth) => {
    if (!auth?.tokenExpiresAt) return false;
    return Date.now() > auth.tokenExpiresAt - 30_000;
};

// ── Stale-token guard ──
(() => {
    const savedStamp = localStorage.getItem("deploy_stamp");
    if (savedStamp !== DEPLOY_STAMP) {
        localStorage.removeItem("auth");
        localStorage.setItem("deploy_stamp", DEPLOY_STAMP);
        console.info("[api] New deployment — cleared stale auth.");
    }
})();

// ── Soft logout ──────────────────────────────────────────────────────────────
// FIX: clearAllCache equivalent — wipe sessionStorage so stale API data
// doesn't survive into the next login session. Previously softLogout only
// removed the auth key from localStorage, leaving the cache intact. When the
// user logged back in, dashboard components saw the cached (now-stale) data
// and never fired new API calls.
const softLogout = (reason = "session_expired") => {
    console.warn("[api] Logging out:", reason);
    localStorage.removeItem("auth");

    // Clear all sessionStorage cache so the next login starts fresh.
    // This mirrors what handleLogout (hard logout) does via clearAllCache().
    try {
        sessionStorage.clear();
    } catch (e) {
        console.warn("[api] Could not clear sessionStorage:", e);
    }

    // Dispatch event — App.jsx catches this and calls navigate("/login")
    window.dispatchEvent(new CustomEvent("auth-logout", { detail: { reason } }));
};

let refreshPromise = null;

const doRefresh = () => {
    if (refreshPromise) return refreshPromise;

    refreshPromise = (async () => {
        try {
            const latestAuth = JSON.parse(localStorage.getItem("auth") || "null");

            if (!latestAuth?.refreshToken) {
                throw new Error("No refresh token available");
            }

            const refreshRes = await fetch(`${BASE_URL}/auth/refresh/`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ refresh: latestAuth.refreshToken }),
            });

            let refreshData = null;
            try { refreshData = await refreshRes.json(); } catch {}

            if (!refreshRes.ok) {
                const err = new Error(
                    refreshData?.detail || refreshData?.message || "Token refresh failed"
                );
                err.status = refreshRes.status;
                throw err;
            }

            // The reply is in the API's usual envelope:
            //   { success, message, data: { access, refresh } }
            // (checked against prod, 25 Dec 2026). This used to read `access`
            // off the TOP level, found nothing, and so treated every refresh
            // as failed: everyone was logged out the moment their first
            // access token (60 min) ran out. A bare { access } is still read.
            const body = refreshData?.data ?? refreshData;
            const newToken = body?.access ?? body?.access_token;
            if (!newToken) throw new Error("No access token in refresh response");
            // Refresh tokens rotate: each refresh hands back a new one, whose
            // 7-day clock starts now. Keeping the login's one would end every
            // session 7 days after login however active it was.
            const newRefresh = body?.refresh ?? body?.refresh_token;

            const updatedAuth = {
                ...latestAuth,
                token: newToken,
                refreshToken: newRefresh || latestAuth.refreshToken,
                tokenExpiresAt: getTokenExpiry(newToken),
            };
            localStorage.setItem("auth", JSON.stringify(updatedAuth));

            try {
                const ch = new BroadcastChannel("token_refresh");
                // tokenExpiresAt too: the listener writes it back, and an
                // absent one switched off the early refresh in that tab.
                ch.postMessage({
                    type: "TOKEN_REFRESHED",
                    token: newToken,
                    tokenExpiresAt: updatedAuth.tokenExpiresAt,
                });
                ch.close();
            } catch {}

        } catch (err) {
            console.error("[api] Refresh failed:", err.message);
            // Only the server REFUSING the refresh token ends the session. A
            // network blip (fetch throws TypeError) or a 5xx says nothing
            // about the token: keep the session, and the next request tries
            // the refresh again.
            const transient = err instanceof TypeError || err.status >= 500;
            if (!transient) softLogout("refresh_failed");
            throw err;
        } finally {
            refreshPromise = null;
        }
    })();

    return refreshPromise;
};

const buildHeaders = (token, options) => {
    const headers = {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...options.headers,
    };
    if (!(options.body instanceof FormData)) {
        headers["Content-Type"] = "application/json";
    }
    return headers;
};

// ── CM switcher ("Viewing: Just me / My team / a member") ──
// Appended here, once, to every GET a campaign manager makes, so no page can
// forget it. Never on writes. Endpoints that define the switcher itself (who
// am I, who is on my team) are left alone. A param the caller already set wins.
const SWITCH_EXEMPT = ["/auth/", "/cm/team-members/"];

const isGet = (options) => !options.method || options.method.toUpperCase() === "GET";

const withSwitch = (endpoint, auth, options) => {
    if (auth?.role !== "campaign_manager" || !isGet(options)) return endpoint;
    if (SWITCH_EXEMPT.some((p) => endpoint.startsWith(p))) return endpoint;
    const add = Object.entries(switchParams()).filter(
        ([k]) => !new RegExp(`[?&]${k}=`).test(endpoint),
    );
    if (!add.length) return endpoint;
    const qs = add.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
    return `${endpoint}${endpoint.includes("?") ? "&" : "?"}${qs}`;
};

// The same URL with the switcher stripped — used to tell "this member is no
// longer viewable" apart from an ordinary 403.
const withoutSwitch = (endpoint) => {
    const u = new URL(endpoint, "http://x");
    u.searchParams.delete("as_team_member_id");
    if (u.searchParams.get("scope") === "own") u.searchParams.delete("scope");
    return `${u.pathname}${u.search}`;
};

export async function api(rawEndpoint, options = {}) {
    let auth = JSON.parse(localStorage.getItem("auth") || "null");
    let endpoint = withSwitch(rawEndpoint, auth, options);

    if (isTokenExpiredOrExpiringSoon(auth) && auth?.refreshToken) {
        try {
            await doRefresh();
        } catch {
            // Refused → doRefresh has logged out; stop. A transient failure
            // leaves the session: go on with the current token, which is
            // refreshed up to 30 s early and so may well still be good.
            if (!localStorage.getItem("auth")) return;
        }
        auth = JSON.parse(localStorage.getItem("auth") || "null");
    }

    const makeRequest = (token, ep = endpoint) =>
        fetch(`${BASE_URL}${ep}`, {
            ...options,
            headers: buildHeaders(token, options),
        });

    try {
        let res = await makeRequest(auth?.token);

        if (res.status === 401 && auth?.refreshToken) {
            try {
                await doRefresh();
            } catch {
                return;
            }

            auth = JSON.parse(localStorage.getItem("auth") || "null");
            res = await makeRequest(auth?.token);

            if (res.status === 401) {
                console.error("[api] Still 401 after refresh — logging out");
                softLogout("401_after_refresh");
                return;
            }
        }

        // A stale / out-of-team member id now 403s. Retry once without the
        // switch: if THAT succeeds the member was the problem, so drop back
        // to "My team" and say so. If it 403s too, it's an ordinary 403.
        if (
            res.status === 403 &&
            isGet(options) &&
            auth?.role === "campaign_manager" &&
            asTeamMemberId() != null &&
            /[?&]as_team_member_id=/.test(endpoint)
        ) {
            const retry = await makeRequest(auth?.token, withoutSwitch(endpoint));
            if (retry.ok) {
                setTeamScope();
                window.dispatchEvent(new CustomEvent(SCOPE_REVOKED_EVENT));
                res = retry;
            }
        }

        let data = null;
        try { data = await res.json(); } catch {}

        if (!res.ok) {
            // The human sentence can sit at error.message (coded errors, e.g.
            // config_overlap), at the top level, or at detail.
            const err = new Error(
                data?.error?.message || data?.message || data?.detail || "API Error",
            );
            err.status = res.status;
            // Code can live at error.code (envelope) or top-level code (e.g. the
            // write endpoints return { code: "write_failed" }). Prefer the
            // nested one, fall back to the flat one.
            err.code = data?.error?.code ?? data?.code;
            // Structured detail that rides along with a coded error, e.g. the
            // 422 { code:"config_overlap", fields:{ existing_config:{…} } } the
            // display-config create returns. Previously only the 200-envelope
            // path set this, so an HTTP-error body's fields were unreachable
            // except by digging into err.data.
            err.fields = data?.error?.fields ?? data?.fields;
            // Attach the full parsed body so callers can read structured detail
            // (e.g. { detail: { error: "<meta error message>" } } on a failed
            // campaign write). Existing callers only read message/status/code,
            // so this is purely additive.
            err.data = data;
            throw err;
        }

        // Envelope discipline: some endpoints return HTTP 200 with
        // { success:false, message, error:{ detail } }. Surface that as an
        // error so callers don't silently treat a failure as data. Bodies
        // without a `success` field are unaffected. (/auth/refresh/ IS
        // enveloped, but doRefresh reads it itself, not through here.)
        if (data && data.success === false) {
            const err = new Error(
                data.error?.detail || data.message || "Request failed",
            );
            err.code = data.error?.code;
            err.fields = data.error?.fields;
            throw err;
        }

        return data;

    } catch (error) {
        if (error.message === "Failed to fetch") {
            console.warn("[api] Network error");
            throw error;
        }
        console.error("[api] Error:", error.message);
        throw error;
    }
}