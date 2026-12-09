/**
 * The undo history list next to Undo: each step's name, and jumping back several steps
 * at once (undoTo), with redo bringing the steps back under the same names.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

import { undoStepNames, useStore } from '../src/store/store';
import * as cmd from '../src/store/commands';
import { useLang } from '../src/lib/i18n';
import { makeDoc, nodePdfjs, openFresh, order, rectAnnot, S, tagsByPage } from './storeHarness';

await nodePdfjs();

async function fresh(pages = 2) {
  await openFresh(await makeDoc(pages));
  useStore.setState({ past: [], future: [], dirty: false, selectedPages: [] });
}

describe('undo history names', () => {
  it('names comment changes, form values and commands, newest first', async () => {
    await fresh();
    const a = rectAnnot('one');
    S().addAnnotation(0, a);
    S().updateAnnotation(S().pageIds[0], a.id, { comment: 'changed' });
    S().setFormValue('Name', 'Jo');
    await cmd.rotate(90, [1]);
    S().deleteAnnotation(S().pageIds[0], a.id);
    expect(undoStepNames(S())).toEqual(['Rectangle deleted', 'Rotating', 'Field “Name” filled in', 'Rectangle changed', 'Rectangle added']);
    expect(undoStepNames(S(), 2)).toEqual(['Rectangle deleted', 'Rotating']);
  });

  it('counts several comments changed in one step, and names a page change made without a command', async () => {
    await fresh();
    S().checkpoint();
    useStore.setState({ annotations: { [S().pageIds[0]]: [rectAnnot('a'), rectAnnot('b')] } });
    S().checkpoint();
    useStore.setState({ pageIds: [...S().pageIds].reverse() });
    expect(undoStepNames(S())).toEqual(['Pages changed', '2 comments added']);
  });

  it('follows the interface language', async () => {
    await fresh();
    S().addAnnotation(0, rectAnnot('x'));
    await new Promise<void>((done) => {
      const off = useLang.subscribe(() => (off(), done()));
      useLang.getState().setLang('de');
    });
    try {
      expect(undoStepNames(S())).toEqual(['Rechteck hinzugefügt']);
    } finally {
      useLang.setState({ lang: 'en' });
    }
  });
});

describe('undo several steps at once', () => {
  it('goes back to the state before the picked step, and redo walks forward step by step', async () => {
    await fresh(3);
    S().addAnnotation(0, rectAnnot('one'));
    await cmd.rotate(90, [2]);
    S().addAnnotation(1, rectAnnot('two'));
    S().addAnnotation(1, rectAnnot('three'));
    const bytesAfterRotate = S().bytes;
    expect(undoStepNames(S())).toEqual(['Rectangle added', 'Rectangle added', 'Rotating', 'Rectangle added']);

    // Pick the third entry ("Rotating"): it and the two newer steps are undone.
    await S().undoTo(S().past.length - 3);
    expect(tagsByPage()).toEqual([['one'], [], []]);
    expect(S().bytes).not.toBe(bytesAfterRotate);
    expect(S().past).toHaveLength(1);
    expect(S().future).toHaveLength(3);
    expect(undoStepNames(S())).toEqual(['Rectangle added']);

    await S().redo();
    expect(S().bytes).toBe(bytesAfterRotate);
    expect(undoStepNames(S())).toEqual(['Rotating', 'Rectangle added']);
    await S().redo();
    await S().redo();
    expect(tagsByPage()).toEqual([['one'], ['two', 'three'], []]);
    expect(S().future).toHaveLength(0);
    expect(undoStepNames(S())).toEqual(['Rectangle added', 'Rectangle added', 'Rotating', 'Rectangle added']);
  });

  it('undoes everything when the oldest step is picked, and keeps the pages in order', async () => {
    await fresh(3);
    const before = await order();
    await cmd.rotate(90, [0]);
    S().addAnnotation(0, rectAnnot('x'));
    await S().undoTo(0);
    expect(S().past).toHaveLength(0);
    expect(tagsByPage()).toEqual([[], [], []]);
    expect(await order()).toEqual(before);
    await S().undoTo(5); // nothing there: no change
    expect(S().future).toHaveLength(2);
  });

  it('keeps step names through single undo and redo', async () => {
    await fresh();
    S().addAnnotation(0, rectAnnot('x'));
    await cmd.rotate(90, [0]);
    await S().undo();
    await S().undo();
    await S().redo();
    await S().redo();
    expect(undoStepNames(S())).toEqual(['Rotating', 'Rectangle added']);
  });
});
