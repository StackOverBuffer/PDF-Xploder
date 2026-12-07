/**
 * Full-screen reading and autoscroll: the state the interface reacts to. The work is
 * done in readingMode.ts, loaded on first use.
 */
import { create } from 'zustand';
import { usePrefs } from '../lib/prefs';
import { useStore } from './store';
import type { PageLayout } from '../lib/viewLayout';

export const useReading = create<{
  /** View › Full Screen: one page at a time, fitted to the screen, nothing else shown. */
  full: boolean;
  /** View › Autoscroll is on (it may be paused). */
  auto: boolean;
  paused: boolean;
  /** Keys while one of them is on (set by readingMode.ts); true when the key was used. */
  onKey: ((e: KeyboardEvent) => boolean) | null;
}>()(() => ({ full: false, auto: false, paused: false, onKey: null }));

const mode = () => import('./readingMode');

/** The request toggleFullScreen made in the user's gesture, for readingMode.ts to wait for. */
let asked: Promise<void> | null = null;
/** Hand over (once) the full-screen request already made, if any. */
export const takeFullscreenRequest = () => {
  const a = asked;
  asked = null;
  return a;
};

export const toggleFullScreen = () => {
  asked = null;
  // Ask for full screen right in the click or key press: once the module has loaded, the
  // browser may no longer count it as the user's gesture and refuse.
  if (!useReading.getState().full && useStore.getState().pdf && !document.fullscreenElement) {
    asked = document.documentElement.requestFullscreen?.({ navigationUI: 'hide' })?.catch(() => undefined) ?? null;
  }
  void mode().then((m) => m.toggleFullScreen(), () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  });
};
export const toggleAutoscroll = () => void mode().then((m) => m.toggleAutoscroll());

/** The page layout in effect: full screen shows single pages whatever the preference. */
export function layoutNow(): { pageLayout: PageLayout; coverPage: boolean } {
  return useReading.getState().full ? { pageLayout: 'single', coverPage: false } : usePrefs.getState();
}
