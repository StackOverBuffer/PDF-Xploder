/**
 * The store's own bookkeeping: running commands and their busy label, messages and their
 * Undo offer, view state limits, inline text editing, and the undo history's limits.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

import { tr } from '../src/lib/i18n';
import type { Annotation } from '../src/lib/types';
import { dismissToast, reportProgress, useStore, whenIdle } from '../src/store/store';
import { setPopupOpen } from '../src/store/popups';
import { makeDoc, nodePdfjs, openFresh, rectAnnot, S } from './storeHarness';

await nodePdfjs();

describe('running commands', () => {
  it('stays busy until nested commands finish, showing the innermost label, and clears progress', async () => {
    useStore.setState({ busy: null, progress: null });
    const seen: (string | null)[] = [];
    const idle = whenIdle();
    await S().run('Saving…', async () => {
      seen.push(S().busy);
      reportProgress(1, 4);
      reportProgress(0, 1); // a single step shows no progress
      expect(S().progress).toEqual({ done: 1, total: 4 });
      await S().run('Rotating…', async () => void seen.push(S().busy));
      seen.push(S().busy);
    });
    expect(seen).toEqual([tr('Saving…'), tr('Rotating…'), tr('Saving…')]);
    expect(S().busy).toBeNull();
    expect(S().progress).toBeNull();
    await idle;
  });

  it('turns a failure into an error message and resolves to undefined', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await S().run('Saving…', async () => {
      throw new Error('Something specific went wrong.');
    });
    expect(r).toBeUndefined();
    expect(S().toast).toMatchObject({ kind: 'error' });
    expect(S().toast?.msg).toContain('Something specific went wrong.');
    expect(S().busy).toBeNull();
  });

  it('resolves whenIdle only once the running command is done', async () => {
    let release!: () => void;
    const running = S().run('Saving…', () => new Promise<void>((r) => (release = r)));
    let idle = false;
    const waiting = whenIdle().then(() => (idle = true));
    await Promise.resolve();
    expect(idle).toBe(false);
    release();
    await running;
    await waiting;
    expect(idle).toBe(true);
  });
});

describe('messages', () => {
  it('shows a repeated message once, keeps at most three, and dismisses by id', () => {
    useStore.setState({ toasts: [], toast: null });
    for (const m of ['one', 'two', 'one', 'three', 'four']) S().notify(m);
    expect(S().toasts.map((t) => t.msg)).toEqual(['one', 'three', 'four']);
    const [first] = S().toasts;
    dismissToast(first.id);
    dismissToast(first.id); // twice: no change
    expect(S().toasts.map((t) => t.msg)).toEqual(['three', 'four']);
    dismissToast(S().toasts[1].id);
    expect(S().toast?.msg).toBe('three');
  });

  it('offers Undo only when there is something to undo', async () => {
    await openFresh(await makeDoc(1));
    S().notify('Deleted.', 'info', { undo: true });
    expect(S().toast?.undo).toBeUndefined();
    S().addAnnotation(0, rectAnnot('x'));
    S().notify('Added.', 'info', { undo: true });
    expect(S().toast?.undo).toEqual({ tab: S().activeTab, depth: 1 });
  });
});

describe('view state', () => {
  it('keeps the zoom between 10 % and 800 % and the page inside the document', async () => {
    await openFresh(await makeDoc(3));
    S().setScale(20);
    expect(S().scale).toBe(8);
    S().setScale(0.01, 'page');
    expect([S().scale, S().fit]).toEqual([0.1, 'page']);
    S().goToPage(10);
    expect(S().currentPage).toBe(2);
    S().goToPage(-4);
    expect(S().currentPage).toBe(0);
    expect(S().scrollRequest?.page).toBe(0);
  });

  it('rotates the view only: the geometry turns, the file and history do not', async () => {
    await openFresh(await makeDoc(2));
    const bytes = S().bytes;
    S().rotateView(90);
    S().rotateView(270 + 90);
    expect(S().viewRotation).toBe(90);
    expect(S().geoms.map((g) => [g.rotation, g.pageRotation])).toEqual([
      [90, 0],
      [90, 0],
    ]);
    expect(S().bytes).toBe(bytes);
    expect(S().past).toHaveLength(0);
    S().rotateView(-90);
    expect(S().geoms[0]).toEqual({ view: [0, 0, 200, 300], rotation: 0 });
  });
});

describe('inline text editing', () => {
  const box = (text: string) => ({ ...rectAnnot(''), type: 'text', text, fontSize: 12, border: false }) as unknown as Annotation;

  it('discards a text box left empty, and keeps one with text', async () => {
    await openFresh(await makeDoc(1));
    const empty = box('  ');
    S().addAnnotation(0, empty);
    S().setEditing(empty.id);
    S().setTool('rect');
    expect(S().editing).toBeNull();
    expect(S().annotations[S().pageIds[0]]).toEqual([]);

    const full = box('Hello');
    S().addAnnotation(0, full);
    S().setEditing(full.id);
    S().select(null);
    expect(S().annotations[S().pageIds[0]].map((a) => a.id)).toEqual([full.id]);
  });
});

describe('undo history', () => {
  it('leaves popups open or closed as they are now when undoing', async () => {
    await openFresh(await makeDoc(1));
    const a = rectAnnot('text');
    S().addAnnotation(0, a);
    S().updateAnnotation(S().pageIds[0], a.id, { color: '#00ff00' });
    setPopupOpen(S().pageIds[0], a.id, true);
    await S().undo();
    const now = S().annotations[S().pageIds[0]][0];
    expect(now.color).toBe('#ff0000');
    expect(now.popup?.open).toBe(true);
  });

  it('keeps the last hundred steps', async () => {
    await openFresh(await makeDoc(1));
    const a = rectAnnot('x');
    S().addAnnotation(0, a);
    for (let i = 0; i < 120; i++) S().updateAnnotation(S().pageIds[0], a.id, { width: i });
    expect(S().past).toHaveLength(100);
    for (let i = 0; i < 100; i++) await S().undo();
    // The oldest steps are gone: the comment is there, at an early width.
    expect(S().annotations[S().pageIds[0]][0]).toMatchObject({ width: 19 });
  });
});
