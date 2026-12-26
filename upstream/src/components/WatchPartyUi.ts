import { onLangChange, t } from "../i18n";
import { icons } from "../icons";
import {
  formatRoomCodeDisplay,
  preloadWatchPartyVendor,
  watchParty,
  type WatchPartyErrorCode,
  type WatchPartySnapshot,
} from "../watchParty";

export interface WatchPartyTriggerHandle {
  wrap: HTMLElement;
  button: HTMLButtonElement;
  closePopover: () => void;
  isPopoverOpen: () => boolean;
  syncUi: () => void;
}

function getErrorMessage(code: WatchPartyErrorCode): string {
  switch (code) {
    case "room-full":
      return t("wp.errRoomFull");
    case "timeout":
      return t("wp.errTimeout");
    case "load-failed":
      return t("wp.errLoadFailed");
    case "join-failed":
      return t("wp.errJoinFailed");
    default:
      return "";
  }
}

function copyText(text: string): Promise<boolean> {
  if (!text) return Promise.resolve(false);
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopyText(text));
  }
  return Promise.resolve(fallbackCopyText(text));
}

function fallbackCopyText(text: string): boolean {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function buildShareLink(code: string): string {
  const origin = window.location.origin;
  const pathname = window.location.pathname || "/";
  if (/^\/player\/(movie|tv)\/\d+$/.test(pathname)) {
    return `${origin}${pathname}?party=${code}`;
  }
  return `${origin}/?party=${code}`;
}

export function mountWatchPartyTrigger(opts: {
  variant: "browse" | "player";
  signal?: AbortSignal;
  onBeforeOpen?: () => void;
}): WatchPartyTriggerHandle {
  const ac = new AbortController();
  const { signal } = ac;
  if (opts.signal) {
    if (opts.signal.aborted) {
      ac.abort();
    } else {
      opts.signal.addEventListener("abort", () => ac.abort(), { once: true });
    }
  }

  let popoverOpen = false;
  let draftJoinCode = "";
  let copyCodeTimer: ReturnType<typeof setTimeout> | null = null;
  let copyLinkTimer: ReturnType<typeof setTimeout> | null = null;
  let copiedCode = false;
  let copiedLink = false;
  let renderedMode: "none" | "idle" | "active" = "none";

  const wrap = document.createElement("div");
  wrap.className = `wp-wrap wp-wrap--${opts.variant}`;

  const button = document.createElement("button");
  button.type = "button";
  button.className = `wp-trigger wp-trigger--${opts.variant}`;
  button.tabIndex = 0;
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");

  const inner = document.createElement("span");
  inner.className = "wp-trigger-inner";
  const iconSlot = document.createElement("span");
  iconSlot.className = "wp-trigger-icon";
  iconSlot.setAttribute("aria-hidden", "true");
  iconSlot.innerHTML = icons.users("", opts.variant === "player" ? 16 : 17);
  const labelEl = document.createElement("span");
  labelEl.className = "wp-trigger-label tabular-nums";
  inner.append(iconSlot, labelEl);
  button.appendChild(inner);

  const popover = document.createElement("div");
  popover.className = `wp-popover wp-popover--${opts.variant}`;
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-modal", "false");
  popover.hidden = true;

  wrap.append(button, popover);

  // Persistent idle DOM nodes so typing in the 6-digit input never loses focus
  const idleView = document.createElement("div");
  idleView.className = "wp-pop-body";

  const idleHeader = document.createElement("div");
  idleHeader.className = "wp-pop-header";
  const idleTitle = document.createElement("span");
  idleTitle.className = "wp-pop-title";
  idleHeader.appendChild(idleTitle);

  const createBtn = document.createElement("button");
  createBtn.type = "button";
  createBtn.className = "wp-primary-btn";
  const createBtnInner = document.createElement("span");
  createBtnInner.className = "wp-action-btn-inner";
  createBtn.appendChild(createBtnInner);

  const divider = document.createElement("div");
  divider.className = "wp-divider";

  const joinLabel = document.createElement("label");
  joinLabel.className = "wp-section-label";
  const joinInputId = `wp-code-input-${opts.variant}`;
  joinLabel.htmlFor = joinInputId;

  const joinInput = document.createElement("input");
  joinInput.id = joinInputId;
  joinInput.type = "text";
  joinInput.inputMode = "numeric";
  joinInput.pattern = "[0-9]*";
  joinInput.maxLength = 6;
  joinInput.autocomplete = "off";
  joinInput.placeholder = "000000";
  joinInput.className = "wp-code-input tabular-nums";

  const idleHint = document.createElement("p");
  idleHint.className = "wp-feedback";

  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "wp-secondary-btn";
  retryBtn.hidden = true;
  const retryBtnInner = document.createElement("span");
  retryBtnInner.className = "wp-action-btn-inner";
  retryBtn.appendChild(retryBtnInner);

  idleView.append(idleHeader, createBtn, divider, joinLabel, joinInput, idleHint, retryBtn);

  // Persistent active DOM nodes
  const activeView = document.createElement("div");
  activeView.className = "wp-pop-body";

  const activeHeader = document.createElement("div");
  activeHeader.className = "wp-pop-header";
  const activeTitleWrap = document.createElement("div");
  activeTitleWrap.className = "wp-pop-title-wrap";
  const activeTitle = document.createElement("span");
  activeTitle.className = "wp-pop-title";
  const roleBadge = document.createElement("span");
  roleBadge.className = "wp-role-badge";
  activeTitleWrap.append(activeTitle, roleBadge);

  const countBadge = document.createElement("span");
  countBadge.className = "wp-count-badge tabular-nums";
  activeHeader.append(activeTitleWrap, countBadge);

  const codeBox = document.createElement("div");
  codeBox.className = "wp-code-display tabular-nums";
  codeBox.setAttribute("aria-live", "polite");

  const copyRow = document.createElement("div");
  copyRow.className = "wp-btn-row";

  const copyCodeBtn = document.createElement("button");
  copyCodeBtn.type = "button";
  copyCodeBtn.className = "wp-secondary-btn";
  const copyCodeInner = document.createElement("span");
  copyCodeInner.className = "wp-action-btn-inner";
  copyCodeBtn.appendChild(copyCodeInner);

  const copyLinkBtn = document.createElement("button");
  copyLinkBtn.type = "button";
  copyLinkBtn.className = "wp-secondary-btn";
  const copyLinkInner = document.createElement("span");
  copyLinkInner.className = "wp-action-btn-inner";
  copyLinkBtn.appendChild(copyLinkInner);

  copyRow.append(copyCodeBtn, copyLinkBtn);

  const statusLine = document.createElement("p");
  statusLine.className = "wp-status-line";

  const privacyNote = document.createElement("p");
  privacyNote.className = "wp-privacy-note";

  const leaveBtn = document.createElement("button");
  leaveBtn.type = "button";
  leaveBtn.className = "wp-danger-btn";
  const leaveBtnInner = document.createElement("span");
  leaveBtnInner.className = "wp-action-btn-inner";
  leaveBtn.appendChild(leaveBtnInner);

  activeView.append(activeHeader, codeBox, copyRow, statusLine, privacyNote, leaveBtn);

  const clearCopyTimers = () => {
    if (copyCodeTimer !== null) {
      clearTimeout(copyCodeTimer);
      copyCodeTimer = null;
    }
    if (copyLinkTimer !== null) {
      clearTimeout(copyLinkTimer);
      copyLinkTimer = null;
    }
  };

  const syncTrigger = (snap: WatchPartySnapshot) => {
    const isLive = snap.role !== "idle" && Boolean(snap.roomCode);
    const hasWarn = isLive && (snap.hostDisconnected || (snap.role === "guest" && snap.connecting));
    button.classList.toggle("is-live", isLive);
    button.classList.toggle("is-warn", hasWarn);
    button.classList.toggle("is-open", popoverOpen);
    button.setAttribute("aria-expanded", String(popoverOpen));
    button.setAttribute("aria-label", t("wp.aria"));
    button.title = isLive
      ? `${t("wp.title")} · ${t("wp.watchingCount", { count: snap.peerCount })}`
      : t("wp.title");

    if (opts.variant === "browse") {
      if (isLive) {
        labelEl.textContent = String(snap.peerCount);
        labelEl.hidden = false;
      } else {
        labelEl.textContent = "";
        labelEl.hidden = true;
      }
    } else {
      labelEl.hidden = false;
      labelEl.textContent = isLive ? String(snap.peerCount) : t("wp.title");
    }
  };

  const syncPopoverContent = (snap: WatchPartySnapshot) => {
    popover.setAttribute("aria-label", t("wp.title"));
    const isLive = snap.role !== "idle" && Boolean(snap.roomCode);

    if (!isLive) {
      if (renderedMode !== "idle") {
        renderedMode = "idle";
        popover.replaceChildren(idleView);
      }
      idleTitle.textContent = t("wp.title");
      createBtnInner.textContent = t("wp.createRoom");
      joinLabel.textContent = t("wp.joinRoom");
      joinInput.placeholder = t("wp.codePlaceholder");
      joinInput.setAttribute("aria-label", t("wp.codeInputAria"));
      if (joinInput.value !== draftJoinCode) {
        joinInput.value = draftJoinCode;
      }

      const errMsg = getErrorMessage(snap.errorCode);
      if (errMsg) {
        idleHint.textContent = errMsg;
        idleHint.className = "wp-feedback is-error";
      } else {
        idleHint.textContent = t("wp.autoJoinHint");
        idleHint.className = "wp-feedback";
      }

      const canRetry =
        (snap.errorCode === "timeout" || snap.errorCode === "join-failed" || snap.errorCode === "load-failed") &&
        /^\d{6}$/.test(snap.lastJoinCode);
      retryBtn.hidden = !canRetry;
      retryBtnInner.textContent = t("wp.retry");
    } else {
      if (renderedMode !== "active") {
        renderedMode = "active";
        popover.replaceChildren(activeView);
      }
      activeTitle.textContent = t("wp.title");
      roleBadge.textContent = snap.role === "host" ? t("wp.host") : t("wp.guest");
      roleBadge.classList.toggle("is-host", snap.role === "host");
      countBadge.textContent = t("wp.watchingCount", { count: snap.peerCount });
      codeBox.textContent = formatRoomCodeDisplay(snap.roomCode);

      copyCodeInner.innerHTML = `${copiedCode ? icons.check("", 13) : icons.copy("", 13)}<span>${
        copiedCode ? t("wp.copied") : t("wp.copyCode")
      }</span>`;
      copyLinkInner.innerHTML = `${copiedLink ? icons.check("", 13) : icons.link("", 13)}<span>${
        copiedLink ? t("wp.copied") : t("wp.copyLink")
      }</span>`;

      if (snap.hostDisconnected) {
        statusLine.textContent = t("wp.hostDisconnected");
        statusLine.className = "wp-status-line is-warn";
        statusLine.hidden = false;
      } else if (snap.role === "guest" && snap.connecting) {
        statusLine.textContent = t("wp.connecting");
        statusLine.className = "wp-status-line";
        statusLine.hidden = false;
      } else if (snap.role === "host" && snap.peerCount <= 1) {
        statusLine.textContent = t("wp.waitingFriends");
        statusLine.className = "wp-status-line";
        statusLine.hidden = false;
      } else {
        statusLine.hidden = true;
      }

      privacyNote.textContent = t("wp.privacyNote");
      leaveBtnInner.innerHTML = `${icons.logOut("", 13)}<span>${t("wp.leaveRoom")}</span>`;
    }
  };

  const syncUi = () => {
    if (signal.aborted) return;
    const snap = watchParty.getSnapshot();
    syncTrigger(snap);
    if (popoverOpen) {
      syncPopoverContent(snap);
    }
  };

  const closePopover = () => {
    if (!popoverOpen && popover.hidden) return;
    popoverOpen = false;
    popover.hidden = true;
    renderedMode = "none";
    popover.replaceChildren();
    syncTrigger(watchParty.getSnapshot());
  };

  const openPopover = () => {
    if (popoverOpen) return;
    opts.onBeforeOpen?.();
    preloadWatchPartyVendor();
    popoverOpen = true;
    popover.hidden = false;
    syncUi();
  };

  button.addEventListener("mousedown", (e) => e.stopPropagation(), { signal });
  popover.addEventListener("mousedown", (e) => e.stopPropagation(), { signal });
  popover.addEventListener("pointerdown", (e) => e.stopPropagation(), { signal });

  button.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      if (e.detail > 0) button.blur();
      if (popoverOpen) closePopover();
      else openPopover();
    },
    { signal }
  );

  createBtn.addEventListener(
    "click",
    () => {
      draftJoinCode = "";
      joinInput.value = "";
      void watchParty.createRoom();
    },
    { signal }
  );

  joinInput.addEventListener(
    "input",
    () => {
      const digits = joinInput.value.replace(/\D/g, "").slice(0, 6);
      draftJoinCode = digits;
      if (joinInput.value !== digits) {
        joinInput.value = digits;
      }
      if (digits.length === 6) {
        draftJoinCode = "";
        joinInput.value = "";
        void watchParty.joinRoom(digits);
      }
    },
    { signal }
  );

  retryBtn.addEventListener(
    "click",
    () => {
      void watchParty.retryLastJoin();
    },
    { signal }
  );

  copyCodeBtn.addEventListener(
    "click",
    () => {
      const code = watchParty.getRoomCode();
      if (!code) return;
      void copyText(code).then((ok) => {
        if (!ok || signal.aborted) return;
        copiedCode = true;
        if (copyCodeTimer !== null) clearTimeout(copyCodeTimer);
        copyCodeTimer = setTimeout(() => {
          copyCodeTimer = null;
          copiedCode = false;
          syncUi();
        }, 1600);
        syncUi();
      });
    },
    { signal }
  );

  copyLinkBtn.addEventListener(
    "click",
    () => {
      const code = watchParty.getRoomCode();
      if (!code) return;
      void copyText(buildShareLink(code)).then((ok) => {
        if (!ok || signal.aborted) return;
        copiedLink = true;
        if (copyLinkTimer !== null) clearTimeout(copyLinkTimer);
        copyLinkTimer = setTimeout(() => {
          copyLinkTimer = null;
          copiedLink = false;
          syncUi();
        }, 1600);
        syncUi();
      });
    },
    { signal }
  );

  leaveBtn.addEventListener(
    "click",
    () => {
      watchParty.leaveRoom();
      closePopover();
    },
    { signal }
  );

  window.addEventListener(
    "mousedown",
    (e) => {
      if (!popoverOpen) return;
      const target = e.target as Node | null;
      if (target && wrap.contains(target)) return;
      closePopover();
    },
    { signal }
  );

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (!popoverOpen) return;
      if (
        e.key === "Escape" ||
        e.code === "Escape" ||
        e.key === "BrowserBack" ||
        e.key === "GoBack" ||
        e.keyCode === 10009 ||
        e.key === "XF86Back"
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closePopover();
      }
    },
    { capture: true, signal }
  );

  watchParty.subscribe((snap) => {
    if (signal.aborted) return;
    // Automatically show popover if Guest join failed with room-full/timeout while popover was closed
    if (
      snap.role === "idle" &&
      (snap.errorCode === "room-full" ||
        snap.errorCode === "timeout" ||
        snap.errorCode === "load-failed" ||
        snap.errorCode === "join-failed") &&
      !popoverOpen &&
      opts.variant === (window.location.pathname.startsWith("/player/") ? "player" : "browse")
    ) {
      openPopover();
      return;
    }
    syncUi();
  }, signal);

  onLangChange(() => {
    syncUi();
  }, signal);

  signal.addEventListener(
    "abort",
    () => {
      clearCopyTimers();
    },
    { once: true }
  );

  syncUi();

  return {
    wrap,
    button,
    closePopover,
    isPopoverOpen: () => popoverOpen,
    syncUi,
  };
}

export function openWatchPartyInviteModal(code: string): { destroy: () => void } {
  const cleanCode = String(code || "").replace(/\D/g, "").slice(0, 6);
  const ac = new AbortController();
  const { signal } = ac;

  watchParty.setInviteModalOpen(true);
  preloadWatchPartyVendor();

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  const panel = document.createElement("div");
  panel.className = "modal-panel wp-modal-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");

  const titleEl = document.createElement("h3");
  titleEl.className = "wp-modal-title tabular-nums";

  const descEl = document.createElement("p");
  descEl.className = "wp-modal-desc";

  const privacyEl = document.createElement("p");
  privacyEl.className = "wp-privacy-note";

  const btnRow = document.createElement("div");
  btnRow.className = "wp-btn-row wp-modal-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "wp-secondary-btn";
  const cancelInner = document.createElement("span");
  cancelInner.className = "wp-action-btn-inner";
  cancelBtn.appendChild(cancelInner);

  const joinBtn = document.createElement("button");
  joinBtn.type = "button";
  joinBtn.className = "wp-primary-btn";
  const joinInner = document.createElement("span");
  joinInner.className = "wp-action-btn-inner";
  joinBtn.appendChild(joinInner);

  btnRow.append(cancelBtn, joinBtn);
  panel.append(titleEl, descEl, privacyEl, btnRow);
  backdrop.appendChild(panel);
  document.body.appendChild(backdrop);

  const syncLabels = () => {
    const label = t("wp.inviteTitle", { code: formatRoomCodeDisplay(cleanCode) });
    panel.setAttribute("aria-label", label);
    titleEl.textContent = label;
    descEl.textContent = t("wp.inviteDesc");
    privacyEl.textContent = t("wp.privacyNote");
    cancelInner.textContent = t("wp.cancel");
    joinInner.textContent = t("wp.join");
  };

  let closed = false;
  const destroy = () => {
    if (closed) return;
    closed = true;
    ac.abort();
    watchParty.setInviteModalOpen(false);
    backdrop.remove();
  };

  backdrop.addEventListener("click", destroy, { signal });
  panel.addEventListener("click", (e) => e.stopPropagation(), { signal });
  cancelBtn.addEventListener("click", destroy, { signal });
  joinBtn.addEventListener(
    "click",
    () => {
      destroy();
      void watchParty.joinRoom(cleanCode);
    },
    { signal }
  );

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (
        e.key === "Escape" ||
        e.code === "Escape" ||
        e.key === "BrowserBack" ||
        e.key === "GoBack" ||
        e.keyCode === 10009 ||
        e.key === "XF86Back"
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        destroy();
      }
    },
    { capture: true, signal }
  );

  onLangChange(syncLabels, signal);
  syncLabels();
  try {
    joinBtn.focus({ preventScroll: true });
  } catch {
    joinBtn.focus();
  }

  return { destroy };
}

let activeLeaveConfirm: { destroy: () => void } | null = null;

export function openGuestLeaveConfirmModal(onConfirmLeave: () => void): { destroy: () => void } {
  activeLeaveConfirm?.destroy();

  const ac = new AbortController();
  const { signal } = ac;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  const panel = document.createElement("div");
  panel.className = "modal-panel wp-modal-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");

  const titleEl = document.createElement("h3");
  titleEl.className = "wp-modal-title";

  const descEl = document.createElement("p");
  descEl.className = "wp-modal-desc";

  const btnRow = document.createElement("div");
  btnRow.className = "wp-btn-row wp-modal-actions";

  const stayBtn = document.createElement("button");
  stayBtn.type = "button";
  stayBtn.className = "wp-secondary-btn";
  const stayInner = document.createElement("span");
  stayInner.className = "wp-action-btn-inner";
  stayBtn.appendChild(stayInner);

  const leaveBtn = document.createElement("button");
  leaveBtn.type = "button";
  leaveBtn.className = "wp-danger-btn";
  const leaveInner = document.createElement("span");
  leaveInner.className = "wp-action-btn-inner";
  leaveBtn.appendChild(leaveInner);

  btnRow.append(stayBtn, leaveBtn);
  panel.append(titleEl, descEl, btnRow);
  backdrop.appendChild(panel);
  document.body.appendChild(backdrop);

  const syncLabels = () => {
    const label = t("wp.leaveConfirmTitle");
    panel.setAttribute("aria-label", label);
    titleEl.textContent = label;
    descEl.textContent = t("wp.leaveConfirmDesc");
    stayInner.textContent = t("wp.stay");
    leaveInner.textContent = t("wp.leave");
  };

  let closed = false;
  const destroy = () => {
    if (closed) return;
    closed = true;
    ac.abort();
    backdrop.remove();
    if (activeLeaveConfirm === handle) {
      activeLeaveConfirm = null;
    }
  };

  const handle = { destroy };
  activeLeaveConfirm = handle;

  backdrop.addEventListener("click", destroy, { signal });
  panel.addEventListener("click", (e) => e.stopPropagation(), { signal });
  stayBtn.addEventListener("click", destroy, { signal });
  leaveBtn.addEventListener(
    "click",
    () => {
      destroy();
      onConfirmLeave();
    },
    { signal }
  );

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (
        e.key === "Escape" ||
        e.code === "Escape" ||
        e.key === "BrowserBack" ||
        e.key === "GoBack" ||
        e.keyCode === 10009 ||
        e.key === "XF86Back"
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        destroy();
      }
    },
    { capture: true, signal }
  );

  onLangChange(syncLabels, signal);
  syncLabels();
  try {
    stayBtn.focus({ preventScroll: true });
  } catch {
    stayBtn.focus();
  }

  return handle;
}

let activeUnsupportedModal: { destroy: () => void } | null = null;

export function showUnsupportedWatchPartyNotice(): void {
  if (typeof document === "undefined") return;
  activeUnsupportedModal?.destroy();

  const ac = new AbortController();
  const { signal } = ac;

  watchParty.setInviteModalOpen(true);

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  const panel = document.createElement("div");
  panel.className = "modal-panel wp-modal-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");

  const iconBadge = document.createElement("div");
  iconBadge.className = "wp-modal-icon";
  iconBadge.setAttribute("aria-hidden", "true");
  iconBadge.innerHTML = icons.users("", 20);

  const titleEl = document.createElement("h3");
  titleEl.className = "wp-modal-title";

  const descEl = document.createElement("p");
  descEl.className = "wp-modal-desc";

  const btnRow = document.createElement("div");
  btnRow.className = "wp-btn-row wp-modal-actions";

  const gotItBtn = document.createElement("button");
  gotItBtn.type = "button";
  gotItBtn.className = "wp-primary-btn";
  const gotItInner = document.createElement("span");
  gotItInner.className = "wp-action-btn-inner";
  gotItBtn.appendChild(gotItInner);

  btnRow.appendChild(gotItBtn);
  panel.append(iconBadge, titleEl, descEl, btnRow);
  backdrop.appendChild(panel);
  document.body.appendChild(backdrop);

  const syncLabels = () => {
    const title = t("wp.title");
    panel.setAttribute("aria-label", title);
    titleEl.textContent = title;
    descEl.textContent = t("wp.unsupportedNotice");
    gotItInner.textContent = t("wp.gotIt");
  };
  syncLabels();
  onLangChange(syncLabels, signal);

  let closed = false;
  const destroy = () => {
    if (closed) return;
    closed = true;
    ac.abort();
    watchParty.setInviteModalOpen(false);
    backdrop.remove();
    if (activeUnsupportedModal === handle) {
      activeUnsupportedModal = null;
    }
  };

  const handle = { destroy };
  activeUnsupportedModal = handle;

  backdrop.addEventListener("click", destroy, { signal });
  panel.addEventListener("click", (e) => e.stopPropagation(), { signal });
  gotItBtn.addEventListener("click", destroy, { signal });
  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (
        e.key === "Escape" ||
        e.code === "Escape" ||
        e.key === "BrowserBack" ||
        e.key === "GoBack" ||
        e.keyCode === 10009 ||
        e.key === "XF86Back"
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        destroy();
      }
    },
    { capture: true, signal }
  );

  try {
    gotItBtn.focus({ preventScroll: true });
  } catch {
    gotItBtn.focus();
  }
}

let handoffToastTimer: ReturnType<typeof setTimeout> | null = null;
let handoffToastAc: AbortController | null = null;

export function showWatchPartyHandoffToast(kind: "promoted" | "switched"): void {
  if (typeof document === "undefined") return;
  if (handoffToastTimer !== null) {
    clearTimeout(handoffToastTimer);
    handoffToastTimer = null;
  }
  handoffToastAc?.abort();
  handoffToastAc = null;
  const prev = document.querySelector(".wp-handoff-toast");
  if (prev) prev.remove();

  const ac = new AbortController();
  handoffToastAc = ac;
  const { signal } = ac;

  const toast = document.createElement("div");
  toast.className = "wp-handoff-toast";
  toast.setAttribute("role", "status");

  const iconEl = document.createElement("span");
  iconEl.className = "wp-handoff-toast-icon";
  iconEl.setAttribute("aria-hidden", "true");
  iconEl.innerHTML = icons.users("", 14);

  const textEl = document.createElement("span");
  const syncText = () => {
    textEl.textContent = kind === "promoted" ? t("wp.youAreHost") : t("wp.hostSwitched");
  };
  syncText();
  onLangChange(syncText, signal);

  const fsEl =
    document.fullscreenElement || (document as any).webkitFullscreenElement;
  const videoWrap = document.querySelector(".player-video-wrap");
  const mountTarget =
    (fsEl instanceof HTMLElement ? fsEl : null) ||
    (videoWrap instanceof HTMLElement ? videoWrap : null) ||
    document.body;
  if (mountTarget !== document.body) {
    toast.classList.add("is-in-player");
  }

  toast.append(iconEl, textEl);
  mountTarget.appendChild(toast);

  handoffToastTimer = setTimeout(() => {
    handoffToastTimer = null;
    if (handoffToastAc === ac) handoffToastAc = null;
    ac.abort();
    toast.remove();
  }, 3600);
}
