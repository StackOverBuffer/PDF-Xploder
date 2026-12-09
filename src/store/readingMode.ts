/**
 * Full-screen reading and autoscroll (loaded on first use, see reading.ts).
 *
 * Full screen asks the browser for the Fullscreen API on the whole page; where it is
 * refused, the window is filled all the same. Either way the ribbon, panes, tabs and
 * status bar are hidden (the full-screen class on .app), the viewer shows one page at a
 * time fitted to the screen, and keys and clicks turn the pages. Esc, or leaving the
 * browser's full screen, brings everything back as it was.
 *
 * Autoscroll moves the viewer down smoothly, at a speed kept in the preferences; in the
 * single page layouts (and full screen) it turns to the next page at the end of one.
 */
import { useReading, layoutNow, takeFullscreenRequest } from './reading';
import { useStore } from './store';
import { setPrefs, usePrefs } from '../lib/prefs';
import { activeViewer } from '../lib/activeViewer';
import { stepPage, isContinuous } from '../lib/viewLayout';
import { autoscrollStep, clickTurnsPage, nextSpeed, readingKey, type ReadingAction } from '../lib/reading';
import { tr } from '../lib/i18n';
import type { Tool } from '../lib/types';

const S = () => useStore.getState();
const R = () => useReading.getState();

/** The view before full screen, restored afterwards. */
let before: { scale: number; fit: 'width' | 'page' | null; tool: Tool } | null = null;

function onFullscreenChange() {
  // The browser left full screen (its own Esc, F11, a tab switch on some systems).
  if (!document.fullscreenElement && R().full) exitFullScreen();
}

let down: { x: number; y: number } | null = null;
const onPointerDown = (e: PointerEvent) => (down = { x: e.clientX, y: e.clientY });
function onClick(e: MouseEvent) {
  if (e.button !== 0 || !down || Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 4) return;
  if (!clickTurnsPage(e.target as Element)) return;
  act(e.shiftKey ? 'prev' : 'next');
}

export async function enterFullScreen() {
  const s = S();
  if (!s.pdf || R().full) return;
  before = { scale: s.scale, fit: s.fit, tool: s.tool };
  useReading.setState({ full: true, onKey });
  // Clicks turn pages: no tool that draws or selects on a click.
  s.select(null);
  s.setTool('hand');
  s.setScale(s.scale, 'page');
  document.addEventListener('fullscreenchange', onFullscreenChange);
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('click', onClick);
  // Asked for already in the click or key press (reading.ts): asking again now, outside the
  // gesture, would only be refused.
  const asked = takeFullscreenRequest();
  if (asked) return void (await asked);
  try {
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen?.({ navigationUI: 'hide' });
  } catch {
    // Not allowed here (an embedding page, or no user gesture): the window is filled instead.
  }
}

export function exitFullScreen() {
  if (!R().full) return;
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  window.removeEventListener('pointerdown', onPointerDown, true);
  window.removeEventListener('click', onClick);
  useReading.setState({ full: false, onKey: R().auto ? onKey : null });
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  const s = S();
  if (before) {
    s.setScale(before.scale, before.fit);
    s.setTool(before.tool);
  }
  before = null;
}

export const toggleFullScreen = () => (R().full ? exitFullScreen() : enterFullScreen());

// ---------------------------------------------------------------- autoscroll

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function startAutoscroll() {
  if (!S().pdf || R().auto) return;
  // Moving content can make people unwell: with reduced motion asked for, it waits for Space.
  const paused = reducedMotion();
  useReading.setState({ auto: true, paused, onKey });
  if (paused) S().notify(tr('Autoscroll is paused because your system asks for reduced motion. Press Space to start it.'));
}

export function stopAutoscroll() {
  useReading.setState({ auto: false, paused: false, onKey: R().full ? onKey : null });
}

export const toggleAutoscroll = () => (R().auto ? stopAutoscroll() : startAutoscroll());
export const togglePause = () => useReading.setState({ paused: !R().paused });
export const changeSpeed = (dir: 1 | -1) => setPrefs({ autoscrollSpeed: nextSpeed(usePrefs.getState().autoscrollSpeed, dir) });

/** Whether the current page (or spread) is the last one. */
function atLastView(): boolean {
  const s = S();
  const { pageLayout, coverPage } = layoutNow();
  return stepPage(s.currentPage, 1, s.pageIds.length, pageLayout, coverPage) === s.currentPage;
}

function turn(dir: 1 | -1) {
  const s = S();
  const { pageLayout, coverPage } = layoutNow();
  s.goToPage(stepPage(s.currentPage, dir, s.pageIds.length, pageLayout, coverPage), undefined, { record: false });
}

/**
 * Run autoscroll until it is stopped or paused; returns a function that ends the loop.
 * The position is kept as a fraction of a pixel here, so slow speeds move too.
 */
export function runAutoscroll(): () => void {
  let raf = 0;
  let last = performance.now();
  let pos = NaN;
  let set = NaN;
  let dwell = 0;
  const frame = (now: number) => {
    const dt = now - last;
    last = now;
    const el = activeViewer();
    if (!el || !R().auto || R().paused || S().busy) {
      raf = requestAnimationFrame(frame);
      return;
    }
    // Scrolled by hand (or a page turned): carry on from there.
    if (!(Math.abs(el.scrollTop - set) <= 1.5)) pos = el.scrollTop;
    const { pageLayout } = layoutNow();
    const step = autoscrollStep({ top: pos, max: el.scrollHeight - el.clientHeight, view: el.clientHeight }, usePrefs.getState().autoscrollSpeed, dt, dwell, !isContinuous(pageLayout) && !atLastView());
    dwell = step.dwell;
    if (step.action === 'end') {
      stopAutoscroll();
      S().notify(tr('Autoscroll stopped at the end of the document.'));
      return;
    }
    if (step.action === 'turn') {
      turn(1);
      pos = set = NaN;
    } else {
      pos = step.top;
      el.scrollTop = pos;
      set = el.scrollTop;
    }
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return () => cancelAnimationFrame(raf);
}

// ---------------------------------------------------------------- keys

function act(a: ReadingAction) {
  const s = S();
  switch (a) {
    case 'next': return turn(1);
    case 'prev': return turn(-1);
    case 'first': return s.goToPage(0);
    case 'last': return s.goToPage(s.pageIds.length - 1);
    case 'exit': return exitFullScreen();
    case 'stop': return stopAutoscroll();
    case 'pause': return togglePause();
    case 'faster': return changeSpeed(1);
    case 'slower': return changeSpeed(-1);
  }
}

/** Keys in full screen and while autoscrolling (App's shortcuts call this first). */
function onKey(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  const a = readingKey(e.key, e.shiftKey, R());
  if (a) {
    act(a);
    return true;
  }
  // Tool keys and the like do nothing in full screen.
  return R().full && e.key.length === 1;
}
