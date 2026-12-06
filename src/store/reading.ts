/**
 * Full-screen reading and autoscroll: the state the interface reacts to. The work is
 * done in readingMode.ts, loaded on first use.
 */
import { create } from 'zustand';
import { usePrefs } from '../lib/prefs';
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
export const toggleFullScreen = () => void mode().then((m) => m.toggleFullScreen());
export const toggleAutoscroll = () => void mode().then((m) => m.toggleAutoscroll());

/** The page layout in effect: full screen shows single pages whatever the preference. */
export function layoutNow(): { pageLayout: PageLayout; coverPage: boolean } {
  return useReading.getState().full ? { pageLayout: 'single', coverPage: false } : usePrefs.getState();
}
