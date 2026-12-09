/**
 * Pen and touch input on tablets and touch screens.
 *
 * - Palm rejection: while a pen touches the screen or hovers over it, and for a moment after,
 *   a touch is the hand resting on the screen. It is ignored everywhere: it does not draw,
 *   click, select or scroll.
 * - Once a pen has been used, fingers no longer draw on the page: they scroll and zoom, as in
 *   drawing apps (see Viewer and AnnotationLayer). This lasts until the app is reloaded.
 * - A second finger starts a gesture (pinch-zoom, two-finger pan, see Viewer): no control under
 *   it sees its pointer events, and what the first finger had started drawing is abandoned.
 *
 * The rules live in PenState (no DOM, unit tested); installPenInput wires them to the window.
 */

/** How long after the pen's last contact or hover a touch still counts as the palm (ms). */
export const PEN_GRACE = 600;

/** What happens to a touch pointer that goes down. */
export type TouchVerdict = 'palm' | 'gesture' | 'pass';

export class PenState {
  /** A pen has been used since the app started. */
  seen = false;
  private penDown = new Set<number>();
  private lastPen = -Infinity;
  /** Touch pointers on the screen that are not the palm. */
  private touching = new Set<number>();
  /** Touch pointers whose events no control gets. */
  private blocked = new Set<number>();
  /** Touches (Touch.identifier) rejected as the palm, kept out of gestures. */
  private palmTouches = new Set<number>();

  /**
   * A pen pointer event (down, move or hover, up). Returns true when a pen goes down while
   * fingers are on the screen: they were the palm, so what they started is to be abandoned.
   */
  pen(id: number, kind: 'down' | 'move' | 'up', now: number): boolean {
    this.seen = true;
    this.lastPen = now;
    if (kind === 'up') {
      this.penDown.delete(id);
      return false;
    }
    if (kind === 'move') return false;
    this.penDown.add(id);
    if (!this.touching.size) return false;
    for (const t of this.touching) this.blocked.add(t);
    this.touching.clear();
    return true;
  }

  /** The pen is in contact, hovering, or was a moment ago. */
  palm(now: number): boolean {
    return this.penDown.size > 0 || now - this.lastPen < PEN_GRACE;
  }

  /** A touch pointer goes down: the palm, a further finger of a gesture, or a plain touch. */
  touchDown(id: number, now: number): TouchVerdict {
    if (this.palm(now)) {
      this.blocked.add(id);
      return 'palm';
    }
    const verdict = this.touching.size ? 'gesture' : 'pass';
    this.touching.add(id);
    if (verdict === 'gesture') this.blocked.add(id);
    return verdict;
  }

  isBlocked(id: number): boolean {
    return this.blocked.has(id);
  }

  touchUp(id: number): void {
    this.touching.delete(id);
    this.blocked.delete(id);
  }

  /** Touch events: remember which touches are the palm, so gestures leave them out. */
  palmTouch(identifier: number): void {
    this.palmTouches.add(identifier);
  }
  isPalmTouch(identifier: number): boolean {
    return this.palmTouches.has(identifier);
  }
  touchEnded(identifier: number): void {
    this.palmTouches.delete(identifier);
  }
}

export const penState = new PenState();

/** Fingers do not draw on the page once a pen has been used. */
export const fingerMayDraw = (e: { pointerType: string }): boolean => e.pointerType !== 'touch' || !penState.seen;

/** Apple Pencil also sends touch events, marked as a stylus. */
const isStylus = (t: Touch) => (t as Touch & { touchType?: string }).touchType === 'stylus';

/** The fingers of a touch event: no pencil, no palm. */
export const fingers = (list: TouchList): Touch[] => Array.from(list).filter((t) => !isStylus(t) && !penState.isPalmTouch(t.identifier));

/** Event fired to abandon a partly drawn annotation or a move in progress (AnnotationLayer). */
const cancelDraft = () => window.dispatchEvent(new Event('awesome-pdf:cancel-draft'));

let installed = false;

/** Listen on the window before anything else, in the capture phase, so blocked input reaches no control. */
export function installPenInput(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const opts = { capture: true, passive: false } as const;
  const block = (e: Event) => {
    e.stopImmediatePropagation();
    if (e.cancelable) e.preventDefault();
  };

  window.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'pen') {
      if (penState.pen(e.pointerId, 'down', e.timeStamp)) cancelDraft();
      return;
    }
    if (e.pointerType !== 'touch') return;
    const verdict = penState.touchDown(e.pointerId, e.timeStamp);
    if (verdict === 'pass') return;
    // A second finger: whatever the first one began is now a pinch or a pan.
    if (verdict === 'gesture') cancelDraft();
    block(e);
  }, opts);

  for (const type of ['pointermove', 'pointerup', 'pointercancel'] as const) {
    window.addEventListener(type, (e) => {
      if (e.pointerType === 'pen') {
        penState.pen(e.pointerId, type === 'pointermove' ? 'move' : 'up', e.timeStamp);
        return;
      }
      if (e.pointerType !== 'touch') return;
      const blocked = penState.isBlocked(e.pointerId);
      if (type !== 'pointermove') penState.touchUp(e.pointerId);
      if (blocked) block(e);
    }, opts);
  }
  // A pen hovering in reach of the screen (no pointermove before it touches on some devices).
  window.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'pen') penState.pen(e.pointerId, 'move', e.timeStamp);
  }, { capture: true });

  // The palm must not scroll, zoom or click either: those come from touch events.
  for (const type of ['touchstart', 'touchmove'] as const) {
    window.addEventListener(type, (e) => {
      if (!penState.palm(e.timeStamp)) return;
      const changed = Array.from(e.changedTouches);
      if (!changed.length || changed.some(isStylus)) return;
      if (type === 'touchstart') changed.forEach((t) => penState.palmTouch(t.identifier));
      block(e);
    }, opts);
  }
  for (const type of ['touchend', 'touchcancel'] as const) {
    window.addEventListener(type, (e) => {
      for (const t of Array.from(e.changedTouches)) penState.touchEnded(t.identifier);
    }, { capture: true });
  }
}

/** The midpoint of two fingers and their distance. */
export function pinchFrame(a: { clientX: number; clientY: number }, b: { clientX: number; clientY: number }) {
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2, dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
}

/** The zoom for a pinch: the start zoom times how far the fingers spread, within the viewer's limits. */
export function pinchScale(startScale: number, startDist: number, dist: number): number {
  if (startDist < 1) return startScale;
  return Math.min(8, Math.max(0.1, (startScale * dist) / startDist));
}
