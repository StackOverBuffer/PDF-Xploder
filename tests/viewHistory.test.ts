/**
 * Back / Forward through the view history, and where the link preview window goes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

import { EMPTY_HISTORY, HISTORY_LIMIT, recordJump, registerPlaceProbe, stepHistory, type ViewHistory } from '../src/lib/viewHistory';
import { stepView, turnPage } from '../src/store/viewActions';
import { deletePages } from '../src/store/commands';
import { peekPosition, PEEK_H, PEEK_W } from '../src/components/LinkPreview';
import { endPeek, peekAnchorGone, peekLink, usePeek } from '../src/lib/linkPeek';
import { makeDoc, nodePdfjs, openFresh, S } from './storeHarness';

const at = (pageId: string, frac = 0) => ({ pageId, frac });
const all = () => true;

describe('view history', () => {
  it('records jumps and clears Forward on a new one', () => {
    let h: ViewHistory = EMPTY_HISTORY;
    h = recordJump(h, at('a'));
    h = recordJump(h, at('b'));
    const back = stepHistory(h, -1, at('c'), all)!;
    expect(back.to).toEqual(at('b'));
    expect(back.history).toEqual({ back: [at('a')], forward: [at('c')] });
    expect(recordJump(back.history, at('b', 0.5)).forward).toEqual([]);
  });

  it('keeps one entry for the same place and a bounded list', () => {
    let h: ViewHistory = EMPTY_HISTORY;
    h = recordJump(h, at('a', 0.1));
    h = recordJump(h, at('a', 0.12));
    expect(h.back).toHaveLength(1);
    for (let i = 0; i < HISTORY_LIMIT + 20; i++) h = recordJump(h, at(`p${i}`));
    expect(h.back).toHaveLength(HISTORY_LIMIT);
  });

  it('passes over deleted pages and the place the view is at', () => {
    const h = { back: [at('a'), at('gone'), at('here')], forward: [] };
    const r = stepHistory(h, -1, at('here'), (id) => id !== 'gone')!;
    expect(r.to).toEqual(at('a'));
    expect(r.history.back).toEqual([]);
    expect(stepHistory(r.history, -1, at('a'), all)).toBeNull();
  });
});

await nodePdfjs();

describe('Back / Forward in the store', () => {
  // Stands in for the viewer: the view is at the current page, a fifth of the way down.
  registerPlaceProbe(() => ({ page: S().currentPage, frac: 0.2 }));
  beforeEach(async () => openFresh(await makeDoc(10)));

  it('goes back to where a jump came from, and forward again', () => {
    S().goToPage(7, 100);
    S().goToPage(2);
    expect(stepView(-1)).toBe(true);
    expect(S().currentPage).toBe(7);
    expect(S().scrollRequest).toMatchObject({ page: 7, frac: 0.2 });
    expect(stepView(-1)).toBe(true);
    expect(S().currentPage).toBe(0);
    expect(stepView(-1)).toBe(false);
    expect(stepView(1)).toBe(true);
    expect(S().currentPage).toBe(7);
    expect(stepView(1)).toBe(true);
    expect(S().currentPage).toBe(2);
    expect(stepView(1)).toBe(false);
  });

  it('does not record page turns', () => {
    turnPage(1);
    turnPage(1);
    expect(S().currentPage).toBe(2);
    expect(stepView(-1)).toBe(false);
  });

  it('follows pages that move and skips deleted ones', async () => {
    S().goToPage(3);
    S().goToPage(6);
    S().goToPage(9);
    // Back from 9 would go to 6; delete that page (and page 0 before page 3).
    await deletePages([0, 6]);
    expect(stepView(-1)).toBe(true);
    // The old page 3 is page 2 now.
    expect(S().currentPage).toBe(2);
  });

  it('is kept per document tab', async () => {
    S().goToPage(5);
    const first = S().activeTab;
    await S().openInNewTab(await makeDoc(3), 'other.pdf');
    expect(stepView(-1)).toBe(false);
    S().switchTab(first);
    expect(stepView(-1)).toBe(true);
    expect(S().currentPage).toBe(0);
  });
});

describe('link preview position', () => {
  it('goes under the link, or above it near the bottom, and stays in the window', () => {
    const link = { left: 100, top: 100, bottom: 112, width: 40 };
    expect(peekPosition(link, 1200, 800)).toEqual({ left: 8, top: 120 });
    const low = { left: 900, top: 700, bottom: 712, width: 40 };
    const p = peekPosition(low, 1200, 800);
    expect(p.top + PEEK_H).toBeLessThan(700);
    expect(p.left + PEEK_W).toBeLessThanOrEqual(1200 - 8);
  });
});

describe('link preview state', () => {
  it('knows when the link it shows went away without the pointer leaving it', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    try {
      const link = { isConnected: true, getBoundingClientRect: () => ({ left: 10, top: 20, bottom: 30, width: 40 }) };
      peekLink(link as unknown as HTMLElement, async () => ({ page: 2 }));
      await vi.advanceTimersByTimeAsync(400);
      expect(usePeek.getState().peek?.page).toBe(2);
      expect(peekAnchorGone()).toBe(false);
      // Its page view was replaced (a crash, another tab): no mouseleave comes.
      link.isConnected = false;
      expect(peekAnchorGone()).toBe(true);
      endPeek();
      expect(usePeek.getState().peek).toBeNull();
      expect(peekAnchorGone()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
