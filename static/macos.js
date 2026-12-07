// Interactive workspace controls, lazy optional design-system chrome, and Spotlight Search.
// Zero dependencies, safe DOM builders (no innerHTML). Keeps static HTML lean for SEO & mobile speed:
// optional OS/IDE chrome, settings menu, header mega-menus, and /term-data.json only load on demand.
(function () {
  var root = document.documentElement;
  var wrap = document.getElementById("settings-wrap");
  var btn = document.getElementById("settings-toggle");
  var panel = document.getElementById("settings-panel");
  var navToggle = document.getElementById("notion-nav-toggle");
  var sidebarSearchBtn = document.getElementById("sidebar-search-btn");
  var topbarSearchBtn = document.getElementById("topbar-search-btn");
  var curPath = location.pathname;

  function el(tag, cls, attrs, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (attrs) {
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k) && attrs[k] !== null && attrs[k] !== undefined) {
          n.setAttribute(k, String(attrs[k]));
        }
      }
    }
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function svgIcon(id, size, cls) {
    var ns = "http://www.w3.org/2000/svg";
    var s = document.createElementNS(ns, "svg");
    s.setAttribute("class", cls ? "ui-icon " + cls : "ui-icon");
    s.setAttribute("width", String(size || 15));
    s.setAttribute("height", String(size || 15));
    s.setAttribute("aria-hidden", "true");
    var u = document.createElementNS(ns, "use");
    u.setAttribute("href", "#" + id);
    s.appendChild(u);
    return s;
  }

  function loadData() {
    if (!window.__siteDataPromise) {
      window.__siteDataPromise = fetch("/term-data.json").then(function (r) {
        if (!r.ok) throw new Error("term-data fetch failed");
        return r.json();
      });
    }
    return window.__siteDataPromise;
  }

  // ---- Style & Asset Activation ----
  function activateStyle(st) {
    root.dataset.style = st;
    if (st !== "notion" && window.__ensureThemesCss) window.__ensureThemesCss();
    if (st === "terminal" && window.__ensureTermJs) window.__ensureTermJs();
    ensureChromeForStyle(st);
    try { localStorage.setItem("style", st); } catch (e) {}
    syncUI();
  }

  // ---- Lazy Optional Theme Chrome (OS/IDE/Header Nav) ----
  var builtChrome = {};
  var clockInterval = 0;

  function ensureHeaderNav() {
    if (builtChrome.headerNav) return;
    var topbar = document.querySelector(".notion-topbar");
    var actions = document.querySelector(".notion-topbar-actions");
    if (!topbar || !actions) return;
    builtChrome.headerNav = true;

    var nav = el("nav", "notion-header-nav", { "aria-label": "Primary" });
    var links = [
      ["Home", "/"],
      ["Projects", "/projects/"],
      ["Knowledge Hub", "/posts/"],
      ["Build logs", "/build-log/"],
      ["Learning", "/learn/"],
      ["Progress", "/progress/"],
      ["Experience", "/experience/"]
    ];
    for (var i = 0; i < links.length; i++) {
      var a = el("a", "mega-link", { href: links[i][1] }, links[i][0]);
      if ((links[i][1] === "/" && curPath === "/") || (links[i][1] !== "/" && curPath.indexOf(links[i][1]) === 0)) {
        a.setAttribute("aria-current", "page");
      }
      nav.appendChild(a);
    }
    topbar.insertBefore(nav, actions);
  }

  function ensureOsBar() {
    if (builtChrome.osBar) return;
    builtChrome.osBar = true;
    var bar = el("nav", "os-bar", { "aria-label": "Workspace dock" });
    var start = el("a", "os-start", { href: "/" });
    start.appendChild(el("span", "os-orb", { "aria-hidden": "true" }));
    start.appendChild(el("span", "os-start-label", null, "Start"));
    bar.appendChild(start);

    var dock = el("div", "os-dock-items");
    var items = [
      ["/", "ic-home", "Home"],
      ["/experience/", "ic-compass", "Experience"],
      ["/projects/", "ic-grid", "Projects"],
      ["/posts/", "ic-book", "Hub"],
      ["/build-log/", "ic-terminal", "Logs"],
      ["/learn/", "ic-layers", "Learn"],
      ["/books/", "ic-bookmark", "Books"],
      ["/progress/", "ic-activity", "Progress"]
    ];
    for (var i = 0; i < items.length; i++) {
      var a = el("a", "os-dock-item", { href: items[i][0] });
      a.appendChild(svgIcon(items[i][1], 15));
      a.appendChild(el("span", null, null, items[i][2]));
      dock.appendChild(a);
    }
    bar.appendChild(dock);

    var tray = el("div", "os-tray", { "aria-hidden": "true" });
    tray.appendChild(el("span", "os-tray-status", null, "404human · zola"));
    bar.appendChild(tray);
    document.body.appendChild(bar);
  }

  function ensureWinControls() {
    if (builtChrome.winControls) return;
    var actions = document.querySelector(".notion-topbar-actions");
    if (!actions) return;
    builtChrome.winControls = true;
    var wc = el("span", "win-controls", { "aria-hidden": "true" });
    wc.appendChild(el("span", "wc-btn wc-min", null, "–"));
    wc.appendChild(el("span", "wc-btn wc-max", null, "□"));
    wc.appendChild(el("span", "wc-btn wc-close", null, "×"));
    actions.appendChild(wc);
  }

  function ensureVscodeBar() {
    if (builtChrome.vscode) return;
    var app = document.querySelector(".notion-app");
    if (!app) return;
    builtChrome.vscode = true;
    var bar = el("nav", "vscode-activity", { "aria-label": "Activity bar" });
    var items = [
      ["/", "Explorer", "ic-file", true],
      ["/posts/", "Knowledge Hub", "ic-search", false],
      ["/projects/", "Projects", "ic-grid", false],
      ["/build-log/", "Build logs", "ic-terminal", false],
      ["/learn/", "Learning", "ic-layers", false],
      ["/progress/", "Progress", "ic-activity", false]
    ];
    for (var i = 0; i < items.length; i++) {
      var cls = "vsc-act-btn" + (items[i][3] ? " is-active" : "") + (i === items.length - 1 ? " vsc-act-bottom" : "");
      var a = el("a", cls, { href: items[i][0], title: items[i][1] });
      a.appendChild(svgIcon(items[i][2], 20));
      bar.appendChild(a);
    }
    app.insertBefore(bar, app.firstChild);
  }

  function ensureMacChrome() {
    if (builtChrome.macos) return;
    builtChrome.macos = true;

    var bar = el("div", "mac-menubar", { role: "region", "aria-label": "macOS menu bar" });
    var left = el("div", "mac-menu-left");
    var apple = el("a", "mac-apple", { href: "/", "aria-label": "404human Home" });
    apple.appendChild(svgIcon("ic-command", 13));
    left.appendChild(apple);
    left.appendChild(el("a", "mac-app-name", { href: "/" }, "404human"));
    var mlinks = [
      ["Experience", "/experience/"], ["Projects", "/projects/"], ["Writing", "/posts/"],
      ["Build logs", "/build-log/"], ["Learning", "/learn/"], ["Books", "/books/"], ["Progress", "/progress/"]
    ];
    for (var i = 0; i < mlinks.length; i++) {
      left.appendChild(el("a", "mac-menu-link", { href: mlinks[i][1] }, mlinks[i][0]));
    }

    var right = el("div", "mac-menu-right");
    var spotBtn = el("button", "mac-menu-btn", { type: "button", id: "mac-spotlight-btn", "aria-label": "Open Spotlight search (Command K)" });
    spotBtn.appendChild(svgIcon("ic-search", 12));
    spotBtn.appendChild(el("span", null, null, "Spotlight"));
    spotBtn.appendChild(el("kbd", null, null, "⌘K"));
    spotBtn.addEventListener("click", toggleSpotlight);
    right.appendChild(spotBtn);
    right.appendChild(el("span", "mac-status", null, "Rust · Zola"));
    var clockEl = el("span", "mac-clock", { id: "mac-clock", "aria-hidden": "true" });
    right.appendChild(clockEl);

    bar.appendChild(left);
    bar.appendChild(right);
    document.body.insertBefore(bar, document.body.firstChild);

    var pill = el("button", "mac-restore-pill", { type: "button", id: "mac-restore-pill", hidden: "" });
    pill.appendChild(svgIcon("ic-command", 14));
    pill.appendChild(el("span", null, null, "404human minimized — click to restore window"));
    pill.addEventListener("click", function () { setWinState(""); });
    document.body.insertBefore(pill, bar.nextSibling);

    var sidebar = document.querySelector(".notion-sidebar");
    if (sidebar) {
      var lights = el("div", "mac-lights", { "aria-label": "Window controls" });
      lights.appendChild(el("button", "mac-dot mac-red", { type: "button", "data-mac-win": "min", title: "Minimize to Dock", "aria-label": "Minimize window" }, "×"));
      lights.appendChild(el("button", "mac-dot mac-yellow", { type: "button", "data-mac-win": "compact", title: "Toggle compact width", "aria-label": "Toggle compact window" }, "–"));
      lights.appendChild(el("button", "mac-dot mac-green", { type: "button", "data-mac-win": "full", title: "Toggle Full Screen", "aria-label": "Toggle full screen" }, "+"));
      sidebar.insertBefore(lights, sidebar.firstChild);
    }

    function updateClock() {
      var now = new Date();
      try {
        clockEl.textContent = now.toLocaleTimeString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
      } catch (e) {
        clockEl.textContent = now.getHours() + ":" + String(now.getMinutes()).padStart(2, "0");
      }
    }
    updateClock();
    if (!clockInterval) clockInterval = setInterval(updateClock, 30000);
  }

  function setWinState(state) {
    var restorePill = document.getElementById("mac-restore-pill");
    if (!state || root.dataset.macState === state) {
      delete root.dataset.macState;
      if (restorePill) restorePill.hidden = true;
    } else {
      root.dataset.macState = state;
      if (restorePill) restorePill.hidden = state !== "minimized";
    }
  }

  function ensureChromeForStyle(st) {
    if (st === "notion" && root.dataset.notionNav === "header") ensureHeaderNav();
    if (st === "macos") { ensureMacChrome(); ensureOsBar(); }
    if (st === "win7" || st === "win97") { ensureWinControls(); ensureOsBar(); }
    if (st === "vscode") { ensureVscodeBar(); ensureOsBar(); }
    if (st === "figma" || st === "terminal") ensureOsBar();
    if (st !== "macos") setWinState("");
  }

  // ---- Lazy Settings Panel ----
  var settingsBuilt = false;
  function buildSettingsPanel() {
    if (settingsBuilt || !panel) return;
    settingsBuilt = true;

    var groups = [
      ["Default & Workspaces", [
        ["notion", "Notion"], ["html", "HTML Only"], ["linear", "Linear"],
        ["obsidian", "Obsidian"], ["notes", "Notes"], ["swiss", "Swiss"]
      ]],
      ["Dev & Design", [
        ["vscode", "VS Code"], ["figma", "Figma"], ["docs", "Vercel Docs"], ["terminal", "Terminal"]
      ]],
      ["Operating Systems", [
        ["macos", "macOS"], ["arc", "Arc"], ["win7", "Windows 7"], ["win97", "Windows 97"]
      ]]
    ];

    for (var g = 0; g < groups.length; g++) {
      var sg = el("div", "settings-group");
      sg.appendChild(el("div", "settings-heading", null, groups[g][0]));
      var grid = el("div", "style-grid", { role: "group", "aria-label": groups[g][0] });
      var opts = groups[g][1];
      for (var o = 0; o < opts.length; o++) {
        var b = el("button", "style-opt", { type: "button", "data-set-style": opts[o][0], "aria-pressed": "false" });
        b.appendChild(el("span", "style-swatch sw-" + opts[o][0], { "aria-hidden": "true" }));
        b.appendChild(el("span", null, null, opts[o][1]));
        grid.appendChild(b);
      }
      sg.appendChild(grid);
      panel.appendChild(sg);
    }

    var navGroup = el("div", "settings-group settings-notion-only");
    navGroup.appendChild(el("div", "settings-heading", null, "Notion Navigation"));
    var navSeg = el("div", "seg-control", { role: "group", "aria-label": "Notion navigation layout" });
    navSeg.appendChild(el("button", "seg-btn", { type: "button", "data-set-notion-nav": "sidebar", "aria-pressed": "true" }, "Sidebar"));
    navSeg.appendChild(el("button", "seg-btn", { type: "button", "data-set-notion-nav": "header", "aria-pressed": "false" }, "Header"));
    navGroup.appendChild(navSeg);
    panel.appendChild(navGroup);

    var row = el("div", "settings-row");
    var tGroup = el("div", "settings-group");
    tGroup.appendChild(el("div", "settings-heading", null, "Theme"));
    var tSeg = el("div", "seg-control", { role: "group", "aria-label": "Color theme" });
    tSeg.appendChild(el("button", "seg-btn", { type: "button", "data-set-theme": "light", "aria-pressed": "false" }, "Light"));
    tSeg.appendChild(el("button", "seg-btn", { type: "button", "data-set-theme": "dark", "aria-pressed": "false" }, "Dark"));
    tGroup.appendChild(tSeg);
    row.appendChild(tGroup);

    var fGroup = el("div", "settings-group");
    fGroup.appendChild(el("div", "settings-heading", null, "Font"));
    var fSeg = el("div", "seg-control", { role: "group", "aria-label": "Page font" });
    fSeg.appendChild(el("button", "seg-btn", { type: "button", "data-set-font": "sans", "aria-pressed": "true" }, "Sans"));
    fSeg.appendChild(el("button", "seg-btn", { type: "button", "data-set-font": "serif", "aria-pressed": "false" }, "Serif"));
    fSeg.appendChild(el("button", "seg-btn", { type: "button", "data-set-font": "mono", "aria-pressed": "false" }, "Mono"));
    fGroup.appendChild(fSeg);
    row.appendChild(fGroup);
    panel.appendChild(row);

    var foot = el("div", "settings-foot");
    foot.appendChild(el("span", null, null, "Saved in browser"));
    foot.appendChild(el("button", "settings-reset", { id: "settings-reset", type: "button" }, "Reset default"));
    panel.appendChild(foot);
  }

  function syncUI() {
    var curStyle = root.dataset.style || "notion";
    var curTheme = root.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    var curFont = root.dataset.font || "sans";
    var curNav = root.dataset.notionNav === "header" ? "header" : "sidebar";
    if (panel && settingsBuilt) {
      panel.querySelectorAll("[data-set-style]").forEach(function (b) {
        b.setAttribute("aria-pressed", b.getAttribute("data-set-style") === curStyle ? "true" : "false");
      });
      panel.querySelectorAll("[data-set-theme]").forEach(function (b) {
        b.setAttribute("aria-pressed", b.getAttribute("data-set-theme") === curTheme ? "true" : "false");
      });
      panel.querySelectorAll("[data-set-font]").forEach(function (b) {
        b.setAttribute("aria-pressed", b.getAttribute("data-set-font") === curFont ? "true" : "false");
      });
      panel.querySelectorAll("[data-set-notion-nav]").forEach(function (b) {
        b.setAttribute("aria-pressed", b.getAttribute("data-set-notion-nav") === curNav ? "true" : "false");
      });
    }
    if (navToggle) {
      var isHeader = curNav === "header";
      navToggle.setAttribute("aria-pressed", isHeader ? "true" : "false");
      var lbl = isHeader ? "Switch to sidebar navigation" : "Switch to header navigation";
      navToggle.setAttribute("aria-label", lbl);
      navToggle.setAttribute("title", lbl);
    }
  }

  function setSettingsOpen(open) {
    if (!panel || !btn) return;
    if (open) { buildSettingsPanel(); syncUI(); }
    panel.hidden = !open;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  if (wrap && btn && panel) {
    wrap.hidden = false;
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      setSettingsOpen(panel.hidden);
    });
    panel.addEventListener("click", function (e) {
      var target = e.target.closest("button");
      if (!target) return;
      var st = target.getAttribute("data-set-style");
      var th = target.getAttribute("data-set-theme");
      var fn = target.getAttribute("data-set-font");
      var nv = target.getAttribute("data-set-notion-nav");
      if (st) {
        activateStyle(st);
      } else if (th) {
        root.dataset.theme = th;
        try { localStorage.setItem("theme", th); } catch (err) {}
        syncUI();
      } else if (fn) {
        root.dataset.font = fn;
        try { localStorage.setItem("font", fn); } catch (err) {}
        syncUI();
      } else if (nv === "sidebar" || nv === "header") {
        root.dataset.notionNav = nv;
        if (nv === "header") ensureHeaderNav();
        try { localStorage.setItem("notion-nav", nv); } catch (err) {}
        syncUI();
      } else if (target.id === "settings-reset") {
        root.dataset.style = "notion";
        root.dataset.font = "sans";
        root.dataset.notionNav = "sidebar";
        root.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
        setWinState("");
        try {
          localStorage.removeItem("style");
          localStorage.removeItem("font");
          localStorage.removeItem("notion-nav");
          localStorage.removeItem("theme");
        } catch (err) {}
        syncUI();
      }
    });
  }

  if (navToggle) {
    navToggle.addEventListener("click", function () {
      var next = root.dataset.notionNav === "header" ? "sidebar" : "header";
      root.dataset.notionNav = next;
      if (next === "header") ensureHeaderNav();
      try { localStorage.setItem("notion-nav", next); } catch (err) {}
      syncUI();
    });
  }

  document.addEventListener("click", function (e) {
    if (panel && !panel.hidden && wrap && !wrap.contains(e.target)) setSettingsOpen(false);
    if (root.dataset.style === "macos") {
      var winBtn = e.target.closest("[data-mac-win]");
      if (winBtn) {
        var action = winBtn.getAttribute("data-mac-win");
        if (action === "min") setWinState("minimized");
        else if (action === "compact") setWinState("compact");
        else if (action === "full") setWinState("full");
        return;
      }
      var dockItem = e.target.closest(".os-dock-item");
      if (dockItem && root.dataset.macState === "minimized") setWinState("");
    }
  });

  // ---- Lazy Spotlight Search (fetches /term-data.json ONLY when opened) ----
  var spotWrap = null;
  var spotInput = null;
  var spotList = null;
  var INDEX = null;
  var results = [];
  var activeIdx = 0;

  function buildSpotlightDom() {
    if (spotWrap) return;
    spotWrap = el("div", "mac-spot-backdrop", { id: "mac-spotlight", hidden: "", role: "dialog", "aria-modal": "true", "aria-label": "Spotlight search" });
    var box = el("div", "mac-spot-box");
    var row = el("div", "mac-spot-input-row");
    row.appendChild(svgIcon("ic-search", 18, "mac-spot-icon"));
    spotInput = el("input", "mac-spot-input", { id: "mac-spot-input", type: "text", autocomplete: "off", spellcheck: "false", placeholder: "Search articles, projects, styles…" });
    row.appendChild(spotInput);
    row.appendChild(el("kbd", "mac-spot-kbd", null, "ESC"));
    box.appendChild(row);
    spotList = el("ul", "mac-spot-list", { id: "mac-spot-list", role: "listbox" });
    box.appendChild(spotList);
    var foot = el("div", "mac-spot-foot");
    foot.appendChild(el("span", null, null, "↑↓ navigate · ↵ open · Esc close"));
    foot.appendChild(el("span", null, null, "404human.dev"));
    box.appendChild(foot);
    spotWrap.appendChild(box);
    document.body.appendChild(spotWrap);

    spotWrap.addEventListener("click", function (e) {
      if (e.target === spotWrap) { closeSpotlight(); return; }
      var li = e.target.closest(".mac-spot-item");
      if (li) activateSpotlight(Number(li.dataset.idx));
    });
    spotInput.addEventListener("input", function () { renderSpotlight(spotInput.value); });
    spotInput.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { e.preventDefault(); highlightSpotlight(activeIdx + 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); highlightSpotlight(activeIdx - 1); }
      else if (e.key === "Enter") { e.preventDefault(); activateSpotlight(activeIdx); }
      else if (e.key === "Escape") { e.preventDefault(); closeSpotlight(); }
    });
  }

  function buildIndex(DATA) {
    var out = [
      { group: "Pages", title: "Home", sub: "Workspace overview", href: DATA.urls.home },
      { group: "Pages", title: "Experience", sub: "~2019–present · UpliftAI core, Oplakart (~₹5L), OSS", href: DATA.urls.experience || "/experience/" },
      { group: "Pages", title: "Projects", sub: DATA.projectsCount + " tracked projects", href: DATA.urls.projects },
      { group: "Pages", title: "Knowledge Hub", sub: DATA.postsCount + " articles", href: DATA.urls.posts },
      { group: "Pages", title: "Build logs", sub: DATA.logsCount + " project logs", href: DATA.urls.logs },
      { group: "Pages", title: "Learning", sub: "Hands-on study notes", href: DATA.urls.learn },
      { group: "Pages", title: "Lessons", sub: "Short daily engineering notes", href: DATA.urls.lessons || "/lessons/" },
      { group: "Pages", title: "Books", sub: "Reading list & books finished", href: DATA.urls.books || "/books/" },
      { group: "Pages", title: "Progress", sub: "Full project ledger", href: DATA.urls.progress }
    ];
    for (var i = 0; i < DATA.projects.length; i++) {
      var pr = DATA.projects[i];
      out.push({ group: "Projects", title: pr.name, sub: (pr.status ? "[" + pr.status + "] " : "") + (pr.about || ""), href: pr.href || pr.site || DATA.urls.projects });
    }
    for (var j = 0; j < DATA.posts.length; j++) {
      var po = DATA.posts[j];
      out.push({ group: "Articles", title: po.title, sub: po.date + " · " + po.time + " min read", href: po.href });
    }
    var styles = [
      ["notion", "Notion", "Default calm editorial workspace"],
      ["html", "HTML Only", "Clean minimal raw HTML document"],
      ["linear", "Linear", "Issue tracker & cycle roadmap"],
      ["vscode", "VS Code", "IDE workbench with file tree & tabs"],
      ["figma", "Figma", "Spatial dot-grid canvas & artboard frames"],
      ["obsidian", "Obsidian", "PKM vault with wikilinks & frontmatter"],
      ["arc", "Arc", "Tinted Space frame & pinned icon grid"],
      ["notes", "Notes", "Warm paper writer's notebook"],
      ["docs", "Vercel Docs", "Monochrome hairline technical docs"],
      ["macos", "macOS", "Menu Bar, Finder window, Spotlight & Dock"],
      ["win7", "Windows 7", "Aero Glass Explorer + Taskbar"],
      ["win97", "Windows 97", "Classic 3D bevels + Start Taskbar"],
      ["terminal", "Terminal", "Interactive tmux CLI shell"],
      ["swiss", "Swiss", "International Typographic broadsheet"]
    ];
    for (var s = 0; s < styles.length; s++) {
      out.push({ group: "Appearance", title: "Switch to " + styles[s][1], sub: styles[s][2], style: styles[s][0] });
    }
    out.push({ group: "Appearance", title: "Toggle Light / Dark", sub: "Switch color scheme", toggleTheme: true });
    return out;
  }

  function renderSpotlight(query) {
    if (!INDEX || !spotList) return;
    var q = (query || "").toLowerCase().trim();
    results = [];
    for (var k = 0; k < INDEX.length; k++) {
      var item = INDEX[k];
      if (!q || item.title.toLowerCase().indexOf(q) !== -1 || item.sub.toLowerCase().indexOf(q) !== -1 || item.group.toLowerCase().indexOf(q) !== -1) {
        results.push(item);
        if (results.length >= 8) break;
      }
    }
    activeIdx = 0;
    spotList.textContent = "";
    if (!results.length) {
      spotList.appendChild(el("li", "mac-spot-empty", null, 'No results for "' + query + '"'));
      return;
    }
    for (var r = 0; r < results.length; r++) {
      var it = results[r];
      var li = el("li", "mac-spot-item" + (r === 0 ? " is-active" : ""), { role: "option", "aria-selected": r === 0 ? "true" : "false" });
      li.dataset.idx = String(r);
      var left = el("div", "mac-spot-main");
      left.appendChild(el("span", "mac-spot-title", null, it.title));
      left.appendChild(el("span", "mac-spot-sub", null, it.sub));
      li.appendChild(left);
      li.appendChild(el("span", "mac-spot-group", null, it.group));
      spotList.appendChild(li);
    }
  }

  function highlightSpotlight(idx) {
    if (!spotList) return;
    var items = spotList.querySelectorAll(".mac-spot-item");
    if (!items.length) return;
    activeIdx = (idx + items.length) % items.length;
    for (var i = 0; i < items.length; i++) {
      var on = i === activeIdx;
      items[i].classList.toggle("is-active", on);
      items[i].setAttribute("aria-selected", on ? "true" : "false");
    }
  }

  function activateSpotlight(idx) {
    var item = results[idx];
    if (!item) return;
    closeSpotlight();
    if (item.style) {
      activateStyle(item.style);
    } else if (item.toggleTheme) {
      var next = root.dataset.theme === "dark" ? "light" : "dark";
      root.dataset.theme = next;
      try { localStorage.setItem("theme", next); } catch (e) {}
      syncUI();
    } else if (item.href) {
      window.location.href = item.href;
    }
  }

  function openSpotlight() {
    buildSpotlightDom();
    spotWrap.hidden = false;
    spotInput.value = "";
    spotInput.focus();
    if (INDEX) {
      renderSpotlight("");
    } else {
      spotList.textContent = "";
      spotList.appendChild(el("li", "mac-spot-empty", null, "Loading index…"));
      loadData().then(function (data) {
        INDEX = buildIndex(data);
        renderSpotlight(spotInput.value);
      }).catch(function () {});
    }
  }

  function closeSpotlight() {
    if (spotWrap) spotWrap.hidden = true;
  }

  function toggleSpotlight() {
    if (!spotWrap || spotWrap.hidden) openSpotlight();
    else closeSpotlight();
  }

  if (sidebarSearchBtn) sidebarSearchBtn.addEventListener("click", toggleSpotlight);
  if (topbarSearchBtn) topbarSearchBtn.addEventListener("click", toggleSpotlight);

  document.addEventListener("keydown", function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      toggleSpotlight();
    } else if (e.key === "Escape") {
      if (spotWrap && !spotWrap.hidden) closeSpotlight();
      if (panel && !panel.hidden) { setSettingsOpen(false); if (btn) btn.focus(); }
    }
  });

  // Initialize chrome only if a saved non-default style or header nav is active
  ensureChromeForStyle(root.dataset.style || "notion");
  syncUI();
  new MutationObserver(function () {
    ensureChromeForStyle(root.dataset.style || "notion");
  }).observe(root, { attributes: true, attributeFilter: ["data-style", "data-notion-nav"] });
})();

/* Fit sidebar Latest writing to exact whole articles without scrolling or clipping */
(function () {
  var sidebar = document.querySelector(".notion-sidebar");
  var section = document.querySelector(".sidebar-writing");
  if (!sidebar || !section) return;
  var list = section.querySelector(".sidebar-sublist");
  var items = list ? Array.prototype.slice.call(list.children) : [];
  if (!items.length) return;

  function fit() {
    var cs = getComputedStyle(sidebar);
    if (cs.display === "none") return;
    for (var i = 0; i < items.length; i++) items[i].hidden = false;

    var padTop = parseFloat(cs.paddingTop) || 0;
    var padBot = parseFloat(cs.paddingBottom) || 0;
    var gap = parseFloat(cs.rowGap || cs.gap) || 0;
    var visibleChildren = 0;
    var otherHeight = 0;
    for (var c = 0; c < sidebar.children.length; c++) {
      var el = sidebar.children[c];
      if (getComputedStyle(el).display === "none") continue;
      visibleChildren++;
      if (el !== section) otherHeight += el.getBoundingClientRect().height;
    }
    var totalGaps = Math.max(0, visibleChildren - 1) * gap;
    var label = section.querySelector(".sidebar-label");
    var more = section.querySelector(".sidebar-more");
    var secGap = parseFloat(getComputedStyle(section).rowGap || getComputedStyle(section).gap) || 0;
    var chromeInSection =
      (label ? label.getBoundingClientRect().height + secGap : 0) +
      (more ? more.getBoundingClientRect().height + (parseFloat(getComputedStyle(more).marginTop) || 0) + secGap : 0);

    var avail = sidebar.clientHeight - padTop - padBot - otherHeight - totalGaps - chromeInSection - 4;
    var listGap = parseFloat(getComputedStyle(list).rowGap || getComputedStyle(list).gap) || 0;
    var used = 0;
    var shown = 0;
    for (var j = 0; j < items.length; j++) {
      var h = items[j].getBoundingClientRect().height;
      var next = used + (shown > 0 ? listGap : 0) + h;
      if (next <= avail || shown < 1) {
        items[j].hidden = false;
        used = next;
        shown++;
      } else {
        items[j].hidden = true;
      }
    }
  }

  var raf = 0;
  function schedule() {
    if (raf) cancelAnimationFrame(raf);
    raf = requestAnimationFrame(fit);
  }
  fit();
  window.addEventListener("resize", schedule);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);
  new MutationObserver(schedule).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-style", "data-font", "data-mac-state", "data-notion-nav"],
  });
})();
