import { isZh, onLangChange, t } from "../i18n";
import { icons } from "../icons";
import { safePlay } from "../utils";
import type { SeekPreviewState } from "./SeekPreview";
import {
  formatSkipTime,
  getEffectivePlaybackZones,
  OUTRO_REARM_MARGIN_SEC,
  type SkipUiState,
} from "./SkipSegments";

export interface PlayerControlsOptions {
  container: HTMLElement;
  video: HTMLVideoElement;
  signal: AbortSignal;
  canUpscale: boolean | (() => boolean);
  isUpscaleActive: () => boolean;
  onToggleUpscale: () => void;
  getSurroundChannels?: () => 0 | 6 | 8;
  isSurroundActive?: () => boolean;
  onToggleSurround?: () => void;
  isSkipAllowed?: () => boolean;
  getSkipUiState?: () => SkipUiState | null;
  onToggleSkipAuto?: () => void;
  onSetSkipIntroCurrent?: () => void;
  onEditSkipIntro?: (raw: string) => boolean;
  onClearSkipIntro?: () => void;
  onSetSkipOutroCurrent?: () => void;
  onEditSkipOutro?: (raw: string) => boolean;
  onClearSkipOutro?: () => void;
  isDanmakuAllowed: () => boolean;
  isDanmakuActive: () => boolean;
  onToggleDanmaku?: () => boolean | void;
  isPipSupported?: () => boolean;
  isPipActive?: () => boolean;
  onTogglePip?: () => void;
  isFullscreen: () => boolean;
  onToggleFullscreen: () => void;
  onVisibilityChange?: (visible: boolean) => void;
  hasNextEpisode?: () => boolean;
  onNextEpisode?: () => void;
  isSeekPreviewAvailable?: () => boolean;
  onSeekPreviewHover?: (timeSec: number) => void;
  onSeekPreviewCancel?: () => void;
  isGuestLocked?: () => boolean;
  getDisplayPlaybackRate?: () => number;
  isWatchPartyActive?: () => boolean;
  onSendReaction?: (id: number) => void;
}

export interface PlayerControlsController {
  syncState: () => void;
  syncLang: () => void;
  showControls: (keepOpen?: boolean) => void;
  resetPointerState: () => void;
  blurControls: () => void;
  setSeekPreviewState: (state: SeekPreviewState) => void;
  isMenuOpen: () => boolean;
  closeMenu: () => void;
  destroy: () => void;
}

const SPEED_OPTIONS = [2, 1.5, 1.25, 1, 0.75];

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const padSecs = secs < 10 ? `0${secs}` : `${secs}`;
  if (hrs > 0) {
    const padMins = mins < 10 ? `0${mins}` : `${mins}`;
    return `${hrs}:${padMins}:${padSecs}`;
  }
  return `${mins}:${padSecs}`;
}

let cachedSystem12Hour: boolean | null | undefined;

function detectSystem12HourClock(): boolean | null {
  if (cachedSystem12Hour !== undefined) return cachedSystem12Hour;
  try {
    if (typeof Intl === "undefined" || typeof Intl.DateTimeFormat !== "function") {
      cachedSystem12Hour = null;
      return null;
    }
    const dtf = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
    const opts = typeof dtf.resolvedOptions === "function" ? dtf.resolvedOptions() : null;
    if (opts && typeof opts.hour12 === "boolean") {
      cachedSystem12Hour = opts.hour12;
      return cachedSystem12Hour;
    }
    const sample = dtf.format(new Date(2000, 0, 1, 13, 0));
    cachedSystem12Hour = !/(?:^|\D)13(?:\D|$)/.test(sample);
    return cachedSystem12Hour;
  } catch {
    cachedSystem12Hour = null;
    return null;
  }
}

function formatClockTime(date: Date, use12Hour: boolean): string {
  const h = date.getHours();
  const m = date.getMinutes();
  const padM = m < 10 ? `0${m}` : `${m}`;
  if (!use12Hour) {
    const padH = h < 10 ? `0${h}` : `${h}`;
    return `${padH}:${padM}`;
  }
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${h12}:${padM}${suffix}`;
}

function stopEvent(e: Event): void {
  e.stopPropagation();
}

export function createPlayerControls(
  options: PlayerControlsOptions
): PlayerControlsController {
  const { container, video, signal } = options;

  let destroyed = false;
  let controlsTimer: ReturnType<typeof setTimeout> | null = null;
  let singleClickTimer: ReturnType<typeof setTimeout> | null = null;
  let endTimeTimer: ReturnType<typeof setInterval> | null = null;
  let pointerOverBar = false;
  let isDraggingSeek = false;
  let dragTime = 0;
  let menuOpen = false;
  let skipMenuOpen = false;
  let reactMenuOpen = false;
  let isBuffering = false;
  let activeSeekPointerId: number | null = null;
  let suppressingFocusOutShow = false;

  let lastTouchAt = 0;
  let lastMouseX = -1;
  let lastMouseY = -1;
  let menuDismissedAt = 0;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchTapCandidate = false;
  let previewAvailable = false;
  let lastHoverX = 0;
  let lastTrackWidth = 0;

  // Memoize SVG icon renders so active elements aren't replaced mid-click
  let lastPlayKey = "";
  let lastCenterKey = "";
  let lastMuteKey = "";
  let lastFsKey = "";
  let lastSurroundKey = "";
  let lastEndText = "";

  const isRecentTouch = () => Date.now() - lastTouchAt < 700;

  const layer = document.createElement("div");
  layer.className = "pctrl-layer";

  // Interactive video surface (tap/click to play-pause or toggle controls, double-click fullscreen)
  const hitArea = document.createElement("div");
  hitArea.className = "pctrl-hit-area";

  // Center buffering spinner
  const spinner = document.createElement("div");
  spinner.className = "pctrl-spinner";
  spinner.setAttribute("aria-hidden", "true");
  spinner.hidden = true;

  // Center big play / replay button when paused
  const centerPlayBtn = document.createElement("button");
  centerPlayBtn.type = "button";
  centerPlayBtn.className = "pctrl-center-play";
  centerPlayBtn.hidden = true;
  centerPlayBtn.innerHTML = icons.play("", 28);
  lastCenterKey = "play";

  // Bottom bar
  const bar = document.createElement("div");
  bar.className = "pctrl-bar";

  // Seek progress bar
  const progress = document.createElement("div");
  progress.className = "pctrl-progress";
  progress.setAttribute("role", "slider");
  progress.tabIndex = 0;

  const progressTrack = document.createElement("div");
  progressTrack.className = "pctrl-progress-track";
  const progressBuffered = document.createElement("div");
  progressBuffered.className = "pctrl-progress-buffered";
  const progressPlayed = document.createElement("div");
  progressPlayed.className = "pctrl-progress-played";
  const progressSkipIntro = document.createElement("div");
  progressSkipIntro.className = "pctrl-progress-skip-zone pctrl-progress-skip-intro";
  progressSkipIntro.hidden = true;
  const progressSkipOutro = document.createElement("div");
  progressSkipOutro.className = "pctrl-progress-skip-zone pctrl-progress-skip-outro";
  progressSkipOutro.hidden = true;
  const progressThumb = document.createElement("div");
  progressThumb.className = "pctrl-progress-thumb";
  progressTrack.append(
    progressBuffered,
    progressPlayed,
    progressSkipIntro,
    progressSkipOutro,
    progressThumb
  );

  const progressTooltip = document.createElement("div");
  progressTooltip.className = "pctrl-progress-tooltip";
  progressTooltip.hidden = true;

  const progressCard = document.createElement("div");
  progressCard.className = "pctrl-progress-card";

  const progressThumbWrap = document.createElement("div");
  progressThumbWrap.className = "pctrl-progress-thumb-wrap";
  progressThumbWrap.hidden = true;

  const progressThumbImg = document.createElement("img");
  progressThumbImg.className = "pctrl-progress-thumb-img";
  progressThumbImg.alt = "";
  progressThumbImg.decoding = "async";

  const progressThumbSpinner = document.createElement("div");
  progressThumbSpinner.className = "pctrl-progress-thumb-spinner";
  progressThumbSpinner.setAttribute("aria-hidden", "true");
  progressThumbSpinner.hidden = true;

  progressThumbWrap.append(progressThumbImg, progressThumbSpinner);

  const progressTimeEl = document.createElement("div");
  progressTimeEl.className = "pctrl-progress-time";
  progressTimeEl.textContent = "0:00";

  progressCard.append(progressThumbWrap, progressTimeEl);

  const progressCaret = document.createElement("div");
  progressCaret.className = "pctrl-progress-caret";
  progressCaret.setAttribute("aria-hidden", "true");
  progressCaret.hidden = true;

  progressTooltip.append(progressCard, progressCaret);

  progress.append(progressTrack, progressTooltip);

  // Controls row
  const row = document.createElement("div");
  row.className = "pctrl-row";

  const leftGroup = document.createElement("div");
  leftGroup.className = "pctrl-left";

  const playBtn = document.createElement("button");
  playBtn.type = "button";
  playBtn.className = "pctrl-btn pctrl-play-btn";

  const nextEpBtn = document.createElement("button");
  nextEpBtn.type = "button";
  nextEpBtn.className = "pctrl-btn pctrl-next-btn";
  nextEpBtn.innerHTML = icons.skipForward("", 20);
  nextEpBtn.hidden = true;

  const volumeGroup = document.createElement("div");
  volumeGroup.className = "pctrl-volume";
  const muteBtn = document.createElement("button");
  muteBtn.type = "button";
  muteBtn.className = "pctrl-btn pctrl-mute-btn";
  const volSlider = document.createElement("input");
  volSlider.type = "range";
  volSlider.className = "pctrl-vol-slider";
  volSlider.min = "0";
  volSlider.max = "1";
  volSlider.step = "0.02";
  volumeGroup.append(muteBtn, volSlider);

  const timeEl = document.createElement("div");
  timeEl.className = "pctrl-time";
  const timeCurEl = document.createElement("span");
  timeCurEl.className = "pctrl-time-cur";
  timeCurEl.textContent = "0:00";
  const timeSepEl = document.createElement("span");
  timeSepEl.className = "pctrl-time-sep";
  timeSepEl.textContent = "/";
  const timeDurEl = document.createElement("span");
  timeDurEl.className = "pctrl-time-dur";
  timeDurEl.textContent = "0:00";
  const timeEndDotEl = document.createElement("span");
  timeEndDotEl.className = "pctrl-time-end-dot";
  timeEndDotEl.setAttribute("aria-hidden", "true");
  timeEndDotEl.textContent = "·";
  timeEndDotEl.hidden = true;
  const timeEndEl = document.createElement("span");
  timeEndEl.className = "pctrl-time-ends";
  timeEndEl.hidden = true;
  timeEl.append(timeCurEl, timeSepEl, timeDurEl, timeEndDotEl, timeEndEl);

  leftGroup.append(playBtn, nextEpBtn, volumeGroup, timeEl);

  const rightGroup = document.createElement("div");
  rightGroup.className = "pctrl-right";

  // Direct Danmaku toggle button (desktop + Chinese UI only)
  const danmakuBtn = document.createElement("button");
  danmakuBtn.type = "button";
  danmakuBtn.className = "pctrl-btn pctrl-danmaku-btn";
  danmakuBtn.innerHTML = icons.danmaku("", 20);

  // Speed selector wrapper + vertical popover menu (anchored cleanly above speedBtn)
  const speedWrap = document.createElement("div");
  speedWrap.className = "pctrl-speed-wrap";

  const speedBtn = document.createElement("button");
  speedBtn.type = "button";
  speedBtn.className = "pctrl-btn pctrl-speed-btn";
  speedBtn.setAttribute("aria-haspopup", "dialog");
  speedBtn.setAttribute("aria-expanded", "false");
  const speedLabel = document.createElement("span");
  speedLabel.className = "pctrl-speed-label";
  speedLabel.textContent = "1x";
  speedBtn.appendChild(speedLabel);

  const menuEl = document.createElement("div");
  menuEl.className = "pctrl-menu";
  menuEl.setAttribute("role", "dialog");
  menuEl.hidden = true;

  const speedPills: { rate: number; btn: HTMLButtonElement }[] = [];
  SPEED_OPTIONS.forEach((rate) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pctrl-speed-pill";
    btn.textContent = `${rate}x`;
    btn.addEventListener(
      "click",
      (e) => {
        e.stopPropagation();
        video.playbackRate = rate;
        closeMenu();
        syncState();
        showControls(true);
        if (e.detail > 0) {
          btn.blur();
        } else {
          speedBtn.focus({ preventScroll: true });
        }
      },
      { signal }
    );
    menuEl.appendChild(btn);
    speedPills.push({ rate, btn });
  });
  speedWrap.append(speedBtn, menuEl);

  // Skip Intro / Outro selector wrapper + compact popover (desktop TV shows only, not Guest)
  const skipWrap = document.createElement("div");
  skipWrap.className = "pctrl-skip-wrap";
  skipWrap.hidden = true;

  const skipBtn = document.createElement("button");
  skipBtn.type = "button";
  skipBtn.className = "pctrl-btn pctrl-skip-btn";
  skipBtn.setAttribute("aria-haspopup", "dialog");
  skipBtn.setAttribute("aria-expanded", "false");
  skipBtn.innerHTML = icons.skipIntro("", 20);

  const skipMenuEl = document.createElement("div");
  skipMenuEl.className = "pctrl-skip-menu";
  skipMenuEl.setAttribute("role", "dialog");
  skipMenuEl.hidden = true;

  const skipAutoRow = document.createElement("div");
  skipAutoRow.className = "pctrl-skip-row";
  const skipAutoLabel = document.createElement("span");
  skipAutoLabel.className = "pctrl-skip-label";
  const skipAutoBtn = document.createElement("button");
  skipAutoBtn.type = "button";
  skipAutoBtn.className = "pctrl-skip-toggle";
  skipAutoRow.append(skipAutoLabel, skipAutoBtn);

  let skipIntroInputReverting = false;
  let skipOutroInputReverting = false;
  let skipIntroInvalidTimer: ReturnType<typeof setTimeout> | null = null;
  let skipOutroInvalidTimer: ReturnType<typeof setTimeout> | null = null;

  const buildSkipMarkerRow = (kind: "intro" | "outro") => {
    const rowEl = document.createElement("div");
    rowEl.className = "pctrl-skip-row";
    const labelEl = document.createElement("span");
    labelEl.className = "pctrl-skip-label";
    const actionsEl = document.createElement("div");
    actionsEl.className = "pctrl-skip-actions";

    const setBtn = document.createElement("button");
    setBtn.type = "button";
    setBtn.className = "pctrl-skip-set-btn";

    const inputEl = document.createElement("input");
    inputEl.type = "text";
    inputEl.name = kind === "intro" ? "skip-intro" : "skip-outro";
    inputEl.className = "pctrl-skip-input";
    inputEl.inputMode = "numeric";
    inputEl.placeholder = "--:--";
    inputEl.autocomplete = "off";
    inputEl.spellcheck = false;

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "pctrl-skip-clear-btn";
    clearBtn.innerHTML = icons.x("", 12, 2.2);

    actionsEl.append(clearBtn, setBtn, inputEl);
    rowEl.append(labelEl, actionsEl);

    const flashInvalid = () => {
      inputEl.classList.add("is-invalid");
      if (kind === "intro") {
        if (skipIntroInvalidTimer) clearTimeout(skipIntroInvalidTimer);
        skipIntroInvalidTimer = setTimeout(() => {
          skipIntroInvalidTimer = null;
          inputEl.classList.remove("is-invalid");
        }, 900);
      } else {
        if (skipOutroInvalidTimer) clearTimeout(skipOutroInvalidTimer);
        skipOutroInvalidTimer = setTimeout(() => {
          skipOutroInvalidTimer = null;
          inputEl.classList.remove("is-invalid");
        }, 900);
      }
    };

    const getFormattedSaved = (): string => {
      const st = options.getSkipUiState?.();
      if (!st) return "";
      const sec = kind === "intro" ? st.introEndSec : st.outroStartSec;
      return sec !== null ? formatSkipTime(sec) : "";
    };

    const commitInput = () => {
      const raw = inputEl.value.trim();
      const saved = getFormattedSaved();
      if (!raw) {
        if (saved) {
          if (kind === "intro") options.onClearSkipIntro?.();
          else options.onClearSkipOutro?.();
        }
        inputEl.value = "";
        syncSkipControls();
        syncProgressVisual();
        return;
      }
      if (raw === saved) {
        return;
      }
      const ok =
        kind === "intro"
          ? Boolean(options.onEditSkipIntro?.(raw))
          : Boolean(options.onEditSkipOutro?.(raw));
      if (!ok) {
        flashInvalid();
        inputEl.value = saved;
      } else {
        inputEl.classList.remove("is-invalid");
        inputEl.value = getFormattedSaved();
      }
      syncSkipControls();
      syncProgressVisual();
    };

    inputEl.addEventListener(
      "keydown",
      (e: KeyboardEvent) => {
        e.stopPropagation();
        if (e.key === "Enter" || e.code === "Enter") {
          e.preventDefault();
          commitInput();
          inputEl.blur();
          showControls(true);
        } else if (
          e.key === "Escape" ||
          e.code === "Escape" ||
          e.keyCode === 10009 ||
          e.key === "XF86Back"
        ) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (kind === "intro") skipIntroInputReverting = true;
          else skipOutroInputReverting = true;
          inputEl.classList.remove("is-invalid");
          inputEl.value = getFormattedSaved();
          inputEl.blur();
          closeSkipMenu(true);
        }
      },
      { signal }
    );

    inputEl.addEventListener(
      "blur",
      () => {
        if (kind === "intro" && skipIntroInputReverting) {
          skipIntroInputReverting = false;
          return;
        }
        if (kind === "outro" && skipOutroInputReverting) {
          skipOutroInputReverting = false;
          return;
        }
        commitInput();
      },
      { signal }
    );

    const clearInvalid = () => {
      inputEl.classList.remove("is-invalid");
      if (kind === "intro" && skipIntroInvalidTimer) {
        clearTimeout(skipIntroInvalidTimer);
        skipIntroInvalidTimer = null;
      } else if (kind === "outro" && skipOutroInvalidTimer) {
        clearTimeout(skipOutroInvalidTimer);
        skipOutroInvalidTimer = null;
      }
    };

    const revertInput = () => {
      if (document.activeElement === inputEl) {
        if (kind === "intro") skipIntroInputReverting = true;
        else skipOutroInputReverting = true;
      }
      clearInvalid();
      inputEl.value = getFormattedSaved();
    };

    setBtn.addEventListener(
      "click",
      (e) => {
        e.stopPropagation();
        clearInvalid();
        if (kind === "intro") options.onSetSkipIntroCurrent?.();
        else options.onSetSkipOutroCurrent?.();
        syncSkipControls();
        syncProgressVisual();
        if (e.detail > 0) setBtn.blur();
        showControls(true);
      },
      { signal }
    );

    clearBtn.addEventListener(
      "click",
      (e) => {
        e.stopPropagation();
        clearInvalid();
        if (kind === "intro") options.onClearSkipIntro?.();
        else options.onClearSkipOutro?.();
        syncSkipControls();
        syncProgressVisual();
        if (e.detail > 0) clearBtn.blur();
        showControls(true);
      },
      { signal }
    );

    return { rowEl, labelEl, setBtn, inputEl, clearBtn, revertInput };
  };

  const skipIntroRow = buildSkipMarkerRow("intro");
  const skipOutroRow = buildSkipMarkerRow("outro");
  skipMenuEl.append(skipAutoRow, skipIntroRow.rowEl, skipOutroRow.rowEl);
  skipWrap.append(skipBtn, skipMenuEl);

  // Direct AI Enhance toggle button (desktop WebGPU/WebGL2 or Android HDR-only after probe)
  const upscaleBtn = document.createElement("button");
  upscaleBtn.type = "button";
  upscaleBtn.className = "pctrl-btn pctrl-upscale-btn";
  upscaleBtn.innerHTML = icons.aiUpscale("", 20);
  upscaleBtn.hidden = true;

  // Direct 5.1 / 7.1 Surround toggle button (desktop with multichannel output only)
  const surroundBtn = document.createElement("button");
  surroundBtn.type = "button";
  surroundBtn.className = "pctrl-btn pctrl-surround-btn";
  surroundBtn.hidden = true;

  const pipBtn = document.createElement("button");
  pipBtn.type = "button";
  pipBtn.className = "pctrl-btn pctrl-pip-btn";
  pipBtn.innerHTML = icons.pip("", 20);
  pipBtn.hidden = true;

  const fsBtn = document.createElement("button");
  fsBtn.type = "button";
  fsBtn.className = "pctrl-btn pctrl-fs-btn";

  // Centered Watch Party monochrome outline reaction bar (collapses < 960px)
  const centerGroup = document.createElement("div");
  centerGroup.className = "pctrl-center";
  centerGroup.hidden = true;

  const REACT_DEFS: Array<{ id: number; labelKey: "wp.react1" | "wp.react2" | "wp.react3" | "wp.react4" | "wp.react5" | "wp.react6"; renderIcon: () => string }> = [
    { id: 1, labelKey: "wp.react1", renderIcon: () => icons.reactLaugh("", 20) },
    { id: 2, labelKey: "wp.react2", renderIcon: () => icons.reactFire("", 20) },
    { id: 3, labelKey: "wp.react3", renderIcon: () => icons.reactWow("", 20) },
    { id: 4, labelKey: "wp.react4", renderIcon: () => icons.reactSad("", 20) },
    { id: 5, labelKey: "wp.react5", renderIcon: () => icons.reactAngry("", 20) },
    { id: 6, labelKey: "wp.react6", renderIcon: () => icons.reactPoop("", 20) },
  ];

  const reactBar = document.createElement("div");
  reactBar.className = "pctrl-react-bar";
  reactBar.setAttribute("role", "group");

  const reactCompactWrap = document.createElement("div");
  reactCompactWrap.className = "pctrl-react-compact-wrap";

  const reactToggleBtn = document.createElement("button");
  reactToggleBtn.type = "button";
  reactToggleBtn.className = "pctrl-react-toggle";
  reactToggleBtn.setAttribute("aria-haspopup", "dialog");
  reactToggleBtn.setAttribute("aria-expanded", "false");
  reactToggleBtn.innerHTML = icons.reactSmile("", 20);

  const reactMenuEl = document.createElement("div");
  reactMenuEl.className = "pctrl-react-menu";
  reactMenuEl.setAttribute("role", "dialog");
  reactMenuEl.hidden = true;

  const reactButtons: Array<{ id: number; labelKey: typeof REACT_DEFS[number]["labelKey"]; btn: HTMLButtonElement }> = [];
  const createReactButton = (def: typeof REACT_DEFS[number], closeOnClick: boolean): HTMLButtonElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pctrl-react-btn";
    btn.dataset.reactId = String(def.id);
    btn.innerHTML = def.renderIcon();
    btn.addEventListener(
      "click",
      (e) => {
        e.stopPropagation();
        options.onSendReaction?.(def.id);
        if (closeOnClick) {
          closeReactMenu();
        }
        if (e.detail > 0) btn.blur();
        showControls(true);
      },
      { signal }
    );
    reactButtons.push({ id: def.id, labelKey: def.labelKey, btn });
    return btn;
  };

  REACT_DEFS.forEach((def) => {
    reactBar.appendChild(createReactButton(def, false));
    reactMenuEl.appendChild(createReactButton(def, true));
  });
  reactCompactWrap.append(reactToggleBtn, reactMenuEl);
  centerGroup.append(reactBar, reactCompactWrap);

  rightGroup.append(speedWrap, skipWrap, danmakuBtn, upscaleBtn, surroundBtn, pipBtn, fsBtn);

  row.append(leftGroup, centerGroup, rightGroup);
  bar.append(progress, row);

  layer.append(hitArea, spinner, centerPlayBtn, bar);
  container.appendChild(layer);

  let reactResizeObserver: ResizeObserver | null = null;
  const updateReactCompactMode = () => {
    const w = row.clientWidth;
    bar.classList.toggle("is-react-compact", w > 0 && w < 1220);
  };
  if (typeof ResizeObserver !== "undefined") {
    reactResizeObserver = new ResizeObserver(updateReactCompactMode);
    reactResizeObserver.observe(row);
  } else {
    window.addEventListener("resize", updateReactCompactMode, { signal });
  }
  updateReactCompactMode();

  const closeReactMenu = () => {
    if (!reactMenuOpen) return;
    reactMenuOpen = false;
    reactMenuEl.hidden = true;
    reactToggleBtn.classList.remove("is-open");
    reactToggleBtn.setAttribute("aria-expanded", "false");
    showControls(true);
  };

  reactToggleBtn.addEventListener("mousedown", stopEvent, { signal });
  reactMenuEl.addEventListener("mousedown", stopEvent, { signal });
  reactMenuEl.addEventListener("pointerdown", stopEvent, { signal });
  reactMenuEl.addEventListener("click", stopEvent, { signal });
  reactToggleBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      if (menuOpen) closeMenu();
      if (skipMenuOpen) closeSkipMenu();
      reactMenuOpen = !reactMenuOpen;
      reactMenuEl.hidden = !reactMenuOpen;
      reactToggleBtn.classList.toggle("is-open", reactMenuOpen);
      reactToggleBtn.setAttribute("aria-expanded", String(reactMenuOpen));
      if (e.detail > 0) reactToggleBtn.blur();
      showControls(true);
    },
    { signal }
  );

  const isPointOverBar = (clientY: number): boolean => {
    const rect = bar.getBoundingClientRect();
    return rect.height > 0 && clientY >= rect.top + 20 && clientY <= rect.bottom;
  };

  const isPointOverMenu = (clientX: number, clientY: number): boolean => {
    const check = (el: HTMLElement) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.width > 0 &&
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      );
    };
    if (menuOpen && !menuEl.hidden && check(menuEl)) return true;
    if (skipMenuOpen && !skipMenuEl.hidden && check(skipMenuEl)) return true;
    if (reactMenuOpen && !reactMenuEl.hidden && check(reactMenuEl)) return true;
    return false;
  };

  const resetPointerState = () => {
    pointerOverBar = false;
    lastMouseX = -1;
    lastMouseY = -1;
    progressTooltip.hidden = true;
    options.onSeekPreviewCancel?.();
  };

  const getDuration = (): number => {
    const dur = video.duration;
    return Number.isFinite(dur) && dur > 0 ? dur : 0;
  };

  const setControlsVisibleClass = (visible: boolean) => {
    const had = container.classList.contains("is-controls-visible");
    if (visible !== had) {
      container.classList.toggle("is-controls-visible", visible);
      if (visible && options.isFullscreen()) {
        void bar.offsetHeight;
      }
      options.onVisibilityChange?.(visible);
    }
  };

  const clearControlsTimer = () => {
    if (controlsTimer) {
      clearTimeout(controlsTimer);
      controlsTimer = null;
    }
  };

  const blurControls = () => {
    const active = document.activeElement as HTMLElement | null;
    if (active && bar.contains(active) && typeof active.blur === "function") {
      suppressingFocusOutShow = true;
      try {
        active.blur();
      } finally {
        window.setTimeout(() => {
          suppressingFocusOutShow = false;
        }, 0);
      }
    }
  };

  const syncEndTimeVisual = () => {
    const dur = getDuration();
    const cur = isDraggingSeek ? dragTime : video.currentTime || 0;
    const guestLocked = Boolean(options.isGuestLocked?.());
    const skipAllowed = Boolean(options.isSkipAllowed?.()) && !guestLocked;
    const skipSt = skipAllowed ? options.getSkipUiState?.() : null;
    if (!isDraggingSeek && skipSt?.isFinishedAtOutro) {
      timeEndDotEl.hidden = true;
      timeEndEl.hidden = true;
      lastEndText = "";
      return;
    }
    let effectiveEnd = dur;
    if (dur > 0 && skipSt && skipSt.autoSkip) {
      const zones = getEffectivePlaybackZones(dur, skipSt);
      if (
        zones.outroStartSec !== null &&
        (isDraggingSeek
          ? cur < zones.outroStartSec - OUTRO_REARM_MARGIN_SEC
          : skipSt.isOutroArmed && cur < zones.outroStartSec)
      ) {
        effectiveEnd = zones.outroStartSec;
      }
    }
    const remaining = effectiveEnd - cur;
    if (dur <= 0 || video.ended || remaining < 1) {
      timeEndDotEl.hidden = true;
      timeEndEl.hidden = true;
      lastEndText = "";
      return;
    }
    const rawRate = options.getDisplayPlaybackRate
      ? options.getDisplayPlaybackRate()
      : video.playbackRate || 1;
    const rate = Number.isFinite(rawRate) && rawRate >= 0.25 ? rawRate : 1;
    const endDate = new Date(Date.now() + (remaining / rate) * 1000);
    const sys12h = detectSystem12HourClock();
    const use12Hour = sys12h !== null ? sys12h : !isZh();
    const label = t("player.endsAt", { time: formatClockTime(endDate, use12Hour) });
    if (label !== lastEndText) {
      lastEndText = label;
      timeEndEl.textContent = label;
    }
    timeEndDotEl.hidden = false;
    timeEndEl.hidden = false;
  };

  const showControls = (keepOpen = false) => {
    if (destroyed) return;
    clearControlsTimer();
    const inFullscreen = options.isFullscreen();
    const hasFocusInBar = Boolean(
      document.activeElement && bar.contains(document.activeElement)
    );
    const hardPinned =
      video.paused ||
      video.ended ||
      isDraggingSeek ||
      menuOpen ||
      skipMenuOpen ||
      reactMenuOpen ||
      pointerOverBar;
    const pinned = hardPinned || (!inFullscreen && hasFocusInBar);

    if (keepOpen || pinned) {
      setControlsVisibleClass(true);
      syncEndTimeVisual();
      if (!pinned) {
        const delayMs =
          inFullscreen && hasFocusInBar ? 4000 : isRecentTouch() ? 3500 : 2500;
        controlsTimer = setTimeout(() => {
          const stillFocusedInBar = Boolean(
            document.activeElement && bar.contains(document.activeElement)
          );
          if (
            !destroyed &&
            !video.paused &&
            !video.ended &&
            !isDraggingSeek &&
            !menuOpen &&
            !skipMenuOpen &&
            !reactMenuOpen &&
            !pointerOverBar &&
            (options.isFullscreen() || !stillFocusedInBar)
          ) {
            if (options.isFullscreen() && stillFocusedInBar) {
              blurControls();
            }
            setControlsVisibleClass(false);
          }
        }, delayMs);
      }
    } else {
      setControlsVisibleClass(false);
    }
  };

  const hideControlsNow = () => {
    if (
      destroyed ||
      video.paused ||
      video.ended ||
      isDraggingSeek ||
      menuOpen ||
      skipMenuOpen ||
      reactMenuOpen
    ) {
      return;
    }
    clearControlsTimer();
    progressTooltip.hidden = true;
    options.onSeekPreviewCancel?.();
    setControlsVisibleClass(false);
  };

  const closeMenu = (restoreFocus = false) => {
    if (!menuOpen) return;
    const hadFocusInMenu = Boolean(
      restoreFocus && document.activeElement && menuEl.contains(document.activeElement)
    );
    menuOpen = false;
    menuEl.hidden = true;
    speedBtn.setAttribute("aria-expanded", "false");
    speedBtn.classList.remove("is-open");
    showControls(true);
    if (hadFocusInMenu) {
      speedBtn.focus({ preventScroll: true });
    }
  };

  const openMenu = (focusFirst = false) => {
    if (menuOpen) return;
    if (skipMenuOpen) closeSkipMenu();
    if (reactMenuOpen) closeReactMenu();
    menuOpen = true;
    syncRightControls();
    menuEl.hidden = false;
    speedBtn.setAttribute("aria-expanded", "true");
    speedBtn.classList.add("is-open");
    showControls(true);
    if (focusFirst) {
      const targetPill =
        menuEl.querySelector<HTMLButtonElement>(".pctrl-speed-pill.is-active") ||
        menuEl.querySelector<HTMLButtonElement>(".pctrl-speed-pill");
      targetPill?.focus({ preventScroll: true });
    }
  };

  const closeSkipMenu = (restoreFocus = false, revertInputs = false) => {
    if (!skipMenuOpen) return;
    if (revertInputs) {
      skipIntroRow.revertInput();
      skipOutroRow.revertInput();
    }
    const hadFocusInMenu = Boolean(
      restoreFocus && document.activeElement && skipMenuEl.contains(document.activeElement)
    );
    skipMenuOpen = false;
    skipMenuEl.hidden = true;
    skipBtn.setAttribute("aria-expanded", "false");
    skipBtn.classList.remove("is-open");
    showControls(true);
    if (hadFocusInMenu) {
      skipBtn.focus({ preventScroll: true });
    }
  };

  const openSkipMenu = (focusFirst = false) => {
    if (skipMenuOpen) return;
    if (menuOpen) closeMenu();
    if (reactMenuOpen) closeReactMenu();
    skipMenuOpen = true;
    syncSkipControls();
    skipMenuEl.hidden = false;
    skipBtn.setAttribute("aria-expanded", "true");
    skipBtn.classList.add("is-open");
    showControls(true);
    if (focusFirst) {
      skipAutoBtn.focus({ preventScroll: true });
    }
  };

  const syncSkipControls = () => {
    const guestLocked = Boolean(options.isGuestLocked?.());
    const allowed = Boolean(options.isSkipAllowed?.()) && !guestLocked;
    skipWrap.hidden = !allowed;
    if (!allowed) {
      if (skipMenuOpen) closeSkipMenu();
      progressSkipIntro.hidden = true;
      progressSkipOutro.hidden = true;
      return;
    }

    const st = options.getSkipUiState?.();
    if (!st) {
      skipBtn.classList.remove("is-active");
      skipBtn.setAttribute("aria-pressed", "false");
      progressSkipIntro.hidden = true;
      progressSkipOutro.hidden = true;
      return;
    }

    skipBtn.classList.toggle("is-active", st.isButtonActive);
    skipBtn.setAttribute("aria-pressed", String(st.isButtonActive));
    skipBtn.setAttribute("aria-label", t("player.skipAria"));
    skipBtn.title = t("player.skipAria");

    skipAutoBtn.classList.toggle("is-active", st.autoSkip);
    skipAutoBtn.setAttribute("aria-pressed", String(st.autoSkip));
    skipAutoBtn.textContent = st.autoSkip ? t("player.skipOn") : t("player.skipOff");

    skipIntroRow.setBtn.disabled = !st.canSetIntro;
    skipOutroRow.setBtn.disabled = !st.canSetOutro;

    const durReady = st.duration > 0;
    skipIntroRow.inputEl.disabled = !durReady;
    skipOutroRow.inputEl.disabled = !durReady;

    if (document.activeElement !== skipIntroRow.inputEl) {
      skipIntroRow.inputEl.value =
        st.introEndSec !== null ? formatSkipTime(st.introEndSec) : "";
    }
    if (document.activeElement !== skipOutroRow.inputEl) {
      skipOutroRow.inputEl.value =
        st.outroStartSec !== null ? formatSkipTime(st.outroStartSec) : "";
    }

    skipIntroRow.clearBtn.hidden = st.introEndSec === null;
    skipOutroRow.clearBtn.hidden = st.outroRemainSec === null;
  };

  const syncProgressVisual = () => {
    const dur = getDuration();
    const cur = isDraggingSeek ? dragTime : video.currentTime || 0;
    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    progressPlayed.style.width = `${pct}%`;
    progressThumb.style.left = `${pct}%`;
    timeCurEl.textContent = formatTime(cur);
    timeDurEl.textContent = formatTime(dur);
    syncEndTimeVisual();

    progress.setAttribute("aria-valuemin", "0");
    progress.setAttribute("aria-valuemax", String(Math.round(dur)));
    progress.setAttribute("aria-valuenow", String(Math.round(cur)));
    progress.setAttribute(
      "aria-valuetext",
      `${formatTime(cur)} / ${formatTime(dur)}`
    );

    let bufferedEnd = 0;
    try {
      for (let i = 0; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        const end = video.buffered.end(i);
        if (cur >= start - 0.5 && end > bufferedEnd) {
          bufferedEnd = end;
        } else if (bufferedEnd === 0 && end > 0) {
          bufferedEnd = end;
        }
      }
    } catch {}
    const bufPct =
      dur > 0 ? Math.max(pct, Math.min(100, (bufferedEnd / dur) * 100)) : 0;
    progressBuffered.style.width = `${bufPct}%`;

    const guestLocked = Boolean(options.isGuestLocked?.());
    const skipAllowed = Boolean(options.isSkipAllowed?.()) && !guestLocked;
    const skipSt = skipAllowed ? options.getSkipUiState?.() : null;
    if (skipSt && dur > 0) {
      const zones = getEffectivePlaybackZones(dur, skipSt);
      if (zones.introEndSec !== null) {
        const introPct = Math.max(0, Math.min(100, (zones.introEndSec / dur) * 100));
        progressSkipIntro.style.left = "0%";
        progressSkipIntro.style.width = `${introPct}%`;
        progressSkipIntro.classList.toggle("is-dimmed", !skipSt.autoSkip);
        progressSkipIntro.hidden = false;
      } else {
        progressSkipIntro.hidden = true;
      }
      if (zones.outroStartSec !== null) {
        const startPct = Math.max(0, Math.min(100, (zones.outroStartSec / dur) * 100));
        progressSkipOutro.style.left = `${startPct}%`;
        progressSkipOutro.style.width = `${Math.max(0, 100 - startPct)}%`;
        progressSkipOutro.classList.toggle("is-dimmed", !skipSt.autoSkip);
        progressSkipOutro.hidden = false;
      } else {
        progressSkipOutro.hidden = true;
      }
    } else {
      progressSkipIntro.hidden = true;
      progressSkipOutro.hidden = true;
    }

    if (skipMenuOpen) {
      syncSkipControls();
    }
  };

  const syncVolumeVisual = () => {
    const muted = video.muted || video.volume === 0;
    const effVol = muted ? 0 : video.volume;
    const pct = Math.round(effVol * 100);
    volSlider.value = String(effVol);
    volSlider.style.background = `linear-gradient(to right, #ffffff ${pct}%, rgba(255, 255, 255, 0.25) ${pct}%)`;
    const muteKey = muted ? "x" : effVol < 0.5 ? "1" : "2";
    if (muteKey !== lastMuteKey) {
      lastMuteKey = muteKey;
      muteBtn.innerHTML = muted
        ? icons.volumeX("", 20)
        : effVol < 0.5
        ? icons.volume1("", 20)
        : icons.volume2("", 20);
    }
    const muteLabel = muted ? t("player.unmuteAria") : t("player.muteAria");
    muteBtn.setAttribute("aria-label", muteLabel);
    muteBtn.title = muteLabel;
  };

  const syncRightControls = () => {
    const dmAllowed = options.isDanmakuAllowed();
    const dmActive = dmAllowed && options.isDanmakuActive();
    danmakuBtn.hidden = !dmAllowed;
    danmakuBtn.classList.toggle("is-active", dmActive);
    danmakuBtn.setAttribute("aria-pressed", String(dmActive));
    const dmLabel = dmActive
      ? t("player.danmakuAriaOn")
      : t("player.danmakuAriaOff");
    danmakuBtn.setAttribute("aria-label", dmLabel);
    danmakuBtn.title = dmLabel;

    const rate = options.getDisplayPlaybackRate
      ? options.getDisplayPlaybackRate()
      : video.playbackRate || 1;
    const guestLocked = Boolean(options.isGuestLocked?.());
    speedLabel.textContent = `${rate}x`;
    speedBtn.disabled = guestLocked;
    speedBtn.classList.toggle("is-active", Math.abs(rate - 1) >= 0.01);
    speedBtn.setAttribute("aria-label", t("player.speedAria"));
    speedBtn.title = t("player.speedAria");
    if (guestLocked && menuOpen) {
      closeMenu();
    }

    speedPills.forEach((item) => {
      const isCurrent = Math.abs(item.rate - rate) < 0.01;
      item.btn.classList.toggle("is-active", isCurrent);
      item.btn.setAttribute("aria-pressed", String(isCurrent));
    });

    const pipAllowed = Boolean(options.isPipSupported?.());
    const pipActive = pipAllowed && Boolean(options.isPipActive?.());

    const isUpscaleAllowed = () =>
      typeof options.canUpscale === "function"
        ? Boolean(options.canUpscale())
        : Boolean(options.canUpscale);
    const upAllowed = isUpscaleAllowed();
    upscaleBtn.hidden = !upAllowed;
    if (upAllowed) {
      upscaleBtn.disabled = pipActive;
      const upActive = !pipActive && Boolean(options.isUpscaleActive());
      upscaleBtn.classList.toggle("is-active", upActive);
      upscaleBtn.setAttribute("aria-pressed", String(upActive));
      upscaleBtn.setAttribute("aria-label", t("player.upscaleAria"));
      upscaleBtn.title = t("player.upscaleAria");
    }

    const surCh = options.getSurroundChannels?.() || 0;
    const surAllowed = surCh >= 6;
    surroundBtn.hidden = !surAllowed;
    if (surAllowed) {
      const surKey = surCh >= 8 ? "71" : "51";
      if (surKey !== lastSurroundKey) {
        lastSurroundKey = surKey;
        surroundBtn.innerHTML =
          surCh >= 8 ? icons.surround71("", 20) : icons.surround51("", 20);
      }
      const surActive = Boolean(options.isSurroundActive?.());
      surroundBtn.classList.toggle("is-active", surActive);
      surroundBtn.setAttribute("aria-pressed", String(surActive));
      const surLabel =
        surCh >= 8 ? t("player.surround71Aria") : t("player.surround51Aria");
      surroundBtn.setAttribute("aria-label", surLabel);
      surroundBtn.title = surLabel;
    }

    pipBtn.hidden = !pipAllowed;
    pipBtn.classList.toggle("is-active", pipActive);
    pipBtn.setAttribute("aria-pressed", String(pipActive));
    const pipLabel = pipActive
      ? t("player.exitPipAria")
      : t("player.enterPipAria");
    pipBtn.setAttribute("aria-label", pipLabel);
    pipBtn.title = pipLabel;

    const wpActive = Boolean(options.isWatchPartyActive?.());
    centerGroup.hidden = !wpActive;
    if (!wpActive && reactMenuOpen) {
      closeReactMenu();
    }
    syncSkipControls();
    syncEndTimeVisual();
  };

  const syncPlaybackStatusVisual = () => {
    const guestLocked = Boolean(options.isGuestLocked?.());
    const isPaused = video.paused || video.ended;
    const playKey = isPaused ? "play" : "pause";
    if (playKey !== lastPlayKey) {
      lastPlayKey = playKey;
      playBtn.innerHTML = isPaused ? icons.play("", 20) : icons.pause("", 20);
    }
    const playLabel = isPaused ? t("player.playAria") : t("player.pauseAria");
    playBtn.disabled = guestLocked;
    playBtn.setAttribute("aria-label", playLabel);
    playBtn.title = playLabel;

    progress.classList.toggle("is-wp-locked", guestLocked);
    progress.tabIndex = guestLocked ? -1 : 0;

    const showNextEp = Boolean(options.onNextEpisode);
    nextEpBtn.hidden = !showNextEp;
    nextEpBtn.disabled = guestLocked || (showNextEp && !options.hasNextEpisode?.());
    const nextEpLabel = t("player.nextEpisodeAria");
    nextEpBtn.setAttribute("aria-label", nextEpLabel);
    nextEpBtn.title = nextEpLabel;

    const centerKey = video.ended ? "replay" : "play";
    if (centerKey !== lastCenterKey) {
      lastCenterKey = centerKey;
      centerPlayBtn.innerHTML = video.ended
        ? icons.refreshCw("", 26)
        : icons.play("", 28);
    }
    centerPlayBtn.setAttribute("aria-label", t("player.playAria"));
    const showCenterPlay =
      !guestLocked &&
      video.paused &&
      !isDraggingSeek &&
      (video.ended || video.readyState >= 1);
    centerPlayBtn.hidden = !showCenterPlay;

    const showSpin =
      !video.paused &&
      !video.ended &&
      !isDraggingSeek &&
      (isBuffering || video.readyState < 3);
    spinner.hidden = !showSpin;

    const isFs = options.isFullscreen();
    const fsKey = isFs ? "min" : "max";
    if (fsKey !== lastFsKey) {
      lastFsKey = fsKey;
      fsBtn.innerHTML = isFs ? icons.minimize("", 20) : icons.maximize("", 20);
    }
    const fsLabel = isFs
      ? t("player.exitFullscreenAria")
      : t("player.enterFullscreenAria");
    fsBtn.setAttribute("aria-label", fsLabel);
    fsBtn.title = fsLabel;
  };

  const syncLang = () => {
    if (destroyed) return;
    progress.setAttribute("aria-label", t("player.seekAria"));
    volSlider.setAttribute("aria-label", t("player.volumeAria"));
    menuEl.setAttribute("aria-label", t("player.speedAria"));
    skipMenuEl.setAttribute("aria-label", t("player.skipAria"));
    skipAutoLabel.textContent = t("player.skipAuto");
    skipIntroRow.labelEl.textContent = t("player.skipIntro");
    skipOutroRow.labelEl.textContent = t("player.skipOutro");
    skipIntroRow.setBtn.textContent = t("player.skipSet");
    skipOutroRow.setBtn.textContent = t("player.skipSet");
    skipIntroRow.setBtn.setAttribute("aria-label", t("player.skipSetIntroAria"));
    skipOutroRow.setBtn.setAttribute("aria-label", t("player.skipSetOutroAria"));
    skipIntroRow.inputEl.setAttribute("aria-label", t("player.skipIntroInputAria"));
    skipOutroRow.inputEl.setAttribute("aria-label", t("player.skipOutroInputAria"));
    skipIntroRow.clearBtn.setAttribute("aria-label", t("player.skipClearIntroAria"));
    skipOutroRow.clearBtn.setAttribute("aria-label", t("player.skipClearOutroAria"));
    const reactGroupLabel = t("wp.reactionsAria");
    reactBar.setAttribute("aria-label", reactGroupLabel);
    reactMenuEl.setAttribute("aria-label", reactGroupLabel);
    reactToggleBtn.setAttribute("aria-label", reactGroupLabel);
    reactToggleBtn.title = reactGroupLabel;
    reactButtons.forEach((entry) => {
      const label = `${t(entry.labelKey)} (${entry.id})`;
      entry.btn.setAttribute("aria-label", label);
      entry.btn.title = label;
    });
    syncPlaybackStatusVisual();
    syncVolumeVisual();
    syncRightControls();
    syncEndTimeVisual();
  };

  const syncState = () => {
    if (destroyed) return;
    syncPlaybackStatusVisual();
    syncProgressVisual();
    syncVolumeVisual();
    syncRightControls();
  };

  const togglePlay = () => {
    if (options.isGuestLocked?.()) return;
    if (video.paused || video.ended) {
      safePlay(video);
    } else {
      video.pause();
    }
  };

  // Prevent bar/menu clicks from bubbling into hitArea or container handlers
  ([bar, menuEl, skipMenuEl, centerPlayBtn] as HTMLElement[]).forEach((el) => {
    el.addEventListener(
      "pointerdown",
      (e: PointerEvent) => {
        e.stopPropagation();
        if (e.pointerType === "touch") {
          lastTouchAt = Date.now();
          pointerOverBar = false;
          showControls(true);
        }
      },
      { signal }
    );
    el.addEventListener("mousedown", stopEvent, { signal });
    el.addEventListener("dblclick", stopEvent, { signal });
  });
  menuEl.addEventListener("click", stopEvent, { signal });
  skipMenuEl.addEventListener("click", stopEvent, { signal });

  bar.addEventListener(
    "mouseenter",
    () => {
      if (isRecentTouch()) return;
      pointerOverBar = true;
      showControls(true);
    },
    { signal }
  );
  bar.addEventListener(
    "mouseleave",
    () => {
      if (isRecentTouch()) return;
      pointerOverBar = false;
      showControls(true);
    },
    { signal }
  );

  playBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      togglePlay();
      if (e.detail > 0) playBtn.blur();
      showControls(true);
    },
    { signal }
  );

  nextEpBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      closeMenu();
      closeSkipMenu();
      closeReactMenu();
      options.onNextEpisode?.();
      if (e.detail > 0) nextEpBtn.blur();
      showControls(true);
    },
    { signal }
  );

  centerPlayBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      if (menuOpen || skipMenuOpen || reactMenuOpen || Date.now() - menuDismissedAt < 350) {
        if (menuOpen) closeMenu();
        if (skipMenuOpen) closeSkipMenu();
        if (reactMenuOpen) closeReactMenu();
        return;
      }
      safePlay(video);
      if (e.detail > 0) centerPlayBtn.blur();
      showControls(true);
    },
    { signal }
  );

  muteBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      if (video.muted || video.volume === 0) {
        video.muted = false;
        if (video.volume === 0) video.volume = 1;
      } else {
        video.muted = true;
      }
      syncVolumeVisual();
      if (e.detail > 0) muteBtn.blur();
      showControls(true);
    },
    { signal }
  );

  volSlider.addEventListener(
    "input",
    () => {
      const val = parseFloat(volSlider.value);
      if (Number.isFinite(val)) {
        video.volume = Math.max(0, Math.min(1, val));
        video.muted = video.volume === 0;
        syncVolumeVisual();
        showControls(true);
      }
    },
    { signal }
  );

  danmakuBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      options.onToggleDanmaku?.();
      syncRightControls();
      if (e.detail > 0) danmakuBtn.blur();
      showControls(true);
    },
    { signal }
  );

  speedBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      const isKeyboard = e.detail === 0;
      if (menuOpen) closeMenu(isKeyboard);
      else openMenu(isKeyboard);
      if (!isKeyboard) speedBtn.blur();
    },
    { signal }
  );

  skipBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      const isKeyboard = e.detail === 0;
      if (skipMenuOpen) closeSkipMenu(isKeyboard);
      else openSkipMenu(isKeyboard);
      if (!isKeyboard) skipBtn.blur();
    },
    { signal }
  );

  skipAutoBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      options.onToggleSkipAuto?.();
      syncSkipControls();
      syncProgressVisual();
      if (e.detail > 0) skipAutoBtn.blur();
      showControls(true);
    },
    { signal }
  );

  upscaleBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      const upAllowed =
        typeof options.canUpscale === "function"
          ? Boolean(options.canUpscale())
          : Boolean(options.canUpscale);
      if (!upAllowed) return;
      closeMenu();
      closeSkipMenu();
      closeReactMenu();
      options.onToggleUpscale();
      syncState();
      if (e.detail > 0) upscaleBtn.blur();
      showControls(true);
    },
    { signal }
  );

  surroundBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      closeMenu();
      closeSkipMenu();
      closeReactMenu();
      options.onToggleSurround?.();
      syncRightControls();
      if (e.detail > 0) surroundBtn.blur();
      showControls(true);
    },
    { signal }
  );

  pipBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      closeMenu();
      closeSkipMenu();
      closeReactMenu();
      options.onTogglePip?.();
      syncRightControls();
      if (e.detail > 0) pipBtn.blur();
      showControls(true);
    },
    { signal }
  );

  fsBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      closeMenu();
      closeSkipMenu();
      closeReactMenu();
      options.onToggleFullscreen();
      syncPlaybackStatusVisual();
      if (e.detail > 0) fsBtn.blur();
      showControls(true);
    },
    { signal }
  );

  // Seek bar scrubbing & hover time preview
  const computeProgressRatio = (clientX: number): number => {
    const rect = progress.getBoundingClientRect();
    if (!rect.width) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const positionTooltip = (hoverX: number, trackWidth: number) => {
    if (trackWidth <= 0) return;
    lastHoverX = hoverX;
    lastTrackWidth = trackWidth;
    progressTooltip.hidden = false;
    const cardW = progressTooltip.offsetWidth || (previewAvailable ? 224 : 40);
    const halfW = Math.ceil(cardW / 2) + 4;
    const centerX =
      trackWidth <= halfW * 2
        ? trackWidth / 2
        : Math.max(halfW, Math.min(trackWidth - halfW, hoverX));
    progressTooltip.style.left = `${centerX}px`;
    if (previewAvailable) {
      const cardLeft = centerX - cardW / 2;
      const rawCaretX = hoverX - cardLeft;
      const minCaretX = 26;
      const maxCaretX = cardW - minCaretX;
      const inFlatEdge =
        maxCaretX >= minCaretX &&
        rawCaretX >= minCaretX &&
        rawCaretX <= maxCaretX;
      progressCaret.classList.toggle("is-hidden", !inFlatEdge);
      if (inFlatEdge) {
        progressCaret.style.left = `${rawCaretX}px`;
      }
    }
  };

  const setPreviewCardVisuals = (
    available: boolean,
    loading: boolean,
    imageUrl: string | null
  ) => {
    previewAvailable = available;
    progressTooltip.classList.toggle("has-preview", available);
    progressThumbWrap.hidden = !available;
    progressCaret.hidden = !available;
    if (!available) {
      progressTooltip.classList.remove("has-frame", "is-loading");
      progressThumbSpinner.hidden = true;
      if (progressThumbImg.getAttribute("src")) {
        progressThumbImg.removeAttribute("src");
      }
    } else {
      if (imageUrl) {
        if (progressThumbImg.src !== imageUrl) {
          progressThumbImg.src = imageUrl;
        }
        progressTooltip.classList.add("has-frame");
      } else {
        progressTooltip.classList.remove("has-frame");
        if (progressThumbImg.getAttribute("src")) {
          progressThumbImg.removeAttribute("src");
        }
      }
      progressTooltip.classList.toggle("is-loading", loading);
      progressThumbSpinner.hidden = !loading;
    }
    if (!progressTooltip.hidden && lastTrackWidth > 0) {
      positionTooltip(lastHoverX, lastTrackWidth);
    }
  };

  const setSeekPreviewState = (state: SeekPreviewState) => {
    if (destroyed) return;
    setPreviewCardVisuals(state.available, state.loading, state.imageUrl);
  };

  const updateTooltip = (clientX: number) => {
    const dur = getDuration();
    if (dur <= 0) {
      progressTooltip.hidden = true;
      options.onSeekPreviewCancel?.();
      return;
    }
    const rect = progress.getBoundingClientRect();
    const ratio = computeProgressRatio(clientX);
    const hoverTime = ratio * dur;
    const canPreview = Boolean(options.isSeekPreviewAvailable?.());
    if (canPreview !== previewAvailable) {
      setPreviewCardVisuals(canPreview, false, null);
    }
    progressTimeEl.textContent = formatTime(hoverTime);
    positionTooltip(ratio * rect.width, rect.width);
    if (canPreview) {
      options.onSeekPreviewHover?.(hoverTime);
    }
  };

  progress.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      if (options.isGuestLocked?.()) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.pointerType === "touch") {
        lastTouchAt = Date.now();
        pointerOverBar = false;
      }
      const dur = getDuration();
      if (dur <= 0) return;
      isDraggingSeek = true;
      activeSeekPointerId = e.pointerId;
      progress.classList.add("is-dragging");
      try {
        progress.setPointerCapture(e.pointerId);
      } catch {}
      dragTime = computeProgressRatio(e.clientX) * dur;
      syncProgressVisual();
      if (e.pointerType !== "touch") {
        updateTooltip(e.clientX);
      }
      showControls(true);
    },
    { signal }
  );

  progress.addEventListener(
    "pointermove",
    (e: PointerEvent) => {
      if (isDraggingSeek && e.pointerId === activeSeekPointerId) {
        const dur = getDuration();
        if (dur > 0) {
          dragTime = computeProgressRatio(e.clientX) * dur;
          syncProgressVisual();
        }
        if (e.pointerType !== "touch") {
          updateTooltip(e.clientX);
        }
        return;
      }
      if (e.pointerType !== "touch" && !isRecentTouch()) {
        updateTooltip(e.clientX);
      }
    },
    { signal }
  );

  const finishSeekDrag = (e: PointerEvent) => {
    if (!isDraggingSeek || e.pointerId !== activeSeekPointerId) return;
    isDraggingSeek = false;
    activeSeekPointerId = null;
    progress.classList.remove("is-dragging");
    try {
      if (progress.hasPointerCapture(e.pointerId)) {
        progress.releasePointerCapture(e.pointerId);
      }
    } catch {}
    const dur = getDuration();
    if (dur > 0) {
      try {
        video.currentTime = Math.max(0, Math.min(dur, dragTime));
      } catch {}
    }
    const rect = progress.getBoundingClientRect();
    const outsideProgress =
      rect.width <= 0 ||
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom;
    if (e.pointerType === "touch") {
      lastTouchAt = Date.now();
      pointerOverBar = false;
      progressTooltip.hidden = true;
      options.onSeekPreviewCancel?.();
    } else if (isRecentTouch() || outsideProgress) {
      progressTooltip.hidden = true;
      options.onSeekPreviewCancel?.();
    }
    syncState();
    showControls(true);
  };

  progress.addEventListener("pointerup", finishSeekDrag, { signal });
  progress.addEventListener("pointercancel", finishSeekDrag, { signal });
  progress.addEventListener(
    "mouseleave",
    () => {
      if (!isDraggingSeek) {
        progressTooltip.hidden = true;
        options.onSeekPreviewCancel?.();
      }
    },
    { signal }
  );

  progress.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (options.isGuestLocked?.()) return;
      const dur = getDuration();
      if (dur <= 0) return;
      if (e.code === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        video.currentTime = Math.max(0, video.currentTime - 5);
        syncProgressVisual();
        showControls(true);
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        video.currentTime = Math.min(dur, video.currentTime + 5);
        syncProgressVisual();
        showControls(true);
      }
    },
    { signal }
  );

  // Touch & mouse tracking on hitArea + container + window
  container.addEventListener(
    "touchstart",
    () => {
      lastTouchAt = Date.now();
      pointerOverBar = false;
    },
    { passive: true, signal }
  );

  hitArea.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      if (e.pointerType === "touch") {
        lastTouchAt = Date.now();
        pointerOverBar = false;
        touchStartX = e.clientX;
        touchStartY = e.clientY;
        touchTapCandidate = true;
      }
    },
    { signal }
  );

  hitArea.addEventListener(
    "pointerup",
    (e: PointerEvent) => {
      if (e.pointerType !== "touch" || !touchTapCandidate) return;
      touchTapCandidate = false;
      lastTouchAt = Date.now();
      pointerOverBar = false;
      const dx = Math.abs(e.clientX - touchStartX);
      const dy = Math.abs(e.clientY - touchStartY);
      if (dx >= 14 || dy >= 14) return;
      if (menuOpen || skipMenuOpen || reactMenuOpen || Date.now() - menuDismissedAt < 350) {
        if (menuOpen) closeMenu();
        if (skipMenuOpen) closeSkipMenu();
        if (reactMenuOpen) closeReactMenu();
        showControls(true);
      } else if (
        container.classList.contains("is-controls-visible") &&
        !video.paused
      ) {
        hideControlsNow();
      } else {
        showControls(true);
      }
    },
    { signal }
  );

  hitArea.addEventListener(
    "pointercancel",
    () => {
      touchTapCandidate = false;
    },
    { signal }
  );

  hitArea.addEventListener(
    "click",
    (e: MouseEvent) => {
      if (isRecentTouch() || (e as any).pointerType === "touch") return;
      if (menuOpen || skipMenuOpen || reactMenuOpen || Date.now() - menuDismissedAt < 350) {
        if (menuOpen) closeMenu();
        if (skipMenuOpen) closeSkipMenu();
        if (reactMenuOpen) closeReactMenu();
        return;
      }
      if (singleClickTimer) clearTimeout(singleClickTimer);
      singleClickTimer = setTimeout(() => {
        singleClickTimer = null;
        if (!destroyed) {
          if (options.isGuestLocked?.()) showControls(true);
          else togglePlay();
        }
      }, 180);
    },
    { signal }
  );

  hitArea.addEventListener(
    "dblclick",
    (e: MouseEvent) => {
      if (isRecentTouch()) return;
      e.preventDefault();
      if (singleClickTimer) {
        clearTimeout(singleClickTimer);
        singleClickTimer = null;
      }
      if (menuOpen) closeMenu();
      if (skipMenuOpen) closeSkipMenu();
      if (reactMenuOpen) closeReactMenu();
      options.onToggleFullscreen();
    },
    { signal }
  );

  const handleMouseMove = (e: MouseEvent | PointerEvent) => {
    if ((e as PointerEvent).pointerType === "touch" || isRecentTouch()) {
      return;
    }
    const moveX = (e as MouseEvent).movementX || 0;
    const moveY = (e as MouseEvent).movementY || 0;
    if (
      e.clientX === lastMouseX &&
      e.clientY === lastMouseY &&
      moveX === 0 &&
      moveY === 0
    ) {
      return;
    }
    const inFullscreen = options.isFullscreen();
    if (!inFullscreen) {
      const rect = container.getBoundingClientRect();
      const insideContainer =
        rect.width > 0 &&
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!insideContainer && !isPointOverMenu(e.clientX, e.clientY)) {
        return;
      }
    }
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;
    pointerOverBar =
      isPointOverBar(e.clientY) || isPointOverMenu(e.clientX, e.clientY);
    showControls(true);
  };

  const captureMoveOpts = { capture: true, passive: true, signal } as const;
  window.addEventListener("mousemove", handleMouseMove, captureMoveOpts);
  window.addEventListener("pointermove", handleMouseMove, captureMoveOpts);
  document.addEventListener("mousemove", handleMouseMove, captureMoveOpts);
  document.addEventListener("pointermove", handleMouseMove, captureMoveOpts);

  container.addEventListener(
    "mousedown",
    () => {
      if (isRecentTouch()) return;
      if (!container.classList.contains("is-controls-visible")) {
        showControls(true);
      }
    },
    { signal }
  );

  container.addEventListener(
    "mouseleave",
    () => {
      if (isRecentTouch() || options.isFullscreen()) return;
      resetPointerState();
      showControls(false);
    },
    { signal }
  );

  // Show control bar when navigating inside via Smart TV / keyboard focus (Chromium 56 lacks :focus-within)
  container.addEventListener("focusin", () => showControls(true), { signal });
  bar.addEventListener(
    "keydown",
    () => {
      if (options.isFullscreen()) {
        showControls(true);
      }
    },
    { signal }
  );
  bar.addEventListener(
    "focusout",
    () => {
      window.setTimeout(() => {
        if (
          !destroyed &&
          !suppressingFocusOutShow &&
          container.classList.contains("is-controls-visible") &&
          !(document.activeElement && bar.contains(document.activeElement))
        ) {
          showControls(true);
        }
      }, 0);
    },
    { signal }
  );

  // Outside click & Escape/Back close speed and reaction popovers
  document.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (menuOpen && !(target && (menuEl.contains(target) || speedBtn.contains(target)))) {
        menuDismissedAt = Date.now();
        closeMenu();
      }
      if (
        skipMenuOpen &&
        !(target && (skipMenuEl.contains(target) || skipBtn.contains(target)))
      ) {
        menuDismissedAt = Date.now();
        closeSkipMenu();
      }
      if (
        reactMenuOpen &&
        !(target && (reactMenuEl.contains(target) || reactToggleBtn.contains(target)))
      ) {
        menuDismissedAt = Date.now();
        closeReactMenu();
      }
    },
    { capture: true, signal }
  );

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      const isBackOrEscape =
        e.code === "Escape" ||
        e.key === "Escape" ||
        e.key === "BrowserBack" ||
        e.key === "GoBack" ||
        e.keyCode === 10009 ||
        e.key === "XF86Back";
      if (isBackOrEscape && (menuOpen || skipMenuOpen || reactMenuOpen)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (menuOpen) closeMenu(true);
        if (skipMenuOpen) closeSkipMenu(true, true);
        if (reactMenuOpen) closeReactMenu();
        return;
      }
      if (
        (e.key === "ArrowUp" || e.key === "ArrowDown") &&
        !document.querySelector(".modal-backdrop, .episodes-popover")
      ) {
        if (options.isFullscreen()) {
          if (!(document.activeElement && bar.contains(document.activeElement))) {
            e.preventDefault();
            showControls(true);
            const focusTarget =
              bar.querySelector<HTMLElement>(".pctrl-play-btn:not(:disabled)") ||
              bar.querySelector<HTMLElement>("button:not(:disabled)");
            focusTarget?.focus({ preventScroll: true });
          }
        } else if (!container.classList.contains("is-controls-visible")) {
          showControls(true);
        }
      }
    },
    { capture: true, signal }
  );

  // Sync with HTMLMediaElement lifecycle events
  const onVideoPlay = () => {
    isBuffering = false;
    syncPlaybackStatusVisual();
    showControls(true);
  };
  const onVideoPauseOrEnd = () => {
    isBuffering = false;
    syncState();
    showControls(true);
  };
  const onBuffering = () => {
    isBuffering = true;
    syncPlaybackStatusVisual();
  };
  const onReady = () => {
    isBuffering = false;
    syncState();
  };

  video.addEventListener("loadstart", onBuffering, { signal });
  video.addEventListener("waiting", onBuffering, { signal });
  video.addEventListener("seeking", onBuffering, { signal });
  video.addEventListener("playing", onVideoPlay, { signal });
  video.addEventListener("play", onVideoPlay, { signal });
  video.addEventListener("canplay", onReady, { signal });
  video.addEventListener("canplaythrough", onReady, { signal });
  video.addEventListener("loadedmetadata", syncState, { signal });
  video.addEventListener("durationchange", syncProgressVisual, { signal });
  video.addEventListener("timeupdate", syncProgressVisual, { signal });
  video.addEventListener("progress", syncProgressVisual, { signal });
  video.addEventListener("seeked", onReady, { signal });
  video.addEventListener("pause", onVideoPauseOrEnd, { signal });
  video.addEventListener("ended", onVideoPauseOrEnd, { signal });
  video.addEventListener("error", onReady, { signal });
  video.addEventListener("volumechange", syncVolumeVisual, { signal });
  video.addEventListener("ratechange", syncRightControls, { signal });

  onLangChange(syncLang, signal);

  syncLang();
  syncState();
  showControls(true);

  endTimeTimer = setInterval(() => {
    if (!destroyed && container.classList.contains("is-controls-visible")) {
      syncEndTimeVisual();
    }
  }, 15_000);

  return {
    syncState,
    syncLang,
    showControls,
    resetPointerState,
    blurControls,
    setSeekPreviewState,
    isMenuOpen: () => menuOpen || skipMenuOpen,
    closeMenu: (restoreFocus?: boolean) => {
      closeMenu(restoreFocus);
      closeSkipMenu(restoreFocus);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearControlsTimer();
      if (endTimeTimer) {
        clearInterval(endTimeTimer);
        endTimeTimer = null;
      }
      reactResizeObserver?.disconnect();
      reactResizeObserver = null;
      if (singleClickTimer) {
        clearTimeout(singleClickTimer);
        singleClickTimer = null;
      }
      layer.remove();
    },
  };
}
