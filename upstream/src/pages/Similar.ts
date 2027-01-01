import { api } from "../api";
import { tryRestoreBrowseFocus } from "../browseFocus";
import { createMediaCard } from "../components/MediaCard";
import { isZh, t } from "../i18n";
import { icons } from "../icons";
import { navigate } from "../router";
import type { MediaItem } from "../types";
import {
  appendGridPlaceholders,
  applyBrowseGridLayout,
  applyBrowsePageWidth,
  attachGridEdgePagination,
  attachHorizontalSwipe,
  attachWheelPagination,
  escapeHtml,
  observeResponsiveGrid,
  renderSkeletonCards,
  safeSessionGet,
} from "../utils";
import type { ViewCleanup } from "./Home";

const SIMILAR_PAGE_KEY = "similar_page";
const SIMILAR_PAGE_TARGET_KEY = "similar_page_target";

export interface SimilarPageParams {
  type: "movie" | "tv";
  id: string;
}

function resolveSourceTitleZeroWorker(
  type: "movie" | "tv",
  id: string
): string | undefined {
  const details = api.getCachedDetails(type, id);
  if (details) {
    const rawTitle = details.title || details.name || "";
    const zhTitle = details.zh_title || "";
    const enTitle = details.en_title || rawTitle;
    const picked = isZh()
      ? zhTitle || enTitle || rawTitle
      : details.is_chinese_origin && zhTitle
      ? zhTitle
      : enTitle || zhTitle || rawTitle;
    if (picked) return picked;
  }

  const preview = api.getPreviewItem(type, id);
  if (preview) {
    const rawTitle = preview.title || preview.name || "";
    const zhTitle = preview.zh_title || "";
    const enTitle = preview.en_title || rawTitle;
    const picked = isZh()
      ? zhTitle || enTitle || rawTitle
      : preview.is_chinese_origin && zhTitle
      ? zhTitle
      : enTitle || zhTitle || rawTitle;
    if (picked) return picked;
  }

  return api.getSimilarSourceTitle(type, id);
}

export function mount(
  container: HTMLElement,
  params: SimilarPageParams
): ViewCleanup {
  const { type, id } = params;
  const targetKey = `${type}:${id}`;
  const ac = new AbortController();
  const { signal } = ac;

  function readSavedPage(): number {
    try {
      const savedTarget = sessionStorage.getItem(SIMILAR_PAGE_TARGET_KEY) || "";
      if (savedTarget !== targetKey) return 0;
      const n = parseInt(sessionStorage.getItem(SIMILAR_PAGE_KEY) || "0", 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  function savePage(p: number): void {
    try {
      if (p <= 0) {
        sessionStorage.removeItem(SIMILAR_PAGE_KEY);
        sessionStorage.removeItem(SIMILAR_PAGE_TARGET_KEY);
      } else {
        sessionStorage.setItem(SIMILAR_PAGE_TARGET_KEY, targetKey);
        sessionStorage.setItem(SIMILAR_PAGE_KEY, String(p));
      }
    } catch {}
  }

  const sourceTitle = resolveSourceTitleZeroWorker(type, id);
  if (sourceTitle) {
    api.rememberSimilarSourceTitle(type, id, sourceTitle);
  }

  const cached = api.getCachedSimilar(type, id);
  let items: MediaItem[] = cached ? cached.slice() : [];
  let loading = cached === undefined;
  let hasError = false;
  let page = readSavedPage();
  let gridRenderAbort: AbortController | null = null;

  let gridState = observeResponsiveGrid(
    false,
    (next) => {
      gridState = next;
      applyBrowsePageWidth(root, next);
      renderStage();
    },
    signal
  );

  const root = document.createElement("div");
  root.className = "browse-page similar-page";
  applyBrowsePageWidth(root, gridState);

  const handleBack = () => {
    const fallbackPath = safeSessionGet("last_browse_path") || "/";
    const canGoBackInRouter =
      window.history.state &&
      typeof window.history.state.idx === "number" &&
      window.history.state.idx > 0;

    if (canGoBackInRouter) {
      const currentUrl = window.location.pathname;
      window.history.back();
      window.setTimeout(() => {
        if (!signal.aborted && window.location.pathname === currentUrl) {
          navigate(fallbackPath, { replace: true });
        }
      }, 60);
    } else {
      navigate(fallbackPath);
    }
  };

  // Fixed top-left Back button matching Player.ts exact placement
  const backBtnWrap = document.createElement("div");
  backBtnWrap.className = "back-btn-wrap";

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "back-btn";
  backBtn.setAttribute("aria-label", t("player.backAria"));
  backBtn.tabIndex = 0;
  backBtn.innerHTML = `<span class="back-btn-inner">${icons.arrowLeft(
    "back-btn-icon",
    18
  )}<span>${escapeHtml(t("player.back"))}</span></span>`;
  backBtn.addEventListener("click", handleBack, { signal });
  backBtnWrap.appendChild(backBtn);

  const topBar = document.createElement("div");
  topBar.className = "top-bar top-bar--single-row similar-top-bar";

  const headingEl = document.createElement("h1");
  headingEl.className = "similar-header-title";
  const headingText = sourceTitle
    ? t("similar.titleWithName", { title: sourceTitle })
    : t("similar.titleGeneric");
  headingEl.textContent = headingText;
  headingEl.title = headingText;

  const rightWrap = document.createElement("div");
  rightWrap.className = "top-bar-right similar-top-right";

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "page-nav-btn";
  prevBtn.setAttribute("aria-label", t("common.prevPage"));
  prevBtn.innerHTML = icons.chevronLeft("page-nav-icon");

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "page-nav-btn";
  nextBtn.setAttribute("aria-label", t("common.nextPage"));
  nextBtn.innerHTML = icons.chevronRight("page-nav-icon");

  rightWrap.append(prevBtn, nextBtn);
  topBar.append(headingEl, rightWrap);

  const stage = document.createElement("div");
  stage.className = "browse-stage";

  const grid = document.createElement("div");
  stage.appendChild(grid);

  root.append(backBtnWrap, topBar, stage);
  container.replaceChildren(root);

  const goPrev = () => {
    if (!loading && page > 0) {
      page -= 1;
      savePage(page);
      renderStage();
    }
  };

  const goNext = () => {
    const itemsPerPage = gridState.colsPerRow * gridState.rowsPerPage;
    const totalPages = Math.ceil(items.length / itemsPerPage);
    if (!loading && page < totalPages - 1) {
      page += 1;
      savePage(page);
      renderStage();
    }
  };

  prevBtn.addEventListener("click", goPrev, { signal });
  nextBtn.addEventListener("click", goNext, { signal });
  attachHorizontalSwipe(stage, goNext, goPrev, signal);
  attachWheelPagination(root, goNext, goPrev, signal);
  attachGridEdgePagination(
    root,
    stage,
    () => page,
    () => loading,
    goNext,
    goPrev,
    signal
  );

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (document.querySelector(".modal-backdrop")) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      ) {
        return;
      }
      const k = e.key;
      const code = (e as any).keyCode;
      if (
        k === "Escape" ||
        k === "Backspace" ||
        k === "XF86Back" ||
        code === 10009 ||
        code === 461
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        handleBack();
      }
    },
    { signal }
  );

  function renderStage() {
    if (signal.aborted) return;
    if (gridRenderAbort) {
      gridRenderAbort.abort();
      gridRenderAbort = null;
    }

    const itemsPerPage = gridState.colsPerRow * gridState.rowsPerPage;
    const totalPages = Math.ceil(items.length / itemsPerPage);

    if (page >= totalPages && totalPages > 0) {
      page = Math.max(0, totalPages - 1);
      savePage(page);
    }

    prevBtn.disabled = loading || page <= 0;
    nextBtn.disabled = loading || page >= totalPages - 1;

    applyBrowseGridLayout(grid, gridState);

    if (loading) {
      if (grid.parentElement !== stage) {
        stage.replaceChildren(grid);
      }
      renderSkeletonCards(grid, itemsPerPage);
      return;
    }

    if (items.length === 0) {
      const emptyWrap = document.createElement("div");
      emptyWrap.className = "empty-state";
      emptyWrap.innerHTML = hasError
        ? `<p class="empty-state-title">${escapeHtml(
            t("similar.errorTitle")
          )}</p><p class="empty-state-desc">${escapeHtml(
            t("similar.errorDesc")
          )}</p>`
        : `<p class="empty-state-title">${escapeHtml(
            t("similar.emptyTitle")
          )}</p><p class="empty-state-desc">${escapeHtml(
            t("similar.emptyDesc")
          )}</p>`;
      stage.replaceChildren(emptyWrap);
      return;
    }

    if (grid.parentElement !== stage) {
      stage.replaceChildren(grid);
    }

    gridRenderAbort = new AbortController();
    const start = page * itemsPerPage;
    const visibleItems = items.slice(start, start + itemsPerPage);
    const placeholderCount = Math.max(0, itemsPerPage - visibleItems.length);

    const frag = document.createDocumentFragment();
    visibleItems.forEach((item, index) => {
      frag.appendChild(
        createMediaCard({
          item,
          colsPerRow: gridState.colsPerRow,
          isPriority: index < gridState.colsPerRow,
          signal: gridRenderAbort!.signal,
        })
      );
    });
    appendGridPlaceholders(frag, placeholderCount);
    grid.replaceChildren(frag);
    tryRestoreBrowseFocus(grid);
  }

  renderStage();

  if (loading) {
    api
      .getSimilar(type, id, signal)
      .then((list) => {
        if (signal.aborted) return;
        items = list;
        hasError = false;
      })
      .catch((err) => {
        if (signal.aborted || (err as any)?.name === "AbortError") return;
        items = [];
        hasError = true;
      })
      .finally(() => {
        if (!signal.aborted) {
          loading = false;
          renderStage();
        }
      });
  }

  return {
    destroy() {
      ac.abort();
      gridRenderAbort?.abort();
      gridRenderAbort = null;
      container.replaceChildren();
    },
  };
}
