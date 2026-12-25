import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDocument, PDFName, PDFDict, PDFHexString, type PDFRef } from '@cantoo/pdf-lib';
import { addLayer, layerVisibility, moveLayer, readLayers, renameLayer, setLayersVisible, type LayerNode } from '../src/lib/layers';

/** A document with layers A, B (child of A), C and D in a labelled group "Group", E left out of /Order. */
async function layered(extra: Record<string, unknown> = {}) {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  const ctx = doc.context;
  const g = (name: string) => ctx.register(ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText(name) }));
  const [a, b, c, d, e] = ['A', 'B', 'C', 'D', 'E'].map(g);
  doc.catalog.set(
    PDFName.of('OCProperties'),
    ctx.obj({
      OCGs: [a, b, c, d, e],
      D: { Order: [a, [b], c, [PDFHexString.fromText('Group'), d]], OFF: [c], ...extra },
    }),
  );
  return { doc: await PDFDocument.load(await doc.save()), refs: { a, b, c, d, e } as Record<string, PDFRef> };
}

const names = (nodes: LayerNode[]): unknown[] => nodes.map((n) => (n.children.length ? [n.name, names(n.children)] : n.name));
const config = (doc: PDFDocument) => (doc.catalog.lookup(PDFName.of('OCProperties')) as PDFDict).lookup(PDFName.of('D')) as PDFDict;
const list = (doc: PDFDocument, key: string) => {
  const arr = config(doc).lookup(PDFName.of(key));
  return arr instanceof PDFArray ? arr.asArray().map((r) => r.toString()) : [];
};

describe('readLayers', () => {
  it('reads the tree from /Order, with labels, children and layers left out of the order', async () => {
    const { doc } = await layered();
    const tree = readLayers(doc);
    expect(names(tree)).toEqual([['A', ['B']], 'C', ['Group', ['D']], 'E']);
    expect(tree[0].visible).toBe(true);
    expect(tree[1].visible).toBe(false);
    expect(tree[2].ref).toBeNull();
  });

  it('honours /BaseState OFF and /ON', async () => {
    const { doc, refs } = await layered({ BaseState: 'OFF', ON: [] });
    config(doc).set(PDFName.of('ON'), doc.context.obj([refs.a]));
    const vis = layerVisibility(doc);
    expect(vis.get(refs.a.toString())).toBe(true);
    expect(vis.get(refs.b.toString())).toBe(false);
  });

  it('is empty for a document without layers', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    expect(readLayers(doc)).toEqual([]);
  });
});

describe('setLayersVisible', () => {
  it('writes the state into /ON and /OFF of the default configuration, and survives saving', async () => {
    const { doc, refs } = await layered();
    expect(setLayersVisible(doc, [refs.a.toString()], false)).toBe(true);
    expect(setLayersVisible(doc, [refs.c.toString()], true)).toBe(true);
    expect(list(doc, 'OFF')).toEqual([refs.a.toString()]);
    const again = await PDFDocument.load(await doc.save());
    const vis = layerVisibility(again);
    expect(vis.get(refs.a.toString())).toBe(false);
    expect(vis.get(refs.c.toString())).toBe(true);
  });

  it('reports no change when nothing changes', async () => {
    const { doc, refs } = await layered();
    expect(setLayersVisible(doc, [refs.a.toString()], true)).toBe(false);
  });

  it('leaves locked layers alone and switches radio-button groups', async () => {
    const { doc, refs } = await layered();
    config(doc).set(PDFName.of('Locked'), doc.context.obj([refs.e]));
    config(doc).set(PDFName.of('RBGroups'), doc.context.obj([[refs.a, refs.c]]));
    setLayersVisible(doc, [refs.e.toString()], false);
    expect(layerVisibility(doc).get(refs.e.toString())).toBe(true);
    setLayersVisible(doc, [refs.c.toString()], true);
    expect(layerVisibility(doc).get(refs.c.toString())).toBe(true);
    expect(layerVisibility(doc).get(refs.a.toString())).toBe(false);
    expect(readLayers(doc).find((n) => n.name === 'E')?.locked).toBe(true);
  });
});

describe('moveLayer, renameLayer and addLayer', () => {
  it('moves a layer among its siblings, keeping its children and the groups', async () => {
    const { doc, refs } = await layered();
    expect(moveLayer(doc, { ref: refs.a.toString() }, 1)).toBe(true);
    expect(names(readLayers(doc))).toEqual(['C', ['A', ['B']], ['Group', ['D']], 'E']);
    expect(moveLayer(doc, { label: 'Group' }, -1)).toBe(true);
    expect(names(readLayers(doc))).toEqual(['C', ['Group', ['D']], ['A', ['B']], 'E']);
    // B is the only child of A: it cannot move.
    expect(moveLayer(doc, { ref: refs.b.toString() }, 1)).toBe(false);
    const again = await PDFDocument.load(await doc.save());
    expect(names(readLayers(again))).toEqual(['C', ['Group', ['D']], ['A', ['B']], 'E']);
  });

  it('renames a layer and adds a visible one at the top', async () => {
    const { doc, refs } = await layered({ BaseState: 'OFF' });
    expect(renameLayer(doc, refs.a.toString(), '  Plan  ')).toBe(true);
    const ref = addLayer(doc, 'Notes');
    const tree = readLayers(doc);
    expect(tree[0]).toMatchObject({ ref, name: 'Notes', visible: true });
    expect(tree[1].name).toBe('Plan');
  });

  it('creates the optional content properties in a document without layers', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    addLayer(doc, 'First');
    const again = await PDFDocument.load(await doc.save());
    expect(names(readLayers(again))).toEqual(['First']);
  });
});

describe('pdf.js follows the saved state', () => {
  it('reports the layers hidden in the pane as hidden', async () => {
    const { doc, refs } = await layered();
    setLayersVisible(doc, [refs.a.toString()], false);
    const bytes = await doc.save();
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await pdfjs.getDocument({ data: bytes.slice() }).promise;
    const cfg = await pdf.getOptionalContentConfig();
    const id = (r: PDFRef) => `${r.objectNumber}R`;
    expect(cfg.getGroup(id(refs.a))?.visible).toBe(false);
    expect(cfg.getGroup(id(refs.b))?.visible).toBe(true);
    expect(cfg.getGroup(id(refs.c))?.visible).toBe(false);
    await pdf.loadingTask.destroy();
  });
});

describe('layers of copied and embedded pages', () => {
  /** Two pages drawing on layers A and C (C hidden, B is A's child, D in "Group"); layer E is used nowhere. */
  async function drawn() {
    const { doc, refs } = await layered({ Locked: [] });
    doc.addPage([200, 200]);
    for (const page of doc.getPages()) {
      page.node.Resources()!.set(PDFName.of('Properties'), doc.context.obj({ A: refs.a, B: refs.b, C: refs.c, D: refs.d }));
      page.drawRectangle({ x: 10, y: 10, width: 20, height: 20 });
    }
    return { bytes: await doc.save(), refs };
  }
  const visibility = (doc: PDFDocument) => Object.fromEntries(readLayers(doc).flatMap(function flat(n: LayerNode): [string, boolean][] {
    return [...(n.ref ? [[n.name, n.visible] as [string, boolean]] : []), ...n.children.flatMap(flat)];
  }));

  it('keeps hidden layers hidden in extracted pages, with their place in the tree', async () => {
    const { bytes } = await drawn();
    const { extractPages } = await import('../src/lib/pdfOps');
    const part = await PDFDocument.load(await extractPages(bytes, [1]));
    expect(names(readLayers(part))).toEqual([['A', ['B']], 'C', ['Group', ['D']]]);
    expect(visibility(part)).toEqual({ A: true, B: true, C: false, D: true });
    // pdf.js draws the part with C hidden.
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await pdfjs.getDocument({ data: (await part.save()).slice() }).promise;
    const cfg = await pdf.getOptionalContentConfig();
    expect([...cfg].filter(([, g]) => !g.visible).map(([, g]) => g.name)).toEqual(['C']);
    await pdf.loadingTask.destroy();
  });

  it('adds the inserted layers after the document’s own, which keep their state', async () => {
    const { bytes } = await drawn();
    const own = await PDFDocument.create();
    own.addPage([200, 200]);
    const mine = addLayer(own, 'Mine');
    setLayersVisible(own, [mine], false);
    const { insertDocument } = await import('../src/lib/pdfOps');
    const merged = await PDFDocument.load((await insertDocument(await own.save(), bytes, 1)).bytes);
    expect(names(readLayers(merged))).toEqual(['Mine', ['A', ['B']], 'C', ['Group', ['D']]]);
    expect(visibility(merged)).toEqual({ Mine: false, A: true, B: true, C: false, D: true });
    // Both pages refer to the same copies: no layer is listed twice.
    expect(readLayers(merged).length).toBe(4);
  });

  it('keeps hidden layers hidden in a printed layout', async () => {
    const { bytes } = await drawn();
    const { buildPrintPdf, planSheets, DEFAULT_PRINT } = await import('../src/lib/printLayout');
    const sheets = planSheets({ ...DEFAULT_PRINT, pages: [0, 1], perSheet: 2, paper: 'A4' }, [{ width: 200, height: 200 }, { width: 200, height: 200 }]);
    const out = await PDFDocument.load(await buildPrintPdf(bytes, sheets));
    expect(visibility(out)).toEqual({ A: true, B: true, C: false, D: true });
  });
});
