console.log("F_alt_tab.js loaded successfully");

/* =========================
   Shared helpers
   ========================= */

const EXTENSION_BRIDGE_TIMEOUT_MS = 20000;
const TEMPE_CAPTCHA = "captcha-or-blocked-response";
const PHONE_NOT_CONNECTED = "This phone isn't connected to the desk PC. On the desk PC click Show phone QR and scan the code with this phone, then search again.";
let extensionFetchRequestCounter = 0;

function fetchViaExtension(targetUrl, options = {}) {
    return new Promise((resolve, reject) => {
        const requestId =
            `general-fetch-${Date.now()}-${++extensionFetchRequestCounter}`;

        let settled = false;

        const cleanup = () => {
            window.removeEventListener("message", handleBridgeResponse);
            window.clearTimeout(timeoutId);
        };

        const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            callback(value);
        };

        const handleBridgeResponse = (event) => {
            if (event.source !== window) return;

            const data = event.data;
            if (
                !data ||
                data.source !== "GENERAL_FETCH_BRIDGE" ||
                data.type !== "GENERAL_FETCH_RESPONSE" ||
                data.id !== requestId
            ) {
                return;
            }

            const result = data.result;

            if (!result?.ok) {
                finish(
                    reject,
                    new Error(result?.error || "Chrome Fetch Bridge request failed")
                );
                return;
            }

            if (
                typeof result.status === "number" &&
                (result.status < 200 || result.status >= 400)
            ) {
                finish(
                    reject,
                    new Error(
                        `${result.status} ${result.statusText || "HTTP error"}`
                    )
                );
                return;
            }

            finish(resolve, result);
        };

        const timeoutId = window.setTimeout(() => {
            finish(
                reject,
                new Error(
                    "Chrome Fetch Bridge did not respond. Check that the extension is enabled and 'Allow access to file URLs' is turned on."
                )
            );
        }, EXTENSION_BRIDGE_TIMEOUT_MS);

        window.addEventListener("message", handleBridgeResponse);

        window.postMessage({
            source: "LOCAL_HELPER_PAGE",
            type: "GENERAL_FETCH_REQUEST",
            id: requestId,
            url: targetUrl,
            options,
        }, "*");
    });
}

function decodeHtmlEntities(text) {
    const textarea = document.createElement("textarea");
    textarea.innerHTML = String(text || "");
    return textarea.value;
}

function unwrapPreResponse(text) {
    const raw = String(text || "");
    const doc = new DOMParser().parseFromString(raw, "text/html");
    const preText = doc.querySelector("pre")?.textContent;
    return preText ? preText : raw;
}

function looksLikeCaptchaPage(html) {
    const text = String(html || "").toLowerCase();
    return (
        text.includes("verify you are human") ||
        text.includes("verification required") ||
        text.includes("g-recaptcha") ||
        text.includes("/captcha-verify") ||
        text.includes("captcha") && text.includes("recaptcha")
    );
}

function looksLikeBlockedPage(html) {
    const text = String(html || "").toLowerCase();
    return (
        looksLikeCaptchaPage(text) ||
        text.includes("access denied") ||
        text.includes("you have been blocked") ||
        text.includes("temporarily blocked") ||
        text.includes("blocked by")
    );
}

// Tempe's own pages carry a captcha for their enquiry form, so the word alone
// proves nothing. Their titles end in "| Tempe Tyres"; the human check's does not.
function looksLikeTempePage(html) {
    return /<title>[^<]*\|\s*Tempe Tyres\s*<\/title>/i.test(String(html || ""));
}

function looksLikeJinaResponse(text) {
    const raw = unwrapPreResponse(text);
    return (
        raw.includes("Markdown Content:") ||
        raw.includes("URL Source:") ||
        raw.includes("Title: Buy New") ||
        raw.includes("[**")
    );
}

function usesPcReceiver() {
    return !!window.TempeCostarClient?.isPaired();
}

// The paired PC helper's address, e.g. "https://10.145.20.103:8790".
function pcReceiverBaseUrl() {
    try {
        const pairing = JSON.parse(window.localStorage.getItem("tempe:costar-pairing:v1") || "null");
        return pairing?.baseUrl ? new URL(pairing.baseUrl).origin : "";
    } catch {
        return "";
    }
}

// The desk PC helper serves 12 connections at a time and closes any more
// straight away, which the browser reports as a failed connection. Such a
// request is tried once more before giving up.
async function fetchViaPcReceiver(targetUrl) {
    try {
        return await window.TempeCostarClient.fetchTyres(targetUrl);
    } catch (error) {
        if (!(error instanceof TypeError)) throw await describePcError(error);
    }

    await new Promise((resolve) => window.setTimeout(resolve, 600));

    try {
        return await window.TempeCostarClient.fetchTyres(targetUrl);
    } catch (error) {
        throw await describePcError(error);
    }
}

let fAltPcDiagnosis = null;

// Why this page could not reach the PC helper. Two requests that need no
// pairing key tell the cases apart:
// - a plain request, which the helper answers with 401 (pairing key
//   missing); this page can read that answer only if the helper accepts
//   this website;
// - the same request in "no-cors" mode, which completes whenever the
//   browser reaches the PC at all, whatever the helper answers.
// Remembered for 15 seconds, so a failed search checks once.
function diagnosePcConnection(baseUrl) {
    if (fAltPcDiagnosis && Date.now() - fAltPcDiagnosis.at < 15000) return fAltPcDiagnosis.result;

    const reaches = async (mode) => {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 5000);
        try {
            await fetch(`${baseUrl}/api/mobile/v1/health`, {
                mode, cache: "no-store", credentials: "omit", signal: controller.signal,
            });
            return true;
        } catch {
            return false;
        } finally {
            window.clearTimeout(timer);
        }
    };

    const result = (async () => {
        if (await reaches("cors")) return "key-check";
        if (await reaches("no-cors")) return "website-refused";
        return "unreachable";
    })();

    fAltPcDiagnosis = { at: Date.now(), result };
    return result;
}

// Says why the PC helper could not be used, in words staff can act on. When
// this page is not the PC's own copy, the error also carries a link to that
// copy (error.pcCopyUrl), which talks to the helper from its own address.
async function describePcError(error) {
    const baseUrl = pcReceiverBaseUrl();
    const host = baseUrl ? new URL(baseUrl).host : "";
    const pc = host ? `the PC helper at ${host}` : "the PC helper";

    if (!(error instanceof TypeError)) {
        const message = error?.message || "request failed";
        return new Error(/PC helper/.test(message) ? message : `PC helper: ${message}`);
    }

    if (!baseUrl || window.location.origin === baseUrl) {
        return new Error(`Could not connect to ${pc}. Check it is open and receiving, and that this phone is on the shop Wi-Fi.`);
    }

    const site = `${window.location.origin}${window.location.pathname.replace(/[^/]*$/, "")}`;
    const reasons = {
        "unreachable": `This website cannot reach ${pc}. Most often the PC's certificate is no longer trusted on this phone: if the PC's own copy (link below) shows a certificate warning, reinstall the certificate from the PC's QR page and turn on full trust.`,
        "website-refused": `${pc[0].toUpperCase()}${pc.slice(1)} does not accept ${window.location.host}. On the PC, enter ${site} under "GitHub Pages website" and press Save website.`,
        "key-check": `${pc[0].toUpperCase()}${pc.slice(1)} answers this website but refused its paired request. Scan the GitHub Job Card QR on the PC again, or use the PC's own copy (link below).`,
    };

    const described = new Error(reasons[await diagnosePcConnection(baseUrl)]);
    described.pcCopyUrl = `${baseUrl}/index.html`;
    return described;
}

async function fetchTextWithFallback(targetUrl) {
    const viaPc = usesPcReceiver();
    // A phone has no Chrome extension: say so now, not after a 20 second wait.
    if (!viaPc && isFAltTouchOnly()) throw new Error(PHONE_NOT_CONNECTED);
    console.log(viaPc ? "Fetching through paired PC receiver:" : "Fetching through Chrome extension:", targetUrl);

    const result = viaPc
        ? await fetchViaPcReceiver(targetUrl)
        : await fetchViaExtension(targetUrl, { method: "GET", cache: "no-store" });

    const text = String(result.text || "");

    if (!text.trim()) {
        throw new Error("empty-response");
    }

    const hasProducts = text.includes("product-container");

    if (!hasProducts && !looksLikeTempePage(text) && looksLikeBlockedPage(text)) {
        throw new Error(TEMPE_CAPTCHA);
    }

    return {
        text,
        proxyBase: viaPc ? "pc-receiver" : "chrome-extension",
        isJina: false,
        status: result.status,
        finalUrl: result.finalUrl || targetUrl,
    };
}

async function fetchHtmlWithFallback(targetUrl) {
    const result = await fetchTextWithFallback(targetUrl);
    return result.text;
}

function normalizeAbsoluteUrl(url) {
    if (!url || url === "#") return "#";
    if (/^https?:\/\//i.test(url)) return url.replace(/^http:\/\//i, "https://");
    return new URL(url, "https://tempetyres.com.au").href;
}

function escapeHtml(text) {
    return String(text ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

function escapeJsSingle(text) {
    return String(text ?? "")
        .replace(/\\/g, "\\\\")
        .replace(/'/g, "\\'")
        .replace(/\n/g, " ")
        .replace(/\r/g, " ");
}

function extractSkuFromProductUrl(url) {
    if (!url || url === "#") return "";

    try {
        const clean = decodeURIComponent(url.split("?")[1] || url);
        const last = clean
            .split("-")
            .pop()
            ?.replace(/[^a-z0-9]/gi, "")
            .trim();

        // Tempe commonly leaves the SKU at the end of the product URL even
        // when the hidden tyresku input disappears for On Order / OOS items.
        // Requiring at least one digit avoids treating words such as
        // "runflat" as an SKU.
        if (
            last &&
            last.length >= 4 &&
            last.length <= 20 &&
            /\d/.test(last)
        ) {
            return last.toUpperCase();
        }
    } catch {}

    return "";
}

// Some links end in the pattern ("…-95w-r330") because the tyre has no SKU in
// its link. R330 is then the pattern, not something COSTAR knows.
function isPatternNotSku(sku, item) {
    const squash = (text) => String(text || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const wanted = squash(sku);
    return !!wanted && [item.pattern, item.model].some((text) => squash(text).includes(wanted));
}

function skuFromProductLink(link, item) {
    const sku = extractSkuFromProductUrl(link);
    return sku && !isPatternNotSku(sku, item) ? sku : "";
}

// Short confirmation for SKU and link copies. Styled by .falt-toast in
// allaround.css: centred above the home indicator on phones, and it lets
// taps through to the row underneath.
function showFAltToast(message) {
    const toast = document.createElement("div");
    toast.className = "falt-toast";
    toast.setAttribute("role", "status");
    toast.textContent = message;
    document.body.appendChild(toast);

    requestAnimationFrame(() => {
        toast.classList.add("is-visible");
    });

    setTimeout(() => {
        toast.classList.remove("is-visible");
        setTimeout(() => toast.remove(), 300);
    }, 800);
}

// SKU placeholders shown when Tempe gives none: nothing to copy or tap.
const NO_COPY_SKUS = ["No SKU", "No SKU available", "SKU unavailable", "JINA-N/A"];

function copySKU(sku) {
    if (!sku || NO_COPY_SKUS.includes(sku)) return;

    navigator.clipboard.writeText(sku)
        .then(() => showFAltToast(`Copied: ${sku}`))
        .catch((err) => console.error("Copy failed", err));
}

// The Job Card button on phones (index.html, 26 Oct) shows how many products the card holds,
// kept up to date with every change to the card (this page, or the Job Card in another tab).
let jobCardSwitchWatched = false;
async function refreshJobCardSwitch() {
    const count = document.getElementById("jobcardSwitchCount");
    if (!count || !window.TempeJobCard) return;
    try {
        const store = window.TempeJobCard.getStore();
        if (!jobCardSwitchWatched) {
            jobCardSwitchWatched = true;
            store.subscribe(() => { refreshJobCardSwitch(); });
        }
        const state = await store.read();
        const n = state && Array.isArray(state.products) ? state.products.length : 0;
        count.textContent = n ? String(n) : "";
        count.hidden = !n;
        document.getElementById("jobcardSwitch")?.setAttribute("aria-label", n ? `Job Card, ${n} product${n === 1 ? "" : "s"}` : "Job Card");
    } catch (error) {
        count.hidden = true;
    }
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", refreshJobCardSwitch);
} else {
    refreshJobCardSwitch();
}
// Back from the Job Card page (or another tab): the count may have changed.
window.addEventListener("pageshow", (event) => { if (event.persisted) refreshJobCardSwitch(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshJobCardSwitch(); });

async function selectTyreForFitment(tyre) {
    try {
        // Other existing pages may also load F_alt_tab.js without the new script tag.
        if (!window.TempeJobCard) {
            window.tempeJobCardLoad ||= new Promise((resolve, reject) => {
                const script = document.createElement("script");
                script.src = "./jobcard-shared.js";
                script.onload = resolve;
                script.onerror = () => reject(new Error("Upload jobcard-shared.js beside this page."));
                document.head.appendChild(script);
            });
            await window.tempeJobCardLoad;
        }
        const added = await window.TempeJobCard.addProduct({
            type: "tyre", sku: tyre.sku,
            description: [tyre.make, tyre.model].filter(Boolean).join(" "),
        });
        refreshJobCardSwitch();
        return added;
    } catch (error) {
        if (window.TempeJobCard) window.TempeJobCard.toast(error.message);
        else alert(error.message);
        return null;
    }
}

function handleSkuInputEnter(e) {
    if (e.key === "Enter") {
        e.preventDefault();

        // Clipboard copy is triggered directly from the physical Enter keypress.
        copyCurrentTempeSearchLinksImmediate();

        checkPrices({ copyLink: false });

        // Keep keyboard focus on the tyre-size box after Enter.
        // Tab then follows the browser's normal/native tab order.
        // On a phone checkPrices() has closed the keyboard instead, so the
        // results are not hidden behind it.
        const tyreInput = e.currentTarget;
        if (closesFAltKeyboard()) return;

        if (tyreInput && typeof tyreInput.focus === "function") {
            try {
                tyreInput.focus({ preventScroll: true });
            } catch {
                tyreInput.focus();
            }
        }
    }
}

function handleSkuInputDone(e) {
    if (e.target.value.trim()) {
        checkPrices();
    }
}

function getStockColor(stockStatus) {
    if (!stockStatus) return "transparent";
    const lower = stockStatus.toLowerCase();

    if (lower.includes("out of stock")) return "#4b1113";
    if (lower.includes("on order")) return "#1a1a1d";
    if (lower.match(/\b[1-4]\s*in stock\b/)) return "#4b2a12";
    if (lower.match(/\b[5-8]\s*in stock\b/)) return "#3b3a16";
    if (lower.includes("8+ in stock") || lower.includes("in stock")) return "#123524";

    return "transparent";
}

function isAvailableStock(stockText) {
    if (!stockText) return false;
    const lower = stockText.toLowerCase();

    if (lower.includes("out of stock")) return false;
    if (lower.includes("on order")) return false;
    if (lower.includes("no status")) return false;
    if (lower.includes("no stock")) return false;

    if (lower.includes("in stock")) return true;
    if (/\d+/.test(lower)) return true;

    return false;
}

/* =========================
   Product parsers
   ========================= */

function parseTempetyresHtmlProducts(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const items = doc.querySelectorAll(".product-container");

    return Array.from(items).map((item) => {
        const make = item.querySelector(".brand-name b")?.textContent.trim() || "No make";
        const size = item.querySelector(".sub-heading-ty-2")?.textContent.trim() || "";
        const pattern = item.querySelector(".sub-heading-ty-3")?.textContent.trim() || "";
        const model = `${size} ${pattern}`.trim() || "No model";
        const rawPrice = item.querySelector(".sale-price span")?.textContent.trim() || "0";
        const price = parseFloat(rawPrice.replace(/[^\d.]/g, "")) || 0;
        // "$TBC", "Call" or "SOLDOUT" where the price goes.
        const priceNote = price ? "" : /sold\s*out/i.test(item.querySelector(".sale-price")?.textContent || "") ? "Sold out" : "No price";
        const stock = item.querySelector(".stocklevel-small .stock-label")?.textContent.trim() || "On Order";
        const linkEl = item.querySelector(".image-container a");
        const link = linkEl ? normalizeAbsoluteUrl(linkEl.getAttribute("href")) : "#";

        const hiddenSku = item.querySelector("input[name='tyresku']")?.value?.trim() || "";
        const urlSku = skuFromProductLink(link, { pattern, model });
        const sku = hiddenSku || urlSku || "No SKU";

        return {
            make,
            brand: make,
            model,
            pattern,
            price,
            priceNote,
            stock,
            sku,
            link,
            source: "html",
        };
    });
}

function getNearestProductLinkFromJina(lines, brandIndex) {
    for (let i = brandIndex; i >= Math.max(0, brandIndex - 5); i--) {
        const line = lines[i] || "";
        const match = line.match(/\]\((https?:\/\/[^)\s"]*tyreproducts\?[^)\s"]*)/i);
        if (match) return normalizeAbsoluteUrl(match[1]);
    }
    return "#";
}

function parseJinaMarkdownProducts(text) {
    let raw = unwrapPreResponse(text);
    raw = decodeHtmlEntities(raw);

    const content = raw.includes("Markdown Content:")
        ? raw.split("Markdown Content:").slice(1).join("Markdown Content:")
        : raw;

    const lines = content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    const products = [];

    for (let i = 0; i < lines.length; i++) {
        const brandMatch = lines[i].match(/^\[\*\*(.+?)\*\*\]\(/);
        if (!brandMatch) continue;

        const make = brandMatch[1].trim();
        if (!make || make.length > 40) continue;

        let j = i + 1;
        while (j < lines.length && /^(SALE|\$\d+\s*EA|SOLD|OUT)$/i.test(lines[j])) j++;

        const sizeLine = lines[j] || "";
        if (!/(LT)?\d{3}\/?\d{2}R\d{2}/i.test(sizeLine)) continue;

        const pattern = lines[j + 1] || "No pattern";

        let stock = "No stock";
        let priceText = "";

        for (let k = j + 2; k < Math.min(lines.length, j + 12); k++) {
            const line = lines[k];

            if (/^(\d+\+?\s+IN STOCK(?:\s+NOW)?|ON ORDER|OUT OF STOCK|\d+\s+IN STOCK)$/i.test(line)) {
                stock = line.replace(/\s+NOW$/i, "").trim();
                continue;
            }

            if (/^\$\s*(\d+(?:\.\d+)?|TBC)$/i.test(line)) {
                priceText = line;
                break;
            }
        }

        const price = priceText.toUpperCase().includes("TBC")
            ? 0
            : parseFloat(priceText.replace(/[^\d.]/g, "")) || 0;

        const link = getNearestProductLinkFromJina(lines, i);
        const sku = extractSkuFromProductUrl(link) || "JINA-N/A";
        const model = `${sizeLine} ${pattern}`.trim();

        products.push({
            make,
            brand: make,
            model,
            pattern,
            price,
            stock,
            sku,
            link,
            source: "jina",
        });
    }

    return products;
}

// What was typed, as one key per size:
//   car and 4WD   "225/45R18", "225 45 18", "2254518" → "2254518"; "195R14C" → "19514"
//   truck         "295/80R22.5", "29580225" → "295/80R22.5"; "11R22.5", "11225" → "11R22.5"
//   light truck   "7.50R16", "750R16", "75016" → "7.50R16"; "10R20", "1000R20" → "10.00R20"
//   4WD in inches "31x10.50R15", "33/12.5R15", "3110515" → "31X10.5R15"
// Anything else that can be an SKU is that SKU in capitals; "" when it is neither.
// The all-digit forms are for the phone's number pad.
function normalizeTyreQuery(text) {
    const typed = String(text || "").trim().toUpperCase().replace(/[×*]/g, "X");
    const size = typed
        .replace(/\s+\d{1,2}\s*PR$/, "")                              // 16PR
        .replace(/\s+\d{2,3}(?:\/\d{2,3})?\s*[A-Z]{1,2}\d?$/, "")     // 148/145M
        .replace(/\s*(?:LT|C|TL|TT)$/, "")
        .replace(/^(?:LT|P)\s*/, "");
    let m;

    // Digits only. Strict, because SKUs are often all digits too. A width in
    // millimetres ends in 5, so 3110515 can only be inches.
    if ((m = /^(2[7-9]|3\d|4[0-4])(1[0-5]5|[89]5)(1[4-9]|2[0-6])$/.exec(size))) return `${m[1]}X${m[2] / 10}R${m[3]}`;
    if ((m = /^([234]\d5)([3-9][05])(17|19|22|24)\.?5$/.exec(size))) return `${m[1]}/${m[2]}R${m[3]}.5`;
    if ((m = /^([89]|1[0-3])(17|19|22|24)\.?5$/.exec(size))) return `${m[1]}R${m[2]}.5`;
    if ((m = /^([5-9])([0-9][05])([12]\d)$/.exec(size) || /^(1[0-4])(00)(15|20|22|24)$/.exec(size))) return `${m[1]}.${m[2]}R${m[3]}`;

    if ((m = /^(\d{3})[\s\/-]*(\d{2})[\s\/-]*Z?R?F?[\s\/-]*(\d{2})$/.exec(size))) return m.slice(1).join("");
    if ((m = /^(\d{3})[\s\/-]+(\d{2})[\s\/-]*R?[\s\/-]*(\d{2}\.5)$/.exec(size))) return `${m[1]}/${m[2]}R${m[3]}`;

    if ((m = /^(\d{1,2})[\s\/-]*R?[\s\/-]*(17|19|22|24)\.5$/.exec(size) ||
             /^([89]|1[0-3])R(17|19|22|24)5$/.exec(size))) return `${+m[1]}R${m[2]}.5`;
    if ((m = /^(\d{1,2})\.(\d{2})[\s\/-]*R?[\s\/-]*(\d{2})$/.exec(size) ||
             /^([5-9]|1[0-4])([0-9][05])(?:[\s\/-]*R[\s\/-]*|[\s\/-]+)(\d{2})$/.exec(size) ||
             /^([89]|1[0-4])()R(\d{2})$/.exec(size))) return `${+m[1]}.${m[2] || "00"}R${m[3]}`;

    if ((m = /^(\d{2}(?:\.\d{1,2})?)\s*[X\/]\s*(\d{1,2}(?:\.\d{1,2})?)[\sRX\/-]+(\d{2}(?:\.5)?)$/.exec(size))) return `${+m[1]}X${+m[2]}R${m[3]}`;
    if ((m = /^(\d{3})[\s\/-]*Z?R?[\s\/-]*(\d{2}(?:\.5)?)$/.exec(size))) return m[2].includes(".") ? `${m[1]}R${m[2]}` : m[1] + m[2];
    return /^(?=.*\d)[A-Z0-9][A-Z0-9._-]{2,39}$/.test(typed) ? typed : "";
}

// A key's numbers, or null for an SKU. 7 digits can also be an SKU (2206663): a
// size has a width ending in 5, a profile in steps of 5 and a real rim.
function tyreSizeParts(key) {
    let m;

    if ((m = /^(\d{3})(\d{2})(\d{2})$/.exec(key))) {
        const [width, profile, rim] = m.slice(1).map(Number);
        const real = width >= 105 && width <= 455 && width % 10 === 5 && profile >= 20 && profile % 5 === 0 && rim >= 10 && rim <= 30;
        return real ? { width, profile, rim } : null;
    }
    if ((m = /^(\d{3})(\d{2})$/.exec(key))) {
        const [width, rim] = m.slice(1).map(Number);
        return width >= 105 && width <= 455 && width % 5 === 0 && rim >= 10 && rim <= 30 ? { width, profile: 0, rim } : null;
    }

    m = /^(\d{3})\/(\d{2})R(\d{2}\.5)$/.exec(key) || /^(\d{1,2}(?:\.\d{2})?|\d{3})()R(\d{2}(?:\.5)?)$/.exec(key) ||
        /^(\d{2}(?:\.\d+)?)X(\d{1,2}(?:\.\d+)?)R(\d{2}(?:\.5)?)$/.exec(key);
    if (!m) return null;
    const [width, profile, rim] = m.slice(1).map(Number);
    return rim >= 10 && rim <= 30 ? { width, profile, rim } : null;
}

function isTyreSizeKey(key) {
    return !!tyreSizeParts(key);
}

// Tempe files the same size under more than one spelling: 7.50R16 and 750R16,
// 31x10.5 and 31x10.50. The first two are asked for one after the other; for
// the last, every 31-inch tyre on that rim, and keepAskedSize picks.
function getTempeSearchUrls(query) {
    const key = normalizeTyreQuery(query);
    if (!key) return [];

    const parts = tyreSizeParts(key);
    if (!parts) return [`https://www.tempetyres.com.au/search?q=${encodeURIComponent(key)}`];

    const url = (width, profile) => `https://www.tempetyres.com.au/tyres?TyreWidth=${width}&TyreProfile=${profile}&TyreDiameter=${parts.rim}`;
    if (/^\d{5}$/.test(key)) return [url(parts.width, "Not%20Specified")];
    if (key.includes("X")) return [url(parts.width, "")];

    const inches = /^(\d{1,2})\.(\d{2})R/.exec(key);
    if (inches) {
        const widths = [`${inches[1]}.${inches[2]}`, inches[1] + inches[2]];
        if (inches[2] === "00") widths.push(inches[1]);
        return widths.map((width) => url(width, ""));
    }

    return [url(parts.width, parts.profile || "")];
}

function buildTempeTyreSearchUrl(query) {
    return getTempeSearchUrls(query)[0] || "";
}

// The size at the start of a listed tyre: "31x10.50R15LT 109S", "7.50R16 125/121L",
// "750R16C", "11R22.5", "295/80R22.5". Null when it can't be read.
function readListedSize(model) {
    const m = /^\s*(?:LT|P)?\s*(\d{1,4}(?:\.\d+)?)\s*(?:[X\/]\s*(\d{1,3}(?:\.\d+)?)?)?\s*(?:Z?R\s*F?|-)\s*(\d{2}(?:\.5)?)/i.exec(String(model || ""));
    if (!m) return null;
    const width = Number(m[1]);
    // 750 and 7.50 are one width; so are 1000 and 10.00.
    return { width: !m[2] && width >= 500 ? width / 100 : width, profile: Number(m[2] || 0), rim: Number(m[3]) };
}

function keepAskedSize(products, key) {
    const asked = tyreSizeParts(key);
    if (/^\d+$/.test(key) || !asked) return products;

    return products.filter((item) => {
        const size = readListedSize(item.model);
        return !size || (size.width === asked.width && size.rim === asked.rim && (!asked.profile || size.profile === asked.profile));
    });
}

function getTempeSearchUrlsFromQueries(queries) {
    return [...new Set(
        queries
            .map(buildTempeTyreSearchUrl)
            .filter(Boolean)
    )];
}

function showTempeLinkCopiedToast(count) {
    showFAltToast(count === 1
        ? "Tempe link copied"
        : `${count} Tempe links copied`);
}

function legacyCopyText(text) {
    // Remember where keyboard focus was before the temporary clipboard
    // textarea steals it.
    const previousActiveElement = document.activeElement;

    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    textarea.style.top = "0";
    textarea.style.opacity = "0";

    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();

    let copied = false;

    try {
        copied = document.execCommand("copy");
    } catch (error) {
        console.error("Legacy clipboard copy failed", error);
    }

    textarea.remove();

    // Restore the element that had focus before copying.
    if (
        previousActiveElement &&
        typeof previousActiveElement.focus === "function"
    ) {
        try {
            previousActiveElement.focus({ preventScroll: true });
        } catch {
            previousActiveElement.focus();
        }
    }

    return copied;
}

function copyTempeSearchLinksImmediate(queries) {
    const urls = getTempeSearchUrlsFromQueries(queries);
    if (!urls.length) return false;

    const text = urls.join("\n");

    // execCommand is intentionally tried first here because it runs
    // synchronously inside the user's Enter/click gesture.
    if (legacyCopyText(text)) {
        showTempeLinkCopiedToast(urls.length);
        return true;
    }

    // Modern clipboard API as a fallback.
    if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text)
            .then(() => showTempeLinkCopiedToast(urls.length))
            .catch((error) => console.error("Could not copy Tempe search link", error));

        return true;
    }

    return false;
}

function getCurrentSizeQueries() {
    return document.getElementById("skuInput")
        .value
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
}

function copyCurrentTempeSearchLinksImmediate() {
    return copyTempeSearchLinksImmediate(getCurrentSizeQueries());
}

function extractProductAnalytics(html) {
    const raw = String(html || "");

    // Look specifically inside dataLayer.push({...}) objects describing a
    // product page. Tempe exposes both the real product identifier and, for
    // some products such as Bridgestone, the useful hidden price here.
    const pushes = raw.matchAll(/dataLayer\.push\(\s*\{([\s\S]*?)\}\s*\);/gi);

    for (const match of pushes) {
        const block = match[1] || "";

        if (!/['"]ecomm_pagetype['"]\s*:\s*['"]product['"]/i.test(block)) {
            continue;
        }

        const valueMatch = block.match(
            /['"]ecomm_totalvalue['"]\s*:\s*['"]([\d,.]+)['"]/i
        );

        const productIdMatch = block.match(
            /['"]ecomm_prodid['"]\s*:\s*\[\s*['"]([^'"]+)['"]\s*\]/i
        );

        const hiddenPrice = valueMatch
            ? Number.parseFloat(valueMatch[1].replace(/,/g, ""))
            : null;

        const sku = productIdMatch
            ? String(productIdMatch[1] || "").trim().toUpperCase()
            : "";

        return {
            hiddenPrice: Number.isFinite(hiddenPrice) ? hiddenPrice : null,
            sku,
        };
    }

    return {
        hiddenPrice: null,
        sku: "",
    };
}

/* =========================
   Speed layer
   Saved results show instantly and are then refreshed, identical requests
   are shared, and sizes start loading while they are still being typed.
   ========================= */

const FALT_CACHE_KEY = "tempe:falt-cache:v1";
const LISTING_FRESH_MS = 90 * 1000;              // reused as-is, no request
const LISTING_KEEP_MS = 12 * 60 * 60 * 1000;     // shown instantly, then refreshed
const DETAIL_FRESH_MS = 10 * 60 * 1000;          // a product page is not asked for again
const HIDDEN_PRICE_FRESH_MS = 2 * 60 * 60 * 1000; // nor a hidden price, while the listed price is the same
const DETAIL_KEEP_MS = 30 * 24 * 60 * 60 * 1000; // a product link's SKU never changes
// localStorage on this website is shared with Project C, Order Check and the
// PC pairing, so saved results stay small.
const MAX_SAVED_LISTINGS = 12;
const MAX_SAVED_DETAILS = 300;
const MAX_SAVED_CHARS = 400 * 1024;
const DETAIL_CONCURRENCY = 3;                    // product pages in flight across all searches: more brings Tempe's captcha
const PC_DETAIL_CONCURRENCY = 2;                 // the PC helper fetches 2 Tempe pages at a time

const MISSING_SKUS = new Set(["", "No SKU", "No SKU available", "JINA-N/A"]);

let fAltCache = null;
let fAltCacheSaveTimer = 0;
const fAltListingLoads = new Map();
const fAltDetailLoads = new Map();
const fAltDetailQueue = [];
let fAltDetailActive = 0;
let fAltSearchNo = 0;
// After a captcha the product pages go one at a time with a pause; after a few
// in a row they stop for a minute (Check again starts them straight away).
const CAPTCHA_PAUSE_MS = 2500;
const CAPTCHA_STOP_AFTER = 4;
const CAPTCHA_STOP_MS = 60 * 1000;
const fAltCaptcha = { streak: 0, pauseUntil: 0, stopUntil: 0, timer: 0 };

function getFAltCache() {
    if (fAltCache) return fAltCache;

    fAltCache = { listings: {}, details: {} };

    try {
        const saved = JSON.parse(window.localStorage.getItem(FALT_CACHE_KEY) || "null");
        if (saved && typeof saved === "object") {
            fAltCache.listings = saved.listings || {};
            fAltCache.details = saved.details || {};
        }
    } catch {}

    return fAltCache;
}

function keepNewestEntries(entries, keepMs, max) {
    const now = Date.now();

    return Object.fromEntries(
        Object.entries(entries || {})
            .filter(([, entry]) => entry && now - entry.t < keepMs)
            .sort((a, b) => b[1].t - a[1].t)
            .slice(0, max)
    );
}

function mergeNewestEntries(stored, current) {
    const merged = { ...(stored || {}) };

    for (const [key, entry] of Object.entries(current || {})) {
        if (!(merged[key]?.t >= entry.t)) merged[key] = entry;
    }

    return merged;
}

function saveFAltCacheSoon() {
    if (fAltCacheSaveTimer) return;
    fAltCacheSaveTimer = window.setTimeout(saveFAltCacheNow, 400);
}

function saveFAltCacheNow() {
    window.clearTimeout(fAltCacheSaveTimer);
    fAltCacheSaveTimer = 0;
    if (!fAltCache) return;

    // Other open pages (Tinder, a second F Alt Tab) save here too: keep the
    // newest copy of every entry instead of overwriting theirs.
    try {
        const stored = JSON.parse(window.localStorage.getItem(FALT_CACHE_KEY) || "null");
        if (stored && typeof stored === "object") {
            fAltCache.listings = mergeNewestEntries(stored.listings, fAltCache.listings);
            fAltCache.details = mergeNewestEntries(stored.details, fAltCache.details);
        }
    } catch {}

    fAltCache.listings = keepNewestEntries(fAltCache.listings, LISTING_KEEP_MS, MAX_SAVED_LISTINGS);
    fAltCache.details = keepNewestEntries(fAltCache.details, DETAIL_KEEP_MS, MAX_SAVED_DETAILS);

    try {
        const json = JSON.stringify(fAltCache);
        if (json.length > MAX_SAVED_CHARS) throw new Error("Saved results too large");
        window.localStorage.setItem(FALT_CACHE_KEY, json);
    } catch {
        // Too big, or storage is full: keep only the newest few sizes, and if
        // even that fails save nothing, so the room stays with the pairing
        // and the other pages.
        try {
            fAltCache.listings = keepNewestEntries(fAltCache.listings, LISTING_KEEP_MS, 4);
            window.localStorage.setItem(FALT_CACHE_KEY, JSON.stringify(fAltCache));
        } catch {
            try { window.localStorage.removeItem(FALT_CACHE_KEY); } catch {}
        }
    }
}

function compactProduct(item) {
    const { make, model, pattern, price, priceNote, stock, sku, link, source } = item;
    return { make, model, pattern, price, priceNote, stock, sku, link, source };
}

function reviveProduct(item) {
    // Results saved before 24 Dec 2026 may hold a pattern name as the SKU.
    const fromLink = item.sku && item.sku === extractSkuFromProductUrl(item.link);
    return { ...item, brand: item.make, sku: fromLink && isPatternNotSku(item.sku, item) ? "No SKU" : item.sku };
}

function needsSkuLookup(item) {
    return MISSING_SKUS.has(String(item?.sku || ""));
}

function isBridgestone(item) {
    return String(item?.make || item?.brand || "").trim().toLowerCase() === "bridgestone";
}

function wantsProductDetail(item) {
    return !!item?.link && item.link !== "#" && (isBridgestone(item) || needsSkuLookup(item));
}

function savedDetailIsEnough(item, detail) {
    if (!detail) return false;
    const age = Date.now() - detail.t;
    if (age < DETAIL_FRESH_MS) return true;
    if (isBridgestone(item) && detail.hiddenPrice > 0 && detail.listPrice === item.price) return age < HIDDEN_PRICE_FRESH_MS;

    // Only Bridgestone prices go stale; a found SKU is good for as long as it is kept.
    return !isBridgestone(item) && !!detail.sku;
}

function applyProductDetail(item, detail, { final = false, failed = false } = {}) {
    const updated = { ...item };

    // Recover SKU from ecomm_prodid whenever the listing page did not expose
    // one. If analytics does not contain it, keep the URL-derived SKU as the
    // next fallback.
    if (needsSkuLookup(item)) {
        updated.sku =
            detail?.sku ||
            skuFromProductLink(item.link, item) ||
            (final ? "SKU unavailable" : item.sku);
    }

    // For Bridgestone, always preserve the public/listing price and override
    // the working price with ecomm_totalvalue when found.
    // When its page could not be read, say so: the public price must not look like
    // the real one, and an older hidden price says how old it is.
    if (isBridgestone(item)) {
        if (detail?.hiddenPrice > 0) {
            updated.originalPrice = Number(item.price || 0);
            updated.price = detail.hiddenPrice;
            updated.bridgestoneHiddenPrice = true;
            if (failed) updated.priceFrom = detail.t;
        } else if (failed && item.price > 0) {
            updated.priceUnchecked = true;
        }
    }

    return updated;
}

// Newest search first; in it, the Bridgestones in stock, then the other
// Bridgestones, then missing SKUs. Second tries go last.
function runDetailLimited(task, searchNo, rank) {
    return new Promise((resolve, reject) => {
        fAltDetailQueue.push({ task, resolve, reject, searchNo, rank });
        fAltDetailQueue.sort((a, b) => b.searchNo - a.searchNo || a.rank - b.rank);
        pumpDetailQueue();
    });
}

function pumpDetailQueue() {
    const now = Date.now();

    if (now < fAltCaptcha.stopUntil) {
        fAltDetailQueue.splice(0).forEach(({ reject }) => reject(new Error(TEMPE_CAPTCHA)));
        return;
    }

    if (now < fAltCaptcha.pauseUntil) {
        window.clearTimeout(fAltCaptcha.timer);
        fAltCaptcha.timer = window.setTimeout(pumpDetailQueue, fAltCaptcha.pauseUntil - now + 20);
        return;
    }

    // More than the PC helper can fetch at once would only hold its
    // connections and lock out the next search.
    const limit = fAltCaptcha.streak ? 1 : usesPcReceiver() ? PC_DETAIL_CONCURRENCY : DETAIL_CONCURRENCY;

    while (fAltDetailActive < limit && fAltDetailQueue.length) {
        const { task, resolve, reject } = fAltDetailQueue.shift();
        fAltDetailActive++;

        Promise.resolve()
            .then(task)
            .then((value) => {
                fAltCaptcha.streak = 0;
                resolve(value);
            }, (error) => {
                if (error?.message === TEMPE_CAPTCHA) noteTempeCaptcha();
                reject(error);
            })
            .finally(() => {
                fAltDetailActive--;
                pumpDetailQueue();
            });
    }
}

function noteTempeCaptcha() {
    fAltCaptcha.streak++;
    fAltCaptcha.pauseUntil = Date.now() + CAPTCHA_PAUSE_MS;
    if (fAltCaptcha.streak >= CAPTCHA_STOP_AFTER) {
        fAltCaptcha.stopUntil = Date.now() + CAPTCHA_STOP_MS;
        fAltCaptcha.streak = 0;
    }
}

// An SKU search lists wheels too, and can open the tyre's own page straight away.
function readSkuSearch(result) {
    const listed = parseTempetyresHtmlProducts(result.text).filter((item) => readListedSize(item.model));
    if (listed.length) return listed;

    const doc = new DOMParser().parseFromString(result.text, "text/html");
    const title = /^(.+?)\s+((?:LT|P)?\d[\d.x\/]*Z?R\d{2}\S*(?:\s+\d{2,3}(?:\/\d{2,3})?[A-Z]{1,2}\b)?)\s*(.*?)\s*\|\s*Tyres\s*\|/i.exec(doc.title);
    const analytics = extractProductAnalytics(result.text);
    if (!title || !analytics.sku) return [];

    const [, make, size, pattern] = title;
    const price = parseFloat(doc.querySelector("input[name='price']")?.value) || 0;
    const shop = [...doc.querySelectorAll("p")].find((p) => /Tempe NSW/.test(p.textContent) && p.querySelector(".stock-label"));
    const link = normalizeAbsoluteUrl(result.finalUrl);
    getFAltCache().details[link] = { t: Date.now(), sku: analytics.sku, hiddenPrice: analytics.hiddenPrice, listPrice: price };

    return [{
        make, brand: make, model: `${size} ${pattern}`.trim(), pattern, price, priceNote: price ? "" : "No price",
        stock: shop?.querySelector(".stock-label").textContent.trim() || "No status", sku: analytics.sku, link, source: "html",
    }];
}

function loadListing(size) {
    if (fAltListingLoads.has(size)) return fAltListingLoads.get(size);

    const load = (async () => {
        const products = [];
        let failure = null, answered = false;

        // One after the other, and a spelling that fails doesn't lose the other's tyres.
        for (const url of getTempeSearchUrls(size)) {
            try {
                const result = await fetchTextWithFallback(url);
                const htmlProducts = isTyreSizeKey(size) ? parseTempetyresHtmlProducts(result.text) : readSkuSearch(result);
                const found = htmlProducts.length ? htmlProducts : parseJinaMarkdownProducts(result.text);
                const known = new Set(products.map((item) => item.link));
                products.push(...keepAskedSize(found, size).filter((item) => item.link === "#" || !known.has(item.link)));
                answered = true;
            } catch (error) {
                failure = failure || error;
            }
        }

        if (!answered) throw failure;

        if (products.length) {
            getFAltCache().listings[size] = {
                t: Date.now(),
                products: products.map(compactProduct),
            };
            saveFAltCacheSoon();
        }

        return products;
    })().finally(() => fAltListingLoads.delete(size));

    fAltListingLoads.set(size, load);
    return load;
}

function loadProductDetail(item, searchNo) {
    const link = item.link;
    if (fAltDetailLoads.has(link)) return fAltDetailLoads.get(link);

    const rank = !isBridgestone(item) ? 2 : isAvailableStock(item.stock) ? 0 : 1;
    const read = async () => {
        const analytics = extractProductAnalytics(await fetchHtmlWithFallback(link));
        const detail = {
            t: Date.now(),
            sku: analytics.sku,
            hiddenPrice: analytics.hiddenPrice,
            listPrice: item.price,
        };

        getFAltCache().details[link] = detail;
        saveFAltCacheSoon();
        return detail;
    };

    const load = runDetailLimited(read, searchNo, rank)
        .catch((error) => {
            if (error.message === PHONE_NOT_CONNECTED) throw error;
            return runDetailLimited(read, searchNo, rank + 10);
        })
        .finally(() => fAltDetailLoads.delete(link));

    fAltDetailLoads.set(link, load);
    return load;
}

// Loads one size and reports every improvement through onUpdate: saved
// results first (if any), then the live listing, then each product page as it
// lands. Product pages for saved results are requested alongside the live
// listing instead of after it. Never rejects; resolves with the final state.
async function searchTyreSize(query, onUpdate = () => {}) {
    const size = normalizeTyreQuery(query);
    const manualUrl = buildTempeTyreSearchUrl(size);
    const searchNo = ++fAltSearchNo;

    if (!manualUrl) {
        const result = {
            products: [],
            manualUrl: "",
            error: "Invalid size",
            loading: false,
            pending: 0,
            savedAt: 0,
        };
        onUpdate(result);
        return result;
    }

    const saved = getFAltCache().listings[size];
    const savedAge = saved ? Date.now() - saved.t : Infinity;

    let base = savedAge < LISTING_KEEP_MS && Array.isArray(saved.products)
        ? saved.products.map(reviveProduct)
        : [];
    let savedAt = base.length ? saved.t : 0;
    let loading = !base.length || savedAge >= LISTING_FRESH_MS;
    let error = "";
    let errorLink = "";
    const details = new Map();

    const snapshot = () => {
        const products = base.map((item) => {
            if (!wantsProductDetail(item)) return item;

            const state = details.get(item.link);
            const updated = applyProductDetail(item, state?.detail, { final: state?.final, failed: state?.failed });
            updated.detailPending = !!state?.pending;
            return updated;
        });

        return {
            products,
            manualUrl,
            error: error || (!loading && !products.length ? "No products parsed" : ""),
            errorLink,
            loading,
            pending: products.filter((item) => item.detailPending).length,
            captcha: [...details.values()].some((state) => state.captcha),
            savedAt,
        };
    };

    const emit = () => {
        const result = snapshot();
        onUpdate(result);
        return result;
    };

    const resolveDetails = () => Promise.all(base.filter(wantsProductDetail).map((item) => {
        if (details.has(item.link)) return details.get(item.link).done;

        const cached = getFAltCache().details[item.link];
        const usable = cached && Date.now() - cached.t < DETAIL_KEEP_MS ? cached : null;
        const state = {
            detail: usable,
            final: !!usable,
            pending: !savedDetailIsEnough(item, usable),
            done: null,
        };
        details.set(item.link, state);

        if (!state.pending) return null;

        state.done = loadProductDetail(item, searchNo)
            .then((detail) => {
                state.detail = detail;
                state.final = true;
            })
            .catch((err) => {
                state.failed = true;
                state.captcha = err?.message === TEMPE_CAPTCHA;
                console.warn(`Could not enrich product details for ${item.sku || item.link}:`, err);
            })
            .finally(() => {
                state.pending = false;
                emit();
            });

        return state.done;
    }));

    let detailWork = resolveDetails();
    emit();

    if (loading) {
        try {
            base = await loadListing(size);
            savedAt = 0;
        } catch (err) {
            console.error(`Failed to fetch tyre size ${size}:`, err);
            error = err.message || "Failed to fetch";
            errorLink = err.pcCopyUrl || "";
        }

        loading = false;
        detailWork = resolveDetails();
        emit();
    }

    await detailWork;
    return snapshot();
}

// Starts a size in the background so pressing Enter finds it ready.
// Through the PC helper only the listing is fetched early: product pages
// for a size that is still being typed would keep the PC busy.
function prefetchTyreSize(size) {
    if (!buildTempeTyreSearchUrl(size)) return;

    const saved = getFAltCache().listings[size];
    if (saved && Date.now() - saved.t < LISTING_FRESH_MS) return;

    if (usesPcReceiver()) loadListing(size).catch(() => {});
    else searchTyreSize(size).catch(() => {});
}

const fAltPrefetchTimers = new Map();

function handleSizeTyping(event) {
    const input = event.currentTarget || event.target;
    const shortSizesAllowed = !document.body.classList.contains("tinder-page");

    window.clearTimeout(fAltPrefetchTimers.get(input));

    const sizes = String(input.value || "")
        .split("\n")
        .map(normalizeTyreQuery)
        .filter((size) => isTyreSizeKey(size) && (!/^\d{5}$/.test(size) || shortSizesAllowed));

    if (!sizes.length) return;

    // Only seven typed digits are surely complete: 22518 and 295/80R22 can still
    // grow, so those are fetched once typing has paused.
    const delay = String(input.value).split("\n").every((line) => /^\d{7}$/.test(line.trim())) ? 120 : 700;

    fAltPrefetchTimers.set(input, window.setTimeout(() => {
        sizes.forEach(prefetchTyreSize);
    }, delay));
}

function wireTyreSizePrefetch() {
    ["skuInput", "skuInput2"].forEach((id) => {
        document.getElementById(id)?.addEventListener("input", handleSizeTyping);
    });
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", wireTyreSizePrefetch);
} else {
    wireTyreSizePrefetch();
}

window.addEventListener("pagehide", saveFAltCacheNow);

function renderManualFallbackRow(query, manualUrl, message = "Could not load results automatically", reason = "", pcCopyUrl = "") {
    return `<tr data-message="error">
        <td colspan="5">
            ${escapeHtml(message)} for <strong>${escapeHtml(query)}</strong>.<br>
            ${reason ? `<span class="falt-error-reason">${escapeHtml(reason)}</span><br>` : ""}
            ${pcCopyUrl ? `PC copy: <a class="falt-manual-link" href="${escapeHtml(pcCopyUrl)}">Open F Alt Tab on the PC</a><br>
            Details: <a class="falt-manual-link" href="pc-check.html">Run the PC connection check</a><br>` : ""}
            Manual link: <a class="falt-manual-link" href="${manualUrl}" target="_blank">Open Tempe Tyres search</a>
        </td>
    </tr>`;
}

function renderFAltProductRow(item) {
    const make = item.make || item.brand || "No make";
    const model = item.model || item.pattern || "No model";

    // The listing gives "size pattern". The size is wrapped so phones can
    // show it smaller; the cell text stays exactly the same.
    const size = item.pattern && model.endsWith(` ${item.pattern}`)
        ? model.slice(0, -item.pattern.length).trim()
        : "";
    const modelHtml = size
        ? `<span class="falt-size">${escapeHtml(size)}</span> ${escapeHtml(item.pattern)}`
        : escapeHtml(model);
    const price = Number(item.price || 0);
    const originalPrice = Number(item.originalPrice ?? price);
    const stock = item.stock || "No stock";
    const sku = item.sku || "SKU unavailable";
    const link = item.link || "#";

    const safeStockAttr = escapeHtml(stock);
    const safeSku = escapeJsSingle(sku);

    // Rows are shown before their product page has loaded; say what is
    // still on its way rather than showing a price or SKU that may change.
    const pricePending = item.detailPending && isBridgestone(item);
    const priceWas = item.bridgestoneHiddenPrice && originalPrice > 0 && originalPrice !== price;
    const priceSays = pricePending ? "checking…"
        : item.priceUnchecked ? "price not checked"
        : item.priceFrom ? `price from ${formatSavedAge(item.priceFrom)}`
        : "";
    const skuPending = item.detailPending && needsSkuLookup(item);

    const skuDisplay = sku === "JINA-N/A"
        ? `<span title="Jina result does not expose the exact hidden SKU">JINA-N/A</span>`
        : escapeHtml(sku);
    const hasSku = !NO_COPY_SKUS.includes(sku);

    // Classes, not inline styles, so allaround.css can turn the row into a
    // card on phones. The stock brackets are separate so cards can drop them.
    return `<tr
        class="falt-row"
        style="background:${getStockColor(stock)};"
        data-stock="${safeStockAttr}"
    >
        <td class="falt-make">${escapeHtml(make)}</td>

        <td class="falt-model">
            <a class="falt-model-link" href="${link}" target="_blank">
                ${modelHtml}
            </a>
            <span class="falt-stock"><span class="falt-paren"> (</span>${escapeHtml(stock)}<span class="falt-paren">)</span></span>
        </td>

        <td class="falt-price">
            ${!price
                ? `<span class="falt-price-none">${escapeHtml(item.priceNote || "No price")}</span>`
                : priceWas
                ? `<div class="falt-price-was">$${originalPrice.toFixed(2)}</div>
                   <div class="falt-price-now falt-price-hidden">$${price.toFixed(2)}</div>`
                : `<span class="falt-price-now">$${price.toFixed(2)}</span>`}
            ${priceSays
                ? `<div class="falt-pending${pricePending ? "" : " falt-unchecked"}">${priceSays}</div>`
                : ""}
        </td>

        ${skuPending
            ? `<td class="falt-sku is-pending">looking up…</td>`
            : hasSku
                ? `<td class="falt-sku falt-sku-copy" onclick="copySKU('${safeSku}')" title="Copy SKU">
            ${skuDisplay}
        </td>`
                : `<td class="falt-sku falt-sku-none">
            ${skuDisplay}
        </td>`}

        <td class="falt-action">
            <button
                type="button"
                ${skuPending ? "disabled" : ""}
                data-jobcard-product="${escapeHtml(JSON.stringify({ sku, make, model }))}"
                onclick="selectTyreForFitment(JSON.parse(this.dataset.jobcardProduct));"
            >
                Add Tyre
            </button>
        </td>
    </tr>`;
}

/* =========================
   TYRES TINDER
   ========================= */

let savedTinderResults = {};
let activeTinderResults = {};
let tinderSearchCounter = 0;
let tinderLastSearchKey = "";
let tinderSides = [];            // [front, rear]: { text, key, invalid, update }
let tinderAvailableOnly = false;
let tinderRenderQueued = false;

function cloneTinderResults(data) {
    return Object.fromEntries(
        Object.entries(data || {}).map(([brand, sets]) => [
            brand,
            {
                front: [...(sets.front || [])],
                rear: [...(sets.rear || [])],
            },
        ])
    );
}

function tinderItemMatches(item, keyword) {
    if (!item) return false;

    return [
        item.brand,
        item.pattern,
        item.stock,
        item.sku,
        item.price,
    ].some((value) => String(value || "").toLowerCase().includes(keyword));
}

function applyTinderTextFilter(keyword) {
    const normalizedKeyword = String(keyword || "").toLowerCase().trim();
    const baseResults = activeTinderResults;

    if (!normalizedKeyword) {
        renderTinderResults(cloneTinderResults(baseResults));
        return;
    }

    const filtered = {};

    for (const [brand, sets] of Object.entries(baseResults)) {
        const brandMatches = brand.toLowerCase().includes(normalizedKeyword);

        const matchingFront = brandMatches
            ? [...sets.front]
            : sets.front.filter((item) => tinderItemMatches(item, normalizedKeyword));

        const matchingRear = brandMatches
            ? [...sets.rear]
            : sets.rear.filter((item) => tinderItemMatches(item, normalizedKeyword));

        if (matchingFront.length || matchingRear.length) {
            filtered[brand] = {
                front: matchingFront,
                rear: matchingRear,
            };
        }
    }

    renderTinderResults(filtered);
}

async function Tinder() {
    const searchId = ++tinderSearchCounter;
    const skuInput = document.getElementById("skuInput").value.trim();
    const skuInput2 = document.getElementById("skuInput2").value.trim();
    tinderLastSearchKey = `${skuInput}|${skuInput2}`;
    tinderAvailableOnly = false;
    closeFAltKeyboard();

    const sides = [skuInput, skuInput2].map((text) => {
        const key = tinderSizeKey(text);
        return { text, key, invalid: !!text && !key, update: null };
    });
    tinderSides = sides;
    renderTinderSearch();

    // Shown as they arrive, like F Alt Tab: saved results, the live listing,
    // then each Bridgestone price.
    await Promise.all(sides.filter((side) => side.key).map((side) => searchTyreSize(side.key, (update) => {
        // A newer search was started while this one loaded.
        if (searchId !== tinderSearchCounter) return;
        side.update = update;
        queueTinderRender();
    })));
}

// Front and rear need a full size, width to rim.
function tinderSizeKey(text) {
    const key = normalizeTyreQuery(text);
    return isTyreSizeKey(key) && !/^\d{5}$/.test(key) ? key : "";
}

function queueTinderRender() {
    if (tinderRenderQueued) return;
    tinderRenderQueued = true;
    window.setTimeout(() => {
        tinderRenderQueued = false;
        renderTinderSearch();
    }, 60);
}

function renderTinderSearch() {
    savedTinderResults = {};

    tinderSides.forEach((side, index) => {
        for (const item of side.update?.products || []) {
            const brand = item.brand || item.make || "No brand available";
            savedTinderResults[brand] = savedTinderResults[brand] || { front: [], rear: [] };
            savedTinderResults[brand][index ? "rear" : "front"].push({
                brand,
                pattern: item.pattern || item.model || "No pattern available",
                price: item.price ? item.price.toFixed(2) : "",
                priceNote: item.price ? "" : item.priceNote || "No price",
                priceSays: item.detailPending && isBridgestone(item) ? "checking price…"
                    : item.priceUnchecked ? "price not checked"
                    : item.priceFrom ? `price from ${formatSavedAge(item.priceFrom)}`
                    : "",
                stock: item.stock || "On Order",
                sku: item.sku || "No SKU available",
                link: item.link || side.update.manualUrl || "#",
            });
        }
    });

    showTinderResults();
}

// What Available Only and the filter leave of the last search.
function showTinderResults() {
    activeTinderResults = tinderAvailableOnly ? availableTinderResults() : cloneTinderResults(savedTinderResults);
    applyTinderTextFilter(document.getElementById("searchBar")?.value || "");
}

// Sizes still loading, not understood, or that failed, and why.
function renderTinderMessages() {
    const size = (side) => `<strong>${escapeHtml(side.text)}</strong>`;

    return tinderSides.map((side) => {
        const update = side.update;
        if (side.invalid) return `<tr data-message="info"><td colspan="5">${size(side)} isn't a full tyre size. Type it like 2353519 or 235/35R19.</td></tr>`;
        if (!side.key || update?.products.length) return "";
        if (!update || update.loading) return `<tr data-message="loading"><td colspan="5">Searching ${size(side)}…</td></tr>`;
        return renderManualFallbackRow(
            side.text,
            update.manualUrl,
            update.error === "No products parsed" ? "Tempe listed no tyres" : "Could not load results",
            describeFAltLoadError(update.error),
            update.errorLink
        );
    }).join("");
}

function renderTinderResults(data) {
    const resultsTable = document.querySelector("#resultsTable tbody");
    const rows = [];

    const sorted = Object.keys(data).sort();
    sorted.forEach((brand) => {
        const { front, rear } = data[brand];
        front.sort((a, b) => a.pattern.localeCompare(b.pattern));
        rear.sort((a, b) => a.pattern.localeCompare(b.pattern));

        const rowCount = Math.max(front.length, rear.length);
        const safeBrand = escapeHtml(brand || "");

        for (let i = 0; i < rowCount; i++) {
            const f = front[i] || {}, r = rear[i] || {};

            const safeFrontSku = escapeJsSingle(f.sku || "");
            const safeRearSku = escapeJsSingle(r.sku || "");
            const frontSkuClass = hasTinderSku(f) ? "" : " tinder-sku-none";
            const rearSkuClass = hasTinderSku(r) ? "" : " tinder-sku-none";

            // Classes are for the phone cards (allaround.css); the brand cell
            // is hidden there and every card shows data-brand instead.
            const row = `<tr class="tinder-row" data-brand="${safeBrand.toLowerCase()}">
                ${i === 0 ? `<td class="tinder-brand" rowspan="${rowCount}">${safeBrand}</td>` : ""}
                <td class="tinder-front" style="background:${getStockColor(f.stock)};" data-stock="${escapeHtml(f.stock || "")}">
                    ${renderTinderTyre(f)}</td>
                <td class="tinder-rear" style="background:${getStockColor(r.stock)};" data-stock="${escapeHtml(r.stock || "")}">
                    ${renderTinderTyre(r)}</td>

                <td class="tinder-sku tinder-front-sku${frontSkuClass}" onclick="copySKU('${safeFrontSku}')">
                    ${escapeHtml(f.sku || "No SKU")}
                </td>

                <td class="tinder-sku tinder-rear-sku${rearSkuClass}" onclick="copySKU('${safeRearSku}')">
                    ${escapeHtml(r.sku || "No SKU")}
                </td>
            </tr>`;
            rows.push(row);
        }
    });

    const messages = renderTinderMessages();
    const none = Object.keys(savedTinderResults).length
        ? "No tyres match the filter or Available Only."
        : tinderSides.some((side) => side.key) ? "No matching tyres found." : "Enter the front and rear sizes, then press Match Tyres.";

    resultsTable.innerHTML = messages + (sorted.length
        ? rows.join("")
        : messages && !Object.keys(savedTinderResults).length ? "" : `<tr><td colspan="5">${none}</td></tr>`);
}

function renderTinderTyre(item) {
    if (!item.pattern) return "No data (No stock)";
    const price = item.price ? `$${escapeHtml(item.price)}` : escapeHtml(item.priceNote);
    return `<a href="${item.link}" target="_blank">${escapeHtml(item.pattern)}</a> - ${price}${item.priceSays ? ` <span class="falt-unchecked">${escapeHtml(item.priceSays)}</span>` : ""} (${escapeHtml(item.stock)})`;
}

function hasTinderSku(item) {
    return !!item.sku && !NO_COPY_SKUS.includes(item.sku);
}

function availableTinderResults() {
    const filtered = {};

    for (const [brand, sets] of Object.entries(savedTinderResults)) {
        const goodFront = sets.front.filter((item) => isAvailableStock(item.stock));
        const goodRear = sets.rear.filter((item) => isAvailableStock(item.stock));

        if (goodFront.length && goodRear.length) {
            filtered[brand] = {
                front: goodFront,
                rear: goodRear,
            };
        }
    }

    return filtered;
}

function removeOutOfStockTinder() {
    tinderAvailableOnly = true;
    showTinderResults();
}

/* =========================
   F ALT TAB
   ========================= */

let fAltSearch = null;
let fAltAvailableOnly = false;
let fAltLastSearchText = "";
let fAltRenderQueued = false;
let fAltRowElements = new Map();

async function checkPrices({ copyLink = true } = {}) {
    const skuInputBox = document.getElementById("skuInput");
    const skuInput = skuInputBox.value.trim().split("\n");
    fAltLastSearchText = skuInputBox.value.trim();

    // Search button clicks still copy automatically.
    // Enter-key searches already copied directly inside handleSkuInputEnter().
    if (copyLink) {
        copyCurrentTempeSearchLinksImmediate();
    }

    const queries = [...new Set(skuInput.map((line) => line.trim()).filter(Boolean))];

    const search = {
        startedAt: Date.now(),
        finishedAt: 0,
        revealOnPhone: true,
        sections: queries.map((query) => {
            const invalid = !normalizeTyreQuery(query);

            return {
                query,
                invalid,
                products: [],
                manualUrl: buildTempeTyreSearchUrl(query),
                error: "",
                errorLink: "",
                loading: !invalid,
                pending: 0,
                savedAt: 0,
            };
        }),
    };

    fAltSearch = search;
    fAltAvailableOnly = false;
    syncFAltAvailableButton();

    // Results stream into the table as they arrive: saved results first,
    // then the live listing, then each Bridgestone price / missing SKU.
    const work = Promise.all(
        search.sections
            .filter((section) => !section.invalid)
            .map((section) => searchTyreSize(section.query, (update) => {
                if (fAltSearch !== search) return;
                Object.assign(section, update);
                queueFAltRender();
            }))
    );

    // Saved results were applied synchronously above, so the first paint
    // already shows them.
    renderFAltResults();
    closeFAltKeyboard();

    await work;

    if (fAltSearch === search) {
        search.finishedAt = Date.now();
        queueFAltRender();
    }
}

function queueFAltRender() {
    if (fAltRenderQueued) return;
    fAltRenderQueued = true;

    const run = () => {
        fAltRenderQueued = false;
        renderFAltResults();
    };

    // Coalesce bursts of product-page updates into one paint.
    if (!document.hidden && window.requestAnimationFrame) {
        window.requestAnimationFrame(run);
    } else {
        window.setTimeout(run, 50);
    }
}

// The reason a size did not load, as shown under "Could not load results".
function describeFAltLoadError(error) {
    switch (error) {
        case "No products parsed":
            return "";
        case "empty-response":
            return "Tempe sent back an empty page.";
        case TEMPE_CAPTCHA:
            return "Tempe asked for a captcha or blocked the request. Open the search below once, then try again.";
        default:
            return error || "";
    }
}

function renderFAltMessageRow(html) {
    return `<tr data-message="info"><td colspan="5">${html}</td></tr>`;
}

function renderUncheckedPricesRow(count, captcha) {
    const what = `<strong>${count} Bridgestone price${count === 1 ? " isn't" : "s aren't"} checked.</strong>`;
    const why = !captcha ? "Their pages didn't load."
        : usesPcReceiver() ? "Tempe asked the desk PC for a captcha. Wait a minute, then check again."
        : `Tempe asked for a captcha. <a class="falt-manual-link" href="https://www.tempetyres.com.au/" target="_blank">Open Tempe</a> and click any tyre to clear it, then check again.`;
    return `<tr data-message="warn"><td colspan="5">${what} ${why}
        <button type="button" onclick="recheckFAltPrices()">Check again</button></td></tr>`;
}

function recheckFAltPrices() {
    Object.assign(fAltCaptcha, { streak: 0, pauseUntil: 0, stopUntil: 0 });
    // The search on screen, even if another size has been typed since, and still
    // with Available Only as it was.
    const availableOnly = fAltAvailableOnly;
    document.getElementById("skuInput").value = fAltLastSearchText;
    checkPrices({ copyLink: false });
    fAltAvailableOnly = availableOnly;
    syncFAltAvailableButton();
    applyFAltRowFilters();
}

function renderFAltResults() {
    const tbody = document.querySelector("#resultsTable tbody");
    const search = fAltSearch;
    if (!tbody || !search) return;

    const rows = [];
    const products = [];

    for (const section of search.sections) {
        const query = section.query;

        if (section.invalid) {
            rows.push([`invalid|${query}`, renderFAltMessageRow(`<strong>${escapeHtml(query)}</strong> isn't a tyre size or SKU. Type a size like 2254518 or 225/45R18, or an SKU.`)]);
        } else if (section.products.length) {
            section.products.forEach((item) => products.push({ query, item }));
        } else if (section.loading) {
            rows.push([`loading|${query}`, renderFAltMessageRow(`Searching ${escapeHtml(query)}…`)]);
        } else {
            rows.push([`error|${query}`, renderManualFallbackRow(
                query,
                section.manualUrl,
                section.error !== "No products parsed" ? "Could not load results"
                    : isTyreSizeKey(normalizeTyreQuery(query)) ? "Tempe listed no tyres" : "Tempe found no tyre",
                describeFAltLoadError(section.error),
                section.errorLink
            )]);
        }
    }

    // Cheapest first by the working price (the Bridgestone hidden price once known).
    // Tyres without a price (TBC, sold out) go last.
    products.sort((a, b) => (Number(a.item.price) || Infinity) - (Number(b.item.price) || Infinity) || 0);

    const unchecked = products.filter(({ item }) => item.priceUnchecked || item.priceFrom).length;
    if (unchecked && !search.sections.some((section) => section.loading || section.pending)) {
        rows.push(["unchecked", renderUncheckedPricesRow(unchecked, search.sections.some((section) => section.captcha))]);
    }

    const seen = new Map();

    products.forEach(({ query, item }) => {
        const id = `${query}|${item.link && item.link !== "#" ? item.link : `${item.make}|${item.model}`}`;
        const count = (seen.get(id) || 0) + 1;
        seen.set(id, count);
        rows.push([`${id}|${count}`, renderFAltProductRow(item)]);
    });

    if (!rows.length) {
        rows.push(["empty", renderFAltMessageRow("No results returned.")]);
    }

    reconcileFAltRows(tbody, rows);
    applyFAltRowFilters();
    updateFAltStatus(search);

    // Phones: once this search has something to show, bring the first card
    // into view. Only once, so later updates never move the page.
    if (search.revealOnPhone && (products.length || search.finishedAt)) {
        search.revealOnPhone = false;
        revealFAltResultsOnPhone();
    }

    // Saved rows stay dimmed until the live listing has replaced them.
    tbody.style.opacity = search.sections.some((section) => section.loading && section.products.length)
        ? "0.65"
        : "";
}

// Rows whose HTML is unchanged keep their element, so a row being clicked or
// hovered is not replaced while later results stream in.
function reconcileFAltRows(tbody, rows) {
    const next = new Map();
    const template = document.createElement("template");

    const elements = rows.map(([key, html]) => {
        const previous = fAltRowElements.get(key);
        let element = previous?.html === html ? previous.element : null;

        if (!element) {
            template.innerHTML = html.trim();
            element = template.content.firstElementChild;
        }

        next.set(key, { html, element });
        return element;
    });

    const keep = new Set(elements);
    Array.from(tbody.children).forEach((row) => {
        if (!keep.has(row)) row.remove();
    });

    elements.forEach((element, index) => {
        if (tbody.children[index] !== element) {
            tbody.insertBefore(element, tbody.children[index] || null);
        }
    });

    fAltRowElements = next;
}

function formatSavedAge(time) {
    const minutes = Math.round((Date.now() - time) / 60000);
    if (!Number.isFinite(minutes) || minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
    return `${Math.round(minutes / 1440)} days ago`;
}

function describeFAltStatus(search, shown = null) {
    const sections = search.sections.filter((section) => !section.invalid);
    if (!sections.length) return "";

    const count = sections.reduce((sum, section) => sum + section.products.length, 0);
    const pending = sections.reduce((sum, section) => sum + (section.pending || 0), 0);
    const loading = sections.some((section) => section.loading);
    const savedAt = Math.min(
        ...sections
            .filter((section) => section.savedAt && section.products.length)
            .map((section) => section.savedAt)
    );
    // "7 of 10 tyres" while the filter or Available Only hides some.
    const tyres = shown !== null && shown !== count
        ? `${shown} of ${count} tyres`
        : `${count} tyre${count === 1 ? "" : "s"}`;

    if (loading && !count) return "Searching…";
    if (loading) return `${tyres} · saved ${formatSavedAge(savedAt)} · refreshing…`;
    if (pending) return `${tyres} · checking ${pending} more…`;

    if (sections.some((section) => section.error && section.products.length)) {
        return `${tyres} · saved ${formatSavedAge(savedAt)} · live refresh failed`;
    }

    if (search.finishedAt) {
        return `${tyres} · ${((search.finishedAt - search.startedAt) / 1000).toFixed(1)}s`;
    }

    return tyres;
}

function updateFAltStatus(search) {
    const status = document.getElementById("resultsStatus");
    if (!status || !search) return;

    const text = describeFAltStatus(search, countShownFAltProducts());
    if (status.textContent !== text) status.textContent = text;
    status.style.display = text ? "" : "none";
}

// Product rows left visible by the text filter and Available Only, or null
// while neither is on.
function countShownFAltProducts() {
    const keyword = (document.getElementById("searchBar")?.value || "").trim();
    if (!keyword && !fAltAvailableOnly) return null;

    return [...document.querySelectorAll("#resultsTable tbody tr[data-stock]")]
        .filter((row) => row.style.display !== "none")
        .length;
}

/* =========================
   SHARED FILTERS
   ========================= */

function removeOutOfStock(event) {
    // The second click of a desktop double-click would turn it straight
    // off again.
    if (event?.detail > 1 && !isFAltTouchScreen()) return;

    // A toggle: tap again to show every tyre. Remembered so rows that
    // stream in afterwards are filtered too.
    fAltAvailableOnly = !fAltAvailableOnly;
    syncFAltAvailableButton();
    applyFAltRowFilters();
    updateFAltStatus(fAltSearch);
}

function syncFAltAvailableButton() {
    document.getElementById("availableOnlyButton")
        ?.setAttribute("aria-pressed", String(fAltAvailableOnly));
}

function filterTable() {
    const searchBar = document.getElementById("searchBar");
    const keyword = searchBar?.value.toLowerCase().trim() || "";

    // Tyres Tinder uses grouped rows with rowspans. Re-rendering the matching
    // data keeps every brand cell and rowspan valid after searches like "runflat".
    if (
        document.body.classList.contains("tinder-page") &&
        Object.keys(savedTinderResults).length
    ) {
        applyTinderTextFilter(keyword);
        return;
    }

    // Standard row filtering for F Alt Tab.
    applyFAltRowFilters();
    updateFAltStatus(fAltSearch);
}

// Applies both the text filter and Available Only, so neither undoes the other.
function applyFAltRowFilters() {
    const keyword = (document.getElementById("searchBar")?.value || "").toLowerCase().trim();
    const rows = document.querySelectorAll("#resultsTable tbody tr");

    rows.forEach((row) => {
        if (row.dataset.message) {
            row.style.display = "";
            return;
        }

        const brand = (row.dataset.brand || "").toLowerCase();
        const matchesKeyword =
            !keyword ||
            brand.includes(keyword) ||
            [...row.cells].some((cell) => cell.textContent.toLowerCase().includes(keyword));
        const inStock = !fAltAvailableOnly || isAvailableStock(row.dataset.stock || "");

        row.style.display = matchesKeyword && inStock ? "" : "none";
    });

    showFAltHiddenNote(keyword);
}

function showFAltHiddenNote(keyword) {
    const tbody = document.querySelector("#resultsTable tbody");
    const products = [...(tbody?.querySelectorAll("tr[data-stock]") || [])];
    document.getElementById("faltHiddenNote")?.remove();
    if (!products.length || products.some((row) => row.style.display !== "none")) return;

    const why = keyword
        ? `None of these ${products.length} tyres match the filter “${escapeHtml(keyword)}”${fAltAvailableOnly ? " and are in stock" : ""}.`
        : `None of these ${products.length} tyres are in stock.`;
    tbody.insertAdjacentHTML("beforeend", `<tr id="faltHiddenNote" data-message="info"><td colspan="5">${why}
        <button type="button" onclick="showAllFAltRows()">Show all</button></td></tr>`);
}

function showAllFAltRows() {
    const searchBar = document.getElementById("searchBar");
    if (searchBar) searchBar.value = "";
    fAltAvailableOnly = false;
    syncFAltAvailableButton();
    applyFAltRowFilters();
    updateFAltStatus(fAltSearch);
}

/* =========================
   PHONES AND TABLETS
   allaround.css shows result cards and keeps the search card at the top of
   the screen for FALT_BAR_QUERY. Keep the two in step.
   ========================= */

const FALT_BAR_QUERY = "screen and (max-width: 740px), screen and (max-height: 500px) and (pointer: coarse)";
const FALT_SIZE_INPUT_IDS = ["skuInput", "skuInput2"];

// Where the last tap landed (see keyboardClosedByTap).
let fAltLastTap = { target: null, at: 0 };

function matchesFAltMedia(query) {
    return !!window.matchMedia && window.matchMedia(query).matches;
}

function isFAltTouchScreen() {
    return matchesFAltMedia("(pointer: coarse)");
}

function isFAltTouchOnly() {
    return isFAltTouchScreen() && !matchesFAltMedia("(any-pointer: fine)");
}

function usesFAltPhoneBar() {
    return matchesFAltMedia(FALT_BAR_QUERY);
}

// Phones close the keyboard after a search so it does not cover the
// results. Wider touch screens (an iPad, maybe with a keyboard case) keep
// focus in the size box, as desktop does.
function closesFAltKeyboard() {
    return isFAltTouchScreen() && usesFAltPhoneBar();
}

function closeFAltKeyboard() {
    const active = document.activeElement;
    if (closesFAltKeyboard() && FALT_SIZE_INPUT_IDS.includes(active?.id)) {
        active.blur();
    }
}

// A new search started while scrolled down the old cards: go back to the
// first card, just below the sticky search card.
function revealFAltResultsOnPhone() {
    const bar = document.querySelector(".price-checker-page .controls-card");
    const results = document.querySelector(".price-checker-page .results-card");
    if (!bar || !results || !usesFAltPhoneBar()) return;

    const top = results.getBoundingClientRect().top + window.scrollY - bar.offsetHeight - 8;
    if (window.scrollY > top) window.scrollTo(0, Math.max(0, top));
}

// The status chip sits in the sticky search card on phones, so it stays in
// view while the cards scroll, and beside the results heading elsewhere.
function placeFAltStatusChip() {
    const status = document.getElementById("resultsStatus");
    const bar = document.querySelector(".price-checker-page .controls-card");
    const home = document.querySelector(".price-checker-page .results-card .section-heading");
    if (!status || !bar || !home) return;

    const target = usesFAltPhoneBar() ? bar : home;
    if (status.parentElement !== target) target.appendChild(status);
}

// Shorter placeholders where the search card is narrow, so they are not cut
// off. The HTML placeholder is kept for wider screens.
function placeFAltPlaceholders() {
    const narrow = usesFAltPhoneBar();

    document.querySelectorAll("input[data-phone-placeholder]").forEach((input) => {
        input.dataset.widePlaceholder ??= input.placeholder;
        input.placeholder = narrow ? input.dataset.phonePlaceholder : input.dataset.widePlaceholder;
    });
}

// True when the size box lost focus because the user tapped a control or a
// result (Search, Add Tyre, an SKU, another field). That tap does its own
// thing, so the Done search below must not run or replace the results under
// the finger. The iPhone keyboard's Done button is not a tap on the page.
function keyboardClosedByTap(input) {
    const { target, at } = fAltLastTap;
    if (!target || input.contains(target) || Date.now() - at > 800) return false;

    // Moving between the Tinder size boxes keeps the keyboard open.
    if (FALT_SIZE_INPUT_IDS.includes(target.id)) return false;

    return !!target.closest?.("#resultsTable, button, a, input, select, textarea, label, [onclick]");
}

// iPhone number pads have no return key: Done only closes the keyboard, so
// the size box losing focus is the cue to search. Nothing happens if focus
// has come back to the box (or the whole page lost focus), or if the text
// is what was last searched (Enter, Search or an earlier Done). Every blur
// counts, not just "change", which only fires for a box edited since it was
// last focused.
function handleSkuInputBlur(event) {
    const input = event.currentTarget;
    if (!isFAltTouchScreen() || keyboardClosedByTap(input)) return;

    window.setTimeout(() => {
        if (document.activeElement === input || !document.hasFocus()) return;

        const text = input.value.trim();
        if (text && text !== fAltLastSearchText) checkPrices({ copyLink: false });
    }, 150);
}

// Tyres Tinder: the same for the two size boxes, once both sizes are filled
// in. Moving on to the other size box is not a search.
function handleTinderSizeBlur(event) {
    if (!isFAltTouchScreen() || keyboardClosedByTap(event.currentTarget)) return;

    window.setTimeout(() => {
        if (FALT_SIZE_INPUT_IDS.includes(document.activeElement?.id) || !document.hasFocus()) return;

        const front = document.getElementById("skuInput")?.value.trim() || "";
        const rear = document.getElementById("skuInput2")?.value.trim() || "";
        const key = `${front}|${rear}`;

        if (tinderSizeKey(front) && tinderSizeKey(rear) && key !== tinderLastSearchKey) Tinder();
    }, 150);
}

// Keyboard focus moving back up the cards would stop under the sticky
// search card, out of sight: nudge the page so it shows below the card.
// (scroll-padding would do this too, but it also scrolls the page every
// time the size or filter box in the card gets focus.)
function keepFAltFocusBelowBar(event) {
    const bar = document.querySelector(".price-checker-page .controls-card");
    if (!bar || !usesFAltPhoneBar()) return;

    window.requestAnimationFrame(() => {
        const barBottom = bar.getBoundingClientRect().bottom;
        const top = event.target.getBoundingClientRect().top;
        if (top < barBottom + 8) window.scrollBy(0, top - barBottom - 8);
    });
}

// The filter applies as you type; its Done/Enter key just closes the keyboard.
function handleFilterEnter(event) {
    if (event.key === "Enter" && isFAltTouchScreen()) event.currentTarget.blur();
}

function onFAltMediaChange(query, listener) {
    const list = window.matchMedia?.(query);
    if (list?.addEventListener) list.addEventListener("change", listener);
    else list?.addListener?.(listener);
}

// The size box opens the number pad. ABC swaps it for the full keyboard, for
// SKUs with letters, and 123 swaps it back.
function toggleFAltKeyboard(button) {
    const input = document.getElementById("skuInput");
    const letters = input.inputMode !== "text";
    input.inputMode = letters ? "text" : "numeric";
    if (letters) input.removeAttribute("pattern");
    else input.setAttribute("pattern", "[0-9]*");
    button.textContent = letters ? "123" : "ABC";
    button.setAttribute("aria-label", letters ? "Use the number pad" : "Use the letter keyboard");
    // The iPhone only changes keyboard when the box is entered again.
    input.blur();
    input.focus();
}

function wireFAltPhoneLayout() {
    document.addEventListener("pointerdown", (event) => {
        fAltLastTap = { target: event.target, at: Date.now() };
    }, true);

    // A touch that turns into a scroll was not a tap on anything.
    document.addEventListener("pointercancel", () => {
        fAltLastTap = { target: null, at: 0 };
    }, true);

    if (document.body.classList.contains("price-checker-page")) {
        document.getElementById("skuInput")?.addEventListener("blur", handleSkuInputBlur);
        document.getElementById("resultsTable")?.addEventListener("focusin", keepFAltFocusBelowBar);

        placeFAltStatusChip();
        onFAltMediaChange(FALT_BAR_QUERY, placeFAltStatusChip);
    }

    if (document.body.classList.contains("tinder-page")) {
        FALT_SIZE_INPUT_IDS.forEach((id) => {
            document.getElementById(id)?.addEventListener("blur", handleTinderSizeBlur);
        });
    }

    placeFAltPlaceholders();
    onFAltMediaChange(FALT_BAR_QUERY, placeFAltPlaceholders);

    document.getElementById("searchBar")?.addEventListener("keydown", handleFilterEnter);
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", wireFAltPhoneLayout);
} else {
    wireFAltPhoneLayout();
}
