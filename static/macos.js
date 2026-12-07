// macOS App interactions for 404human.dev (active only when data-style="macos").
// Zero dependencies, safe DOM builders (no innerHTML), shares Zola #term-data JSON.
(function () {
  var root = document.documentElement;
  var clockEl = document.getElementById("mac-clock");
  var spotBtn = document.getElementById("mac-spotlight-btn");
  var sidebarSearchBtn = document.getElementById("sidebar-search-btn");
  var topbarSearchBtn = document.getElementById("topbar-search-btn");
  var spotWrap = document.getElementById("mac-spotlight");
  var spotInput = document.getElementById("mac-spot-input");
  var spotList = document.getElementById("mac-spot-list");
  var restorePill = document.getElementById("mac-restore-pill");
  if (!spotWrap || !spotInput || !spotList) return;

  function loadData() {
    var inlineEl = document.getElementById("term-data");
    if (inlineEl) {
      try { return Promise.resolve(JSON.parse(inlineEl.textContent)); } catch (e) {}
    }
    if (!window.__siteDataPromise) {
      window.__siteDataPromise = fetch("/term-data.json").then(function (r) {
        if (!r.ok) throw new Error("term-data fetch failed");
        return r.json();
      });
    }
    return window.__siteDataPromise;
  }

  loadData().then(function (DATA) {

  // Build searchable index from Zola build-time data
  var INDEX = [];
  var pageItems = [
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
  for (var p = 0; p < pageItems.length; p++) INDEX.push(pageItems[p]);
  var CORE = ["Colophon CMS", "Durable Runner", "Service Monitor", "jsrt", "MiniBTC"];
  var sortedProjects = DATA.projects.slice().sort(function (a, b) {
    var ai = CORE.indexOf(a.name);
    var bi = CORE.indexOf(b.name);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return 0;
  });
  for (var i = 0; i < sortedProjects.length; i++) {
    var pr = sortedProjects[i];
    INDEX.push({
      group: "Projects",
      title: pr.name,
      sub: (pr.status ? "[" + pr.status + "] " : "") + (pr.about || ""),
      href: pr.href || pr.site || DATA.urls.projects
    });
  }
  for (var j = 0; j < DATA.posts.length; j++) {
    var po = DATA.posts[j];
    INDEX.push({
      group: "Articles",
      title: po.title,
      sub: po.date + " · " + po.time + " min read",
      href: po.href
    });
  }
  var styleActions = [
    { group: "Appearance", title: "Switch to Notion", sub: "Default calm editorial workspace", style: "notion" },
    { group: "Appearance", title: "Switch to HTML Only", sub: "Clean minimal raw HTML document", style: "html" },
    { group: "Appearance", title: "Switch to Linear", sub: "Issue tracker & cycle roadmap", style: "linear" },
    { group: "Appearance", title: "Switch to VS Code", sub: "IDE workbench with file tree & tabs", style: "vscode" },
    { group: "Appearance", title: "Switch to Figma", sub: "Spatial dot-grid canvas & artboard frames", style: "figma" },
    { group: "Appearance", title: "Switch to Obsidian", sub: "PKM vault with wikilinks & frontmatter", style: "obsidian" },
    { group: "Appearance", title: "Switch to Arc", sub: "Tinted Space frame & pinned icon grid", style: "arc" },
    { group: "Appearance", title: "Switch to Notes", sub: "Warm paper writer's notebook", style: "notes" },
    { group: "Appearance", title: "Switch to Vercel Docs", sub: "Monochrome hairline technical docs", style: "docs" },
    { group: "Appearance", title: "Switch to macOS", sub: "Menu Bar, Finder window, Spotlight & Dock", style: "macos" },
    { group: "Appearance", title: "Switch to Windows 7", sub: "Aero Glass Explorer + Taskbar", style: "win7" },
    { group: "Appearance", title: "Switch to Windows 97", sub: "Classic 3D bevels + Start Taskbar", style: "win97" },
    { group: "Appearance", title: "Switch to Terminal", sub: "Interactive tmux CLI shell", style: "terminal" },
    { group: "Appearance", title: "Switch to Swiss", sub: "International Typographic broadsheet", style: "swiss" },
    { group: "Appearance", title: "Toggle Notion Sidebar / Header", sub: "Switch Notion between sidebar and top header nav", toggleNotionNav: true },
    { group: "Appearance", title: "Toggle Light / Dark", sub: "Switch macOS appearance", toggleTheme: true }
  ];
  for (var s = 0; s < styleActions.length; s++) INDEX.push(styleActions[s]);

  var results = [];
  var activeIdx = 0;

  function isMac() {
    return root.dataset.style === "macos";
  }

  function syncSettingsUI() {
    var panel = document.getElementById("settings-panel");
    var curStyle = root.dataset.style || "notion";
    var curTheme = root.dataset.theme || "light";
    var curNav = root.dataset.notionNav === "header" ? "header" : "sidebar";
    if (panel) {
      panel.querySelectorAll("[data-set-style]").forEach(function (b) {
        b.setAttribute("aria-pressed", b.getAttribute("data-set-style") === curStyle ? "true" : "false");
      });
      panel.querySelectorAll("[data-set-theme]").forEach(function (b) {
        b.setAttribute("aria-pressed", b.getAttribute("data-set-theme") === curTheme ? "true" : "false");
      });
      panel.querySelectorAll("[data-set-notion-nav]").forEach(function (b) {
        b.setAttribute("aria-pressed", b.getAttribute("data-set-notion-nav") === curNav ? "true" : "false");
      });
    }
    var navToggle = document.getElementById("notion-nav-toggle");
    if (navToggle) {
      var isHeader = curNav === "header";
      navToggle.setAttribute("aria-pressed", isHeader ? "true" : "false");
      var lbl = isHeader ? "Switch to sidebar navigation" : "Switch to header navigation";
      navToggle.setAttribute("aria-label", lbl);
      navToggle.setAttribute("title", lbl);
    }
  }

  // ---- Menu Bar Clock ----
  function updateClock() {
    if (!clockEl) return;
    var now = new Date();
    try {
      clockEl.textContent = now.toLocaleTimeString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
    } catch (e) {
      clockEl.textContent = now.getHours() + ":" + String(now.getMinutes()).padStart(2, "0");
    }
  }
  updateClock();
  setInterval(updateClock, 30000);

  // ---- Interactive Traffic-Light Window States ----
  function setWinState(state) {
    if (!state || root.dataset.macState === state) {
      delete root.dataset.macState;
      if (restorePill) restorePill.hidden = true;
    } else {
      root.dataset.macState = state;
      if (restorePill) restorePill.hidden = state !== "minimized";
    }
  }

  document.addEventListener("click", function (e) {
    if (!isMac()) return;
    var winBtn = e.target.closest("[data-mac-win]");
    if (winBtn) {
      var action = winBtn.getAttribute("data-mac-win");
      if (action === "min") setWinState("minimized");
      else if (action === "compact") setWinState("compact");
      else if (action === "full") setWinState("full");
      return;
    }
    // Clicking Dock Home icon while minimized restores the window cleanly
    var dockItem = e.target.closest(".os-dock-item");
    if (dockItem && root.dataset.macState === "minimized") {
      setWinState("");
    }
  });

  if (restorePill) {
    restorePill.addEventListener("click", function () {
      setWinState("");
    });
  }

  // Clear macOS window state if user switches away from macOS
  new MutationObserver(function () {
    if (!isMac()) setWinState("");
  }).observe(root, { attributes: true, attributeFilter: ["data-style"] });

  // ---- Spotlight Search ----
  function renderSpotlight(query) {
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
      var empty = document.createElement("li");
      empty.className = "mac-spot-empty";
      empty.textContent = 'No results for "' + query + '"';
      spotList.appendChild(empty);
      return;
    }

    for (var r = 0; r < results.length; r++) {
      var it = results[r];
      var li = document.createElement("li");
      li.className = "mac-spot-item" + (r === 0 ? " is-active" : "");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", r === 0 ? "true" : "false");
      li.dataset.idx = String(r);

      var left = document.createElement("div");
      left.className = "mac-spot-main";
      var t = document.createElement("span");
      t.className = "mac-spot-title";
      t.textContent = it.title;
      var sub = document.createElement("span");
      sub.className = "mac-spot-sub";
      sub.textContent = it.sub;
      left.appendChild(t);
      left.appendChild(sub);

      var badge = document.createElement("span");
      badge.className = "mac-spot-group";
      badge.textContent = it.group;

      li.appendChild(left);
      li.appendChild(badge);
      spotList.appendChild(li);
    }
  }

  function highlight(idx) {
    var items = spotList.querySelectorAll(".mac-spot-item");
    if (!items.length) return;
    activeIdx = (idx + items.length) % items.length;
    for (var i = 0; i < items.length; i++) {
      var on = i === activeIdx;
      items[i].classList.toggle("is-active", on);
      items[i].setAttribute("aria-selected", on ? "true" : "false");
    }
  }

  function activate(idx) {
    var item = results[idx];
    if (!item) return;
    closeSpotlight();
    if (item.style) {
      root.dataset.style = item.style;
      try { localStorage.setItem("style", item.style); } catch (e) {}
      syncSettingsUI();
    } else if (item.toggleNotionNav) {
      root.dataset.style = "notion";
      var nextNav = root.dataset.notionNav === "header" ? "sidebar" : "header";
      root.dataset.notionNav = nextNav;
      try {
        localStorage.setItem("style", "notion");
        localStorage.setItem("notion-nav", nextNav);
      } catch (e) {}
      syncSettingsUI();
    } else if (item.toggleTheme) {
      var next = root.dataset.theme === "dark" ? "light" : "dark";
      root.dataset.theme = next;
      try { localStorage.setItem("theme", next); } catch (e) {}
      syncSettingsUI();
    } else if (item.href) {
      window.location.href = item.href;
    }
  }

  function openSpotlight() {
    spotWrap.hidden = false;
    spotInput.value = "";
    renderSpotlight("");
    spotInput.focus();
  }

  function closeSpotlight() {
    spotWrap.hidden = true;
  }

  if (spotBtn) {
    spotBtn.addEventListener("click", function () {
      if (spotWrap.hidden) openSpotlight();
      else closeSpotlight();
    });
  }

  if (sidebarSearchBtn) {
    sidebarSearchBtn.addEventListener("click", function () {
      if (spotWrap.hidden) openSpotlight();
      else closeSpotlight();
    });
  }

  if (topbarSearchBtn) {
    topbarSearchBtn.addEventListener("click", function () {
      if (spotWrap.hidden) openSpotlight();
      else closeSpotlight();
    });
  }

  spotWrap.addEventListener("click", function (e) {
    if (e.target === spotWrap) {
      closeSpotlight();
      return;
    }
    var li = e.target.closest(".mac-spot-item");
    if (li) activate(Number(li.dataset.idx));
  });

  spotInput.addEventListener("input", function () {
    renderSpotlight(spotInput.value);
  });

  spotInput.addEventListener("keydown", function (e) {
    if (e.key === "ArrowDown") { e.preventDefault(); highlight(activeIdx + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); highlight(activeIdx - 1); }
    else if (e.key === "Enter") { e.preventDefault(); activate(activeIdx); }
    else if (e.key === "Escape") { e.preventDefault(); closeSpotlight(); }
  });

  document.addEventListener("keydown", function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (spotWrap.hidden) openSpotlight();
      else closeSpotlight();
    } else if (e.key === "Escape" && !spotWrap.hidden) {
      closeSpotlight();
    }
  });
  }).catch(function () {});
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
      if (el !== section) {
        otherHeight += el.getBoundingClientRect().height;
      }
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
