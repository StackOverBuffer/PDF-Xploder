/**
 * Link preview state: which link the pointer rests on, kept apart from the window that
 * draws it (components/LinkPreview, loaded the first time a preview shows).
 */
import { create } from 'zustand';

export interface LinkTarget {
  page: number;
  /** User-space y (and x) of the target, when the destination gives them. */
  y?: number;
  x?: number;
}

export interface Peek extends LinkTarget {
  /** The link's box on screen. */
  at: { left: number; top: number; bottom: number; width: number };
}

export const usePeek = create<{ peek: Peek | null }>(() => ({ peek: null }));

const DELAY = 350;

let timer = 0;
let token = 0;
/** The link the preview shows the target of. */
let anchor: HTMLElement | null = null;

/** The link of the preview shown is no longer on screen (its page view went away). */
export const peekAnchorGone = () => !!anchor && !anchor.isConnected;

/**
 * The pointer moved over a link. Only a real move counts: a link that appears under a
 * pointer at rest (a document opening where the start screen's button was) shows nothing.
 */
export function peekLinkOnMove(el: HTMLElement, target: () => Promise<LinkTarget | null>) {
  if (anchor === el && usePeek.getState().peek) return;
  peekLink(el, target);
}

/** The pointer (or focus) came to a link: after a short rest, show where it goes. */
export function peekLink(el: HTMLElement, target: () => Promise<LinkTarget | null>) {
  window.clearTimeout(timer);
  const mine = ++token;
  timer = window.setTimeout(async () => {
    const t = await target().catch(() => null);
    if (mine !== token || !t || !el.isConnected) return;
    const r = el.getBoundingClientRect();
    anchor = el;
    usePeek.setState({ peek: { ...t, at: { left: r.left, top: r.top, bottom: r.bottom, width: r.width } } });
  }, DELAY);
}

/** The pointer left the link (or it was followed): no preview. */
export function endPeek() {
  window.clearTimeout(timer);
  token++;
  anchor = null;
  if (usePeek.getState().peek) usePeek.setState({ peek: null });
}
