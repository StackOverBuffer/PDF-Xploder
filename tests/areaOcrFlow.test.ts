/**
 * Copy text from an area, the flow around the recognition: selection,
 * clipboard, messages, cancelling, permissions and the cached engine. The
 * page, canvas and Tesseract are fakes here; areaOcr.test.ts runs the real ones.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OcrPage } from '../src/lib/ocr/types';

/** What the fake engine answers, and when. */
const engines = vi.hoisted(() => ({
  created: [] as { langs: string[]; terminated: boolean }[],
  result: null as unknown as OcrPage,
  /** Set to hold recognition until released. */
  gate: null as Promise<void> | null,
  recognised: 0,
  /** Make the next engine start fail. */
  failNext: false,
}));

vi.mock('../src/lib/ocr/engine', () => ({
  createEngine: async (o: { langs: string[]; onLoad?: (s: string, p: number) => void }) => {
    if (engines.failNext) {
      engines.failNext = false;
      throw new Error('language data not reachable');
    }
    const rec = { langs: o.langs, terminated: false };
    engines.created.push(rec);
    o.onLoad?.('Loading OCR engine…', 0.5);
    return {
      async recognize() {
        if (engines.gate) await engines.gate;
        engines.recognised++;
        return engines.result;
      },
      async terminate() {
        rec.terminated = true;
      },
    };
  },
}));

import { useStore } from '../src/store/store';
import { ALL_PERMISSIONS } from '../src/lib/security';
import { cancelReading, readArea, useTextBox } from '../src/components/TextBoxSelect';
import { stopAreaEngine } from '../src/store/areaOcr';
import type { PageGeom } from '../src/lib/types';
import { areaScale, padArea } from '../src/lib/ocr/areaText';

const geom: PageGeom = { view: [0, 0, 600, 800], rotation: 0 };
const box = { left: 100, top: 100, width: 200, height: 50 };
// The area is drawn with a margin around the box: the fake words sit inside the box itself.
const area = padArea(box);
const K = areaScale(area);
const at = (x: number, y: number) => ({ x: (box.left - area.left) * K + x, y: (box.top - area.top) * K + y });
const line = (text: string, conf = 90) => ({
  box: { x0: 0, y0: 0, x1: 0, y1: 0 },
  baseline: { x0: 0, y0: 0, x1: 0, y1: 0 },
  rowHeight: 0,
  words: text.split(' ').map((t, i) => ({ text: t, conf, box: { x0: at(20 + i * 100, 0).x, y0: at(0, 20).y, x1: at(100 + i * 100, 0).x, y1: at(0, 60).y }, symbols: [] })),
});

const fakePage = {
  getViewport: () => ({}),
  render: () => ({ promise: Promise.resolve() }),
};
const fakeCanvas = () => ({
  width: 0,
  height: 0,
  getContext: () => ({ fillRect() {}, fillStyle: '' }),
  toBlob: (cb: (b: Blob) => void) => cb(new Blob([new Uint8Array([1])], { type: 'image/png' })),
});

let messages: { msg: string; kind?: string }[] = [];
const writeText = vi.fn(async (_t: string) => undefined);
let storage: Record<string, string> = {};

/** Wait until the reading has finished (or was dropped). */
async function settle() {
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 0));
    if (!useTextBox.getState().reading) return;
  }
}

beforeAll(() => {
  vi.stubGlobal('document', { createElement: () => fakeCanvas() });
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage[k] ?? null });
});

afterAll(async () => {
  await stopAreaEngine();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  messages = [];
  storage = {};
  engines.gate = null;
  engines.result = { width: 800, height: 200, confidence: 90, lines: [line('Invoice 4711'), line('Due today')] };
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
  useTextBox.setState({ sel: null, reading: null });
  useStore.setState({
    pdf: { getPage: async () => fakePage } as never,
    geoms: [geom],
    docVersion: 1,
    editable: true,
    ownerAccess: false,
    permissions: { ...ALL_PERMISSIONS },
    notify: (msg: string, kind?: 'info' | 'error') => void messages.push({ msg, kind }),
  });
});

afterEach(async () => {
  cancelReading();
  await stopAreaEngine();
  engines.created.length = 0;
});

describe('copy text from an area', () => {
  it('selects the recognised lines and copies them', async () => {
    readArea(0, box);
    expect(useTextBox.getState().reading).toMatchObject({ page: 0, box });
    await settle();
    const sel = useTextBox.getState().sel!;
    expect(sel.text).toBe('Invoice 4711\nDue today');
    expect(sel.page).toBe(0);
    expect(sel.rects).toHaveLength(2);
    // Inside the box drawn at 300 dpi (k = 300/72).
    for (const r of sel.rects) {
      expect(r.left).toBeGreaterThanOrEqual(box.left);
      expect(r.top + r.height).toBeLessThanOrEqual(box.top + box.height);
    }
    expect(writeText).toHaveBeenCalledWith('Invoice 4711\nDue today');
    expect(messages.at(-1)).toEqual({ msg: 'Recognised text copied to the clipboard.', kind: undefined });
  });

  it('keeps the text selected when the browser refuses the clipboard', async () => {
    writeText.mockRejectedValueOnce(new Error('NotAllowedError'));
    readArea(0, box);
    await settle();
    expect(useTextBox.getState().sel?.text).toBe('Invoice 4711\nDue today');
    expect(messages.at(-1)?.msg).toBe('Text recognised and selected. Press Ctrl+C to copy it.');
  });

  it('says so when nothing was recognised, and drops unsure words', async () => {
    engines.result = { width: 800, height: 200, confidence: 10, lines: [line('~ |', 10)] };
    readArea(0, box);
    await settle();
    expect(useTextBox.getState().sel).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
    expect(messages.at(-1)?.msg).toBe('No text was recognised in this area.');
  });

  it('refuses where the document does not allow copying', async () => {
    useStore.setState({ permissions: { ...ALL_PERMISSIONS, copying: false } });
    readArea(0, box);
    await settle();
    expect(useTextBox.getState()).toMatchObject({ sel: null, reading: null });
    expect(messages.at(-1)?.kind).toBe('error');
    expect(engines.created).toHaveLength(0);
  });

  it('drops a result that arrives after Esc or a new box', async () => {
    let release!: () => void;
    engines.gate = new Promise((r) => (release = r));
    readArea(0, box);
    await new Promise((r) => setTimeout(r, 10));
    cancelReading();
    expect(useTextBox.getState().reading).toBeNull();
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(useTextBox.getState().sel).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it('drops a result when the document changed meanwhile', async () => {
    let release!: () => void;
    engines.gate = new Promise((r) => (release = r));
    readArea(0, box);
    await new Promise((r) => setTimeout(r, 10));
    useStore.setState({ docVersion: 2 });
    release();
    await settle();
    expect(useTextBox.getState()).toMatchObject({ sel: null, reading: null });
    expect(writeText).not.toHaveBeenCalled();
  });

  it('starts one engine for areas read at the same time and keeps it for the next', async () => {
    let release!: () => void;
    engines.gate = new Promise((r) => (release = r));
    readArea(0, box);
    readArea(0, { ...box, top: 300 });
    await new Promise((r) => setTimeout(r, 10));
    release();
    await settle();
    engines.gate = null;
    readArea(0, box);
    await settle();
    expect(engines.created).toHaveLength(1);
    expect(engines.created[0].langs).toEqual(['deu', 'eng']);
  });

  it('follows the languages chosen in the OCR dialog', async () => {
    readArea(0, box);
    await settle();
    storage['awesome-pdf.ocr'] = JSON.stringify({ langs: ['fra'] });
    readArea(0, box);
    await settle();
    expect(engines.created.map((e) => e.langs)).toEqual([['deu', 'eng'], ['fra']]);
    // The engine for the old languages is stopped.
    expect(engines.created[0].terminated).toBe(true);
    expect(useTextBox.getState().sel?.text).toBe('Invoice 4711\nDue today');
  });

  it('reports a failed engine start and tries again next time', async () => {
    engines.failNext = true;
    readArea(0, box);
    await settle();
    expect(messages.at(-1)).toEqual({ msg: 'Text recognition failed: language data not reachable', kind: 'error' });
    expect(useTextBox.getState()).toMatchObject({ sel: null, reading: null });
    readArea(0, box);
    await settle();
    expect(useTextBox.getState().sel?.text).toBe('Invoice 4711\nDue today');
  });

  it('reports a page that cannot be drawn', async () => {
    useStore.setState({ pdf: { getPage: async () => Promise.reject(new Error('page gone')) } as never });
    readArea(0, box);
    await settle();
    expect(messages.at(-1)).toEqual({ msg: 'Text recognition failed: page gone', kind: 'error' });
    expect(useTextBox.getState().reading).toBeNull();
  });
});
