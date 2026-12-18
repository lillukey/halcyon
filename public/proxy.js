// Halcyon proxy runtime — wires up Scramjet + the controller + a Wisp transport
// and exposes a tiny `window.Halcyon` API the UI drives.
(() => {
  // Base path the app is served under: "" at an origin root (the mirrors, appspot,
  // Pages), or "/<bucket>" when hosted on a sub-path (e.g. a GCS bucket object URL
  // like storage.googleapis.com/<bucket>/). Set via window.HALCYON_BASE in
  // index.html. Everything below — runtime paths, the service-worker scope, and the
  // Scramjet proxy prefix — derives from it, so the SAME build runs at root or on a
  // sub-path. (The SW learns the prefix from the client at init, so setting
  // config.prefix here is enough; see sw.js for the matching importScripts path.)
  const BASE = (self.HALCYON_BASE || "").replace(/\/+$/, "");
  const RUNTIME = {
    sw: BASE + "/sw.js",
    scramjet: BASE + "/scram/scramjet.js",
    controllerApi: BASE + "/scram/controller.api.js",
    controllerInject: BASE + "/scram/controller.inject.js",
    wasm: BASE + "/scram/scramjet.wasm",
    libcurl: BASE + "/scram/libcurl.js",
  };

  // Ad/tracker blocking happens in the service worker (see sw.js) — the only
  // place that can return a *real* network failure (Response.error), which is
  // what actually stops a request rather than faking a response that "succeeds".

  // ---- Discord: hide Nitro/boost/promo UI ("ads") in the proxied window -----
  // Discord serves no third-party display ads — its "ads" are cosmetic premium
  // upsells, hidden with CSS. We pull Disblock-Origin's stylesheet live from our
  // OWN origin (server.js fetches + caches it) and inject it into the framed
  // Discord document. Purely cosmetic, so unlike the YouTube effort it has no
  // dependence on the media transport. Toggle: localStorage halcyon:discordblock.
  const dcEnabled = () => localStorage.getItem("halcyon:discordblock") !== "0";
  const dcGuarded = new WeakSet();
  let dcCssPromise = null;
  const loadDiscordCss = () => {
    // Same-origin fetch (not a proxied path, so the SW passes it through).
    if (!dcCssPromise)
      dcCssPromise = fetch("/discord-adblock.css")
        .then((r) => (r.ok ? r.text() : ""))
        .catch(() => "");
    return dcCssPromise;
  };
  function injectDiscordBlocker(win) {
    if (dcGuarded.has(win) || !dcEnabled()) return;
    dcGuarded.add(win);
    loadDiscordCss().then((css) => {
      if (!css) return;
      try {
        const style = win.document.createElement("style");
        style.id = "halcyon-discord-adblock";
        style.textContent = css;
        (win.document.head || win.document.documentElement).appendChild(style);
        console.log("[halcyon] Discord ad-block CSS injected");
      } catch {}
    });
  }

  // ---- Popup / popunder blocker --------------------------------------------
  // Blocks window.open() calls that aren't tied to a genuine, recent user
  // gesture — the mechanism behind pop-ups, pop-unders and tab-redirect ads
  // (the shared core of AdGuard PopupBlocker, schomery/popup-blocker, PopupOff,
  // etc.). Runs in EVERY proxied frame (incl. ad subframes). Legitimate popups
  // still work: a click/keypress within the last second is treated as consent,
  // so OAuth windows and "open in new tab" you actually clicked go through.
  // Toggle: localStorage halcyon:popupblock (default on).
  const popupsEnabled = () => localStorage.getItem("halcyon:popupblock") !== "0";
  const popupGuarded = new WeakSet();
  function installPopupBlocker(win) {
    if (popupGuarded.has(win)) return;
    popupGuarded.add(win);
    try {
      let lastGesture = 0;
      const mark = () => { lastGesture = Date.now(); };
      // capture:true so we still see the gesture if the page stops propagation.
      ["pointerdown", "mousedown", "keydown", "touchstart"].forEach((t) =>
        win.addEventListener(t, mark, { capture: true, passive: true })
      );
      const realOpen = win.open;
      if (typeof realOpen !== "function") return;
      // A harmless stand-in so blocked callers that chain .focus()/.close()/
      // .postMessage() don't throw and break the page's own logic.
      const stub = () => ({
        closed: true, focus() {}, blur() {}, close() {}, postMessage() {},
        moveTo() {}, resizeTo() {}, document: {}, location: {},
      });
      const wrapped = function open() {
        if (!popupsEnabled() || Date.now() - lastGesture < 1000)
          return realOpen.apply(win, arguments);
        console.log("[halcyon] blocked popup → " + (arguments[0] || "(blank)"));
        return stub();
      };
      try {
        Object.defineProperty(win, "open", {
          value: wrapped, writable: true, configurable: true,
        });
      } catch {
        win.open = wrapped;
      }
    } catch {}
  }

  // ---- "Behind the overlay": remove modal overlays on demand ---------------
  // User-triggered (a toolbar button), like the BehindTheOverlay extension —
  // rips out the dark backdrop + modal that traps you on a page and restores
  // scrolling. Manual on purpose: auto-removing would break legitimate dialogs.
  // Only removes elements that (a) are positioned, (b) cover most of the
  // viewport, and (c) carry an explicit z-index ≥ 1 — i.e. real stacking
  // overlays, not the page's own content root (which rarely sets a z-index).
  function killOverlays(win) {
    if (!win || !win.document) return 0;
    const doc = win.document;
    const W = win.innerWidth || doc.documentElement.clientWidth || 0;
    const H = win.innerHeight || doc.documentElement.clientHeight || 0;
    let removed = 0;
    const nodes = doc.body ? Array.from(doc.body.querySelectorAll("*")) : [];
    for (const el of nodes) {
      let cs;
      try { cs = win.getComputedStyle(el); } catch { continue; }
      if (!cs) continue;
      const pos = cs.position;
      if (pos !== "fixed" && pos !== "absolute" && pos !== "sticky") continue;
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")
        continue;
      const z = parseInt(cs.zIndex, 10);
      if (!(z >= 1)) continue; // needs an explicit stacking order (skips app roots)
      const r = el.getBoundingClientRect();
      const coversMost =
        r.width >= W * 0.85 && r.height >= H * 0.6 && r.width * r.height >= W * H * 0.55;
      if (coversMost) {
        el.remove();
        removed++;
      }
    }
    // Restore scrolling that a modal locked (overflow:hidden / position:fixed).
    [doc.documentElement, doc.body].forEach((n) => {
      if (!n) return;
      n.style.setProperty("overflow", "auto", "important");
      n.style.setProperty("position", "static", "important");
    });
    ["modal-open", "no-scroll", "noscroll", "overflow-hidden", "stop-scrolling"].forEach(
      (c) => {
        doc.documentElement.classList.remove(c);
        if (doc.body) doc.body.classList.remove(c);
      }
    );
    console.log(`[halcyon] removed ${removed} overlay(s), restored scroll`);
    return removed;
  }

  // ---- URL cleaner: strip tracking params (LegitimateURLShortener) ---------
  // Loads the parsed rule set from our own origin (server.js live-fetches +
  // caches DandelionSprout's list) and strips matching query params from URLs
  // you navigate to — so pasting/clicking a link full of utm_*, fbclid, gclid…
  // loads the clean version (and the toolbar shows it clean). Applied at
  // navigation time, not per-subresource, so it never touches Scramjet routing.
  // Toggle: localStorage halcyon:cleanurls (default on).
  const cleanEnabled = () => localStorage.getItem("halcyon:cleanurls") !== "0";
  let cleanRules = { plain: new Set(), regex: [] };
  (function loadCleanRules() {
    fetch("/removeparams.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        cleanRules = {
          plain: new Set(d.plain || []),
          regex: (d.regex || [])
            .map((x) => {
              try {
                return new RegExp(x.source, x.flags);
              } catch {
                return null;
              }
            })
            .filter(Boolean),
        };
      })
      .catch(() => {});
  })();
  function cleanUrl(raw) {
    if (!cleanEnabled()) return raw;
    let u;
    try {
      u = new URL(raw);
    } catch {
      return raw;
    }
    if (![...u.searchParams.keys()].length) return raw;
    let changed = false;
    for (const name of [...u.searchParams.keys()]) {
      if (cleanRules.plain.has(name) || cleanRules.regex.some((re) => re.test(name))) {
        u.searchParams.delete(name);
        changed = true;
      }
    }
    if (changed) console.log("[halcyon] stripped tracking params → " + u.href);
    return changed ? u.href : raw;
  }

  const loadScript = (src) =>
    new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("Failed to load " + src));
      document.head.appendChild(s);
    });

  async function registerSw() {
    if (!("serviceWorker" in navigator))
      throw new Error("Service workers are not supported in this browser.");
    const reg = await navigator.serviceWorker.register(RUNTIME.sw, {
      type: "classic",
      updateViaCache: "none",
      scope: BASE + "/",
    });
    await navigator.serviceWorker.ready;
    // Wait until the worker is actually *activated*…
    if (!reg.active) {
      const sw = reg.installing || reg.waiting;
      await new Promise((resolve) => {
        const check = () => {
          if (sw.state === "activated") {
            sw.removeEventListener("statechange", check);
            resolve();
          }
        };
        sw.addEventListener("statechange", check);
      });
    }
    // …and then until it actually CONTROLS this page. A freshly-installed SW
    // activates + calls clients.claim(), but `controller` stays null for a beat
    // until the claim propagates (and controllerchange fires). If we let a
    // navigation start in that window, its request escapes the SW and 404s at
    // the server (the "first visit needs a reload" race). Gating boot on this —
    // which the idle prewarm runs long before the first click — makes the first
    // navigation just work. Safety timeout so we never hang if claim never fires.
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const done = () => {
          navigator.serviceWorker.removeEventListener("controllerchange", done);
          resolve();
        };
        navigator.serviceWorker.addEventListener("controllerchange", done);
        setTimeout(done, 3000);
      });
    }
    return reg.active || navigator.serviceWorker.controller;
  }

  async function wispUrl() {
    // An explicitly configured external Wisp server remains supported.
    const custom = localStorage.getItem("halcyon:wisp");
    if (custom) return custom;

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const base = (localStorage.getItem("halcyon:wispBase") ||
      `${proto}//${location.host}/wisp/`).replace(/\\/+$/, "") + "/";
    const wsBase = new URL(base);
    if (wsBase.protocol !== "wss:" && wsBase.protocol !== "ws:") {
      throw new Error("Invalid Wisp server URL");
    }

    // Exchange the stored browser session for a one-use WebSocket credential.
    // The long-lived session travels only in an HTTPS Authorization header,
    // never in the Wisp URL or browser history.
    const httpOrigin = (wsBase.protocol === "wss:" ? "https:" : "http:") + "//" + wsBase.host;
    const ticketUrl = httpOrigin + "/wisp-ticket";
    const headers = {};
    try {
      const session = JSON.parse(localStorage.getItem("halcyon:session") || "null");
      if (session && session.t) headers.Authorization = "Bearer " + session.t;
    } catch {}

    const sameOrigin = new URL(ticketUrl).origin === location.origin;
    const response = await fetch(ticketUrl, {
      method: "POST",
      headers,
      credentials: sameOrigin ? "same-origin" : "omit",
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error("Could not obtain a Wisp connection ticket (" + response.status + ")");
    }
    const data = await response.json();
    if (!data || !data.ok || !data.ticket) {
      throw new Error("The Wisp ticket response was invalid");
    }
    return base + encodeURIComponent(data.ticket) + "/";
  }

  let controllerPromise = null;

  // ---- Tabs -----------------------------------------------------------------
  // Each tab is its own Scramjet frame + <iframe>, all sharing the single
  // controller / transport / service worker. Tab state lives here; app.js
  // renders it and drives switch / close / new.
  let framesContainer = null; // where per-tab iframes mount (set by app.js)
  const tabs = new Map(); // id -> { id, frame, iframe, win, url, title, loading }
  let activeTabId = null;
  let tabSeq = 0;
  const tabListeners = new Set();

  const snapshot = () => ({
    activeId: activeTabId,
    tabs: [...tabs.values()].map((t) => ({
      id: t.id,
      url: t.url,
      title: t.title,
      loading: t.loading,
      active: t.id === activeTabId,
    })),
  });
  const notifyTabs = () => {
    const s = snapshot();
    tabListeners.forEach((fn) => fn(s));
  };

  // Only the active tab's iframe is shown; the rest stay mounted (so their
  // pages keep their state) but display:none.
  function showActiveIframe() {
    for (const t of tabs.values())
      if (t.iframe) t.iframe.style.display = t.id === activeTabId ? "block" : "none";
  }

  // Prefer the proxied page's own <title> (same-origin, so readable); fall back
  // to the hostname.
  function setTabTitle(tab) {
    let t = "";
    try {
      t = (tab.win && tab.win.document && tab.win.document.title) || "";
    } catch {}
    if (!t) {
      try {
        t = new URL(tab.url).hostname.replace(/^www\./, "");
      } catch {
        t = tab.url || "New Tab";
      }
    }
    tab.title = t;
  }

  function createTab() {
    const id = ++tabSeq;
    const tab = { id, frame: null, iframe: null, win: null, url: "", title: "New Tab", loading: false };
    tabs.set(id, tab);
    activeTabId = id;
    showActiveIframe();
    notifyTabs();
    return tab;
  }

  async function boot() {
    if (controllerPromise) return controllerPromise;
    controllerPromise = (async () => {
      const sw = await registerSw();
      await loadScript(RUNTIME.scramjet);
      await loadScript(RUNTIME.controllerApi);
      await loadScript(RUNTIME.libcurl);

      const { Controller, ManagedPlugin, config } = window.$scramjetController;
      config.scramjetPath = RUNTIME.scramjet;
      config.injectPath = RUNTIME.controllerInject;
      config.wasmPath = RUNTIME.wasm;
      // Proxy path prefix, under BASE so the SW (scoped to BASE + "/") routes it.
      // At root this is "/~/sj/" — Scramjet's default — so behaviour is unchanged.
      config.prefix = BASE + "/~/sj/";

      const transport = new window.LibcurlTransport.LibcurlClient({
        wisp: await wispUrl(),
      });

      // Restore Accept-Language on egress. A service-worker proxy never sees a
      // top-level navigation's Accept-Language — the browser adds it to the real
      // network request AFTER the SW, so Scramjet re-issues the request through
      // libcurl WITHOUT it. Targets then can't tell the user's language and fall
      // back to the egress IP's registered owner (OVH SAS = France) → pages load
      // in French. We re-add it here, at the transport: libcurl's own fetch isn't
      // bound by the fetch API's forbidden-header list (which silently drops an
      // Accept-Language set on a Request), so it actually goes out. Built from the
      // user's REAL navigator.languages (this runs in the top page), so a French
      // user still gets French — we only restore what the SW layer dropped, and
      // never override a request that already carries the header.
      const ACCEPT_LANG = (() => {
        try {
          const ls = (navigator.languages && navigator.languages.length)
            ? navigator.languages.slice(0, 6)
            : [navigator.language || "en-US"];
          return ls
            .map((l, i) => (i === 0 ? l : `${l};q=${Math.max(0.1, 1 - i * 0.1).toFixed(1)}`))
            .join(",");
        } catch { return "en-US,en;q=0.9"; }
      })();
      // Google/YouTube ignore Accept-Language and pick the UI language from the
      // egress IP's geo (OVH's IP block registers to France → their pages come up
      // in French even with Accept-Language: en). They DO honour the hl/gl query
      // params, so for a top-level navigation to one of those hosts we add
      // hl=<lang>&gl=<country> when absent. Scoped to document navigations only
      // (via Sec-Fetch-Dest) so their XHR/API endpoints are never touched.
      const PRIMARY_LANG = (ACCEPT_LANG.split(",")[0] || "en-US");
      const HL = PRIMARY_LANG.split("-")[0] || "en";                 // "en"
      const GL = (PRIMARY_LANG.split("-")[1] || "US").toUpperCase(); // "US"
      function geoLangUrl(remote, isDocNav) {
        try {
          if (!isDocNav) return remote;
          const h = remote.hostname;
          const isGoogle = /(^|\.)google\.[a-z.]+$/i.test(h) && !/^(apis|accounts|myaccount|console|admin|pay|ogs|play)\./i.test(h);
          const isYouTube = /(^|\.)youtube\.com$/i.test(h) || h === "youtu.be";
          if (!isGoogle && !isYouTube) return remote;
          // NEVER touch sign-in / OAuth / account flows — appending hl/gl to an
          // auth continuation URL (e.g. youtube.com/signin?action_handle_signin=…,
          // reached after accounts.google.com) breaks Google's redirect handshake
          // and the sign-in hangs on an endless load. Only plain browsing gets hl/gl.
          const pathq = (remote.pathname + remote.search).toLowerCase();
          if (/sign_?in|log_?in|logout|sign_?out|oauth|servicelogin|checkcookie|rotatecookies|\/accounts|continue=|action_handle_signin|response_type=|redirect_uri=|[?&]scope=|service=youtube|\/_\//.test(pathq)) return remote;
          const u = new URL(remote.href);
          let changed = false;
          if (!u.searchParams.has("hl")) { u.searchParams.set("hl", HL); changed = true; }
          if (!u.searchParams.has("gl")) { u.searchParams.set("gl", isYouTube ? GL : GL.toLowerCase()); changed = true; }
          return changed ? u : remote;
        } catch { return remote; }
      }
      const _transportRequest = transport.request.bind(transport);
      transport.request = function (remote, method, body, headers, signal) {
        try {
          let hasLang = false, isDocNav = false;
          for (const [k, v] of headers) {
            const lk = String(k).toLowerCase();
            if (lk === "accept-language") hasLang = true;
            else if (lk === "sec-fetch-dest" && String(v).toLowerCase() === "document") isDocNav = true;
          }
          if (!hasLang) {
            const entries = [...headers];
            entries.push(["accept-language", ACCEPT_LANG]);
            headers = entries;
          }
          remote = geoLangUrl(remote, isDocNav);
        } catch { /* leave request untouched on any surprise */ }
        return _transportRequest(remote, method, body, headers, signal);
      };

      // NOTE: do NOT disable Scramjet's `sourcemaps` flag to "save CPU" — it's
      // not debug-only. It backs the scramtag rewrite-map that makes
      // Function.prototype.toString() return a function's ORIGINAL source, which
      // sites that introspect their own JS depend on (e.g. YouTube's kevlar app,
      // which otherwise throws "Cannot read properties of undefined"). Left on.
      const controller = new Controller({ serviceworker: sw, transport });
      await controller.wait();

      // The SW resets its block flags on restart — push the stored preferences.
      navigator.serviceWorker.controller?.postMessage({
        halcyonAdblock: localStorage.getItem("halcyon:adblock") !== "0",
        halcyonAiblock: localStorage.getItem("halcyon:aiblock") !== "0",
      });

      // Per-tab watcher: reports the real (unproxied) URL as the tab navigates
      // and keeps the tab's window + title in sync. Bound to a tab id so each
      // frame updates its own tab.
      class UrlWatcher extends ManagedPlugin {
        constructor(tabId) {
          super("halcyon-url-watcher-" + tabId, []);
          this.tabId = tabId;
        }
        install(f) {
          this.tap(f.hooks.init.post, (ctx) => {
            // Popup blocking applies to every frame, incl. ad subframes.
            installPopupBlocker(ctx.window);
            if (!ctx.isTopLevel) return;
            const tab = tabs.get(this.tabId);
            if (!tab) return;
            tab.win = ctx.window; // target for on-demand overlay removal
            const setUrl = (url) => {
              tab.url = url;
              tab.loading = false;
              setTabTitle(tab);
              notifyTabs();
              // Pages that set <title> after load — re-read shortly after.
              setTimeout(() => {
                setTabTitle(tab);
                notifyTabs();
              }, 900);
            };
            setUrl(ctx.client.url.href);
            this.tap(ctx.client.hooks.lifecycle.navigate, (_c, props) =>
              setUrl(props.url)
            );
            ctx.window.addEventListener(
              "hashchange",
              () => setUrl(ctx.client.url.href),
              { capture: true }
            );
            // Use the *real* URL (ctx.client.url), not ctx.window.location —
            // cross-realm the latter reads the proxy host, not discord.com.
            const href = (ctx.client && ctx.client.url && ctx.client.url.href) || "";
            if (/^https?:\/\/([^/]+\.)?discord(app)?\.com\//.test(href)) {
              injectDiscordBlocker(ctx.window);
            }
          });
        }
      }

      return { controller, UrlWatcher };
    })();
    return controllerPromise;
  }

  function normalizeInput(input) {
    input = input.trim();
    if (!input) return null;
    // Looks like a URL (has a scheme, or a dotted host with no spaces)?
    const isUrl =
      /^https?:\/\//i.test(input) ||
      (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(input) && !input.includes(" "));
    if (isUrl) {
      const url = /^https?:\/\//i.test(input) ? input : "https://" + input;
      return cleanUrl(url);
    }
    const engine =
      localStorage.getItem("halcyon:engine") ||
      "https://www.google.com/search?q=%s";
    return engine.replace("%s", encodeURIComponent(input));
  }

  const Halcyon = {
    /** Give the runtime the container element where tab <iframe>s are mounted. */
    initTabs(container) {
      framesContainer = container;
    },
    /** Open a NEW tab, optionally navigating it. Returns the new tab id. */
    async newTab(input) {
      const tab = createTab();
      if (input != null && String(input).trim()) await this.go(input, tab.id);
      return tab.id;
    },
    /** Navigate a tab (the active one by default) to `input` (URL or search). */
    async go(input, tabId) {
      const url = normalizeInput(input);
      if (!url) return null;
      const { controller, UrlWatcher } = await boot();
      let tab = tabId ? tabs.get(tabId) : tabs.get(activeTabId);
      if (!tab) tab = createTab();
      // Lazily create the frame + iframe on first navigation.
      if (!tab.frame) {
        tab.iframe = document.createElement("iframe");
        tab.iframe.className = "frame";
        tab.iframe.title = "Halcyon";
        framesContainer.appendChild(tab.iframe);
        tab.frame = controller.createFrame(tab.iframe, {
          plugins: [new UrlWatcher(tab.id)],
        });
        showActiveIframe();
      }
      tab.loading = true;
      tab.url = url;
      setTabTitle(tab);
      notifyTabs();
      tab.frame.go(url);
      return url;
    },
    /** Make `id` the active tab. */
    switchTab(id) {
      if (!tabs.has(id)) return;
      activeTabId = id;
      showActiveIframe();
      notifyTabs();
    },
    /** Close a tab and free its frame. */
    closeTab(id) {
      const tab = tabs.get(id);
      if (!tab) return;
      if (activeTabId === id) {
        const rest = [...tabs.keys()].filter((k) => k !== id);
        activeTabId = rest.length ? rest[rest.length - 1] : null;
      }
      // Hide the closing frame the way a tab-switch does (display:none, which
      // discards its layer cleanly) and reveal the new active frame BEFORE
      // removing the closing one from the DOM. Removing a still-visible iframe
      // synchronously leaves its stale compositor layer ghosting over the
      // newly-revealed tab for a frame — that's the "it keeps showing the page
      // I was on" glitch.
      if (tab.iframe) tab.iframe.style.display = "none";
      tabs.delete(id);
      showActiveIframe();
      notifyTabs();
      requestAnimationFrame(() => {
        try {
          tab.frame?.destroy?.();
        } catch {}
        tab.iframe?.remove();
      });
    },
    /** Subscribe to tab-state changes; fires immediately with current state. */
    onTabs(fn) {
      tabListeners.add(fn);
      fn(snapshot());
      return () => tabListeners.delete(fn);
    },
    /** Current tab-state snapshot. */
    tabsState: snapshot,
    back() {
      tabs.get(activeTabId)?.frame?.back();
    },
    forward() {
      tabs.get(activeTabId)?.frame?.forward();
    },
    reload() {
      const t = tabs.get(activeTabId);
      if (t?.frame) {
        t.loading = true;
        notifyTabs();
        t.frame.reload();
      }
    },
    /** Send the active tab back to the Halcyon home — a fresh "New Tab" state.
     *  Like a browser's home button: the current page is unloaded and the next
     *  search navigates this same tab (so the tab chip matches the home view
     *  instead of staying stuck on the old site). */
    goHome() {
      const tab = tabs.get(activeTabId);
      if (!tab) return;
      try {
        tab.frame?.destroy?.();
      } catch {}
      tab.iframe?.remove();
      tab.frame = tab.iframe = tab.win = null;
      tab.url = "";
      tab.title = "New Tab";
      tab.loading = false;
      notifyTabs();
    },
    /** Remove modal overlays + restore scroll in the active tab. Returns count. */
    removeOverlay() {
      try {
        return killOverlays(tabs.get(activeTabId)?.win);
      } catch {
        return 0;
      }
    },
    /** Strip tracking query params from a URL (LegitimateURLShortener rules). */
    cleanUrl,
    normalizeInput,
    /** Read ad-blocker stats from the service worker. */
    adblockState() {
      return new Promise((resolve) => {
        const sw = navigator.serviceWorker.controller;
        if (!sw) return resolve(null);
        const ch = new MessageChannel();
        ch.port1.onmessage = (e) => resolve(e.data);
        sw.postMessage({ halcyonQuery: "stats" }, [ch.port2]);
        setTimeout(() => resolve(null), 600);
      });
    },
    /** Turn ad blocking on/off (persisted locally, pushed to the SW). */
    setAdblock(on) {
      localStorage.setItem("halcyon:adblock", on ? "1" : "0");
      navigator.serviceWorker.controller?.postMessage({ halcyonAdblock: !!on });
      return this.adblockState();
    },
    /** Turn AI content-farm blocking on/off (persisted locally, pushed to SW). */
    setAiblock(on) {
      localStorage.setItem("halcyon:aiblock", on ? "1" : "0");
      navigator.serviceWorker.controller?.postMessage({ halcyonAiblock: !!on });
    },
    /** Warm up the SW + controller ahead of the first navigation. */
    preboot: boot,
  };

  window.Halcyon = Halcyon;
})();
