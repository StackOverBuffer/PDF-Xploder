/**
 * Comments, popups, form values and document properties through the store: what makes
 * an undo point and an unsaved change, what undo brings back, and what reaches the file.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

import { PDFDocument, PDFName } from '@cantoo/pdf-lib';
import { tr } from '../src/lib/i18n';
import { defaultPopupRect, hasText, popupBox, POPUP_H, POPUP_W, toRect } from '../src/lib/popups';
import type { Annotation, PageGeom } from '../src/lib/types';
import { useStore } from '../src/store/store';
import * as cmd from '../src/store/commands';
import { placePopup, popupCounts, setAllPopups, setPopupOpen, togglePopup } from '../src/store/popups';
import { lastMessage, makeDoc, nodePdfjs, openFresh, rectAnnot, S, tagsByPage } from './storeHarness';

await nodePdfjs();
// Opening a popup by toggling focuses its text on the next frames; there is no viewer here.
vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => setTimeout(() => f(0), 0));

async function twoPages() {
  await openFresh(await makeDoc(2));
  useStore.setState({ past: [], future: [], dirty: false });
}

const first = () => S().annotations[S().pageIds[0]][0];

describe('comment history', () => {
  it('adds, changes and deletes comments, each an undo point, and undo/redo walk back and forth', async () => {
    await twoPages();
    const a = rectAnnot('one');
    S().addAnnotation(0, a);
    expect(S().selected).toEqual({ pageId: S().pageIds[0], id: a.id });
    S().updateAnnotation(S().pageIds[0], a.id, { comment: 'changed' });
    S().addAnnotation(1, rectAnnot('two'));
    S().deleteAnnotation(S().pageIds[0], a.id);
    expect(S().selected?.id).not.toBe(a.id);
    expect(tagsByPage()).toEqual([[], ['two']]);
    expect(S().past).toHaveLength(4);
    expect(S().dirty).toBe(true);

    await S().undo();
    expect(tagsByPage()).toEqual([['changed'], ['two']]);
    await S().undo();
    await S().undo();
    expect(tagsByPage()).toEqual([['one'], []]);
    await S().undo();
    expect(tagsByPage()).toEqual([[], []]);
    await S().undo(); // nothing left: no change
    expect(S().future).toHaveLength(4);
    await S().redo();
    await S().redo();
    expect(tagsByPage()).toEqual([['changed'], []]);
    // A new change drops what could be redone.
    S().addAnnotation(1, rectAnnot('three'));
    expect(S().future).toHaveLength(0);
    await S().redo();
    expect(tagsByPage()).toEqual([['changed'], ['three']]);
  });

  it('typing takes one undo point when armed, not one per key', async () => {
    await twoPages();
    S().addAnnotation(0, rectAnnot(''));
    const id = first().id;
    const depth = S().past.length;
    S().armCheckpoint();
    for (const text of ['H', 'He', 'Hel', 'Hello']) S().updateAnnotation(S().pageIds[0], id, { comment: text }, { history: false });
    expect(S().past).toHaveLength(depth + 1);
    expect(first().comment).toBe('Hello');
    await S().undo();
    expect(first().comment).toBe('');
  });

  it('a quiet change (opening a popup) is neither an undo point nor an unsaved change', async () => {
    await twoPages();
    S().addAnnotation(0, rectAnnot('x'));
    S().markSaved();
    const depth = S().past.length;
    S().updateAnnotation(S().pageIds[0], first().id, { popup: { open: true } }, { quiet: true });
    expect(S().past).toHaveLength(depth);
    expect(S().dirty).toBe(false);
    expect(first().popup?.open).toBe(true);
  });

  it('a form value is an undo point; reset takes one too and clears every pending value', async () => {
    await twoPages();
    S().setFormValue('Name', 'Ada');
    S().setFormValue('Agree', true);
    expect(S().formValues).toEqual({ Name: 'Ada', Agree: true });
    cmd.resetFormEdits();
    expect(S().formValues).toEqual({});
    await S().undo();
    expect(S().formValues).toEqual({ Name: 'Ada', Agree: true });
    const depth = S().past.length;
    useStore.setState({ formValues: {} });
    cmd.resetFormEdits(); // nothing to reset: no undo point
    expect(S().past).toHaveLength(depth);
  });
});

describe('comment popups', () => {
  it('opens a popup right of its comment without an undo point, and keeps where it was put', async () => {
    await twoPages();
    S().addAnnotation(0, rectAnnot('note text', { x: 20, y: 200, w: 30, h: 30 }));
    const pid = S().pageIds[0];
    const id = first().id;
    const depth = S().past.length;
    setPopupOpen(pid, id, true);
    expect(S().past).toHaveLength(depth);
    const rect = first().popup!.rect!;
    expect(first().popup?.open).toBe(true);
    // Right of the comment (which ends at x = 50) where the page is wide enough,
    // else as far right as fits: the page is 200 wide and the popup 240.
    expect(rect.x).toBeLessThanOrEqual(0 + 1e-9);
    expect([rect.w, rect.h]).toEqual([POPUP_W, POPUP_H]);

    placePopup(pid, id, { x: 5, y: 5, w: 200, h: 100 });
    expect(S().past).toHaveLength(depth + 1);
    togglePopup(pid, id);
    expect(first().popup).toEqual({ open: false, rect: { x: 5, y: 5, w: 200, h: 100 } });
    togglePopup(pid, id);
    expect(first().popup).toEqual({ open: true, rect: { x: 5, y: 5, w: 200, h: 100 } });
  });

  it('never opens popups for text boxes or redaction marks', async () => {
    await twoPages();
    const box = { ...rectAnnot('x'), type: 'text', text: 'Hi', fontSize: 12, border: false } as unknown as Annotation;
    S().addAnnotation(0, box);
    setPopupOpen(S().pageIds[0], box.id, true);
    expect(first().popup).toBeUndefined();
  });

  it('opens and closes all popups with text in one change, and counts them', async () => {
    await twoPages();
    S().addAnnotation(0, rectAnnot('has text'));
    S().addAnnotation(0, rectAnnot('   '));
    S().addAnnotation(1, { ...rectAnnot(''), replies: [{ id: 'r1', author: 'B', createdAt: 0, text: 'answer' }] } as Annotation);
    expect(popupCounts(S().annotations)).toEqual({ open: 0, withText: 2 });
    const depth = S().past.length;
    setAllPopups(true);
    expect(popupCounts(S().annotations)).toEqual({ open: 2, withText: 2 });
    expect(S().past).toHaveLength(depth);
    const opened = Object.values(S().annotations).flat().filter((a) => a.popup?.open);
    expect(opened.map((a) => a.comment)).toEqual(['has text', '']);
    setAllPopups(false);
    expect(popupCounts(S().annotations).open).toBe(0);
    // Closed popups keep their place.
    expect(Object.values(S().annotations).flat().filter((a) => a.popup?.rect)).toHaveLength(2);
  });
});

describe('popup placement', () => {
  const page: PageGeom = { view: [0, 0, 600, 800], rotation: 0 };
  const at = (x: number, y: number) => rectAnnot('t', { x, y, w: 40, h: 20 });

  it('goes right of the comment, at its top', () => {
    const r = defaultPopupRect(at(100, 700), page);
    expect(popupBox(r, page)).toEqual({ left: 152, top: 80, width: POPUP_W, height: POPUP_H });
  });

  it('goes left of a comment near the right edge, and stays on the page at the bottom', () => {
    const r = defaultPopupRect(at(500, 10), page);
    const box = popupBox(r, page);
    expect(box.left).toBe(500 - POPUP_W - 12);
    expect(box.top).toBe(800 - POPUP_H);
  });

  it('keeps its on-screen size upright on a turned page', () => {
    const turned: PageGeom = { view: [0, 0, 600, 800], rotation: 90 };
    const r = toRect(turned, 10, 20, 240, 150);
    expect([r.w, r.h]).toEqual([240, 150]);
    expect(popupBox(r, turned)).toMatchObject({ left: 10, top: 20, width: 240, height: 150 });
  });

  it('counts a note’s own text, and replies, as text to show', () => {
    const note = { ...rectAnnot(''), type: 'note', at: { x: 0, y: 0 }, text: 'note body' } as unknown as Annotation;
    expect(hasText(note)).toBe(true);
    expect(hasText(rectAnnot(' '))).toBe(false);
  });
});

describe('writing comments and properties into the file', () => {
  it('flattens comments into the page content, keeping redaction marks as marks', async () => {
    await twoPages();
    S().addAnnotation(0, rectAnnot('gone'));
    S().addAnnotation(1, { ...rectAnnot('mark'), type: 'redact', rect: { x: 10, y: 10, w: 20, h: 20 } } as Annotation);
    const contentBefore = (await PDFDocument.load(S().bytes!)).getPage(0).node.Contents()?.toString();
    await cmd.flattenAnnotations();
    expect(tagsByPage()).toEqual([[], ['mark']]);
    const doc = await PDFDocument.load(S().bytes!);
    expect(doc.getPage(0).node.Annots()?.size() ?? 0).toBe(0);
    expect(doc.getPage(0).node.Contents()?.toString()).not.toBe(contentBefore);
    await S().undo();
    expect(tagsByPage()).toEqual([['gone'], ['mark']]);
  });

  it('says so when there is nothing to flatten', async () => {
    await twoPages();
    S().addAnnotation(0, { ...rectAnnot('mark'), type: 'redact' } as Annotation);
    const before = S().bytes;
    await cmd.flattenAnnotations();
    expect(S().bytes).toBe(before);
    expect(lastMessage()?.msg).toBe(tr('There are no annotations to flatten.'));
  });

  it('writes document properties', async () => {
    await twoPages();
    await cmd.setMetadata({ title: 'Bericht (Entwurf)', author: 'Jo', subject: 'Test', keywords: 'a, b', creator: 'Tests', producer: 'PDF-Xploder' });
    const doc = await PDFDocument.load(S().bytes!);
    expect([doc.getTitle(), doc.getAuthor(), doc.getSubject(), doc.getCreator()]).toEqual(['Bericht (Entwurf)', 'Jo', 'Test', 'Tests']);
    expect(doc.getKeywords()).toContain('a');
  });

  it('writes pending form values into the fields, then holds none', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 300]);
    doc.getForm().createTextField('Name').addToPage(page, { x: 20, y: 200, width: 150, height: 20 });
    doc.getForm().createCheckBox('Agree').addToPage(page, { x: 20, y: 150, width: 15, height: 15 });
    await openFresh(await doc.save());
    S().setFormValue('Name', 'Ada Lovelace');
    S().setFormValue('Agree', true);
    await cmd.fillForm();
    expect(S().formValues).toEqual({});
    const form = (await PDFDocument.load(S().bytes!)).getForm();
    expect(form.getTextField('Name').getText()).toBe('Ada Lovelace');
    expect(form.getCheckBox('Agree').isChecked()).toBe(true);

    S().setFormValue('Name', 'Grace');
    await cmd.fillForm(true);
    const flat = await PDFDocument.load(S().bytes!);
    expect(flat.getForm().getFields()).toHaveLength(0);
    expect(flat.catalog.lookup(PDFName.of('AcroForm'))).toBeDefined();
  });

  it('says so when there is no form to flatten', async () => {
    await twoPages();
    const before = S().bytes;
    await cmd.fillForm(true);
    expect(S().bytes).toBe(before);
    expect(lastMessage()?.msg).toBe(tr('This document has no form fields to flatten.'));
  });
});
