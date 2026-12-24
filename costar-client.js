/* Phone-to-receiver API client. The receiver/RDP worker is connected in the next stage. */
(function (root) {
    "use strict";
    const KEY = "tempe:costar-pairing:v1";
    function pairing(value) {
        if (!value || typeof value !== "object") return null;
        const url = new URL(String(value.baseUrl));
        const host = url.hostname;
        const octets = host.split(".");
        const ipv4 = octets.length === 4 && octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
        const privateIpv4 = ipv4 && (Number(octets[0]) === 10 || (Number(octets[0]) === 192 && Number(octets[1]) === 168) ||
            (Number(octets[0]) === 172 && Number(octets[1]) >= 16 && Number(octets[1]) <= 31));
        const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".local") ||
            privateIpv4;
        if (url.protocol !== "https:" || !local || url.username || url.password || url.search || url.hash || !/^[A-Za-z0-9_-]{32,160}$/.test(String(value.token)))
            throw new Error("Use the local HTTPS pairing address supplied by your PC helper.");
        return { baseUrl: url.origin, token: value.token };
    }
    function createClient(env = root) {
        let config = null;
        try { config = pairing(JSON.parse(env.localStorage.getItem(KEY) || "null")); } catch (_) { /* No usable saved pairing. */ }
        const params = new URLSearchParams(env.location.hash.slice(1));
        if (params.has("pc") || params.has("key")) {
            try {
                config = pairing({ baseUrl: params.get("pc"), token: params.get("key") });
                try { env.localStorage.setItem(KEY, JSON.stringify(config)); }
                catch (_) {
                    // Storage on this website is shared by all its pages; F Alt Tab's saved results give way to a pairing.
                    try { env.localStorage.removeItem("tempe:falt-cache:v1"); env.localStorage.setItem(KEY, JSON.stringify(config)); }
                    catch (error) { throw new Error("This website's storage on the phone is full, so the pairing could not be saved. Clear this site's data in Safari settings, then scan the QR again."); }
                }
            } finally {
                // A pairing key is never sent as a URL query or retained in history.
                env.history.replaceState(null, "", env.location.pathname + env.location.search);
            }
        }
        async function request(path, method = "GET", body) {
            if (!config) throw new Error("PC helper not connected. Open the link from its QR code when the helper is available.");
            const controller = new AbortController();
            const timer = env.setTimeout(() => controller.abort(), 8000);
            try {
                let response;
                try {
                    response = await env.fetch(config.baseUrl + "/api/mobile/v1" + path, {
                        method, signal: controller.signal, mode: "cors", credentials: "omit", cache: "no-store", redirect: "error",
                        headers: { Authorization: "Bearer " + config.token, ...(body ? { "Content-Type": "application/json" } : {}) },
                        ...(body ? { body: JSON.stringify(body) } : {})
                    });
                } catch (error) {
                    // Browsers only say "Load failed"; name the PC. Still a TypeError, so callers can tell it was the connection.
                    if (error && error.name === "AbortError") throw new Error("The PC helper did not answer within 8 seconds.");
                    if (error instanceof TypeError) throw new TypeError("Could not reach the PC helper at " + new URL(config.baseUrl).host + ". If its own page shows a certificate warning, reinstall the PC's certificate on this phone.");
                    throw error;
                }
                // A job or Repair Order request this PC doesn't know (any more): null, not an error.
                if (response.status === 404 && (path.startsWith("/jobs/") || path.startsWith("/ro/requests/") || path === "/ro/wait")) return null;
                if (response.status === 401) { const unpaired = new Error("Pair this phone with the PC helper again."); unpaired.status = 401; throw unpaired; }
                if (!response.ok) {
                    // The helper says why it refused (e.g. a website it is not paired with, or Tempe failing).
                    // 2.6.0: with its HTTP status, so a caller can tell a refusal from a lost connection.
                    const detail = await response.json().then(body => typeof body?.error === "string" ? " " + body.error : "", () => "");
                    const refused = new Error(`PC helper returned HTTP ${response.status}.${detail}`);
                    refused.status = response.status;
                    throw refused;
                }
                const value = await response.json();
                if (!value || typeof value !== "object") throw new Error("The PC returned an invalid response.");
                return value;
            } finally { env.clearTimeout(timer); }
        }
        return {
            isPaired: () => !!config,
            async health() {
                const value = await request("/health");
                if (value.service !== "tempe-mobile-jobcard" || value.apiVersion !== 1) throw new Error("This address is not the matching Job Card receiver.");
                return value;
            },
            getJob: id => request("/jobs/" + encodeURIComponent(id)),
            submit: payload => request("/jobs", "POST", payload),
            retry: id => request("/jobs/" + encodeURIComponent(id) + "/retry", "POST", { submissionId: id }),
            // 2.6.0: Repair Orders in COSTAR Tempe. roList: the last Work-in-Progress list the PC read;
            // roAsk: a WIP read, an open, a change or a close ({ id, kind, doc, edit }); roStatus: how
            // a request is going (null when the PC doesn't know it, e.g. after it restarted).
            roList: () => request("/ro/list"),
            roAsk: ask => request("/ro/requests", "POST", ask),
            roStatus: id => request("/ro/requests/" + encodeURIComponent(id)),
            // 2.9.31: the same, answered by the PC when it changes (or after 5 s) instead of asked over and over.
            // status: what the phone knows. Only a desk that says it can wait (helper.waits, roWaits) knows this route.
            roWait: status => request("/ro/wait", "POST", { id: status.id, version: status.version, waiting: status.waiting || "", waitMs: 5000 }),
            async fetchTyres(target) {
                const url = new URL(target);
                if (url.protocol !== "https:" || !["tempetyres.com.au", "www.tempetyres.com.au"].includes(url.hostname) ||
                    !["/tyres", "/tyreproducts", "/search"].includes(url.pathname) || url.username || url.password || (url.port && url.port !== "443"))
                    throw new Error("The tyre receiver accepts Tempe product searches only.");
                const result = await request("/tyres?url=" + encodeURIComponent(url.href));
                if (result.ok !== true || typeof result.text !== "string" || result.status < 200 || result.status >= 400) throw new Error("The PC could not retrieve this Tempe product page.");
                return result;
            }
        };
    }
    root.TempeCostarConnection = { createClient, pairing };
    if (typeof module !== "undefined" && module.exports) module.exports = root.TempeCostarConnection;
    if (root.document) {
        try { root.TempeCostarClient = createClient(); }
        catch (error) { root.TempeCostarPairingError = error.message; }
    }
})(typeof window !== "undefined" ? window : globalThis);
