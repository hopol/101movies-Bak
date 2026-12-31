import { api } from "../api";
import { tryRestoreBrowseFocus } from "../browseFocus";
import {
  createDomainMoveCard,
  openDomainMoveModal,
  shouldShowDomainMoveCard,
  type DomainMoveModalController,
} from "../components/DomainMoveCard";
import { createMediaCard } from "../components/MediaCard";
import { openSyncModal, type SyncModalController } from "../components/SyncModal";
import { getLocalizedCategories, t } from "../i18n";
import { icons } from "../icons";
import { MEDIA_CATEGORIES, MediaItem, normalizeCategoryId } from "../types";
import {
  appendGridPlaceholders,
  applyBrowseGridLayout,
  applyBrowsePageWidth,
  applyIndicatorPosition,
  attachGridEdgePagination,
  attachHorizontalSwipe,
  attachTopBarLayout,
  attachWheelPagination,
  createPillTrack,
  observeResponsiveGrid,
  renderSkeletonCards,
  safeLocalGet,
  safeLocalSet,
  safeSessionGet,
} from "../utils";

export interface ViewCleanup {
  destroy: () => void;
}

export function mount(container: HTMLElement): ViewCleanup {
  const ac = new AbortController();
  const { signal } = ac;

  const mediaTypes: { id: "movie" | "tv"; label: string }[] = [
    { id: "movie", label: t("type.movies") },
    { id: "tv", label: t("type.shows") },
  ];

  const storedMediaType =
    safeLocalGet("trending_media_type") ?? safeSessionGet("trending_media_type");
  let mediaType: "movie" | "tv" = storedMediaType === "tv" ? "tv" : "movie";
  const rawCategory =
    safeLocalGet("home_category") ??
    safeSessionGet("home_category") ??
    safeSessionGet(
      mediaType === "tv" ? "home_tv_category" : "home_movie_category"
    );
  const normalizedCategory = normalizeCategoryId(rawCategory) || "all";
  let category = MEDIA_CATEGORIES.some((c) => c.id === normalizedCategory)
    ? normalizedCategory
    : "all";

  let trendingMovies: MediaItem[] = api.getCachedTrendingMovies(category) || [];
  let trendingTV: MediaItem[] = api.getCachedTrendingTV(category) || [];
  let loadingMovies = !api.getCachedTrendingMovies(category);
  let loadingTV = !api.getCachedTrendingTV(category);
  let loadedMovieCategory = trendingMovies.length > 0 ? category : "";
  let loadedTvCategory = trendingTV.length > 0 ? category : "";

  const TRENDING_PAGE_KEY = "trending_page";

  const readSavedPage = () => {
    const saved = safeSessionGet(TRENDING_PAGE_KEY);
    const parsed = saved ? parseInt(saved, 10) : 0;
    return Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
  };

  const persistPage = (val: number) => {
    try {
      if (val > 0) {
        sessionStorage.setItem(TRENDING_PAGE_KEY, String(val));
      } else {
        sessionStorage.removeItem(TRENDING_PAGE_KEY);
      }
    } catch {}
  };

  let page = readSavedPage();
  let gridState = observeResponsiveGrid(
    true,
    (next) => {
      gridState = next;
      applyBrowsePageWidth(root, next);
      updateControlWidths();
      renderGrid();
    },
    signal
  );

  // Build static shell
  const root = document.createElement("div");
  root.className = "browse-page";
  applyBrowsePageWidth(root, gridState);

  const topBar = document.createElement("div");
  topBar.className = "top-bar";

  // Left: Movies / Shows toggle
  const mediaToggle = document.createElement("div");
  mediaToggle.className = "capsule-group top-bar-left";
  mediaToggle.setAttribute("role", "tablist");
  mediaToggle.setAttribute("aria-label", t("type.aria"));

  const mediaIndicator = document.createElement("div");
  mediaIndicator.className = "capsule-indicator";
  mediaIndicator.setAttribute("aria-hidden", "true");
  mediaToggle.appendChild(mediaIndicator);

  const mediaBtns = new Map<"movie" | "tv", HTMLButtonElement>();
  mediaTypes.forEach((ty) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "capsule-btn";
    btn.setAttribute("role", "tab");
    btn.tabIndex = 0;
    btn.innerHTML = `<span class="capsule-btn-label">${ty.label}</span>`;
    btn.addEventListener(
      "click",
      () => {
        if (mediaType === ty.id) return;
        mediaType = ty.id;
        safeLocalSet("trending_media_type", mediaType);
        page = 0;
        persistPage(0);
        updateMediaToggle();
        if (mediaType === "movie") {
          if (!moviesRequested || loadedMovieCategory !== category || errorMovies) {
            void loadMovies(category);
          } else {
            renderGrid();
          }
        } else {
          if (!tvRequested || loadedTvCategory !== category || errorTV) {
            void loadTV(category);
          } else {
            renderGrid();
          }
        }
      },
      { signal }
    );
    mediaBtns.set(ty.id, btn);
    mediaToggle.appendChild(btn);
  });

  // Center: Category Switcher
  const centerWrap = document.createElement("div");
  centerWrap.className = "top-bar-center";

  const categories = getLocalizedCategories();

  const categoryTrack = createPillTrack({
    items: categories,
    activeId: category,
    pillWidth: gridState.isMobileView ? 72 : gridState.isCompactDesktop ? 70 : 78,
    autoWidth: true,
    trackClass: "pill-track--category",
    leftAriaLabel: t("common.scrollCatsLeft"),
    rightAriaLabel: t("common.scrollCatsRight"),
    onSelect: (id) => {
      const activeError = mediaType === "movie" ? errorMovies : errorTV;
      if (category === id && !activeError) return;
      category = id;
      safeLocalSet("home_category", id);
      page = 0;
      persistPage(0);
      categoryTrack.setActive(id, true);
      if (mediaType === "movie") {
        void loadMovies(id);
      } else {
        void loadTV(id);
      }
    },
    signal,
  });
  centerWrap.appendChild(categoryTrack.root);

  // Right: Pagination Arrows
  const rightWrap = document.createElement("div");
  rightWrap.className = "top-bar-right";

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
  topBar.append(mediaToggle, centerWrap, rightWrap);

  // Stage & Grid
  const stage = document.createElement("div");
  stage.className = "browse-stage";

  const grid = document.createElement("div");
  stage.appendChild(grid);

  root.append(topBar, stage);
  container.replaceChildren(root);

  const topBarLayout = attachTopBarLayout({
    topBar,
    leftEl: mediaToggle,
    rightEl: rightWrap,
    track: categoryTrack,
    itemCount: categories.length,
    getDensity: () => gridState.density,
    signal,
  });

  let gridRenderAbort: AbortController | null = null;
  let movieFetchAbort: AbortController | null = null;
  let tvFetchAbort: AbortController | null = null;
  let moviesRequested = false;
  let tvRequested = false;
  let inactivePreloadTimer: ReturnType<typeof setTimeout> | null = null;
  let activeMoveModal: DomainMoveModalController | null = null;
  let activeSyncModal: SyncModalController | null = null;
  const showMoveCardOnHome = shouldShowDomainMoveCard();
  const hasLeadingMoveCard = () => showMoveCardOnHome;

  const handleOpenMoveModal = (triggerEl?: HTMLElement | null) => {
    if (signal.aborted || activeMoveModal || activeSyncModal) return;
    activeMoveModal = openDomainMoveModal({
      onClose: () => {
        activeMoveModal = null;
        triggerEl?.focus({ preventScroll: true });
      },
      onOpenSync: () => {
        activeMoveModal = null;
        activeSyncModal = openSyncModal(() => {
          activeSyncModal = null;
          triggerEl?.focus({ preventScroll: true });
        });
      },
    });
  };

  const updateMediaToggle = (animate = true) => {
    const tabW = gridState.metrics.mediaTabW;
    const idx = mediaType === "tv" ? 1 : 0;
    applyIndicatorPosition(
      mediaIndicator,
      `translate3d(${idx * (tabW + 4)}px, 0, 0)`,
      animate,
      tabW
    );
    mediaTypes.forEach((ty) => {
      const btn = mediaBtns.get(ty.id);
      if (!btn) return;
      const active = ty.id === mediaType;
      btn.style.width = `${tabW}px`;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });
  };

  const updateControlWidths = () => {
    updateMediaToggle(false);
    topBarLayout.sync();
  };

  const setPage = (nextPageVal: number) => {
    page = nextPageVal;
    persistPage(nextPageVal);
    renderGrid();
  };

  const goPrev = () => {
    const loading = mediaType === "movie" ? loadingMovies : loadingTV;
    if (loading) return;
    if (page > 0) setPage(page - 1);
  };

  const goNext = () => {
    const loading = mediaType === "movie" ? loadingMovies : loadingTV;
    if (loading) return;
    const activeItems = mediaType === "movie" ? trendingMovies : trendingTV;
    const itemsPerPage = gridState.colsPerRow * gridState.rowsPerPage;
    const totalCount = activeItems.length + (hasLeadingMoveCard() ? 1 : 0);
    const totalPages = Math.ceil(totalCount / itemsPerPage);
    if (page < totalPages - 1) setPage(page + 1);
  };

  prevBtn.addEventListener("click", goPrev, { signal });
  nextBtn.addEventListener("click", goNext, { signal });
  attachHorizontalSwipe(stage, goNext, goPrev, signal);
  attachWheelPagination(root, goNext, goPrev, signal);
  attachGridEdgePagination(
    root,
    stage,
    () => page,
    () => (mediaType === "movie" ? loadingMovies : loadingTV),
    goNext,
    goPrev,
    signal
  );

  let errorMovies = false;
  let errorTV = false;

  function renderGrid() {
    if (signal.aborted) return;
    if (gridRenderAbort) {
      gridRenderAbort.abort();
      gridRenderAbort = null;
    }

    const activeItems = mediaType === "movie" ? trendingMovies : trendingTV;
    const loading = mediaType === "movie" ? loadingMovies : loadingTV;
    const hasError = mediaType === "movie" ? errorMovies : errorTV;
    const includeMoveCard = hasLeadingMoveCard();
    const itemsPerPage = gridState.colsPerRow * gridState.rowsPerPage;
    const totalCount = activeItems.length + (includeMoveCard ? 1 : 0);
    const totalPages = Math.ceil(totalCount / itemsPerPage);

    if (page >= totalPages && totalPages > 0) {
      page = Math.max(0, totalPages - 1);
      persistPage(page);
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

    if (activeItems.length === 0) {
      const emptyWrap = document.createElement("div");
      emptyWrap.className = "empty-state";
      emptyWrap.innerHTML = hasError
        ? `<p class="empty-state-title">${t("home.errorTitle")}</p><p class="empty-state-desc">${t("home.errorDesc")}</p>`
        : `<p class="empty-state-title">${t("home.emptyTitle")}</p><p class="empty-state-desc">${t("home.emptyDesc")}</p>`;
      stage.replaceChildren(emptyWrap);
      return;
    }

    if (grid.parentElement !== stage) {
      stage.replaceChildren(grid);
    }

    gridRenderAbort = new AbortController();
    const showMoveHere = includeMoveCard && page === 0;
    const sliceStart = includeMoveCard
      ? Math.max(0, page * itemsPerPage - 1)
      : page * itemsPerPage;
    const sliceCount = showMoveHere
      ? Math.max(0, itemsPerPage - 1)
      : itemsPerPage;
    const visibleItems = activeItems.slice(sliceStart, sliceStart + sliceCount);
    const renderedCount = (showMoveHere ? 1 : 0) + visibleItems.length;
    const placeholderCount = Math.max(0, itemsPerPage - renderedCount);

    const frag = document.createDocumentFragment();
    if (showMoveHere) {
      const moveCard = createDomainMoveCard({
        onOpen: () => handleOpenMoveModal(moveCard),
        signal: gridRenderAbort.signal,
      });
      frag.appendChild(moveCard);
    }
    visibleItems.forEach((item, index) => {
      frag.appendChild(
        createMediaCard({
          item,
          colsPerRow: gridState.colsPerRow,
          isPriority: index + (showMoveHere ? 1 : 0) < gridState.colsPerRow,
          signal: gridRenderAbort!.signal,
        })
      );
    });
    appendGridPlaceholders(frag, placeholderCount);
    grid.replaceChildren(frag);
    tryRestoreBrowseFocus(grid);
  }

  function loadMovies(cat: string): Promise<void> {
    moviesRequested = true;
    loadedMovieCategory = cat;
    if (movieFetchAbort) {
      movieFetchAbort.abort();
      movieFetchAbort = null;
    }
    errorMovies = false;
    const cached = api.getCachedTrendingMovies(cat);
    if (cached) {
      trendingMovies = cached;
      loadingMovies = false;
      if (mediaType === "movie") renderGrid();
      return Promise.resolve();
    }
    movieFetchAbort = new AbortController();
    const reqSignal = movieFetchAbort.signal;
    trendingMovies = [];
    loadingMovies = true;
    if (mediaType === "movie") renderGrid();

    return api
      .getTrendingMovies(cat, reqSignal)
      .then((data) => {
        if (signal.aborted || reqSignal.aborted) return;
        trendingMovies = data;
        errorMovies = false;
      })
      .catch(() => {
        if (signal.aborted || reqSignal.aborted) return;
        trendingMovies = [];
        errorMovies = true;
        loadedMovieCategory = "";
      })
      .finally(() => {
        if (!signal.aborted && !reqSignal.aborted) {
          loadingMovies = false;
          if (mediaType === "movie") renderGrid();
        }
      });
  }

  function loadTV(cat: string): Promise<void> {
    tvRequested = true;
    loadedTvCategory = cat;
    if (tvFetchAbort) {
      tvFetchAbort.abort();
      tvFetchAbort = null;
    }
    errorTV = false;
    const cached = api.getCachedTrendingTV(cat);
    if (cached) {
      trendingTV = cached;
      loadingTV = false;
      if (mediaType === "tv") renderGrid();
      return Promise.resolve();
    }
    tvFetchAbort = new AbortController();
    const reqSignal = tvFetchAbort.signal;
    trendingTV = [];
    loadingTV = true;
    if (mediaType === "tv") renderGrid();

    return api
      .getTrendingTV(cat, reqSignal)
      .then((data) => {
        if (signal.aborted || reqSignal.aborted) return;
        trendingTV = data;
        errorTV = false;
      })
      .catch(() => {
        if (signal.aborted || reqSignal.aborted) return;
        trendingTV = [];
        errorTV = true;
        loadedTvCategory = "";
      })
      .finally(() => {
        if (!signal.aborted && !reqSignal.aborted) {
          loadingTV = false;
          if (mediaType === "tv") renderGrid();
        }
      });
  }

  updateControlWidths();
  renderGrid();
  const activeLoad =
    mediaType === "movie" ? loadMovies(category) : loadTV(category);
  void activeLoad.finally(() => {
    if (signal.aborted) return;
    inactivePreloadTimer = setTimeout(() => {
      inactivePreloadTimer = null;
      if (signal.aborted) return;
      if (!tvRequested) void loadTV(category);
      if (!moviesRequested) void loadMovies(category);
    }, 150);
  });

  return {
    destroy() {
      activeMoveModal?.destroy();
      activeMoveModal = null;
      activeSyncModal?.destroy();
      activeSyncModal = null;
      ac.abort();
      if (inactivePreloadTimer !== null) {
        clearTimeout(inactivePreloadTimer);
        inactivePreloadTimer = null;
      }
      gridRenderAbort?.abort();
      movieFetchAbort?.abort();
      tvFetchAbort?.abort();
      container.replaceChildren();
    },
  };
}
