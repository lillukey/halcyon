/* Halcyon accounts & profiles — front-end.
 *
 * Talks ONLY to this origin's /h/acct/* (backend-mediated; the browser never
 * touches Firestore — see lib/accounts.js for why). Self-contained: injects its
 * own styles + DOM so index.html needs just one <script> tag. If the backend
 * doesn't answer /h/acct/me (feature off, or a static cross-origin front that
 * doesn't proxy it), the whole account UI quietly hides itself.
 *
 * Accounts use a username + password (no email). Logging in syncs a whitelist of
 * this browser's "halcyon:" settings across devices; it does NOT authorize the
 * proxy tunnel (that's the separate PoW/passphrase gate).
 */
(function () {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const api = async (path, { method = "GET", body } = {}) => {
    const r = await fetch("/h/acct/" + path, {
      method,
      credentials: "include",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    let j = null;
    try {
      j = await r.json();
    } catch {}
    return { status: r.status, ok: r.ok, j };
  };

  // Settings that sync with an account (a curated whitelist — NOT the big game
  // backups). Stored in localStorage under "halcyon:"+key by app.js.
  // NOTE: "history" is deliberately NOT synced — browsing history stays on this
  // device only (the History view promises exactly that). We sync preferences,
  // shortcuts, and user-curated bookmarks, never a record of where you went.
  const SYNC_KEYS = [
    "engine", "theme", "adblock", "aiblock", "discordblock", "popupblock",
    "cleanurls", "bookmarks", "shortcuts", "cloakTitle", "cloakIcon",
    "panicUrl", "aboutblank", "wisp",
  ];
  const PRESET_COLORS = ["#1fd1a3", "#34f0be", "#ffd27a", "#ff8a4c", "#ff6b9d", "#8a7dff", "#4cc3ff"];
  const DEFAULT_EMOJI = "👤";
  const EMOJI_CHOICES = ["👤","🐦","🕊️","🦅","🦉","🐧","🦊","🐺","🐱","🐼","🐸","🐙","🦄","🚀","🌙","⭐","🔥","🌊","🍀","🎧","🎮","📚","💎","👾","🧠"];

  let user = null; // null = signed out; object = signed in
  let suppressPush = false; // true while we WRITE pulled settings (don't echo back)

  // ---- styles ---------------------------------------------------------------
  const css = `
  #acct-btn .acct-av{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;
    font-size:15px;line-height:1;box-shadow:0 0 0 1px var(--stroke) inset}
  #acct-btn.has-user svg{display:none}
  .acct-av-lg{width:84px;height:84px;border-radius:50%;display:grid;place-items:center;font-size:44px;
    box-shadow:0 10px 30px rgba(0,0,0,.35),0 0 0 1px var(--stroke) inset}
  .acct-modal{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;padding:20px;
    background:rgba(4,11,9,.62);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
  .acct-modal[hidden]{display:none}
  .acct-card{position:relative;width:min(380px,94vw);padding:30px 28px 24px;border-radius:var(--radius);
    background:var(--glass-strong);border:1px solid var(--stroke);box-shadow:0 30px 70px rgba(0,0,0,.55);
    text-align:center;animation:acct-pop .28s var(--ease)}
  @keyframes acct-pop{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
  .acct-x{position:absolute;top:12px;right:14px;background:none;border:0;color:var(--muted);
    font-size:22px;line-height:1;cursor:pointer;padding:4px}
  .acct-x:hover{color:var(--text)}
  .acct-orb{width:46px;height:46px;margin:0 auto 10px}
  .acct-orb .orb{width:46px;height:46px}
  .acct-card h3{font-family:var(--font-display);font-weight:600;font-size:21px;margin:2px 0 2px}
  .acct-sub{color:var(--muted);font-size:13px;margin:0 0 18px}
  .acct-tabs{display:flex;gap:6px;background:var(--glass);border:1px solid var(--stroke-soft);
    border-radius:12px;padding:4px;margin-bottom:16px}
  .acct-tabs button{flex:1;padding:8px;border:0;border-radius:9px;background:none;color:var(--muted);
    font:inherit;font-weight:600;font-size:13px;cursor:pointer;transition:.2s}
  .acct-tabs button.active{background:var(--grad);color:#07150f}
  .acct-field{text-align:left;margin-bottom:11px}
  .acct-field label{display:block;font-size:12px;color:var(--muted);margin:0 0 5px 2px}
  .acct-input{width:100%;padding:12px 13px;border-radius:11px;background:rgba(0,0,0,.25);
    border:1px solid var(--stroke);color:var(--text);font:inherit;font-size:14.5px;outline:none;transition:.2s}
  .acct-input:focus{border-color:var(--teal)}
  textarea.acct-input{resize:vertical;min-height:62px}
  .acct-err{color:#ff8f8f;font-size:12.5px;min-height:1.1em;margin:4px 2px 0;text-align:left}
  .acct-submit{width:100%;margin-top:14px;padding:13px;border:0;border-radius:12px;cursor:pointer;
    font:inherit;font-weight:700;font-size:14.5px;color:#07150f;background:var(--grad);
    box-shadow:0 10px 26px rgba(31,209,163,.28)}
  .acct-submit:disabled{opacity:.6;cursor:default}
  .acct-fine{color:var(--faint);font-size:11.5px;margin:14px 2px 0;line-height:1.5}
  .acct-name-row{display:flex;gap:9px}
  .acct-name-row[hidden]{display:none}
  .acct-name-row .acct-field{flex:1;min-width:0}
  .acct-delete{border:1px solid rgba(255,90,90,.5);border-radius:11px;padding:10px 16px;
    color:#ff8f8f;background:rgba(255,90,90,.08);font:inherit;font-weight:600;cursor:pointer}
  .acct-delete:hover{background:rgba(255,90,90,.16)}
  .acct-admin-table-wrap{overflow-x:auto}
  .acct-admin-table{width:100%;border-collapse:collapse;text-align:left;font-size:12px}
  .acct-admin-table th,.acct-admin-table td{padding:8px 7px;border-bottom:1px solid var(--stroke-soft);
    white-space:nowrap}
  .acct-admin-table th{color:var(--muted);font-weight:600}
  .acct-admin-note{color:var(--muted);font-size:12px;line-height:1.5}
  /* profile view */
  .acct-cta{max-width:440px;margin:6vh auto 0;text-align:center}
  .acct-cta .acct-av-lg{margin:0 auto 18px}
  .acct-cta h3{font-family:var(--font-display);font-weight:600;font-size:24px;margin:0 0 8px}
  .acct-cta p{color:var(--muted);font-size:14.5px;line-height:1.6;margin:0 0 22px}
  .acct-cta-btns{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
  .acct-btn-primary,.acct-btn-ghost{padding:12px 22px;border-radius:12px;font:inherit;font-weight:700;
    font-size:14px;cursor:pointer;border:1px solid var(--stroke)}
  .acct-btn-primary{border:0;color:#07150f;background:var(--grad);box-shadow:0 10px 26px rgba(31,209,163,.26)}
  .acct-btn-ghost{background:var(--glass);color:var(--text)}
  .acct-prof{max-width:560px;margin:2vh auto 0}
  .acct-prof-head{display:flex;gap:18px;align-items:center;margin-bottom:22px}
  .acct-prof-head .meta h3{font-family:var(--font-display);font-weight:600;font-size:23px;margin:0}
  .acct-prof-head .meta .uname{color:var(--teal);font-size:14px}
  .acct-prof-head .meta .joined{color:var(--faint);font-size:12.5px;margin-top:3px}
  .acct-badges{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
  .acct-badge{font-size:11px;padding:3px 9px;border-radius:999px;background:var(--glass);
    border:1px solid var(--stroke-soft);color:var(--muted)}
  .acct-card2{background:var(--glass);border:1px solid var(--stroke-soft);border-radius:16px;
    padding:18px;margin-bottom:14px}
  .acct-card2 h4{margin:0 0 12px;font-size:13px;color:var(--muted);font-weight:600;letter-spacing:.02em}
  /* Desktop / default: side-by-side */
.acct-danger-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}

.acct-danger-row h4 {
  margin-bottom: 6px;
}

.acct-danger-row .acct-admin-note {
  margin: 0;
}

.acct-danger-row .acct-delete {
  flex-shrink: 0;
}

/* Mobile: stacks button underneath */
@media (max-width: 600px) {
  .acct-danger-row {
    flex-direction: column;
    align-items: flex-start; /* Left-aligns the button under the text */
    gap: 12px;
  }
}

  .acct-emoji-grid{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
  .acct-emoji-grid button{width:38px;height:38px;border-radius:10px;border:1px solid transparent;
    background:rgba(0,0,0,.2);font-size:19px;cursor:pointer;transition:.15s}
  .acct-emoji-grid button.sel{border-color:var(--teal);background:var(--glass-strong)}
  .acct-colors{display:flex;gap:8px;margin-bottom:6px}
  .acct-colors button{width:30px;height:30px;border-radius:50%;border:2px solid transparent;cursor:pointer}
  .acct-colors button.sel{border-color:var(--text)}
  .acct-row{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}
  .acct-sync{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:13px}
  .acct-dot{width:8px;height:8px;border-radius:50%;background:var(--teal);box-shadow:0 0 8px var(--teal)}
  .acct-signout{background:rgba(255,90,90,.1);border:1px solid rgba(255,90,90,.28);color:#ff9a9a;border-radius:11px;
    padding:11px 20px;font:inherit;font-weight:600;font-size:14px;cursor:pointer;transition:background .16s,transform .12s}
  .acct-signout:hover{background:rgba(255,90,90,.18)}
  .acct-signout:active{transform:scale(.97)}
  .acct-toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:10000;
    background:var(--glass-strong);border:1px solid var(--stroke);border-radius:13px;padding:12px 18px;
    color:var(--text);font-size:13.5px;box-shadow:0 16px 40px rgba(0,0,0,.5);backdrop-filter:blur(12px);
    animation:acct-pop .25s var(--ease)}
  `;

  function injectStyles() {
    const s = document.createElement("style");
    s.id = "acct-css";
    s.textContent = css;
    document.head.appendChild(s);
  }

  // ---- small helpers --------------------------------------------------------
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const prof = () => (user && user.profile) || {};
  const joinedStr = () => {
    if (!user || !user.createdAt) return "";
    const d = new Date(user.createdAt);
    return "Joined " + d.toLocaleDateString(undefined, { month: "short", year: "numeric" });
  };
  function toast(msg) {
    const t = document.createElement("div");
    t.className = "acct-toast";
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2600);
  }

  // ---- settings sync --------------------------------------------------------
  function collectLocal() {
    const out = {};
    for (const k of SYNC_KEYS) {
      const v = localStorage.getItem("halcyon:" + k);
      if (v != null) out[k] = v;
    }
    return out;
  }
  function applyServerSettings(settings) {
    // Returns true if anything changed locally (caller may reload to reflect it).
    let changed = false;
    suppressPush = true;
    for (const k of SYNC_KEYS) {
      if (!(k in settings)) continue;
      const cur = localStorage.getItem("halcyon:" + k);
      const val = String(settings[k]);
      if (cur !== val) {
        localStorage.setItem("halcyon:" + k, val);
        changed = true;
      }
    }
    suppressPush = false;
    return changed;
  }
  let pushTimer = null;
  function schedulePush() {
    if (!user || suppressPush) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      api("settings", { method: "PUT", body: collectLocal() }).catch(() => {});
    }, 1500);
  }
  // Observe same-tab settings writes (the 'storage' event only fires in OTHER
  // tabs) by wrapping setItem — contained, no edits to app.js.
  function hookLocalStorage() {
    const orig = localStorage.setItem.bind(localStorage);
    localStorage.setItem = function (k, v) {
      orig(k, v);
      if (typeof k === "string" && k.startsWith("halcyon:") && SYNC_KEYS.includes(k.slice(8)))
        schedulePush();
    };
  }

  // ---- DOM ------------------------------------------------------------------
  function buildDockButton() {
    const dock = $(".dock");
    const themeBtn = $("#theme-btn");
    if (!dock) return;
    const b = document.createElement("button");
    b.className = "nav-btn";
    b.id = "acct-btn";
    b.title = "Account";
    b.innerHTML =
      '<svg viewBox="0 0 24 24"><path d="M12 12a5 5 0 100-10 5 5 0 000 10zm0 2c-5 0-9 2.7-9 6v2h18v-2c0-3.3-4-6-9-6z"/></svg>' +
      '<span class="acct-av" style="display:none"></span><span class="tip">Account</span>';
    b.addEventListener("click", showProfile);
    dock.insertBefore(b, themeBtn || null);
  }

  function buildModal() {
    const m = document.createElement("div");
    m.className = "acct-modal";
    m.id = "acct-modal";
    m.hidden = true;
    m.innerHTML = `
      <div class="acct-card" role="dialog" aria-modal="true">
        <button class="acct-x" aria-label="Close">×</button>
        <div class="acct-orb"><span class="orb"></span></div>
        <h3 id="acct-title">Welcome back</h3>
        <p class="acct-sub" id="acct-subtitle">Sign in to sync your settings</p>
        <div class="acct-tabs">
          <button data-mode="login" class="active">Sign in</button>
          <button data-mode="register">Create account</button>
        </div>
        <form id="acct-form" autocomplete="off">
          <div class="acct-field">
            <label for="acct-u">Username</label>
            <input class="acct-input" id="acct-u" name="username" autocomplete="username"
              autocapitalize="off" spellcheck="false" maxlength="20" placeholder="3–20 letters, digits or _" />
          </div>
          <div class="acct-name-row" id="acct-name-fields" hidden>
            <div class="acct-field">
              <label for="acct-first-name">First name</label>
              <input class="acct-input" id="acct-first-name" name="given-name" autocomplete="given-name" maxlength="50"/>
            </div>
            <div class="acct-field">
              <label for="acct-last-name">Last name</label>
              <input class="acct-input" id="acct-last-name" name="family-name" autocomplete="family-name" maxlength="50"/>
            </div>
          </div>
          <div class="acct-field">
            <label for="acct-p">Password</label>
            <input class="acct-input" id="acct-p" name="password" type="password"
              autocomplete="current-password" placeholder="at least 8 characters" />
          </div>
          <p class="acct-err" id="acct-err"></p>
          <button class="acct-submit" type="submit" id="acct-go">Sign in</button>
        </form>
        <p class="acct-fine">No email is required. Your password is encrypted and never leaves the
          server. Browsing history stays on this device.</p>
      </div>`;
    document.body.appendChild(m);

    let mode = "login";
    const setMode = (mo) => {
      mode = mo;
      m.querySelectorAll(".acct-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.mode === mo));
      $("#acct-title", m).textContent = mo === "login" ? "Welcome back" : "Create your account";
      $("#acct-subtitle", m).textContent =
        mo === "login" ? "Sign in to sync your settings" : "Pick a username and password to create your account";
      $("#acct-go", m).textContent = mo === "login" ? "Sign in" : "Create account";
      $("#acct-p", m).autocomplete = mo === "login" ? "current-password" : "new-password";
      $("#acct-name-fields", m).hidden = mo !== "register";
      $("#acct-err", m).textContent = "";
    };
    m.querySelectorAll(".acct-tabs button").forEach((b) =>
      b.addEventListener("click", () => setMode(b.dataset.mode))
    );
    m.querySelector(".acct-x").addEventListener("click", closeModal);
    m.addEventListener("click", (e) => {
      if (e.target === m) closeModal();
    });
    $("#acct-form", m).addEventListener("submit", async (e) => {
      e.preventDefault();
      const username = $("#acct-u", m).value.trim();
      const password = $("#acct-p", m).value;
      const err = $("#acct-err", m);
      err.textContent = "";
      if (!/^[a-z0-9_]{3,20}$/i.test(username)) return (err.textContent = "Username: 3–20 letters, digits or _");
      if (password.length < 8) return (err.textContent = "Password must be at least 8 characters");
      const go = $("#acct-go", m);
      go.disabled = true;
      go.textContent = mode === "login" ? "Signing in…" : "Creating…";
      try {
        const body = { username, password };
        if (mode === "register") {
          body.firstName = $("#acct-first-name", m).value;
          body.lastName = $("#acct-last-name", m).value;
        }
        const res = await api(mode, { method: "POST", body });
        if (!res.ok || !res.j || !res.j.ok) {
          err.textContent = (res.j && res.j.error) || "Something went wrong";
          return;
        }
        user = res.j.user;
        closeModal();
        if (mode === "register") {
          // New account — seed it with whatever this browser already has.
          await api("settings", { method: "PUT", body: collectLocal() }).catch(() => {});
          renderAll();
          toast("Account created — settings will sync from now on");
        } else {
          // Existing account — pull settings; reload only if they differ.
          const changed = applyServerSettings((user && user.settings) || {});
          renderAll();
          if (changed) {
            toast("Signed in — syncing your settings…");
            setTimeout(() => location.reload(), 700);
          } else {
            toast("Signed in");
          }
        }
      } catch {
        err.textContent = "Network error — try again";
      } finally {
        go.disabled = false;
        go.textContent = mode === "login" ? "Sign in" : "Create account";
      }
    });
    m._setMode = setMode;
  }

  function buildProfileView() {
    const vp = $(".viewport");
    if (!vp) return;
    const sec = document.createElement("section");
    sec.className = "view";
    sec.dataset.view = "profile";
    sec.innerHTML = `
      <header class="view-head"><h2>Account</h2><p>Sign in to sync settings and manage your account details.</p></header>
      <div id="acct-signedout" class="acct-cta">
        <div class="acct-av-lg" style="background:var(--grad)">${DEFAULT_EMOJI}</div>
        <h3>Your Halcyon, everywhere</h3>
        <p>Create a free account to sync settings and bookmarks across devices. Browsing history stays
           on this device.</p>
        <div class="acct-cta-btns">
          <button class="acct-btn-primary" id="acct-cta-register">Create account</button>
          <button class="acct-btn-ghost" id="acct-cta-login">Sign in</button>
        </div>
      </div>
      <div id="acct-signedin" class="acct-prof" hidden></div>`;
    vp.appendChild(sec);
    $("#acct-cta-register", sec).addEventListener("click", () => openModal("register"));
    $("#acct-cta-login", sec).addEventListener("click", () => openModal("login"));
  }

  function renderSignedIn() {
    const host = $("#acct-signedin");
    if (!host) return;
    const p = prof();
    const badges = (p.badges || [])
      .map((b) => `<span class="acct-badge">${esc(b)}</span>`)
      .join("");
    host.innerHTML = `
      <div class="acct-prof-head">
        <div class="acct-av-lg" id="acct-prof-av" style="background:${esc(p.color || "#1fd1a3")}">${esc(p.emoji || DEFAULT_EMOJI)}</div>
        <div class="meta">
          <h3>${esc(p.displayName || user.username)}</h3>
          <div class="uname">@${esc(user.username)}</div>
          <div class="joined">${esc(joinedStr())}</div>
          <div class="acct-badges">${badges}</div>
        </div>
      </div>
      <div class="acct-card2">
        <h4>AVATAR</h4>
        <div class="acct-emoji-grid" id="acct-emoji"></div>
        <div class="acct-colors" id="acct-colors"></div>
      </div>
      <div class="acct-card2">
        <h4>PROFILE</h4>
        <div class="acct-name-row">
          <div class="acct-field"><label for="acct-first-name-edit">First name (optional; admin-only)</label>
            <input class="acct-input" id="acct-first-name-edit" maxlength="50" value="${esc(user.firstName || "")}"></div>
          <div class="acct-field"><label for="acct-last-name-edit">Last name (optional; admin-only)</label>
            <input class="acct-input" id="acct-last-name-edit" maxlength="50" value="${esc(user.lastName || "")}"></div>
        </div>
        <div class="acct-field"><label>Display name</label>
          <input class="acct-input" id="acct-dn" maxlength="40" value="${esc(p.displayName || "")}" placeholder="${esc(user.username)}"></div>
        <div class="acct-field"><label>Bio</label>
          <textarea class="acct-input" id="acct-bio" maxlength="200" placeholder="A line about you (optional)">${esc(p.bio || "")}</textarea></div>
        <button class="acct-btn-primary" id="acct-save">Save profile</button>
      </div>
      <div class="acct-card2 acct-danger-row">
        <div class="acct-card2-text">
          <h4>DANGER ZONE</h4>
          <p class="acct-admin-note">Warning: Deleting your account is permanent and cannot be undone.</p>
        </div>
        <button class="acct-delete" id="acct-delete-account" type="button">Delete account</button>
      </div>
      <div class="acct-card2" id="acct-admin-card" hidden>
        <h4>ACCOUNT ACTIVITY</h4>
        <p class="acct-admin-note">All accounts and latest sign-in times are listed.</p>
        <div class="acct-admin-table-wrap">
          <table class="acct-admin-table">
            <thead><tr><th>Username</th><th>Name</th><th>Created</th><th>Latest sign-in</th><th>Browsing history</th></tr></thead>
            <tbody id="acct-admin-users"></tbody>
          </table>
        </div>
        <p class="acct-admin-note" id="acct-admin-status" role="status"></p>
        <button class="acct-btn-ghost" id="acct-admin-more" type="button" hidden>Load more</button>

        <div id="acct-user-hist-wrap" hidden style="margin-top:18px;padding-top:14px;border-top:1px solid var(--stroke-soft)">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <h4 id="acct-user-hist-title" style="margin:0">BROWSING HISTORY</h4>
            <div style="display:flex;gap:6px">
              <button class="acct-delete" id="acct-user-hist-clear" type="button" style="padding:4px 10px;font-size:12px">Clear</button>
              <button class="acct-btn-ghost" id="acct-user-hist-close" type="button" style="padding:4px 10px;font-size:12px">Close</button>
            </div>
          </div>
          <div class="acct-admin-table-wrap">
            <table class="acct-admin-table">
              <thead><tr><th>Activity</th><th>Type</th></tr></thead>
              <tbody id="acct-user-hist-body"></tbody>
            </table>
          </div>
        </div>
      </div>
      <div class="acct-card2">
        <div class="acct-row">
          <div class="acct-sync"><span class="acct-dot"></span> Settings sync is on — this device stays in step.</div>
          <button class="acct-signout" id="acct-signout">Sign out</button>
        </div>
      </div>`;

    let selEmoji = p.emoji || DEFAULT_EMOJI;
    let selColor = p.color || "#1fd1a3";
    const eg = $("#acct-emoji", host);
    EMOJI_CHOICES.forEach((e) => {
      const b = document.createElement("button");
      b.textContent = e;
      b.className = e === selEmoji ? "sel" : "";
      b.addEventListener("click", () => {
        selEmoji = e;
        eg.querySelectorAll("button").forEach((x) => x.classList.toggle("sel", x.textContent === e));
        $("#acct-prof-av", host).textContent = e;
      });
      eg.appendChild(b);
    });
    const cg = $("#acct-colors", host);
    PRESET_COLORS.forEach((c) => {
      const b = document.createElement("button");
      b.style.background = c;
      b.className = c.toLowerCase() === selColor.toLowerCase() ? "sel" : "";
      b.addEventListener("click", () => {
        selColor = c;
        cg.querySelectorAll("button").forEach((x) => x.classList.toggle("sel", x.style.background === b.style.background));
        $("#acct-prof-av", host).style.background = c;
      });
      cg.appendChild(b);
    });
    $("#acct-save", host).addEventListener("click", async () => {
      const btn = $("#acct-save", host);
      btn.disabled = true;
      btn.textContent = "Saving…";
      const res = await api("profile", {
        method: "PUT",
        body: {
          displayName: $("#acct-dn", host).value.trim(),
          bio: $("#acct-bio", host).value.trim(),
          emoji: selEmoji,
          color: selColor,
          firstName: $("#acct-first-name-edit", host).value,
          lastName: $("#acct-last-name-edit", host).value,
        },
      });
      btn.disabled = false;
      btn.textContent = "Save profile";
      if (res.ok && res.j && res.j.ok) {
        user.profile = res.j.profile;
        user.firstName = res.j.firstName || "";
        user.lastName = res.j.lastName || "";
        renderAvatar();
        renderSignedIn();
        toast("Profile saved");
      } else {
        toast((res.j && res.j.error) || "Couldn't save");
      }
    });
    $("#acct-signout", host).addEventListener("click", signOut);
    $("#acct-delete-account", host).addEventListener("click", showDeleteAccountDialog);
    $("#acct-admin-more", host).addEventListener("click", () => {
      loadAdminPanel(host, adminNextPageToken, true);
    });
    loadAdminPanel(host);
  }

  let adminNextPageToken = "";
  async function loadAdminPanel(host, pageToken = "", append = false) {
    const card = $("#acct-admin-card", host);
    const status = $("#acct-admin-status", host);
    const body = $("#acct-admin-users", host);
    const more = $("#acct-admin-more", host);
    const path = "admin/users" + (pageToken ? "?pageToken=" + encodeURIComponent(pageToken) : "");
    let res;
    try {
      res = await api(path);
    } catch {
      card.hidden = true;
      return;
    }
    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 503) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    if (!res.ok || !res.j || !res.j.ok) {
      status.textContent = "Could not load account activity.";
      return;
    }
    if (!append) body.replaceChildren();
    const users = res.j.users || [];
    for (const account of users) {
      const row = document.createElement("tr");
      const cells = [
        account.username || "",
        [account.firstName, account.lastName].filter(Boolean).join(" ") || "—",
        formatAdminDate(account.createdAt),
        formatAdminDate(account.lastLoginAt),
      ];
      for (const value of cells) {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.appendChild(cell);
      }
      const histCell = document.createElement("td");
      const histBtn = document.createElement("button");
      histBtn.type = "button";
      histBtn.className = "acct-btn-ghost";
      histBtn.style.cssText = "padding:4px 10px;font-size:11.5px";
      histBtn.textContent = "Browsing history";
      histBtn.addEventListener("click", () => showUserHistory(host, account.username));
      histCell.appendChild(histBtn);
      row.appendChild(histCell);
      body.appendChild(row);
    }
    if (!append && users.length === 0) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 5;
      cell.textContent = "No accounts found.";
      row.appendChild(cell);
      body.appendChild(row);
    }
    adminNextPageToken = res.j.nextPageToken || "";
    more.hidden = !adminNextPageToken;
    status.textContent = "";
  }
  async function showUserHistory(host, username) {
    const wrap = $("#acct-user-hist-wrap", host);
    const title = $("#acct-user-hist-title", host);
    const tbody = $("#acct-user-hist-body", host);
    const closeBtn = $("#acct-user-hist-close", host);
    const clearBtn = $("#acct-user-hist-clear", host);
    if (!wrap || !tbody) return;
    closeBtn.onclick = () => { wrap.hidden = true; };
    clearBtn.onclick = async () => {
      if (!confirm(`Clear all saved history for ${username}?`)) return;
      await api("admin/activity?user=" + encodeURIComponent(username), { method: "DELETE" });
      tbody.innerHTML = `<tr><td colspan="2">No activity recorded yet.</td></tr>`;
    };
    title.textContent = `${String(username || "").toUpperCase()} — BROWSING HISTORY`;
    tbody.innerHTML = `<tr><td colspan="2">Loading…</td></tr>`;
    wrap.hidden = false;

    try {
      const res = await api("admin/activity?user=" + encodeURIComponent(username));
      if (!res.ok || !res.j || !res.j.ok) {
        tbody.innerHTML = `<tr><td colspan="2">Could not load history.</td></tr>`;
        return;
      }
      const items = res.j.items || [];
      if (!items.length) {
        tbody.innerHTML = `<tr><td colspan="2">No activity recorded yet.</td></tr>`;
        return;
      }
      tbody.replaceChildren();
      for (const entry of items) {
        const tr = document.createElement("tr");
        const tdItem = document.createElement("td");
        tdItem.textContent = entry.item;
        const tdType = document.createElement("td");
        tdType.textContent = entry.type;
        tr.append(tdItem, tdType);
        tbody.appendChild(tr);
      }
    } catch {
      tbody.innerHTML = `<tr><td colspan="2">Network error.</td></tr>`;
    }
  }

  function formatAdminDate(value) {
    if (!value) return "Never";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString();
  }

  function showDeleteAccountDialog() {
    let modal = $("#acct-delete-modal");
    if (!modal) {
      modal = document.createElement("div");
      modal.className = "acct-modal";
      modal.id = "acct-delete-modal";
      modal.innerHTML = `
        <div class="acct-card" role="dialog" aria-modal="true" aria-labelledby="acct-delete-title">
          <h3 id="acct-delete-title">Delete your account?</h3>
          <p class="acct-admin-note">Are you sure? This will permanently deletes your account, optional name, profile, synced settings,
            and sign-in record. Please enter your password and username
            to confirm.</p>
          <form id="acct-delete-form" autocomplete="off">
            <div class="acct-field"><label for="acct-delete-password">Password</label>
              <input class="acct-input" id="acct-delete-password" type="password" autocomplete="current-password" required></div>
            <div class="acct-field"><label for="acct-delete-username">Type your username to confirm</label>
              <input class="acct-input" id="acct-delete-username" autocomplete="off" required></div>
            <p class="acct-err" id="acct-delete-error" role="alert"></p>
            <button class="acct-delete" id="acct-delete-confirm" type="submit">Delete Aermanently</button>
            <button class="acct-btn-ghost" id="acct-delete-cancel" type="button">Cancel</button>
          </form>
        </div>`;
      document.body.appendChild(modal);
      $("#acct-delete-cancel", modal).addEventListener("click", () => { modal.hidden = true; });
      $("#acct-delete-form", modal).addEventListener("submit", async (event) => {
        event.preventDefault();
        const password = $("#acct-delete-password", modal).value;
        const confirmUsername = $("#acct-delete-username", modal).value.trim();
        const error = $("#acct-delete-error", modal);
        const confirm = $("#acct-delete-confirm", modal);
        error.textContent = "";
        if (confirmUsername.toLowerCase() !== String(user.username).toLowerCase()) {
          error.textContent = "The username does not match your account";
          return;
        }
        confirm.disabled = true;
        confirm.textContent = "Deleting…";
        let res;
        try {
          res = await api("me", {
            method: "DELETE",
            body: { password, confirmUsername },
          });
        } catch {
          confirm.disabled = false;
          confirm.textContent = "Delete account permanently";
          error.textContent = "Network error — account was not deleted";
          return;
        }
        if (!res.ok || !res.j || !res.j.ok) {
          confirm.disabled = false;
          confirm.textContent = "Delete account permanently";
          error.textContent = (res.j && res.j.error) || "Couldn't delete the account";
          return;
        }
        modal.hidden = true;
        user = null;
        renderAll();
        toast("Account deleted. Local browser data remains on this device.");
      });
    }
    $("#acct-delete-password", modal).value = "";
    $("#acct-delete-username", modal).value = "";
    $("#acct-delete-error", modal).textContent = "";
    modal.hidden = false;
  }

  function renderAvatar() {
    const b = $("#acct-btn");
    if (!b) return;
    const av = b.querySelector(".acct-av");
    const svg = b.querySelector("svg");
    if (user) {
      const p = prof();
      b.classList.add("has-user");
      av.style.display = "grid";
      av.style.background = p.color || "#1fd1a3";
      av.textContent = p.emoji || DEFAULT_EMOJI;
      if (svg) svg.style.display = "none";
    } else {
      b.classList.remove("has-user");
      av.style.display = "none";
      if (svg) svg.style.display = "";
    }
  }

  function renderAll() {
    renderAvatar();
    const so = $("#acct-signedout"), si = $("#acct-signedin");
    if (so && si) {
      so.hidden = !!user;
      si.hidden = !user;
      if (user) renderSignedIn();
    }
  }

  // ---- view + modal control -------------------------------------------------
  function showProfile() {
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.dataset.view === "profile"));
    document.querySelectorAll(".nav-btn[data-nav]").forEach((b) => b.classList.remove("active"));
    const b = $("#acct-btn");
    if (b) b.classList.add("active");
  }
  function openModal(mode) {
    const m = $("#acct-modal");
    if (!m) return;
    m._setMode(mode || "login");
    m.hidden = false;
    setTimeout(() => $("#acct-u", m).focus(), 60);
  }
  function closeModal() {
    const m = $("#acct-modal");
    if (m) m.hidden = true;
  }
  async function signOut() {
    await api("logout", { method: "POST" }).catch(() => {});
    user = null;
    renderAll();
    toast("Signed out — your settings stay on this device");
  }
  // Clicking any OTHER dock nav button should drop the account button's active ring.
  document.addEventListener("click", (e) => {
    const nav = e.target.closest(".nav-btn[data-nav]");
    if (nav && nav.id !== "acct-btn") {
      const b = $("#acct-btn");
      if (b) b.classList.remove("active");
    }
  });

  // ---- boot -----------------------------------------------------------------
  async function init() {
    let me;
    try {
      me = await api("me");
    } catch {
      return; // backend unreachable on this origin — leave the app untouched
    }
    if (me.status === 503 || !me.j) return; // feature off / not a backend origin
    injectStyles();
    buildDockButton();
    buildModal();
    buildProfileView();
    hookLocalStorage();
    user = (me.j && me.j.user) || null;
    if (user) {
      // Already signed in (cookie) — fold any server settings into this browser.
      if (applyServerSettings(user.settings || {})) {
        renderAll();
        // don't force a reload on passive load; app.js already read localStorage
        // before us, so nudge once per session if something actually changed.
        if (!sessionStorage.getItem("halcyon:acct-synced")) {
          sessionStorage.setItem("halcyon:acct-synced", "1");
          setTimeout(() => location.reload(), 400);
          return;
        }
      }
    }
    renderAll();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
