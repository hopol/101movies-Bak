let pendingBrowseFocusHref: string | null = null;
let lastInputWasKeyboard = false;
let modalityListenersAttached = false;

function ensureModalityListeners(): void {
  if (modalityListenersAttached || typeof window === "undefined") return;
  modalityListenersAttached = true;

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (
        e.key === "Shift" ||
        e.key === "Control" ||
        e.key === "Alt" ||
        e.key === "Meta"
      ) {
        return;
      }
      lastInputWasKeyboard = true;
    },
    true
  );

  const clearKeyboardModality = () => {
    lastInputWasKeyboard = false;
  };
  window.addEventListener("pointerdown", clearKeyboardModality, true);
  window.addEventListener("mousedown", clearKeyboardModality, true);
  window.addEventListener("touchstart", clearKeyboardModality, true);
}

ensureModalityListeners();

export function isKeyboardNavigationActive(): boolean {
  return lastInputWasKeyboard;
}

export function setPendingBrowseFocus(href: string | null): void {
  if (href && !lastInputWasKeyboard) {
    pendingBrowseFocusHref = null;
    return;
  }
  pendingBrowseFocusHref = href && href.trim() ? href.trim() : null;
}

export function hasPendingBrowseFocus(): boolean {
  return Boolean(pendingBrowseFocusHref);
}

export function tryRestoreBrowseFocus(container: HTMLElement): boolean {
  if (!pendingBrowseFocusHref) return false;
  if (!lastInputWasKeyboard) {
    pendingBrowseFocusHref = null;
    return false;
  }
  const targetHref = pendingBrowseFocusHref;
  try {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(targetHref)
        : targetHref.replace(/["\\]/g, "\\$&");
    const card = container.querySelector<HTMLAnchorElement>(
      `a.media-card[href="${escaped}"]`
    );
    if (!card) return false;
    pendingBrowseFocusHref = null;
    card.focus({ preventScroll: true });
    return true;
  } catch {
    return false;
  }
}
