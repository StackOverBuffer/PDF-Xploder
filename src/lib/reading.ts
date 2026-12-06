/**
 * Full-screen reading and autoscroll (View › Full Screen, View › Autoscroll): the parts
 * that need no browser, so they can be tested. See store/readingMode.ts for the rest.
 */

/** Autoscroll speeds, in screen pixels per second. */
export const SPEEDS = [10, 15, 20, 30, 40, 60, 80, 120, 160, 240, 320];
export const DEFAULT_SPEED = 40;

/** The next speed up (dir 1) or down (-1) from `speed`. */
export function nextSpeed(speed: number, dir: 1 | -1): number {
  if (dir > 0) return SPEEDS.find((s) => s > speed) ?? SPEEDS[SPEEDS.length - 1];
  return [...SPEEDS].reverse().find((s) => s < speed) ?? SPEEDS[0];
}

/** Speed as a step from 1 to SPEEDS.length, for display. */
export function speedStep(speed: number): number {
  const k = SPEEDS.findIndex((s) => s >= speed);
  return (k < 0 ? SPEEDS.length - 1 : k) + 1;
}

export type ReadingAction = 'next' | 'prev' | 'first' | 'last' | 'exit' | 'stop' | 'pause' | 'faster' | 'slower';

/**
 * What a key (without Ctrl, Alt or Meta) does in full screen or while autoscrolling, or
 * null when it does nothing special there. Space pauses autoscroll; in full screen without
 * autoscroll it turns the page.
 */
export function readingKey(key: string, shift: boolean, s: { full: boolean; auto: boolean }): ReadingAction | null {
  if (key === 'Escape') return s.full ? 'exit' : s.auto ? 'stop' : null;
  if (s.auto) {
    if (key === ' ') return 'pause';
    if (key === '+' || key === '=') return 'faster';
    if (key === '-' || key === '_') return 'slower';
  }
  if (!s.full) return null;
  if (key === ' ') return shift ? 'prev' : 'next';
  if (['ArrowRight', 'ArrowDown', 'PageDown', 'Enter'].includes(key)) return 'next';
  if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'].includes(key)) return 'prev';
  if (key === 'Home') return 'first';
  if (key === 'End') return 'last';
  return null;
}

/** The scroll state of the viewer: position, largest position, visible height (pixels). */
export interface ScrollState {
  top: number;
  max: number;
  view: number;
}

export interface Step {
  /** Where to scroll to. */
  top: number;
  /** Distance "read" at the bottom of a page so far (see autoscrollStep). */
  dwell: number;
  /** scroll: keep going; turn: show the next page; end: the end of the document, stop. */
  action: 'scroll' | 'turn' | 'end';
}

/**
 * One frame of autoscroll: move `speed` px/s × `dt` ms down. At the bottom of a page that
 * is shown alone (single page, facing, full screen) it waits as if it scrolled on — a full
 * screen height when the page fits on the screen (nothing scrolled past), a third of one
 * otherwise — then turns the page (`canTurn`) or ends.
 */
export function autoscrollStep(m: ScrollState, speed: number, dt: number, dwell: number, canTurn: boolean): Step {
  const dist = (speed * Math.min(dt, 250)) / 1000;
  if (m.top < m.max - 0.5) return { top: Math.min(m.max, m.top + dist), dwell: 0, action: 'scroll' };
  if (!canTurn) return { top: m.top, dwell: 0, action: 'end' };
  const need = m.max <= 0.5 ? m.view : m.view / 3;
  if (dwell + dist < need) return { top: m.top, dwell: dwell + dist, action: 'scroll' };
  return { top: 0, dwell: 0, action: 'turn' };
}

/** Whether a click in full screen should turn the page (not a click on a link, field, comment or button). */
export function clickTurnsPage(target: Element | null): boolean {
  if (!target?.closest('.viewer')) return false;
  return !target.closest('a, button, input, select, textarea, [contenteditable="true"], .annot, .annot-popup, .widget, .pdf-link, .field-box, [role="button"]');
}
