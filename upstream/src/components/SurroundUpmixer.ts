import { isDesktopPointerEnvironment } from "../utils";

export type SurroundChannelCount = 0 | 6 | 8;

export interface SurroundUpmixerOptions {
  video: HTMLVideoElement;
  isMseActive: () => boolean;
  initialEnabled: boolean;
  onStateChange?: () => void;
}

export interface SurroundUpmixerController {
  getTargetChannels: () => SurroundChannelCount;
  isAvailable: () => boolean;
  isEnabled: () => boolean;
  toggle: () => void;
  setEnabled: (enabled: boolean) => void;
  onPlaybackSourceChanged: () => void;
  destroy: () => void;
}

const SURROUND_STORAGE_KEY = "surround_enabled";
const WORKLET_URL = "/audio/surround-worklet.js?v=3";
const DRY_DELAY_SAMPLES = 2048; // Matches N=2048 FreeSurround STFT impulse delay
const STFT_WARMUP_EXTRA_SAMPLES = 512; // 4x OLA frame fill headroom before wet fade-in
const CROSSFADE_SEC = 0.07;

interface SinkIdCapableAudioContext extends AudioContext {
  setSinkId?: (sinkId: string | { type: "none" }) => Promise<void>;
}

export function readSurroundPreference(): boolean {
  if (typeof window === "undefined" || !window.localStorage) return false;
  try {
    return window.localStorage.getItem(SURROUND_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeSurroundPreference(enabled: boolean): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(SURROUND_STORAGE_KEY, enabled ? "1" : "0");
  } catch {}
}

function supportsDesktopWebAudioWorklet(): boolean {
  return (
    isDesktopPointerEnvironment() &&
    typeof window !== "undefined" &&
    typeof AudioContext === "function" &&
    typeof AudioWorkletNode === "function" &&
    Boolean(AudioContext.prototype && "audioWorklet" in AudioContext.prototype)
  );
}

export function probeDesktopSurroundChannels(): SurroundChannelCount {
  if (!supportsDesktopWebAudioWorklet()) return 0;
  let probeCtx: AudioContext | null = null;
  try {
    probeCtx = new AudioContext();
    const maxCh = probeCtx.destination?.maxChannelCount || 0;
    return maxCh >= 8 ? 8 : maxCh >= 6 ? 6 : 0;
  } catch {
    return 0;
  } finally {
    if (probeCtx) {
      probeCtx.close().catch(() => {});
    }
  }
}

function configureDiscreteDestination(
  ctx: AudioContext,
  targetChannels: SurroundChannelCount
): number {
  const maxCh = ctx.destination?.maxChannelCount || 2;
  if (targetChannels >= 6 && maxCh >= 6) {
    const outCh = Math.min(targetChannels, maxCh);
    try {
      ctx.destination.channelCount = outCh;
      ctx.destination.channelCountMode = "explicit";
      ctx.destination.channelInterpretation = "discrete";
    } catch {}
    return outCh;
  }
  try {
    ctx.destination.channelCount = Math.min(2, maxCh);
    ctx.destination.channelCountMode = "max";
    ctx.destination.channelInterpretation = "speakers";
  } catch {}
  return 0;
}

export function createSurroundUpmixer(
  options: SurroundUpmixerOptions
): SurroundUpmixerController | null {
  if (!supportsDesktopWebAudioWorklet()) {
    return null;
  }

  const { video, isMseActive, onStateChange } = options;
  const ac = new AbortController();
  const { signal } = ac;

  let destroyed = false;
  let targetChannels: SurroundChannelCount = probeDesktopSurroundChannels();
  let desiredEnabled = Boolean(options.initialEnabled);
  let activeEnabled = false;
  let nativeMultichannel = false;

  let ctx: AudioContext | null = null;
  let sourceNode: MediaElementAudioSourceNode | null = null;
  let dryDelay: DelayNode | null = null;
  let dryGain: GainNode | null = null;
  let wetGain: GainNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let workletLoaded = false;
  let builtWorkletChannels = 0;
  let workletBypassed = true;
  let workletReadyAt = 0;
  let isRefreshingSink = false;
  let sinkRefreshExhausted = false;
  let graphPromise: Promise<boolean> | null = null;
  let bypassTimer: ReturnType<typeof setTimeout> | null = null;

  const clearBypassTimer = () => {
    if (bypassTimer !== null) {
      clearTimeout(bypassTimer);
      bypassTimer = null;
    }
  };

  const getEffectiveChannels = (): SurroundChannelCount => {
    if (destroyed || targetChannels < 6) return 0;
    if (ctx && sinkRefreshExhausted) {
      const liveMaxCh = ctx.destination?.maxChannelCount || 0;
      if (liveMaxCh < 6) return 0;
      return liveMaxCh >= 8 && targetChannels >= 8 ? 8 : 6;
    }
    return targetChannels;
  };

  const isAvailable = (): boolean =>
    !destroyed && getEffectiveChannels() >= 6 && isMseActive();

  const updateDryChannelRouting = () => {
    if (!dryGain) return;
    try {
      if (getEffectiveChannels() >= 6 && !nativeMultichannel) {
        // Explicit 2ch speaker routing lets mono (1ch) sources play centered on FL+FR
        // instead of Left-only when the destination is configured as discrete 6/8ch.
        dryGain.channelCount = 2;
        dryGain.channelCountMode = "explicit";
        dryGain.channelInterpretation = "speakers";
      } else {
        dryGain.channelCount = 2;
        dryGain.channelCountMode = "max";
        dryGain.channelInterpretation = nativeMultichannel
          ? "discrete"
          : "speakers";
      }
    } catch {}
  };

  const getAlignedDelaySec = (audioCtx: AudioContext): number =>
    DRY_DELAY_SAMPLES / (audioCtx.sampleRate || 48000);

  const getWarmupDurationSec = (audioCtx: AudioContext): number =>
    (DRY_DELAY_SAMPLES + STFT_WARMUP_EXTRA_SAMPLES) / (audioCtx.sampleRate || 48000);

  const updateDryDelay = () => {
    if (!ctx || !dryDelay) return;
    // Only adjust delay while dryGain is muted to avoid Doppler pitch-bend chirps
    const dryIsSilent = !dryGain || dryGain.gain.value <= 0.01;
    if (!dryIsSilent) return;
    const delaySec =
      !nativeMultichannel && workletNode && wetGain
        ? getAlignedDelaySec(ctx)
        : 0;
    try {
      dryDelay.delayTime.cancelScheduledValues(ctx.currentTime);
      dryDelay.delayTime.setValueAtTime(delaySec, ctx.currentTime);
    } catch {
      dryDelay.delayTime.value = delaySec;
    }
  };

  const applyCrossfade = (enableWet: boolean) => {
    if (!ctx || !dryGain) return;
    if (enableWet && (!wetGain || !workletNode)) return;
    clearBypassTimer();
    const now = ctx.currentTime;
    try {
      dryGain.gain.cancelScheduledValues(now);
      dryGain.gain.setValueAtTime(dryGain.gain.value, now);
      if (wetGain) {
        wetGain.gain.cancelScheduledValues(now);
        wetGain.gain.setValueAtTime(wetGain.gain.value, now);
      }

      if (enableWet && wetGain && workletNode) {
        const alignedDelay = getAlignedDelaySec(ctx);
        if (workletBypassed) {
          workletNode.port.postMessage({ type: "setBypass", value: false });
          workletBypassed = false;
          workletReadyAt = nativeMultichannel
            ? now
            : now + getWarmupDurationSec(ctx);
        }

        const fadeStart = nativeMultichannel
          ? now
          : Math.max(now, workletReadyAt);
        if (fadeStart > now) {
          dryGain.gain.setValueAtTime(dryGain.gain.value, fadeStart);
          wetGain.gain.setValueAtTime(wetGain.gain.value, fadeStart);
        }
        const fadeEnd = fadeStart + CROSSFADE_SEC;
        dryGain.gain.linearRampToValueAtTime(0, fadeEnd);
        wetGain.gain.linearRampToValueAtTime(1, fadeEnd);

        if (dryDelay && !nativeMultichannel) {
          dryDelay.delayTime.cancelScheduledValues(now);
          if (dryGain.gain.value <= 0.01) {
            dryDelay.delayTime.setValueAtTime(alignedDelay, now);
          } else {
            // Delay only updates once dryGain reaches 0 at fadeEnd so active dry audio never chirps
            dryDelay.delayTime.setValueAtTime(alignedDelay, fadeEnd);
          }
        }
      } else {
        // Keep dryDelay sample-aligned across OFF transitions while wetGain exists to prevent echo.
        // Only zero dryDelay when wet branch is absent or native multichannel passthrough is active.
        if (dryDelay) {
          dryDelay.delayTime.cancelScheduledValues(now);
          if (dryGain.gain.value <= 0.01 && (!wetGain || nativeMultichannel)) {
            dryDelay.delayTime.setValueAtTime(0, now);
          } else {
            dryDelay.delayTime.setValueAtTime(dryDelay.delayTime.value, now);
          }
        }
        const fadeDur = !wetGain
          ? 0.02
          : wetGain.gain.value <= 0.01
          ? 0.01
          : CROSSFADE_SEC;
        if (wetGain) {
          wetGain.gain.linearRampToValueAtTime(0, now + fadeDur);
        }
        dryGain.gain.linearRampToValueAtTime(1, now + fadeDur);
        if (workletNode) {
          bypassTimer = setTimeout(() => {
            bypassTimer = null;
            if (!destroyed && !activeEnabled && workletNode) {
              try {
                workletNode.port.postMessage({ type: "setBypass", value: true });
                workletBypassed = true;
                workletReadyAt = 0;
              } catch {}
            }
          }, Math.round(fadeDur * 1000) + 25);
        }
      }
    } catch {}
  };

  const teardownWorkletBranch = () => {
    if (workletNode) {
      try {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      } catch {}
      workletNode = null;
    }
    if (wetGain) {
      try {
        wetGain.disconnect();
      } catch {}
      wetGain = null;
    }
    builtWorkletChannels = 0;
    workletBypassed = true;
    workletReadyAt = 0;
  };

  const attachWorkletBranch = (outCh: number) => {
    if (!ctx || !sourceNode || !workletLoaded || outCh < 6) return;
    teardownWorkletBranch();

    const initBypass = !activeEnabled;
    const node = new AudioWorkletNode(ctx, "freesurround-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [outCh],
      channelCountMode: "max",
      channelInterpretation: "discrete",
      processorOptions: {
        targetChannels: outCh,
        bypass: initBypass,
      },
    });
    const wet = ctx.createGain();
    wet.channelCount = outCh;
    wet.channelCountMode = "explicit";
    wet.channelInterpretation = "discrete";
    wet.gain.value = activeEnabled ? 1 : 0;

    node.port.onmessage = (e: MessageEvent) => {
      const msg = e?.data;
      if (msg && msg.type === "nativeMultichannel") {
        const nextNative = Boolean(msg.active);
        if (nextNative !== nativeMultichannel) {
          nativeMultichannel = nextNative;
          updateDryChannelRouting();
          updateDryDelay();
        }
      }
    };

    sourceNode.connect(node);
    node.connect(wet);
    wet.connect(ctx.destination);

    workletNode = node;
    wetGain = wet;
    builtWorkletChannels = outCh;
    workletBypassed = initBypass;
    workletReadyAt =
      initBypass || nativeMultichannel
        ? 0
        : ctx.currentTime + getWarmupDurationSec(ctx);
  };

  const tryRefreshStaleSink = async (
    audioCtx: AudioContext,
    requiredChannels: number
  ): Promise<boolean> => {
    const sinkable = audioCtx as SinkIdCapableAudioContext;
    if (typeof sinkable.setSinkId !== "function") {
      sinkRefreshExhausted = true;
      return false;
    }
    isRefreshingSink = true;
    try {
      await sinkable.setSinkId({ type: "none" });
      await sinkable.setSinkId("");
    } catch {
      try {
        await sinkable.setSinkId("");
      } catch {}
      sinkRefreshExhausted = true;
      return false;
    } finally {
      isRefreshingSink = false;
    }

    if ((audioCtx.destination?.maxChannelCount || 0) >= requiredChannels) {
      sinkRefreshExhausted = false;
      return true;
    }
    sinkRefreshExhausted = true;
    return false;
  };

  const ensureGraph = (): Promise<boolean> => {
    if (destroyed || !isAvailable()) return Promise.resolve(false);
    const effectiveCh = getEffectiveChannels();
    if (
      ctx &&
      sourceNode &&
      dryDelay &&
      dryGain &&
      workletLoaded &&
      workletNode &&
      wetGain &&
      effectiveCh >= 6 &&
      builtWorkletChannels === effectiveCh &&
      (ctx.destination?.maxChannelCount || 0) >= effectiveCh
    ) {
      return Promise.resolve(true);
    }
    if (graphPromise) return graphPromise;

    graphPromise = (async () => {
      let pendingCtx: AudioContext | null = null;
      try {
        if (!ctx) {
          const audioCtx = new AudioContext();
          pendingCtx = audioCtx;
          audioCtx.resume().catch(() => {});

          if ((audioCtx.destination?.maxChannelCount || 0) < 6) {
            targetChannels = 0;
            audioCtx.close().catch(() => {});
            pendingCtx = null;
            return false;
          }

          // Load the AudioWorklet module before binding <video> to createMediaElementSource,
          // because HTMLMediaElement can only ever be bound to one AudioContext.
          await audioCtx.audioWorklet.addModule(WORKLET_URL);
          if (destroyed || targetChannels < 6) {
            audioCtx.close().catch(() => {});
            pendingCtx = null;
            return false;
          }

          const outCh = configureDiscreteDestination(audioCtx, targetChannels);
          if (outCh < 6) {
            targetChannels = 0;
            audioCtx.close().catch(() => {});
            pendingCtx = null;
            return false;
          }

          const source = audioCtx.createMediaElementSource(video);
          const delay = audioCtx.createDelay(0.25);
          delay.channelCountMode = "max";
          delay.channelInterpretation = "discrete";
          delay.delayTime.value = nativeMultichannel
            ? 0
            : getAlignedDelaySec(audioCtx);

          const dry = audioCtx.createGain();
          dry.gain.value = 1;

          source.connect(delay);
          delay.connect(dry);
          dry.connect(audioCtx.destination);

          pendingCtx = null;
          ctx = audioCtx;
          sourceNode = source;
          dryDelay = delay;
          dryGain = dry;
          workletLoaded = true;
          sinkRefreshExhausted = false;

          try {
            if (typeof audioCtx.addEventListener === "function") {
              audioCtx.addEventListener("sinkchange", handleAudioDeviceChange, {
                signal,
              });
            }
          } catch {}

          updateDryChannelRouting();
          attachWorkletBranch(outCh);
        } else {
          const currentMaxCh = ctx.destination?.maxChannelCount || 0;
          if (
            targetChannels >= 6 &&
            currentMaxCh < targetChannels &&
            !sinkRefreshExhausted
          ) {
            const recovered = await tryRefreshStaleSink(ctx, targetChannels);
            if (destroyed) return false;
            if (!recovered && (ctx.destination?.maxChannelCount || 0) < 6) {
              configureDiscreteDestination(ctx, 0);
              teardownWorkletBranch();
              updateDryChannelRouting();
              updateDryDelay();
              return false;
            }
          }

          if (!workletLoaded) {
            await ctx.audioWorklet.addModule(WORKLET_URL);
            if (destroyed) return false;
            workletLoaded = true;
          }

          const liveMaxCh = ctx.destination?.maxChannelCount || 0;
          if (targetChannels >= 6 && liveMaxCh >= 6) {
            const outCh = configureDiscreteDestination(ctx, targetChannels);
            updateDryChannelRouting();
            if (outCh >= 6 && (!workletNode || !wetGain || builtWorkletChannels !== outCh)) {
              attachWorkletBranch(outCh);
              if (
                dryDelay &&
                dryGain &&
                dryGain.gain.value <= 0.01 &&
                !nativeMultichannel
              ) {
                dryDelay.delayTime.cancelScheduledValues(ctx.currentTime);
                dryDelay.delayTime.setValueAtTime(
                  getAlignedDelaySec(ctx),
                  ctx.currentTime
                );
              }
            }
          }
        }

        if (destroyed) return false;
        return Boolean(
          ctx &&
            workletNode &&
            wetGain &&
            dryGain &&
            (ctx.destination?.maxChannelCount || 0) >= 6
        );
      } catch (err) {
        console.warn("[SurroundUpmixer] Failed to initialize AudioWorklet graph:", err);
        if (pendingCtx && pendingCtx !== ctx) {
          pendingCtx.close().catch(() => {});
          pendingCtx = null;
        }
        if (ctx) {
          configureDiscreteDestination(ctx, 0);
          teardownWorkletBranch();
          updateDryChannelRouting();
          if (dryDelay) {
            try {
              dryDelay.delayTime.cancelScheduledValues(ctx.currentTime);
              dryDelay.delayTime.setValueAtTime(0, ctx.currentTime);
            } catch {
              dryDelay.delayTime.value = 0;
            }
          }
          if (dryGain) {
            try {
              dryGain.gain.cancelScheduledValues(ctx.currentTime);
              dryGain.gain.setValueAtTime(1, ctx.currentTime);
            } catch {
              dryGain.gain.value = 1;
            }
          }
        }
        return false;
      } finally {
        graphPromise = null;
      }
    })();

    return graphPromise;
  };

  const syncActivation = () => {
    if (destroyed) return;
    const shouldActivate = desiredEnabled && isAvailable();
    if (shouldActivate) {
      if (ctx && ctx.state === "suspended") {
        ctx.resume().catch(() => {});
      }
      void ensureGraph().then((ok) => {
        if (destroyed) return;
        const stillWant = desiredEnabled && isAvailable();
        if (!ok || !stillWant) {
          if (!ok && stillWant) {
            desiredEnabled = false;
          }
          if (activeEnabled || wetGain || (dryGain && dryGain.gain.value < 0.99)) {
            activeEnabled = false;
            applyCrossfade(false);
          }
          onStateChange?.();
          return;
        }
        ctx?.resume().catch(() => {});
        activeEnabled = true;
        updateDryDelay();
        applyCrossfade(true);
        onStateChange?.();
      });
      return;
    }

    if (activeEnabled || wetGain || (dryGain && dryGain.gain.value < 0.99)) {
      activeEnabled = false;
      applyCrossfade(false);
    }
    onStateChange?.();
  };

  const handleAudioDeviceChange = () => {
    if (destroyed || isRefreshingSink) return;
    sinkRefreshExhausted = false;
    const nextCh = probeDesktopSurroundChannels();
    const ctxNeedsRepair = Boolean(
      ctx &&
        nextCh >= 6 &&
        ((ctx.destination?.maxChannelCount || 0) < nextCh ||
          !workletNode ||
          builtWorkletChannels !== nextCh)
    );
    if (nextCh === targetChannels && !ctxNeedsRepair) return;
    targetChannels = nextCh;
    if (ctx) {
      const ctxMaxCh = ctx.destination?.maxChannelCount || 0;
      if (targetChannels >= 6 && ctxMaxCh >= targetChannels && workletLoaded) {
        const outCh = configureDiscreteDestination(ctx, targetChannels);
        if (outCh >= 6) {
          attachWorkletBranch(outCh);
        } else {
          teardownWorkletBranch();
        }
      } else if (targetChannels < 6) {
        configureDiscreteDestination(ctx, 0);
        teardownWorkletBranch();
      }
      updateDryChannelRouting();
    }
    syncActivation();
  };

  const resumeIfNeeded = () => {
    if (!destroyed && ctx && ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
  };

  video.addEventListener("play", resumeIfNeeded, { signal });
  video.addEventListener("playing", resumeIfNeeded, { signal });
  if (typeof window !== "undefined") {
    window.addEventListener("pointerdown", resumeIfNeeded, {
      capture: true,
      signal,
    });
    window.addEventListener("keydown", resumeIfNeeded, {
      capture: true,
      signal,
    });
  }

  if (
    typeof navigator !== "undefined" &&
    navigator.mediaDevices &&
    typeof navigator.mediaDevices.addEventListener === "function"
  ) {
    navigator.mediaDevices.addEventListener(
      "devicechange",
      handleAudioDeviceChange,
      { signal }
    );
  }

  return {
    getTargetChannels: () => (isAvailable() ? getEffectiveChannels() : 0),
    isAvailable,
    isEnabled: () => !destroyed && desiredEnabled && isAvailable(),
    toggle() {
      if (destroyed || !isAvailable()) return;
      desiredEnabled = !desiredEnabled;
      writeSurroundPreference(desiredEnabled);
      syncActivation();
    },
    setEnabled(enabled: boolean) {
      if (destroyed) return;
      desiredEnabled = Boolean(enabled);
      writeSurroundPreference(desiredEnabled);
      syncActivation();
    },
    onPlaybackSourceChanged() {
      if (destroyed) return;
      syncActivation();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      activeEnabled = false;
      clearBypassTimer();
      ac.abort();
      teardownWorkletBranch();
      if (dryDelay) {
        try {
          dryDelay.disconnect();
        } catch {}
        dryDelay = null;
      }
      if (dryGain) {
        try {
          dryGain.disconnect();
        } catch {}
        dryGain = null;
      }
      if (sourceNode) {
        try {
          sourceNode.disconnect();
        } catch {}
        sourceNode = null;
      }
      if (ctx) {
        ctx.close().catch(() => {});
        ctx = null;
      }
    },
  };
}
