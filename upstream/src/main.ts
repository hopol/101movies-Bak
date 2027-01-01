import "./polyfills";
import "./index.css";
import {
  openBookmarkModal,
  shouldShowBookmarkModal,
  type BookmarkModalController,
} from "./components/BookmarkModal";
import {
  mountWatchPartyTrigger,
  openWatchPartyInviteModal,
  showUnsupportedWatchPartyNotice,
  showWatchPartyHandoffToast,
  type WatchPartyTriggerHandle,
} from "./components/WatchPartyUi";
import { getLang, setLang, t, type I18nKey, type UiLang } from "./i18n";
import { icons } from "./icons";
import { initRouter, navigate, remountCurrentRoute } from "./router";
import { pullSyncState } from "./sync";
import {
  applyIndicatorPosition,
  getBrowseMetrics,
  kickIosStandaloneBlurFix,
  syncIosStandaloneViewport,
} from "./utils";
import {
  captureInitialUrlParams,
  isWatchPartySupported,
  watchParty,
} from "./watchParty";

// Polyfill smooth-scroll options API on older Smart TV Chromium engines (WebOS / Tizen)
if (typeof window !== "undefined") {
  (window as any).__APP_BUILD__ = "2026-12-05-v2";
  const proto = Element.prototype;
  const origElScrollTo = proto.scrollTo;
  if (typeof origElScrollTo === "function") {
    proto.scrollTo = function (
      optionsOrX?: ScrollToOptions | number,
      y?: number
    ) {
      try {
        if (typeof optionsOrX === "object" && optionsOrX !== null) {
          (origElScrollTo as (options?: ScrollToOptions) => void).call(this, optionsOrX);
        } else {
          origElScrollTo.call(this, optionsOrX as number, y as number);
        }
      } catch {
        if (typeof optionsOrX === "object" && optionsOrX !== null) {
          if (typeof optionsOrX.left === "number")
            this.scrollLeft = optionsOrX.left;
          if (typeof optionsOrX.top === "number")
            this.scrollTop = optionsOrX.top;
        }
      }
    };
  } else {
    proto.scrollTo = function (
      optionsOrX?: ScrollToOptions | number,
      y?: number
    ) {
      if (typeof optionsOrX === "object" && optionsOrX !== null) {
        if (typeof optionsOrX.left === "number")
          this.scrollLeft = optionsOrX.left;
        if (typeof optionsOrX.top === "number")
          this.scrollTop = optionsOrX.top;
      } else {
        if (typeof optionsOrX === "number") this.scrollLeft = optionsOrX;
        if (typeof y === "number") this.scrollTop = y;
      }
    };
  }
}

interface NavItem {
  labelKey: I18nKey;
  path: string;
  icon: string;
}

const NAV_ITEMS: NavItem[] = [
  { labelKey: "nav.trending", path: "/", icon: icons.flame("bottom-nav-icon") },
  {
    labelKey: "nav.rankings",
    path: "/rankings",
    icon: icons.trophy("bottom-nav-icon"),
  },
  {
    labelKey: "nav.history",
    path: "/history",
    icon: icons.history("bottom-nav-icon"),
  },
  {
    labelKey: "nav.saved",
    path: "/saved",
    icon: icons.bookmark("bottom-nav-icon"),
  },
  { labelKey: "nav.search", path: "/search", icon: icons.search("bottom-nav-icon") },
];

type Direction = "up" | "down" | "left" | "right";

function isVisibleFocusable(el: HTMLElement): boolean {
  if ((el as HTMLButtonElement | HTMLInputElement).disabled) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(el);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.pointerEvents === "none" ||
    style.opacity === "0"
  ) {
    return false;
  }
  return true;
}

function getSpatialCandidates(): HTMLElement[] {
  // Scope focus traversal when a modal, episode popover, or speed menu overlay is active
  const npPopover = document.querySelector<HTMLElement>(".now-playing-popover:not([hidden])");
  const npHasFocusable = Boolean(
    npPopover?.querySelector('a[href], button:not(:disabled), input:not(:disabled), [tabindex="0"]')
  );
  const scope: ParentNode =
    document.querySelector(".modal-backdrop") ||
    document.querySelector(".wp-popover:not([hidden])") ||
    document.querySelector(".episodes-popover") ||
    (npHasFocusable ? npPopover : null) ||
    document.querySelector(".pctrl-react-menu:not([hidden])") ||
    document.querySelector(".pctrl-menu:not([hidden])") ||
    document;

  const nodes = scope.querySelectorAll<HTMLElement>(
    'a[href], button:not(:disabled):not(.media-card-remove):not(.media-card-similar), input:not(:disabled), [tabindex="0"]'
  );
  const result: HTMLElement[] = [];
  nodes.forEach((el) => {
    if (isVisibleFocusable(el)) {
      result.push(el);
    }
  });
  return result;
}

function findBestSpatialCandidate(
  current: HTMLElement,
  dir: Direction,
  candidates: HTMLElement[]
): HTMLElement | null {
  const curRect = current.getBoundingClientRect();
  const curCx = curRect.left + curRect.width / 2;
  const curCy = curRect.top + curRect.height / 2;

  let best: HTMLElement | null = null;
  let bestScore = Infinity;

  const inMediaGridHorizontal =
    Boolean(current.closest(".media-grid")) && (dir === "left" || dir === "right");

  for (const cand of candidates) {
    if (cand === current) continue;
    if (inMediaGridHorizontal && !cand.closest(".media-grid")) continue;
    const r = cand.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;

    const dx = cx - curCx;
    const dy = cy - curCy;

    let valid = false;
    let primaryDist = 0;
    let orthoDist = 0;
    let sameBandOverlap = 0;

    if (dir === "right") {
      valid = dx > 4;
      primaryDist = dx;
      orthoDist = Math.abs(dy);
      sameBandOverlap = Math.max(
        0,
        Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top)
      );
    } else if (dir === "left") {
      valid = dx < -4;
      primaryDist = -dx;
      orthoDist = Math.abs(dy);
      sameBandOverlap = Math.max(
        0,
        Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top)
      );
    } else if (dir === "down") {
      valid = dy > 4;
      primaryDist = dy;
      orthoDist = Math.abs(dx);
      sameBandOverlap = Math.max(
        0,
        Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left)
      );
    } else {
      valid = dy < -4;
      primaryDist = -dy;
      orthoDist = Math.abs(dx);
      sameBandOverlap = Math.max(
        0,
        Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left)
      );
    }

    if (!valid) continue;
    if (inMediaGridHorizontal && sameBandOverlap <= 0) continue;

    // Heavily favor elements aligned in the same row/column before jumping across sections
    const bandPenalty = sameBandOverlap > 0 ? 0 : 1000;
    const orthoWeight = dir === "left" || dir === "right" ? 3.5 : 2.5;
    const score = bandPenalty + primaryDist + orthoDist * orthoWeight;

    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  return best;
}

function scrollFocusTargetWithinTrack(el: HTMLElement) {
  const scroller = el.closest(".pill-track, .season-bar, .episodes-grid") as
    | HTMLElement
    | null;
  if (!scroller) return;
  const scrollerRect = scroller.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  if (
    scroller.classList.contains("episodes-grid") ||
    scroller.classList.contains("season-bar")
  ) {
    const offsetTop = elRect.top - scrollerRect.top + scroller.scrollTop;
    const targetTop = offsetTop - scrollerRect.height / 2 + elRect.height / 2;
    scroller.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  } else {
    const offsetLeft = elRect.left - scrollerRect.left + scroller.scrollLeft;
    const targetLeft = offsetLeft - scrollerRect.width / 2 + elRect.width / 2;
    scroller.scrollTo({ left: Math.max(0, targetLeft), behavior: "smooth" });
  }
}

function attachSpatialNavigation() {
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;

    const active = document.activeElement as HTMLElement | null;

    // Do not hijack video shortcuts when focused inside active player or fullscreen
    if (
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      active instanceof HTMLVideoElement
    ) {
      return;
    }

    // Handle Smart TV remote Select / OK keys cleanly
    if (e.key === "Select" || e.key === "OK") {
      if (active && active !== document.body && !(active instanceof HTMLInputElement)) {
        e.preventDefault();
        active.click();
      }
      return;
    }

    const dirMap: Record<string, Direction | undefined> = {
      ArrowUp: "up",
      ArrowDown: "down",
      ArrowLeft: "left",
      ArrowRight: "right",
    };
    const dir = dirMap[e.key];
    if (!dir) return;

    // Outside fullscreen, when nothing specific is focused, let Left/Right seek the active player
    if (
      (dir === "left" || dir === "right") &&
      (!active || active === document.body) &&
      !document.querySelector(
        ".modal-backdrop, .wp-popover:not([hidden]), .episodes-popover, .now-playing-popover:not([hidden])"
      ) &&
      document.querySelector(".player-video-wrap video")
    ) {
      return;
    }

    // Inside text/range input: keep ArrowLeft/ArrowRight for caret/slider; allow ArrowUp/Down escape on select inputs
    if (
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement
    ) {
      const isRange = active instanceof HTMLInputElement && active.type === "range";
      const allowArrowUp =
        dir === "up" &&
        (isRange ||
          active.classList.contains("sync-code-input") ||
          active.classList.contains("wp-code-input") ||
          active.id === "manual-search-input");
      if (isRange && (dir === "left" || dir === "right")) {
        return;
      }
      if (!isRange && !allowArrowUp && (dir === "left" || dir === "right" || dir === "up")) {
        return;
      }
    }

    const candidates = getSpatialCandidates();
    if (candidates.length === 0) return;

    if (!active || active === document.body || !candidates.includes(active)) {
      e.preventDefault();
      const navActive = document.querySelector<HTMLElement>(".bottom-nav-link.is-active");
      const firstCard = document.querySelector<HTMLElement>(".media-card");
      const initial =
        (navActive && candidates.includes(navActive) ? navActive : null) ||
        (firstCard && candidates.includes(firstCard) ? firstCard : null) ||
        candidates[0];
      initial?.focus({ preventScroll: true });
      return;
    }

    const next = findBestSpatialCandidate(active, dir, candidates);
    if (next) {
      e.preventDefault();
      next.focus({ preventScroll: true });
      scrollFocusTargetWithinTrack(next);
    } else if (dir === "left" || dir === "right") {
      const browsePage = active.closest<HTMLElement>(".browse-page");
      if (browsePage && active.closest(".media-grid")) {
        e.preventDefault();
        browsePage.dispatchEvent(
          new CustomEvent("grid-edge-page", { detail: { dir } })
        );
      }
    }
  });
}

const BUNDLE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
let lastBundleCheckAt = Date.now();

function getCurrentBundlePath(): string | null {
  const scripts = document.querySelectorAll<HTMLScriptElement>("script[src]");
  for (let i = 0; i < scripts.length; i++) {
    const m = scripts[i].src.match(/\/assets\/index-[^"'?#]+\.js/);
    if (m) return m[0];
  }
  return null;
}

async function checkForNewBundle(currentPath: string): Promise<void> {
  if (currentPath.startsWith("/player/") || watchParty.isActive()) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const current = getCurrentBundlePath();
  if (!current) return;
  const now = Date.now();
  if (now - lastBundleCheckAt < BUNDLE_CHECK_INTERVAL_MS) return;
  lastBundleCheckAt = now;

  try {
    const res = await fetch("/", { cache: "no-store" });
    if (!res.ok) return;
    const html = await res.text();
    const m = html.match(/\/assets\/index-[^"'?#]+\.js/);
    if (m && m[0] !== current) {
      window.location.reload();
    }
  } catch {}
}

function bootstrap() {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;

  // Capture & strip ?party= BEFORE initRouter() writes last_browse_path
  const initParty = captureInitialUrlParams();
  watchParty.setNavigator(navigate);
  watchParty.subscribe((snap, event) => {
    if ((event === "role-change" || event === "host-handoff") && snap.handoffNotice) {
      showWatchPartyHandoffToast(snap.handoffNotice);
    }
  });

  syncIosStandaloneViewport();

  const shell = document.createElement("div");
  shell.className = "app-shell";

  const mainStage = document.createElement("main");
  mainStage.className = "main-stage";

  const bottomNavWrap = document.createElement("div");
  bottomNavWrap.className = "bottom-nav-wrap";

  const bottomNav = document.createElement("nav");
  bottomNav.className = "bottom-nav";
  bottomNav.setAttribute("aria-label", t("nav.aria"));

  const indicator = document.createElement("div");
  indicator.className = "bottom-nav-indicator";
  indicator.setAttribute("aria-hidden", "true");
  bottomNav.appendChild(indicator);

  const linkEntries = NAV_ITEMS.map((item) => {
    const a = document.createElement("a");
    a.href = item.path;
    a.tabIndex = 0;
    a.className = "bottom-nav-link";
    const label = t(item.labelKey);
    a.setAttribute("aria-label", label);
    a.innerHTML = `<span class="bottom-nav-link-inner">${item.icon}<span class="bottom-nav-label">${label}</span></span>`;
    bottomNav.appendChild(a);
    const labelEl = a.querySelector<HTMLSpanElement>(".bottom-nav-label")!;
    return { a, labelEl, item };
  });

  // Desktop/TV sliding EN | 中 language pill (hidden on mobile < 640px via CSS)
  const LANG_OPTIONS: { id: UiLang; label: string; ariaKey: I18nKey }[] = [
    { id: "en", label: "EN", ariaKey: "lang.switchToEn" },
    { id: "zh", label: "中", ariaKey: "lang.switchToZh" },
  ];

  const langToggle = document.createElement("div");
  langToggle.className = "lang-toggle";
  langToggle.setAttribute("role", "tablist");
  langToggle.setAttribute("aria-label", t("lang.aria"));

  const langIndicator = document.createElement("div");
  langIndicator.className = "lang-toggle-indicator";
  langIndicator.setAttribute("aria-hidden", "true");
  langToggle.appendChild(langIndicator);

  let currentPath = window.location.pathname || "/";
  let navInitialized = false;
  let dragSuppressUntil = 0;
  let bookmarkModalTimer: ReturnType<typeof setTimeout> | null = null;
  let activeBookmarkModal: BookmarkModalController | null = null;
  const langBtns = new Map<UiLang, HTMLButtonElement>();

  const applyLanguage = (nextLang: UiLang) => {
    const hadFocusInLangToggle = Boolean(
      document.activeElement && langToggle.contains(document.activeElement)
    );
    if (!setLang(nextLang)) return;
    updateBottomNav();
    if (!currentPath.startsWith("/player/")) {
      remountCurrentRoute();
    }
    if (hadFocusInLangToggle) {
      langBtns.get(nextLang)?.focus({ preventScroll: true });
    }
  };

  LANG_OPTIONS.forEach((opt) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lang-toggle-btn";
    btn.setAttribute("role", "tab");
    btn.tabIndex = 0;
    btn.dataset.lang = opt.id;
    btn.setAttribute("aria-label", t(opt.ariaKey));
    btn.innerHTML = `<span class="lang-toggle-btn-label">${opt.label}</span>`;
    btn.addEventListener("click", () => {
      if (Date.now() < dragSuppressUntil) return;
      applyLanguage(opt.id);
    });
    langBtns.set(opt.id, btn);
    langToggle.appendChild(btn);
  });

  let langMouseStartX: number | null = null;
  langToggle.addEventListener("mousedown", (e: MouseEvent) => {
    langMouseStartX = e.clientX;
  });
  window.addEventListener("mouseup", (e: MouseEvent) => {
    if (langMouseStartX === null) return;
    const dx = e.clientX - langMouseStartX;
    langMouseStartX = null;
    if (Math.abs(dx) >= 16) {
      dragSuppressUntil = Date.now() + 250;
      applyLanguage(dx > 0 ? "zh" : "en");
    }
  });

  let langTouchStartX: number | null = null;
  let langTouchStartY: number | null = null;
  langToggle.addEventListener(
    "touchstart",
    (e: TouchEvent) => {
      langTouchStartX = e.touches[0].clientX;
      langTouchStartY = e.touches[0].clientY;
    },
    { passive: true }
  );
  langToggle.addEventListener(
    "touchend",
    (e: TouchEvent) => {
      if (langTouchStartX === null || langTouchStartY === null) return;
      const dx = e.changedTouches[0].clientX - langTouchStartX;
      const dy = e.changedTouches[0].clientY - langTouchStartY;
      langTouchStartX = null;
      langTouchStartY = null;
      if (Math.abs(dx) >= 16 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        dragSuppressUntil = Date.now() + 300;
        applyLanguage(dx > 0 ? "zh" : "en");
      }
    },
    { passive: true }
  );

  const wpSupported = isWatchPartySupported();
  const browseWp: WatchPartyTriggerHandle | null = wpSupported
    ? mountWatchPartyTrigger({ variant: "browse" })
    : null;

  if (browseWp) {
    bottomNavWrap.append(browseWp.wrap, bottomNav, langToggle);
  } else {
    bottomNavWrap.append(bottomNav, langToggle);
  }
  shell.append(bottomNavWrap, mainStage);
  rootEl.replaceChildren(shell);

  function updateBottomNav(animate = true) {
    const isPlayerPage =
      currentPath.startsWith("/player/") || currentPath.startsWith("/similar/");
    bottomNavWrap.style.display = isPlayerPage ? "none" : "";
    if (isPlayerPage) return;

    const normalizedPath = currentPath === "/watch-later" ? "/saved" : currentPath;
    const rawIndex = NAV_ITEMS.findIndex((item) => item.path === normalizedPath);
    const hasActiveTab = rawIndex !== -1;
    const activeIndex = hasActiveTab ? rawIndex : 0;

    const metrics = getBrowseMetrics(window.innerWidth, window.innerHeight);
    const isMobileNav = metrics.isMobile;
    const isCompactDesk = metrics.isCompactDesktop;
    const navTabCount = NAV_ITEMS.length;
    const navTabGap = metrics.navTabGap;
    const maxNavTabW = metrics.maxNavTabW;
    const navTabWidth = isMobileNav
      ? Math.max(54, Math.min(maxNavTabW, Math.floor((window.innerWidth - 42) / navTabCount)))
      : browseWp
      ? Math.max(
          68,
          Math.min(
            maxNavTabW,
            Math.floor(
              (window.innerWidth - (isCompactDesk ? 230 : 270)) / navTabCount
            )
          )
        )
      : Math.max(
          76,
          Math.min(
            maxNavTabW,
            Math.floor(
              (window.innerWidth - (isCompactDesk ? 166 : 190)) / navTabCount
            )
          )
        );

    bottomNav.setAttribute("aria-label", t("nav.aria"));
    indicator.classList.toggle("is-hidden", !hasActiveTab);
    applyIndicatorPosition(
      indicator,
      `translate3d(${activeIndex * (navTabWidth + navTabGap)}px, 0, 0)`,
      animate,
      navTabWidth
    );

    linkEntries.forEach(({ a, labelEl, item }, idx) => {
      const isActive = hasActiveTab && idx === activeIndex;
      const label = t(item.labelKey);
      labelEl.textContent = label;
      a.setAttribute("aria-label", label);
      a.style.width = `${navTabWidth}px`;
      a.classList.toggle("is-active", isActive);
    });

    const activeLang = getLang();
    const langIdx = activeLang === "zh" ? 1 : 0;
    const langBtnW = metrics.langBtnW;
    langToggle.setAttribute("aria-label", t("lang.aria"));
    applyIndicatorPosition(
      langIndicator,
      `translate3d(${langIdx * (langBtnW + 4)}px, 0, 0)`,
      animate,
      langBtnW
    );
    LANG_OPTIONS.forEach((opt) => {
      const btn = langBtns.get(opt.id);
      if (!btn) return;
      const active = opt.id === activeLang;
      btn.setAttribute("aria-label", t(opt.ariaKey));
      btn.setAttribute("aria-selected", String(active));
      btn.classList.toggle("is-active", active);
    });
  }

  const handleViewportSync = () => {
    syncIosStandaloneViewport();
    updateBottomNav(false);
  };
  window.addEventListener("resize", handleViewportSync);
  window.visualViewport?.addEventListener("resize", handleViewportSync);
  window.addEventListener("orientationchange", () => {
    handleViewportSync();
    setTimeout(handleViewportSync, 150);
  });
  window.addEventListener("pageshow", handleViewportSync);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      kickIosStandaloneBlurFix();
      void checkForNewBundle(currentPath);
      void pullSyncState();
    }
  });
  attachSpatialNavigation();
  void pullSyncState(true);

  initRouter(mainStage, (pathname) => {
    currentPath = pathname;
    if (!pathname.startsWith("/player/")) {
      document.title = "101Movies";
    }
    browseWp?.closePopover();
    watchParty.onRouteChanged(pathname);
    if (bookmarkModalTimer !== null) {
      clearTimeout(bookmarkModalTimer);
      bookmarkModalTimer = null;
    }
    const isFullScreenRoute =
      pathname.startsWith("/player/") || pathname.startsWith("/similar/");
    if (isFullScreenRoute) {
      if (activeBookmarkModal) {
        activeBookmarkModal.destroy();
        activeBookmarkModal = null;
      }
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement
      ) {
        active.blur();
      }
      window.scrollTo(0, 0);
      setTimeout(handleViewportSync, 300);
    } else if (
      !activeBookmarkModal &&
      !watchParty.isActiveOrInviteOpen() &&
      shouldShowBookmarkModal(pathname)
    ) {
      bookmarkModalTimer = setTimeout(() => {
        bookmarkModalTimer = null;
        if (
          currentPath.startsWith("/player/") ||
          currentPath.startsWith("/similar/") ||
          activeBookmarkModal ||
          watchParty.isActiveOrInviteOpen() ||
          document.querySelector(".modal-backdrop") ||
          !shouldShowBookmarkModal(currentPath)
        ) {
          return;
        }
        activeBookmarkModal = openBookmarkModal(() => {
          activeBookmarkModal = null;
        });
      }, 500);
    }
    updateBottomNav(navInitialized);
    navInitialized = true;
    syncIosStandaloneViewport();
    void checkForNewBundle(currentPath);
    if (pathname === "/history" || pathname === "/saved" || pathname === "/watch-later") {
      void pullSyncState();
    }
  });

  if (wpSupported) {
    if (initParty.inviteCode) {
      openWatchPartyInviteModal(initParty.inviteCode);
    } else {
      watchParty.maybeAutoRejoinFromSession();
    }
  } else if (initParty.unsupportedInvite) {
    showUnsupportedWatchPartyNotice();
  }
}

bootstrap();
