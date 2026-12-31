import { isDesktopPointerEnvironment } from "../utils";

export const SKIP_AUTO_KEY = "skip_auto_enabled";
export const SKIP_MARKERS_KEY = "skip_markers_v1";
export const MAX_SKIP_ENTRIES = 100;

export const MIN_MARKER_SEC = 5;
export const MAX_MARKER_RATIO = 0.35;
export const MAX_MARKER_SEC = 600;
export const MIN_CONTENT_GAP_SEC = 10;
export const MIN_PLAYBACK_DURATION_SEC = 60;
export const MAX_PLAYBACK_RATIO = 0.5;

const RESUME_THRESHOLD_SEC = 3;
const INTERNAL_SKIP_TIMEOUT_MS = 1500;
const OUTRO_DISARM_MARGIN_SEC = 1.0;
export const OUTRO_REARM_MARGIN_SEC = 1.5;

export interface SeasonSkipMarker {
  introEndSec?: number;
  outroRemainSec?: number;
  updatedAt: number;
}

export type SkipMarkersMap = Record<string, SeasonSkipMarker>;

export interface SkipUiState {
  autoSkip: boolean;
  duration: number;
  introEndSec: number | null;
  outroStartSec: number | null;
  outroRemainSec: number | null;
  canSetIntro: boolean;
  canSetOutro: boolean;
  isButtonActive: boolean;
  hasAnyMarker: boolean;
  isOutroArmed: boolean;
  isFinishedAtOutro: boolean;
}

export interface SkipSegmentsOptions {
  video: HTMLVideoElement;
  showId: string;
  seasonNumber: number;
  initialTime: number;
  isGuestLocked?: () => boolean;
  isProgrammaticSeek?: () => boolean;
  onIntroSkip?: (targetSec: number) => void;
  onOutroReached?: () => void;
  onStateChange?: () => void;
}

export interface SkipSegmentsController {
  isInternalSkip: () => boolean;
  isFinishedAtOutro: () => boolean;
  clearFinishedAtOutro: () => void;
  getUiState: () => SkipUiState;
  setAutoSkip: (enabled: boolean) => void;
  setIntroToCurrent: () => boolean;
  setIntroTimestamp: (raw: string) => boolean;
  clearIntro: () => void;
  setOutroToCurrent: () => boolean;
  setOutroTimestamp: (raw: string) => boolean;
  clearOutro: () => void;
  onMetadataReady: () => void;
  onTimeUpdate: () => void;
  onSeeking: () => void;
  onPlay: () => void;
  reset: (newInitialTime: number) => void;
  destroy: () => void;
}

export function isDesktopSkipSupported(): boolean {
  return isDesktopPointerEnvironment();
}

export function buildSkipSeasonKey(showId: string, seasonNumber: number): string {
  const safeShow = String(showId || "").trim();
  const safeSeason =
    Number.isFinite(seasonNumber) && seasonNumber >= 1
      ? Math.floor(seasonNumber)
      : 1;
  return `tv:${safeShow}:s${safeSeason}`;
}

export function formatSkipTime(seconds: number): string {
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

export function parseSkipTime(raw: string): number | null {
  const trimmed = String(raw || "")
    .trim()
    .replace(/：/g, ":");
  if (!trimmed) return null;
  const parts = trimmed.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;

  for (let i = 0; i < parts.length; i++) {
    if (!/^\d+$/.test(parts[i])) return null;
  }

  if (parts.length === 2) {
    const mins = parseInt(parts[0], 10);
    const secs = parseInt(parts[1], 10);
    if (!Number.isFinite(mins) || !Number.isFinite(secs) || secs >= 60) {
      return null;
    }
    return mins * 60 + secs;
  }

  const hrs = parseInt(parts[0], 10);
  const mins = parseInt(parts[1], 10);
  const secs = parseInt(parts[2], 10);
  if (
    !Number.isFinite(hrs) ||
    !Number.isFinite(mins) ||
    !Number.isFinite(secs) ||
    mins >= 60 ||
    secs >= 60
  ) {
    return null;
  }
  return hrs * 3600 + mins * 60 + secs;
}

export function readSkipAutoPreference(): boolean {
  if (typeof window === "undefined" || !window.localStorage) return true;
  try {
    const val = window.localStorage.getItem(SKIP_AUTO_KEY);
    if (val === "0") return false;
    return true;
  } catch {
    return true;
  }
}

export function writeSkipAutoPreference(enabled: boolean): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(SKIP_AUTO_KEY, enabled ? "1" : "0");
  } catch {}
}

function readSkipMarkersMap(): SkipMarkersMap {
  if (typeof window === "undefined" || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(SKIP_MARKERS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: SkipMarkersMap = {};
    const keys = Object.keys(parsed);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const item = parsed[k];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry: SeasonSkipMarker = {
        updatedAt:
          typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)
            ? item.updatedAt
            : 0,
      };
      if (
        typeof item.introEndSec === "number" &&
        Number.isFinite(item.introEndSec) &&
        item.introEndSec >= MIN_MARKER_SEC
      ) {
        entry.introEndSec = Math.floor(item.introEndSec);
      }
      if (
        typeof item.outroRemainSec === "number" &&
        Number.isFinite(item.outroRemainSec) &&
        item.outroRemainSec >= MIN_MARKER_SEC
      ) {
        entry.outroRemainSec = Math.floor(item.outroRemainSec);
      }
      if (entry.introEndSec !== undefined || entry.outroRemainSec !== undefined) {
        out[k] = entry;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveSkipMarkersMap(map: SkipMarkersMap): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  const keys = Object.keys(map);
  if (keys.length > MAX_SKIP_ENTRIES) {
    keys.sort((a, b) => (map[a].updatedAt || 0) - (map[b].updatedAt || 0));
    const removeCount = keys.length - MAX_SKIP_ENTRIES;
    for (let i = 0; i < removeCount; i++) {
      delete map[keys[i]];
    }
  }
  try {
    window.localStorage.setItem(SKIP_MARKERS_KEY, JSON.stringify(map));
  } catch {}
}

export function readSeasonSkipMarkers(
  showId: string,
  seasonNumber: number
): SeasonSkipMarker {
  const key = buildSkipSeasonKey(showId, seasonNumber);
  const map = readSkipMarkersMap();
  const existing = map[key];
  if (!existing) {
    return { updatedAt: 0 };
  }
  // Touch LRU timestamp on read
  existing.updatedAt = Date.now();
  saveSkipMarkersMap(map);
  return {
    introEndSec: existing.introEndSec,
    outroRemainSec: existing.outroRemainSec,
    updatedAt: existing.updatedAt,
  };
}

export function writeSeasonSkipMarkers(
  showId: string,
  seasonNumber: number,
  patch: { introEndSec?: number | null; outroRemainSec?: number | null }
): SeasonSkipMarker {
  const key = buildSkipSeasonKey(showId, seasonNumber);
  const map = readSkipMarkersMap();
  const cur: SeasonSkipMarker = map[key]
    ? {
        introEndSec: map[key].introEndSec,
        outroRemainSec: map[key].outroRemainSec,
        updatedAt: Date.now(),
      }
    : { updatedAt: Date.now() };

  if (patch.introEndSec === null) {
    delete cur.introEndSec;
  } else if (typeof patch.introEndSec === "number" && Number.isFinite(patch.introEndSec)) {
    cur.introEndSec = Math.floor(patch.introEndSec);
  }

  if (patch.outroRemainSec === null) {
    delete cur.outroRemainSec;
  } else if (
    typeof patch.outroRemainSec === "number" &&
    Number.isFinite(patch.outroRemainSec)
  ) {
    cur.outroRemainSec = Math.floor(patch.outroRemainSec);
  }

  if (cur.introEndSec === undefined && cur.outroRemainSec === undefined) {
    delete map[key];
  } else {
    cur.updatedAt = Date.now();
    map[key] = cur;
  }

  saveSkipMarkersMap(map);
  return {
    introEndSec: cur.introEndSec,
    outroRemainSec: cur.outroRemainSec,
    updatedAt: cur.updatedAt,
  };
}

export function validateIntroSec(
  sec: number,
  duration: number,
  outroRemainSec?: number | null
): boolean {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(sec)) {
    return false;
  }
  const maxIntro = Math.min(duration * MAX_MARKER_RATIO, MAX_MARKER_SEC);
  if (sec < MIN_MARKER_SEC || sec > maxIntro + 1e-6) {
    return false;
  }
  if (
    typeof outroRemainSec === "number" &&
    Number.isFinite(outroRemainSec) &&
    outroRemainSec >= MIN_MARKER_SEC
  ) {
    const outroStart = duration - outroRemainSec;
    if (sec > outroStart - MIN_CONTENT_GAP_SEC) {
      return false;
    }
  }
  return true;
}

export function validateOutroTimestamp(
  rawTimestampSec: number,
  duration: number,
  introEndSec?: number | null
): boolean {
  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    !Number.isFinite(rawTimestampSec)
  ) {
    return false;
  }
  const remain = duration - rawTimestampSec;
  const maxRemain = Math.min(duration * MAX_MARKER_RATIO, MAX_MARKER_SEC);
  if (remain < MIN_MARKER_SEC || remain > maxRemain + 1e-6) {
    return false;
  }
  if (
    typeof introEndSec === "number" &&
    Number.isFinite(introEndSec) &&
    introEndSec >= MIN_MARKER_SEC
  ) {
    if (rawTimestampSec < introEndSec + MIN_CONTENT_GAP_SEC) {
      return false;
    }
  }
  return true;
}

export function getEffectivePlaybackZones(
  duration: number,
  markers: { introEndSec?: number | null; outroRemainSec?: number | null }
): { introEndSec: number | null; outroStartSec: number | null } {
  if (!Number.isFinite(duration) || duration < MIN_PLAYBACK_DURATION_SEC) {
    return { introEndSec: null, outroStartSec: null };
  }

  let introEndSec: number | null = null;
  if (
    typeof markers.introEndSec === "number" &&
    Number.isFinite(markers.introEndSec) &&
    markers.introEndSec >= MIN_MARKER_SEC &&
    markers.introEndSec < duration * MAX_PLAYBACK_RATIO
  ) {
    introEndSec = markers.introEndSec;
  }

  let outroStartSec: number | null = null;
  if (
    typeof markers.outroRemainSec === "number" &&
    Number.isFinite(markers.outroRemainSec) &&
    markers.outroRemainSec >= MIN_MARKER_SEC &&
    markers.outroRemainSec < duration * MAX_PLAYBACK_RATIO &&
    duration - markers.outroRemainSec > 15
  ) {
    outroStartSec = duration - markers.outroRemainSec;
  }

  if (
    introEndSec !== null &&
    outroStartSec !== null &&
    introEndSec > outroStartSec - MIN_CONTENT_GAP_SEC
  ) {
    return { introEndSec: null, outroStartSec: null };
  }

  return { introEndSec, outroStartSec };
}

export function createSkipSegmentsController(
  options: SkipSegmentsOptions
): SkipSegmentsController {
  const { video, showId, seasonNumber } = options;

  let destroyed = false;
  let autoSkip = readSkipAutoPreference();
  let markers = readSeasonSkipMarkers(showId, seasonNumber);
  let initialTime =
    Number.isFinite(options.initialTime) && options.initialTime > 0
      ? options.initialTime
      : 0;
  let introArmed = true;
  let outroArmed = true;
  let wasGuestLocked = Boolean(options.isGuestLocked?.());
  let resumeDisarmChecked = false;
  let internalSkipInFlight = false;
  let finishedAtOutro = false;
  let internalSkipTimer: ReturnType<typeof setTimeout> | null = null;
  let detachSeekedListener: (() => void) | null = null;

  const getDuration = (): number => {
    const dur = video.duration;
    return Number.isFinite(dur) && dur > 0 ? dur : 0;
  };

  const getCurrentTime = (): number => {
    const ct = video.currentTime;
    return Number.isFinite(ct) && ct >= 0 ? ct : 0;
  };

  const clearInternalSkip = () => {
    if (detachSeekedListener) {
      detachSeekedListener();
      detachSeekedListener = null;
    }
    if (internalSkipTimer !== null) {
      clearTimeout(internalSkipTimer);
      internalSkipTimer = null;
    }
    internalSkipInFlight = false;
  };

  const markInternalSkip = () => {
    clearInternalSkip();
    internalSkipInFlight = true;
    const onDone = () => {
      clearInternalSkip();
    };
    detachSeekedListener = () => {
      video.removeEventListener("seeked", onDone);
    };
    video.addEventListener("seeked", onDone, { once: true });
    internalSkipTimer = setTimeout(onDone, INTERNAL_SKIP_TIMEOUT_MS);
  };

  const emitState = () => {
    if (!destroyed) {
      options.onStateChange?.();
    }
  };

  const isInsideOutro = (ct: number, outroStartSec: number | null): boolean =>
    outroStartSec !== null && ct >= outroStartSec - OUTRO_DISARM_MARGIN_SEC;

  const isBeforeOutroRearm = (ct: number, outroStartSec: number | null): boolean =>
    outroStartSec !== null && ct < outroStartSec - OUTRO_REARM_MARGIN_SEC;

  const maybeCheckResumeDisarm = (dur: number) => {
    if (resumeDisarmChecked || dur < MIN_PLAYBACK_DURATION_SEC) return;
    resumeDisarmChecked = true;
    if (initialTime < RESUME_THRESHOLD_SEC) return;
    const zones = getEffectivePlaybackZones(dur, markers);
    if (zones.introEndSec !== null && initialTime < zones.introEndSec + 0.5) {
      introArmed = false;
    }
    if (isInsideOutro(initialTime, zones.outroStartSec)) {
      outroArmed = false;
    }
  };

  const syncGuestLock = (): boolean => {
    const locked = Boolean(options.isGuestLocked?.());
    if (locked) {
      wasGuestLocked = true;
      return true;
    }
    if (wasGuestLocked) {
      wasGuestLocked = false;
      introArmed = false;
      const dur = getDuration();
      if (dur >= MIN_PLAYBACK_DURATION_SEC) {
        maybeCheckResumeDisarm(dur);
        const zones = getEffectivePlaybackZones(dur, markers);
        const ct = getCurrentTime();
        if (isInsideOutro(ct, zones.outroStartSec)) {
          outroArmed = false;
        } else if (isBeforeOutroRearm(ct, zones.outroStartSec)) {
          outroArmed = true;
        }
      }
    }
    return false;
  };

  const trySkipIntro = () => {
    if (destroyed || syncGuestLock()) return;
    const dur = getDuration();
    if (dur < MIN_PLAYBACK_DURATION_SEC) return;
    maybeCheckResumeDisarm(dur);
    if (!autoSkip || !introArmed || initialTime >= RESUME_THRESHOLD_SEC) return;
    const zones = getEffectivePlaybackZones(dur, markers);
    if (zones.introEndSec === null) return;
    const ct = getCurrentTime();
    if (ct >= zones.introEndSec - 0.5) return;

    introArmed = false;
    markInternalSkip();
    if (options.onIntroSkip) {
      options.onIntroSkip(zones.introEndSec);
    } else {
      try {
        video.currentTime = zones.introEndSec;
      } catch {
        clearInternalSkip();
      }
    }
  };

  const tryTriggerOutro = () => {
    if (destroyed || syncGuestLock()) return;
    if (!autoSkip || !outroArmed) return;
    if (video.paused || video.seeking || video.readyState < 2) return;
    const dur = getDuration();
    if (dur < MIN_PLAYBACK_DURATION_SEC) return;
    const zones = getEffectivePlaybackZones(dur, markers);
    if (zones.outroStartSec === null) return;
    const ct = getCurrentTime();
    if (ct >= zones.outroStartSec && ct < dur - 0.25) {
      outroArmed = false;
      finishedAtOutro = true;
      options.onOutroReached?.();
    }
  };

  const getUiState = (): SkipUiState => {
    const dur = getDuration();
    const ct = getCurrentTime();
    const introEndSec =
      typeof markers.introEndSec === "number" ? markers.introEndSec : null;
    const outroRemainSec =
      typeof markers.outroRemainSec === "number" ? markers.outroRemainSec : null;
    const outroStartSec =
      outroRemainSec !== null && dur > 0
        ? Math.max(0, Math.floor(dur - outroRemainSec))
        : null;
    const canSetIntro =
      dur >= MIN_PLAYBACK_DURATION_SEC &&
      validateIntroSec(Math.floor(ct), dur, outroRemainSec);
    const canSetOutro =
      dur >= MIN_PLAYBACK_DURATION_SEC &&
      validateOutroTimestamp(Math.floor(ct), dur, introEndSec);
    const hasAnyMarker = introEndSec !== null || outroRemainSec !== null;
    return {
      autoSkip,
      duration: dur,
      introEndSec,
      outroStartSec,
      outroRemainSec,
      canSetIntro,
      canSetOutro,
      isButtonActive: autoSkip && hasAnyMarker,
      hasAnyMarker,
      isOutroArmed: outroArmed,
      isFinishedAtOutro: finishedAtOutro,
    };
  };

  const persistIntro = (sec: number): boolean => {
    const dur = getDuration();
    const rounded = Math.floor(sec);
    if (!validateIntroSec(rounded, dur, markers.outroRemainSec)) {
      return false;
    }
    markers = writeSeasonSkipMarkers(showId, seasonNumber, {
      introEndSec: rounded,
    });
    introArmed = false;
    emitState();
    return true;
  };

  const persistOutro = (rawTimestampSec: number): boolean => {
    const dur = getDuration();
    const roundedTs = Math.floor(rawTimestampSec);
    if (!validateOutroTimestamp(roundedTs, dur, markers.introEndSec)) {
      return false;
    }
    const remain = Math.floor(dur - roundedTs);
    if (remain < MIN_MARKER_SEC) {
      return false;
    }
    markers = writeSeasonSkipMarkers(showId, seasonNumber, {
      outroRemainSec: remain,
    });
    const zones = getEffectivePlaybackZones(dur, markers);
    maybeCheckResumeDisarm(dur);
    outroArmed = !isInsideOutro(getCurrentTime(), zones.outroStartSec);
    finishedAtOutro = false;
    emitState();
    return true;
  };

  return {
    isInternalSkip: () => internalSkipInFlight,
    isFinishedAtOutro: () => finishedAtOutro,
    clearFinishedAtOutro() {
      finishedAtOutro = false;
    },
    getUiState,
    setAutoSkip(enabled: boolean) {
      if (destroyed) return;
      const prev = autoSkip;
      autoSkip = Boolean(enabled);
      writeSkipAutoPreference(autoSkip);
      if (!prev && autoSkip) {
        const dur = getDuration();
        const ct = getCurrentTime();
        maybeCheckResumeDisarm(dur);
        const zones = getEffectivePlaybackZones(dur, markers);
        if (zones.introEndSec !== null && ct < zones.introEndSec) {
          introArmed = false;
        }
        if (zones.outroStartSec !== null) {
          if (isInsideOutro(ct, zones.outroStartSec)) {
            outroArmed = false;
          } else if (isBeforeOutroRearm(ct, zones.outroStartSec)) {
            outroArmed = true;
          }
        }
      }
      emitState();
    },
    setIntroToCurrent() {
      if (destroyed) return false;
      return persistIntro(getCurrentTime());
    },
    setIntroTimestamp(raw: string) {
      if (destroyed) return false;
      const parsed = parseSkipTime(raw);
      if (parsed === null) return false;
      return persistIntro(parsed);
    },
    clearIntro() {
      if (destroyed) return;
      markers = writeSeasonSkipMarkers(showId, seasonNumber, {
        introEndSec: null,
      });
      introArmed = false;
      emitState();
    },
    setOutroToCurrent() {
      if (destroyed) return false;
      return persistOutro(getCurrentTime());
    },
    setOutroTimestamp(raw: string) {
      if (destroyed) return false;
      const parsed = parseSkipTime(raw);
      if (parsed === null) return false;
      return persistOutro(parsed);
    },
    clearOutro() {
      if (destroyed) return;
      markers = writeSeasonSkipMarkers(showId, seasonNumber, {
        outroRemainSec: null,
      });
      outroArmed = false;
      finishedAtOutro = false;
      emitState();
    },
    onMetadataReady() {
      if (destroyed) return;
      const dur = getDuration();
      maybeCheckResumeDisarm(dur);
      trySkipIntro();
      emitState();
    },
    onTimeUpdate() {
      if (destroyed || syncGuestLock()) return;
      const dur = getDuration();
      if (dur >= MIN_PLAYBACK_DURATION_SEC) {
        maybeCheckResumeDisarm(dur);
        trySkipIntro();
        if (!video.seeking && !outroArmed) {
          const zones = getEffectivePlaybackZones(dur, markers);
          if (isBeforeOutroRearm(getCurrentTime(), zones.outroStartSec)) {
            outroArmed = true;
          }
        }
        tryTriggerOutro();
      }
    },
    onSeeking() {
      if (destroyed) return;
      if (internalSkipInFlight || options.isProgrammaticSeek?.()) {
        return;
      }
      const prevOutroArmed = outroArmed;
      const prevFinished = finishedAtOutro;
      finishedAtOutro = false;
      const dur = getDuration();
      if (dur >= MIN_PLAYBACK_DURATION_SEC) {
        maybeCheckResumeDisarm(dur);
        const zones = getEffectivePlaybackZones(dur, markers);
        const ct = getCurrentTime();
        if (zones.introEndSec !== null && ct < zones.introEndSec) {
          introArmed = false;
        }
        if (zones.outroStartSec !== null) {
          if (isInsideOutro(ct, zones.outroStartSec)) {
            outroArmed = false;
          } else if (isBeforeOutroRearm(ct, zones.outroStartSec)) {
            outroArmed = true;
          }
        }
      }
      if (prevOutroArmed !== outroArmed || prevFinished !== finishedAtOutro) {
        emitState();
      }
    },
    onPlay() {
      if (destroyed) return;
      if (finishedAtOutro) {
        finishedAtOutro = false;
        emitState();
      }
    },
    reset(newInitialTime: number) {
      clearInternalSkip();
      initialTime =
        Number.isFinite(newInitialTime) && newInitialTime > 0
          ? newInitialTime
          : 0;
      introArmed = true;
      outroArmed = true;
      wasGuestLocked = Boolean(options.isGuestLocked?.());
      resumeDisarmChecked = false;
      finishedAtOutro = false;
      markers = readSeasonSkipMarkers(showId, seasonNumber);
      emitState();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearInternalSkip();
    },
  };
}
