/* Tempe Order Check: Jarvis mode.
   A second look for the same board: three boxes (not ordered, ordered, completed) under
   one big tyre. Every job is one block of its tread, in the colour of its status.
   PCs show the boxes side by side; on phones each box is a card you throw left or right,
   and the tyre rolls with it.
   It only draws. order-check.js owns the data and hands it over with update(). */
(() => {
  "use strict";
  const R = window.OrderRules;
  const FONT = "https://fonts.googleapis.com/css2?family=Saira:wdth,wght@75..125,400..800&display=swap";
  const SWIPED_KEY = "orderCheck.jarvis.swiped";
  const THIRD = (Math.PI * 2) / 3;     // on phones each box owns a third of the tyre

  const BOXES = [
    { id: "todo", name: "Not ordered", groups: [["hot", "To order"], ["checking", "Checking"], ["waiting", "Waiting"]],
      empty: "Nothing left to order." },
    { id: "ordered", name: "Ordered", groups: [["unpicked", "Not picked"], ["picked", "Picked"], ["cleared", "Marked OK"]],
      empty: "No ordered jobs right now." },
    { id: "done", name: "Completed", groups: [["done", "Completed"]],
      empty: "Nothing completed yet. A job lands here when the picking page or COSTAR says Completed." },
  ];
  // Same colours as jarvis.css (canvas can't read custom properties cheaply).
  const COLOR = { hot: [255, 77, 82], checking: [143, 163, 160], waiting: [205, 182, 113], unpicked: [255, 154, 60], late: [255, 154, 60], picked: [53, 220, 203], cleared: [116, 170, 162], done: [198, 210, 207] };
  const STAGE = { hot: 0, checking: 0, waiting: 0, unpicked: 1, late: 1, picked: 2, cleared: 2, done: 3 };
  const FIX_HOW = {
    shop: "Ship Via is blank. Set it to SHOP so the slip can print.",
    date: "The order date is in the past. The slip only prints when it says today.",
    waiting: "SHOP and the date are right but no slip has printed. Tick Customer Waiting.",
  };
  const groupOf = (state) => (state === "late" ? "unpicked" : state);

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + "s"}`;
  function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  function clock(stamp, today) {   // "2026-10-02 14:56" → "14:56", or the day when it wasn't today
    const day = String(stamp || "").slice(0, 10);
    return !day || day === today ? String(stamp || "").slice(11, 16) : R.friendlyDate(day, today);
  }
  function age(since, now, today) {
    const min = Math.max(0, Math.round((now - since) / 60000));
    const iso = R.isoOf(new Date(since));
    if (iso !== today) return `since ${R.friendlyDate(iso, today)}`;
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
  }

  // ------------------------------------------------------------ the tyre

  function makeTyre(band, onPick, onHover) {
    const tread = band.querySelector(".j-tread"), bloom = band.querySelector(".j-bloom");
    const g = tread.getContext("2d"), glow = bloom.getContext("2d");
    const BLOOM = 0.2, BELOW = 90;     // the canvas reaches below the band, behind the boxes
    const LUGS = [[0.74, 1, 0.5], [0.33, 0.67, 0.78], [0, 0.26, 0.96]];   // back rib, centre rib, shoulder
    let W = 0, H = 0, dpr = 1, geo = null, deck = false, count = 0, starts = [0, 0, 0];
    let lists = [[], [], []];
    const slots = new Map(), place = new Map(), spark = new Map(), lift = new Map();
    const api = { roll: 0, hover: "", calm: false, sweepAt: 0 };

    function measure(cols) {
      const rect = band.getBoundingClientRect();
      if (!rect.width) return false;
      W = rect.width; H = rect.height; dpr = Math.min(2, window.devicePixelRatio || 1);
      tread.width = Math.round(W * dpr); tread.height = Math.round((H + BELOW) * dpr);
      tread.style.height = `${H + BELOW}px`;
      bloom.width = Math.round(W * BLOOM); bloom.height = Math.round((H + BELOW) * BLOOM);
      bloom.style.height = `${H + BELOW}px`;
      deck = !cols;
      const rise = H * (deck ? 0.42 : 0.4), top = rise + 6, side = 9;
      const sag = Math.max(18, H - top - side - 4), half = W / 2;
      const radius = (half * half + sag * sag) / (2 * sag), sky = -H * 1.9;
      geo = { cx: half, top, radius, cy: top + radius, sky, q: 1 / (1 - rise / (top - sky)) - 1, side };
      geo.colsX = cols ? cols.map((c) => [c.left - rect.left, c.width]) : null;
      assign();
      return true;
    }
    // Gives every job its block. PCs: each box's jobs start above that box. Phones: a third of the tyre each.
    function assign() {
      if (!geo) return;
      slots.clear(); place.clear();
      const most = Math.max(1, ...lists.map((l) => l.length));
      if (deck) {
        const px = clamp((W - 28) / most, 5, 18);
        const per = Math.round((THIRD * geo.radius) / px);
        count = per * 3; geo.pitch = (Math.PI * 2) / count;
        starts = lists.map((l, i) => i * per - Math.floor(l.length / 2));
      } else {
        const width = Math.min(...geo.colsX.map((c) => c[1]));
        geo.pitch = clamp(width / most, 4, 19) / geo.radius; count = 0;
        starts = geo.colsX.map(([x]) => Math.ceil(Math.asin(clamp((x - geo.cx) / geo.radius, -1, 1)) / geo.pitch));
      }
      lists.forEach((list, i) => list.forEach((job, n) => {
        const k = count ? (((starts[i] + n) % count) + count) % count : starts[i] + n;
        slots.set(k, job); place.set(job.doc, k);
      }));
    }
    const slotAt = (k) => slots.get(count ? ((k % count) + count) % count : k);

    function point(angle, r, u) {
      const p = 1 / (1 + u * geo.q);
      return [geo.cx + Math.sin(angle) * r * p, geo.sky + (geo.cy - Math.cos(angle) * r - geo.sky) * p];
    }
    function quad(ctx, a, b, c, d) { ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.lineTo(c[0], c[1]); ctx.lineTo(d[0], d[1]); ctx.closePath(); }
    const skew = (u) => Math.abs(u - 0.5) * 1.5 * geo.pitch;    // the V of a directional tread

    function draw(now) {
      if (!geo) return false;
      g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H + BELOW);
      glow.setTransform(BLOOM, 0, 0, BLOOM, 0, 0); glow.clearRect(0, 0, W, H + BELOW);
      const { radius, pitch, side } = geo;
      const reach = Math.asin(clamp((W / 2 + 40) / (radius * 0.8), 0, 0.98));
      const from = Math.floor((-reach - api.roll) / pitch), to = Math.ceil((reach - api.roll) / pitch);
      const gap = Math.max(0.36, 0.5 - 1.1 / (pitch * radius));
      const beat = api.calm ? 1 : 0.86 + 0.14 * Math.sin(now / 420);
      const sweep = (now - api.sweepAt) / 1100;
      let moving = sweep < 1;

      g.lineWidth = 1;
      // Sidewall: the moulded serrations under the shoulder. They turn with the tyre.
      g.strokeStyle = "rgba(120, 220, 206, 0.14)";
      g.beginPath();
      for (let k = from; k <= to; k++) {
        const a = k * pitch + api.roll, s = Math.sin(a), c = Math.cos(a);
        g.moveTo(geo.cx + s * (radius - side - 12), geo.cy - c * (radius - side - 12));
        g.lineTo(geo.cx + s * (radius - side - 26), geo.cy - c * (radius - side - 26));
      }
      g.stroke();
      for (const [d, alpha] of [[5, 0.34], [31, 0.2], [34, 0.1], [72, 0.12]]) {
        g.strokeStyle = `rgba(120, 220, 206, ${alpha})`;
        g.beginPath(); g.arc(geo.cx, geo.cy, radius - side - d, -Math.PI / 2 - reach, -Math.PI / 2 + reach); g.stroke();
      }

      for (let k = from; k <= to; k++) {
        const job = slotAt(k), a = k * pitch + api.roll;
        const a0 = a - pitch * gap, a1 = a + pitch * gap;
        let rgb = null, hot = 1, up = 0;
        if (job) {
          rgb = COLOR[job.state];
          if (job.state === "hot" || job.state === "late") hot = beat;
          const want = api.hover === job.doc ? 1 : 0, have = lift.get(job.doc) || 0;
          if (Math.abs(want - have) > 0.01) { lift.set(job.doc, have + (want - have) * 0.25); moving = true; }
          else if (want) lift.set(job.doc, 1); else lift.delete(job.doc);
          up = (lift.get(job.doc) || 0) * 9;
          const lit = spark.get(job.doc);
          if (lit) {
            const left = 1 - (now - lit) / 1800;
            if (left <= 0) spark.delete(job.doc); else { moving = true; up += left * 7; rgb = rgb.map((v) => v + (255 - v) * left); }
          }
        }
        const pass = sweep < 1 ? Math.max(0, 1 - Math.abs(a / reach - (sweep * 2.6 - 1.3)) * 4) : 0;
        const r = radius + up;
        for (const [u0, u1, alpha] of LUGS) {
          quad(g, point(a0 + skew(u0), r, u0), point(a1 + skew(u0), r, u0), point(a1 + skew(u1), r, u1), point(a0 + skew(u1), r, u1));
          if (rgb) {
            g.fillStyle = `rgba(${rgb.map((v) => Math.round(v + (255 - v) * pass * 0.6)).join(",")}, ${alpha * hot})`; g.fill();
          } else {
            g.fillStyle = `rgba(22, 29, 29, ${0.55 + 0.4 * alpha})`; g.fill();
            g.strokeStyle = `rgba(96, 190, 178, ${0.2 * alpha + pass * 0.6})`; g.stroke();
          }
        }
        const f0 = a0 + skew(0), f1 = a1 + skew(0);
        quad(g, point(f0, r, 0), point(f1, r, 0), point(f1, radius - side, 0), point(f0, radius - side, 0));
        g.fillStyle = rgb ? `rgba(${rgb.map((v) => Math.round(v * 0.42)).join(",")}, 0.95)` : "rgb(10, 15, 15)"; g.fill();
        // The edge light of the logo's blades, along the shoulder.
        const e0 = point(f0, r, 0), e1 = point(f1, r, 0);
        g.strokeStyle = rgb ? `rgba(${rgb.map((v) => Math.round(v + (255 - v) * 0.62)).join(",")}, ${hot})` : `rgba(69, 204, 194, ${0.3 + pass * 0.7})`;
        g.lineWidth = rgb ? 1.6 : 1; g.beginPath(); g.moveTo(e0[0], e0[1]); g.lineTo(e1[0], e1[1]); g.stroke(); g.lineWidth = 1;
        if (rgb) {
          quad(glow, point(f0, r + 2, 0), point(f1, r + 2, 0), point(a1 + skew(1), r, 1), point(a0 + skew(1), r, 1));
          glow.fillStyle = `rgba(${rgb.map(Math.round).join(",")}, ${0.75 * hot})`; glow.fill();
        }
      }
      return moving;
    }

    function jobUnder(event) {
      if (!geo) return null;
      const box = tread.getBoundingClientRect();
      const x = event.clientX - box.left, y = event.clientY - box.top;
      const a = Math.asin(clamp((x - geo.cx) / (geo.radius * 0.93), -1, 1));
      const front = geo.cy - Math.cos(a) * geo.radius;
      if (y > front + geo.side + 4 || y < front - geo.top) return null;
      return slotAt(Math.round((a - api.roll) / geo.pitch - 0.45)) || null;
    }
    band.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") { const j = jobUnder(e); band.style.cursor = j ? "pointer" : ""; onHover(j ? j.doc : ""); } });
    band.addEventListener("pointerleave", () => onHover(""));
    band.addEventListener("click", (e) => { const j = jobUnder(e); if (j) onPick(j.doc); });

    return Object.assign(api, {
      measure, draw,
      set(next) { lists = next; assign(); },
      flash(doc) { spark.set(doc, performance.now()); },
      get pulsing() { return lists.some((l) => l.some((j) => j.state === "hot" || j.state === "late")); },
    });
  }

  // ------------------------------------------------------------ the page

  function ring(state, initials) {
    const lit = STAGE[state], len = 100 / 3 - 5;
    const arcs = [0, 1, 2].map((i) => `<circle class="${i < lit ? "is-lit" : ""}" cx="24" cy="24" r="20.5" pathLength="100" stroke-dasharray="${len} ${100 - len}" stroke-dashoffset="${-(i * 100) / 3 - 2.5}"/>`).join("");
    return `<span class="j-ring"><svg viewBox="0 0 48 48" aria-hidden="true">${arcs}</svg><b>${esc(initials)}</b></span>`;
  }

  function create(host, hooks) {
    if (!document.querySelector("link[data-jarvis-font]")) {
      const link = document.createElement("link");
      link.rel = "stylesheet"; link.href = FONT; link.dataset.jarvisFont = "";
      document.head.append(link);
    }
    host.innerHTML = `
      <div class="j-head">
        <img class="j-mark" src="pinad-mark.webp?v=1.7.0" width="408" height="896" alt="PINAD">
        <h1 class="j-say" aria-live="polite"></h1>
        <div class="j-tools">
          <input class="j-q" id="jarvisSearch" type="search" placeholder="Doc #, customer or comment" aria-label="Find a job" autocomplete="off">
          <button type="button" class="j-btn j-find" data-j="find" aria-label="Find a job" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 21 21"/></svg></button>
          <button type="button" class="j-btn j-refresh" data-j="refresh"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.5-5.8M20 3v5h-5"/></svg><span>Refresh</span></button>
          <button type="button" class="j-btn j-sound" data-j="sound" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path class="j-wave" d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11"/><path class="j-mute" d="m16 9.5 5 5m0-5-5 5"/></svg><span>Sound</span></button>
          <button type="button" class="j-btn" data-j="exit"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg><span>Classic board</span></button>
        </div>
        <p class="j-feed"></p>
        <nav class="j-people" aria-label="Salesperson"></nav>
      </div>
      <p class="j-problem" role="status" hidden></p>
      <div class="j-band" aria-hidden="true"><canvas class="j-bloom"></canvas><canvas class="j-tread"></canvas></div>
      <div class="j-deck">${BOXES.map((b) => `
        <section class="j-box" id="jbox-${b.id}" data-box="${b.id}" aria-labelledby="jname-${b.id}"><div class="j-in">
          <div class="j-top"><span class="j-n">0</span><div><h2 id="jname-${b.id}">${b.name}</h2><div class="j-chips"></div></div></div>
          <div class="j-scroll"><ol class="j-list"></ol><p class="j-empty" hidden></p><p class="j-out" hidden></p></div>
        </div></section>`).join("")}
      </div>
      <div class="j-tabs" role="tablist" aria-label="Boxes">${BOXES.map((b, i) => `<button type="button" role="tab" data-tab="${i}" id="jtab-${b.id}" aria-controls="jbox-${b.id}"><b>0</b> ${b.name}</button>`).join("")}</div>`;

    const $ = (sel) => host.querySelector(sel);
    const band = $(".j-band"), deckEl = $(".j-deck");
    const boxEls = [...host.querySelectorAll(".j-box")], tabs = [...host.querySelectorAll("[data-tab]")];
    const narrow = matchMedia("(max-width: 899px)"), still = matchMedia("(prefers-reduced-motion: reduce)");
    const open = new Set(), filter = {}, nodes = new Map(), lastBox = new Map();
    let model = null, shown = false, viewKey = "", jobs = [[], [], []], lastRead = "";
    const quiet = () => still.matches || (model && model.calm);   // no show: reduced motion, or the RDP board

    const tyre = makeTyre(band, (doc) => goTo(doc), (doc) => hover(doc));

    // ---------------------------------------------------------- one animation loop

    let raf = 0, timer = 0;
    const boot = { from: 0, at: 0 };
    function wake() { clearTimeout(timer); timer = 0; if (!raf && shown) raf = requestAnimationFrame(frame); }
    function frame(now) {
      raf = 0;
      if (!shown) return;
      let moving = stepDeck(now);
      let extra = 0;
      if (boot.at) {
        const t = clamp((now - boot.at) / 2200, 0, 1);
        extra = boot.from * Math.pow(1 - t, 4);
        if (t >= 1) boot.at = 0; else moving = true;
      }
      tyre.roll = (deck.on ? -(deck.turn + deck.pull()) * THIRD : 0) + extra;
      if (tyre.draw(now)) moving = true;
      if (moving) raf = requestAnimationFrame(frame);
      else if (!quiet() && !deck.on && tyre.pulsing) timer = setTimeout(wake, 60);   // PCs: the slow glow of urgent blocks
    }

    // ---------------------------------------------------------- phones: throw the boxes

    const deck = {
      on: false, i: 0, turn: 0, x: 0, v: 0, target: null, tilt: 1, dragging: false, last: 0,
      width() { return deckEl.clientWidth || 1; },
      pull() { return clamp(-this.x / this.width(), -1, 1); },   // −1…1: how far towards the next box
    };
    const wrap = (i) => ((i % 3) + 3) % 3;

    function pose() {
      if (!deck.on) { for (const el of boxEls) { el.style.transform = ""; el.style.zIndex = ""; el.style.opacity = ""; } return; }
      const p = Math.min(1, Math.abs(deck.x) / (deck.width() * 0.9));
      const under = wrap(deck.i + (deck.x > 0 ? -1 : 1));
      boxEls.forEach((el, k) => {
        if (k === deck.i) {
          const turn = still.matches ? 0 : (deck.x / deck.width()) * 13 * deck.tilt;
          el.style.transform = `translate3d(${deck.x}px, ${Math.abs(deck.x) * 0.05}px, 0) rotate(${turn}deg)`;
          el.style.zIndex = 3; el.style.opacity = 1;
        } else {
          const near = k === under ? 1 : 0;
          const back = near ? 1 - p : 2 - p;
          el.style.transform = `translate3d(0, ${back * 9}px, 0) scale(${1 - back * 0.045})`;
          el.style.zIndex = near ? 2 : 1; el.style.opacity = near ? 1 : 0.6;
        }
      });
    }
    function settle() {   // only the front box can be reached by keyboard and screen readers
      boxEls.forEach((el, k) => { el.inert = deck.on && k !== deck.i; });
      tabs.forEach((el, k) => { el.setAttribute("aria-selected", String(k === deck.i)); el.tabIndex = k === deck.i ? 0 : -1; });
    }
    function throwBox(dir, speed) {    // dir 1 = to the next box (the card leaves to the left)
      deck.target = -dir * deck.width() * 1.3; deck.v = speed || -dir * 900; deck.last = 0;
      wake();
    }
    function stepDeck(now) {
      if (!deck.on || deck.target === null) return deck.dragging;
      const dt = deck.last ? Math.min(0.032, (now - deck.last) / 1000) : 1 / 60;
      deck.last = now;
      const out = deck.target !== 0;
      if (still.matches) deck.x = deck.target;
      else {
        const k = out ? 70 : 260, c = out ? 13 : 24;
        deck.v += (-k * (deck.x - deck.target) - c * deck.v) * dt;
        deck.x += deck.v * dt;
      }
      if (out && Math.abs(deck.x) >= deck.width() * 1.12) {
        const dir = deck.x < 0 ? 1 : -1;
        deck.i = wrap(deck.i + dir); deck.turn += dir; deck.x = 0; deck.v = 0; deck.target = null;
        settle();
      } else if (!out && Math.abs(deck.x) < 0.4 && Math.abs(deck.v) < 8) { deck.x = 0; deck.v = 0; deck.target = null; }
      pose();
      return deck.target !== null || deck.dragging;
    }
    function showBox(i) {
      if (!deck.on || i === deck.i || deck.target) return;
      deck.tilt = 1; deck.x = 0;
      throwBox(wrap(i - deck.i) === 1 ? 1 : -1);
    }

    let grab = null, dragged = false;
    deckEl.addEventListener("pointerdown", (e) => {
      dragged = false;
      if (!deck.on || deck.target || e.button) return;
      const rect = deckEl.getBoundingClientRect();
      grab = { id: e.pointerId, x: e.clientX, y: e.clientY, base: 0, path: [], low: e.clientY > rect.top + rect.height * 0.6 };
    });
    deckEl.addEventListener("pointermove", (e) => {
      if (!grab || e.pointerId !== grab.id) return;
      const dx = e.clientX - grab.x, dy = e.clientY - grab.y;
      if (!deck.dragging) {
        if (Math.abs(dx) < 9 && Math.abs(dy) < 9) return;
        if (Math.abs(dx) < Math.abs(dy) * 1.2) { grab = null; return; }   // a scroll, not a throw
        deck.dragging = dragged = true; deck.target = null; deck.tilt = grab.low ? -1 : 1;
        grab.x += Math.sign(dx) * 9; grab.base = deck.x;
        try { deckEl.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
        host.classList.add("is-dragging");
      }
      grab.path = grab.path.filter((s) => e.timeStamp - s[0] < 110); grab.path.push([e.timeStamp, e.clientX]);
      deck.x = grab.base + e.clientX - grab.x;
      pose(); wake();
    });
    function release(e) {
      if (!grab || e.pointerId !== grab.id) return;
      const path = grab.path, a = path[0], z = path[path.length - 1];     // the last tenth of a second
      const v = a && z[0] > a[0] && e.timeStamp - z[0] < 90 ? (z[1] - a[1]) / (z[0] - a[0]) : 0;
      grab = null;
      if (!deck.dragging) return;
      deck.dragging = false; host.classList.remove("is-dragging");
      const far = Math.abs(deck.x) > deck.width() * 0.3;
      const flick = Math.abs(v) > 0.28 && Math.abs(deck.x) > 14 && Math.sign(v) === Math.sign(deck.x);
      if (e.type === "pointerup" && (far || flick)) {
        throwBox(deck.x < 0 ? 1 : -1, clamp(v * 1000, -2600, 2600) || undefined);
        try { localStorage.setItem(SWIPED_KEY, "1"); if (navigator.vibrate) navigator.vibrate(8); } catch { /* not available */ }
      } else { deck.target = 0; deck.v = v * 1000; deck.last = 0; wake(); }
    }
    deckEl.addEventListener("pointerup", release);
    deckEl.addEventListener("pointercancel", release);
    deckEl.addEventListener("click", (e) => { if (dragged) { dragged = false; e.preventDefault(); e.stopPropagation(); } }, true);

    // The first time on a phone, the front box leans over once to show it can be thrown.
    function hint() {
      let seen = "1";
      try { seen = localStorage.getItem(SWIPED_KEY); } catch { /* storage blocked */ }
      if (!deck.on || seen || quiet()) return;
      setTimeout(() => {
        if (!shown || deck.dragging || deck.target || grab) return;
        deck.tilt = 1; deck.v = -760; deck.target = 0; deck.last = 0; wake();
      }, 2700);
    }

    // The logo strikes in the middle of the screen, then takes its place at the top left.
    function entrance() {
      const mark = $(".j-mark"), at = mark.getBoundingClientRect(), all = host.getBoundingClientRect();
      if (!at.height) return;
      const big = Math.min(all.height * 0.56, 460) / at.height;
      const x = all.left + all.width / 2 - at.left - at.width / 2, y = all.top + all.height * 0.46 - at.top - at.height / 2;
      mark.animate([
        { transform: `translate(${x}px, ${y}px) scale(${big * 1.12})`, opacity: 0, filter: "brightness(5)" },
        { transform: `translate(${x}px, ${y}px) scale(${big})`, opacity: 1, filter: "brightness(2.2)", offset: 0.16 },
        { transform: `translate(${x}px, ${y}px) scale(${big * 0.98})`, opacity: 1, filter: "brightness(1)", offset: 0.46, easing: "cubic-bezier(.7,0,.15,1)" },
        { transform: "none", opacity: 1, filter: "brightness(1)" },
      ], { duration: 1500, easing: "ease-out" });
      for (const el of host.querySelectorAll(".j-say, .j-feed, .j-people, .j-tools, .j-tabs")) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: 900, fill: "backwards" });
    }

    // ---------------------------------------------------------- layout

    let queued = 0;
    function layout() {
      queued = 0;
      if (!shown) return;
      const was = deck.on;
      deck.on = narrow.matches;
      host.classList.toggle("is-deck", deck.on);
      if (was !== deck.on) { deck.x = 0; deck.target = null; deck.dragging = false; grab = null; if (model) setText($(".j-say"), brief(jobs.flat())); }
      pose(); settle();
      tyre.measure(deck.on ? null : boxEls.map((el) => { const b = el.getBoundingClientRect(); return { left: b.left, width: b.width }; }));
      wake();
    }
    const relayout = () => { if (!queued) queued = requestAnimationFrame(layout); };
    new ResizeObserver(relayout).observe(host);
    new ResizeObserver(relayout).observe(band);
    narrow.addEventListener("change", relayout);

    // ---------------------------------------------------------- jobs

    function sorted(list) {
      const by = {
        todo: () => 0,       // the board's own order: red first, then by date
        ordered: (a, b) => (a.b.since ? 0 : 1) - (b.b.since ? 0 : 1) || (a.b.since || 0) - (b.b.since || 0) || (pickedAt(a.r) < pickedAt(b.r) ? 1 : -1),
        done: (a, b) => (a.b.at < b.b.at ? 1 : a.b.at > b.b.at ? -1 : 0),
      };
      return BOXES.map((box) => list.filter((j) => j.b.box === box.id).sort(by[box.id]));
    }
    function pickedAt(r) { return (r.slips || []).reduce((max, s) => ((s.pickedAt || "") > max ? s.pickedAt : max), ""); }

    function saying(j) {   // [main line, class, short status on the right]
      const { r, b } = j, today = model.today;
      const tyres = r.summary ? r.summary.headline + (r.summary.more ? `, +${plural(r.summary.more, "slip")}` : "") : "";
      if (b.state === "hot") return [R.shortFixes(r).join(", "), "is-loud", ""];
      if (b.box === "todo") return [r.reason || r.label, "is-state", ""];
      if (b.since) return [tyres, "", `Not picked, ${age(b.since, model.now, today)}`];
      if (b.state === "cleared") return [tyres, "", r.reason || "Marked OK"];
      if (b.state === "picked") {
        const at = pickedAt(r), van = (r.slips || []).find((s) => s.driver && s.driver.length);
        return [tyres, "", at ? `Picked ${clock(at, today)}` : van ? `Shop driver ${String(van.driver[0]).slice(0, 5)}` : "Picked"];
      }
      return [tyres || r.reason || "", "", b.at ? `Completed ${clock(b.at, today)}` : "Completed"];
    }

    function rowHtml(j) {
      const { r, b } = j, row = r.row, [say, cls, right] = saying(j), isOpen = open.has(row.doc);
      const tag = r.helper && r.helper.ref ? `<span class="j-tag">${r.helper.kind === "mobile" ? "Mobile" : "Online"}</span>` : "";
      const main = `<button type="button" class="j-row" aria-expanded="${isOpen}">${ring(b.state, (row.by || "?").toUpperCase())}
        <span class="j-line"><span class="j-name">${esc(row.name || "No name")}</span><span class="j-amt">${esc(hooks.money(row.total))}</span></span>
        <span class="j-what ${cls}">${esc(say)}</span>
        <span class="j-line j-sub"><span>${esc(row.doc)}</span>${tag}<span class="j-note">${esc(row.comment)}</span>${right ? `<span class="j-right">${esc(right)}</span>` : ""}</span></button>`;
      if (!isOpen) return main;
      const lines = [];
      if (b.state === "hot") {
        const how = (r.codes || []).map((c) => FIX_HOW[c]).filter(Boolean);
        lines.push(...(how.length ? how : [r.detail || ""]).filter(Boolean).map((t) => `<p>${esc(t)}</p>`));
      }
      if (row.comment) lines.push(`<p><b>Comment</b> ${esc(row.comment)}</p>`);
      if (row.orderDate && row.orderDate !== model.today) lines.push(`<p><b>Order date</b> ${esc(R.friendlyDate(row.orderDate, model.today))}</p>`);
      for (const s of (r.slips || []).slice().sort((x, y) => (x.time < y.time ? 1 : -1))) {
        const van = Array.isArray(s.driver) && s.driver.length;
        const bits = [`Printed ${clock(s.time, model.today)}`];
        if (s.picked) bits.push(`picked ${clock(s.pickedAt, model.today)}${s.picker ? ` by ${String(s.picker).replace(/^\d+-/, "")}` : ""}`);
        else if (!van) bits.push("not picked yet");
        if (van) bits.push(s.driver.join(", "));
        if (s.progress === "Completed") bits.push(`completed${s.completedAt ? ` ${clock(s.completedAt, model.today)}` : ""}`);
        lines.push(`<p><b>${esc(s.qty)} × ${esc(s.desc || s.sku)}</b> ${esc(s.sku)}${s.bins ? `, bins ${esc(s.bins)}` : ""}<br>${esc(bits.join(", "))}</p>`);
      }
      if (model.canAck && (b.state === "hot" || b.state === "late")) lines.push(`<button type="button" class="j-act" data-j="ack">Mark OK</button>`);
      if (model.canAck && r.status === "ok" && r.label === "Marked OK") lines.push(`<button type="button" class="j-act" data-j="unack">Undo Mark OK</button>`);
      return `${main}<div class="j-more">${lines.join("")}</div>`;
    }

    function hover(doc) {
      if (tyre.hover === doc) return;
      for (const d of [tyre.hover, doc]) { const li = nodes.get(d); if (li) li.classList.toggle("is-hi", d === doc); }
      tyre.hover = doc; wake();
    }
    function goTo(doc) {
      const li = nodes.get(doc);
      if (!li) return;
      li.scrollIntoView({ block: "center", behavior: still.matches ? "auto" : "smooth" });
      li.classList.remove("is-found"); void li.offsetWidth; li.classList.add("is-found");
    }

    // ---------------------------------------------------------- drawing the data

    function brief(all) {
      const n = (state) => all.filter((j) => j.b.state === state).length;
      const hot = n("hot"), late = n("late"), wait = n("unpicked"), who = model.by === "ALL" ? "" : model.by;
      if (!model.ready) return model.waiting || "Waiting for the board on the RDP PC";
      if (model.query.trim()) return all.length ? `${plural(all.length, "job")} found` : "No jobs match that search";
      if (deck.on && (hot || late)) return [who, [hot ? `${hot} to order` : "", late ? `${late} not picked over 1 h` : ""].filter(Boolean).join(", ")].filter(Boolean).join(": ");
      const parts = [];
      if (hot) parts.push(`${plural(hot, "job")} to order`);
      if (late) parts.push(`${late} not picked for over an hour`);
      if (!parts.length) return `Nothing to order${who ? ` for ${who}` : ""}${wait ? `, ${plural(wait, "slip")} waiting to be picked` : ""}`;
      return `${who ? `${who}: ` : ""}${parts.join(", ")}`;
    }
    function setHtml(el, html) { if (el._html !== html) { el._html = html; el.innerHTML = html; } }
    function setText(el, text) { if (el.textContent !== text) el.textContent = text; }

    function update(next) {
      model = next;
      tyre.calm = quiet();
      host.classList.toggle("is-calm", quiet());
      const all = model.rows.map((r) => ({ r, b: R.boxOf(r) }));
      const boxed = all.filter((j) => j.b.box);
      jobs = sorted(boxed);
      const key = JSON.stringify([model.by, model.query, filter]);
      const same = key === viewKey && shown; viewKey = key;

      setText($(".j-say"), brief(boxed));
      setText($(".j-feed"), model.feed.filter(Boolean).join(". "));
      const problem = $(".j-problem");
      problem.hidden = !model.problems.length; setText(problem, model.problems.join(" "));
      const chip = ([by, label, red, warn]) => `<button type="button" data-by="${esc(by)}" aria-pressed="${model.by === by}">${esc(label)}${red ? `<b class="s-hot" aria-label="${red} to order">${red}</b>` : ""}${warn ? `<b class="s-late" aria-label="${warn} not picked">${warn}</b>` : ""}</button>`;
      setHtml($(".j-people"), model.people.map(chip).join(""));
      $(".j-refresh").hidden = !model.canRefresh;
      $(".j-sound").setAttribute("aria-pressed", String(model.sound));
      const q = $(".j-q"); if (document.activeElement !== q && q.value !== model.query) q.value = model.query;

      // Where every visible row is now, so rows that change box can travel there.
      const before = new Map();
      const animate = same && !quiet() && document.visibilityState === "visible";
      if (animate) for (const [doc, li] of nodes) before.set(doc, li.getBoundingClientRect());
      const views = boxEls.map((el) => el.querySelector(".j-scroll").getBoundingClientRect());

      const keep = new Set(), moved = [];
      BOXES.forEach((box, i) => {
        const el = boxEls[i], list = el.querySelector(".j-list"), mine = jobs[i];
        const n = (g) => mine.filter((j) => groupOf(j.b.state) === g).length;
        if (filter[box.id] && !n(filter[box.id])) filter[box.id] = "";
        const rows = filter[box.id] ? mine.filter((j) => groupOf(j.b.state) === filter[box.id]) : mine;
        const count = model.ready ? String(mine.length) : "–";
        for (const node of [el.querySelector(".j-n"), tabs[i].querySelector("b")]) {
          if (node.textContent !== count) { node.textContent = count; if (animate) node.animate([{ transform: "translateY(-0.3em)", opacity: 0.2 }, { transform: "none", opacity: 1 }], { duration: 420, easing: "cubic-bezier(.2,.9,.25,1)" }); }
        }
        const always = box.id === "ordered" ? ["unpicked", "picked"] : box.id === "todo" ? ["hot", "waiting"] : [];
        setHtml(el.querySelector(".j-chips"), box.groups.filter(([g]) => always.includes(g) || (box.groups.length > 1 && n(g)))
          .map(([g, name]) => `<button type="button" class="s-${g}" data-filter="${g}" aria-pressed="${filter[box.id] === g}"><i></i>${name} <b>${n(g)}</b></button>`).join(""));
        rows.forEach((j, at) => {
          const doc = j.r.row.doc;
          let li = nodes.get(doc);
          if (!li) { li = document.createElement("li"); li.dataset.doc = doc; nodes.set(doc, li); if (animate) li.animate([{ opacity: 0 }, { opacity: 1 }], 500); }
          li.className = `j-job s-${j.b.state}${tyre.hover === doc ? " is-hi" : ""}`;
          setHtml(li, rowHtml(j));
          if (list.children[at] !== li) list.insertBefore(li, list.children[at] || null);
          if (lastBox.has(doc) && lastBox.get(doc) !== `${box.id}/${groupOf(j.b.state)}` && same) moved.push(doc);
          keep.add(doc);
        });
        const empty = el.querySelector(".j-empty");
        empty.hidden = mine.length > 0 || !model.ready;
        setText(empty, model.query.trim() ? "No jobs match that search." : box.empty);
      });
      for (const [doc, li] of nodes) if (!keep.has(doc)) { li.remove(); nodes.delete(doc); }
      lastBox.clear();
      jobs.forEach((list, i) => list.forEach((j) => lastBox.set(j.r.row.doc, `${BOXES[i].id}/${groupOf(j.b.state)}`)));

      const rest = all.length - boxed.length, out = boxEls[0].querySelector(".j-out");
      out.hidden = !rest || !model.ready;
      setHtml(out, `${plural(rest, "other job")} need${rest === 1 ? "s" : ""} no order or ${rest === 1 ? "isn't" : "aren't"} checked. <button type="button" data-j="rest">Show on the classic board</button>`);

      if (animate) travel(before, views, new Set(moved));
      if (!quiet()) moved.forEach((doc) => tyre.flash(doc));
      tyre.set(jobs.map((list) => list.map((j) => ({ doc: j.r.row.doc, state: j.b.state }))));
      if (model.readAt !== lastRead) { if (lastRead && !quiet()) tyre.sweepAt = performance.now(); lastRead = model.readAt; }
      wake();
    }

    // Rows slide to their new place. A job that changed box flies over the gap as a copy.
    function travel(before, views, moved) {
      const ease = "cubic-bezier(.3,1.15,.35,1)";
      const seen = (r, v) => r.bottom > v.top && r.top < v.bottom;
      for (const [doc, li] of nodes) {
        const a = before.get(doc);
        if (!a) continue;
        const b = li.getBoundingClientRect(), dx = a.left - b.left, dy = a.top - b.top;
        if (Math.abs(dx) < 2 && Math.abs(dy) < 2) continue;
        const from = views.find((v) => a.left >= v.left - 2 && a.left < v.right), to = views.find((v) => b.left >= v.left - 2 && b.left < v.right);
        if (Math.abs(dx) < 2) { if (from && (seen(a, from) || seen(b, from))) li.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 480, easing: "cubic-bezier(.2,.8,.2,1)" }); continue; }
        if (deck.on || !moved.has(doc) || !from || !to || !seen(a, from)) continue;
        const ghost = li.cloneNode(true);
        ghost.classList.add("j-ghost"); ghost.setAttribute("aria-hidden", "true"); ghost.inert = true;
        const y = clamp(b.top, to.top, Math.max(to.top, to.bottom - b.height));
        ghost.style.cssText = `left:${b.left}px;top:${y}px;width:${b.width}px`;
        host.append(ghost);
        const done = () => { ghost.remove(); li.style.opacity = ""; };
        li.style.opacity = 0;
        ghost.animate([{ transform: `translate(${dx}px, ${a.top - y}px)` }, { transform: "none" }], { duration: 850, easing: ease }).finished.then(done, done);
      }
    }

    // ---------------------------------------------------------- taps and keys

    host.addEventListener("click", (event) => {
      const t = event.target.closest("button");
      if (!t || !host.contains(t)) return;
      const li = t.closest("li"), doc = li && li.dataset.doc;
      if (t.dataset.tab) { showBox(+t.dataset.tab); return; }
      if (t.dataset.by) { hooks.setBy(t.dataset.by); return; }
      if (t.dataset.filter) {
        const id = t.closest(".j-box").dataset.box;
        filter[id] = filter[id] === t.dataset.filter ? "" : t.dataset.filter;
        update(model); boxEls.find((el) => el.dataset.box === id).querySelector(`[data-filter="${t.dataset.filter}"]`)?.focus();
        return;
      }
      if (t.classList.contains("j-row")) {
        if (open.has(doc)) open.delete(doc); else open.add(doc);
        update(model); nodes.get(doc)?.querySelector(".j-row").focus({ preventScroll: true });
        return;
      }
      const act = t.dataset.j;
      if (act === "ack") hooks.ack(doc);
      else if (act === "unack") hooks.unack(doc);
      else if (act === "refresh") hooks.refresh();
      else if (act === "sound") hooks.setSound(!model.sound);
      else if (act === "exit") hooks.exit("");
      else if (act === "rest") hooks.exit("all");
      else if (act === "find") {
        const on = host.classList.toggle("is-finding");
        t.setAttribute("aria-expanded", String(on));
        if (on) $(".j-q").focus(); else if (model.query) { $(".j-q").value = ""; hooks.setQuery(""); }
      }
    });
    $(".j-q").addEventListener("input", (e) => {
      hooks.setQuery(e.target.value);
      const hit = jobs.findIndex((list) => list.length);   // phones: turn to the box that has the match
      if (deck.on && e.target.value.trim() && hit >= 0 && !jobs[deck.i].length) showBox(hit);
    });
    host.addEventListener("pointerover", (e) => { if (e.pointerType === "mouse" && !deck.on && !e.target.closest(".j-band")) hover(e.target.closest("li.j-job")?.dataset.doc || ""); });
    host.addEventListener("focusin", (e) => { const li = e.target.closest("li.j-job"); if (li) hover(li.dataset.doc); });
    document.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!step || !shown || !deck.on || e.target.matches("input, textarea")) return;
      const next = wrap(deck.i + step);
      showBox(next);
      if (e.target.matches("[role=tab]")) tabs[next].focus();
    });

    return {
      update(next) {
        const first = !shown;
        if (first) { shown = true; host.hidden = false; layout(); }
        update(next);
        if (!first) return;
        layout();
        if (!quiet()) {
          boot.from = deck.on ? -THIRD * 1.6 : -0.62; boot.at = performance.now();
          if (deck.on) deckEl.animate([{ opacity: 0, transform: "translateY(60px)" }, { opacity: 1, transform: "none" }], { duration: 700, delay: 760, easing: "cubic-bezier(.16,1,.3,1)", fill: "backwards" });
          else boxEls.forEach((el, i) => el.animate([{ opacity: 0, transform: "translateY(60px)" }, { opacity: 1, transform: "none" }], { duration: 800, delay: 760 + i * 110, easing: "cubic-bezier(.16,1,.3,1)", fill: "backwards" }));
          entrance();
          hint();
        }
        wake();
      },
      hide() { shown = false; host.hidden = true; cancelAnimationFrame(raf); clearTimeout(timer); raf = 0; viewKey = ""; lastBox.clear(); },
      busy(on) { const b = $(".j-refresh"); b.disabled = on; b.classList.toggle("is-busy", on); },
      get shown() { return shown; },
    };
  }

  window.OrderJarvis = { create };
})();
