/**
 * Recognise the text of one area of a page (Select Text tool on a scan). One
 * Tesseract worker is kept for a while after use, so a run of areas does not
 * start the engine again each time.
 */
import { useStore } from './store';
import { can } from './permissions';
import { tf, tr } from '../lib/i18n';
import { useTextBox } from '../components/TextBoxSelect';
import { pdfjs } from '../lib/pdfjs';
import type { VRect } from '../lib/geometry';
import type { PageGeom } from '../lib/types';
import type { OcrEngine } from '../lib/ocr/engine';
import { AREA_DPI, areaLangs, areaScale, areaSelection, padArea, renderArea } from '../lib/ocr/areaText';

/** The OCR dialog's saved settings (OcrDialog.tsx), for the languages. */
const OCR_SETTINGS_KEY = 'awesome-pdf.ocr';
/** How long an idle engine is kept. */
const IDLE_MS = 3 * 60_000;

let cached: { key: string; engine: Promise<OcrEngine> } | null = null;
let idle: ReturnType<typeof setTimeout> | undefined;
/** Areas being recognised: the engine is not stopped while one is. */
let busy = 0;
/** Where the engine's loading messages go: the area read last. */
let loadStatus: ((s: string) => void) | null = null;

function storedLangs(): string[] {
  try {
    return areaLangs(localStorage.getItem(OCR_SETTINGS_KEY));
  } catch {
    return areaLangs(null);
  }
}

/** The engine for `langs`, started once (also when two areas ask at the same time). */
function engineFor(langs: string[]): Promise<OcrEngine> {
  const key = langs.join('+');
  if (cached?.key !== key) {
    const old = cached;
    if (old) void old.engine.then((e) => e.terminate()).catch(() => undefined);
    const engine = import('../lib/ocr/engine').then(({ createEngine }) =>
      createEngine({ langs, threads: 1, dpi: AREA_DPI, onLoad: (status) => loadStatus?.(status) }),
    );
    cached = { key, engine };
    // A failed start (e.g. offline language data) is tried again next time.
    engine.catch(() => {
      if (cached?.engine === engine) cached = null;
    });
  }
  return cached.engine;
}

/** Stop the engine once no area has been read for a while. */
function keepAlive() {
  clearTimeout(idle);
  if (busy) return;
  idle = setTimeout(() => {
    const c = cached;
    cached = null;
    void c?.engine.then((e) => e.terminate()).catch(() => undefined);
  }, IDLE_MS);
}

/**
 * The text in `box` (view space at scale 1) of page `index` as shown with
 * `geom`, with one highlight rect per recognised line. `onStatus` gets the
 * engine's loading messages (English; the caller translates).
 */
export async function recogniseArea(index: number, geom: PageGeom, box: VRect, onStatus: (s: string) => void): Promise<{ rects: VRect[]; text: string }> {
  const pdf = useStore.getState().pdf;
  if (!pdf) return { rects: [], text: '' };
  // Drawn with a margin, so lines the box cuts through are read whole (see areaSelection).
  const area = padArea(box);
  const k = areaScale(area);
  const canvas = document.createElement('canvas');
  clearTimeout(idle);
  busy++;
  loadStatus = onStatus;
  try {
    const enginePromise = engineFor(storedLangs());
    // Awaited after the drawing; a failure is reported there.
    enginePromise.catch(() => undefined);
    const page = await pdf.getPage(index + 1);
    await renderArea(page, geom.rotation, area, k, canvas, pdfjs.AnnotationMode.DISABLE);
    const png = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode image'))), 'image/png'));
    const engine = await enginePromise;
    onStatus('Recognising text…');
    return areaSelection(await engine.recognize(png), area, k, box);
  } finally {
    canvas.width = canvas.height = 0;
    busy--;
    if (loadStatus === onStatus) loadStatus = null;
    keepAlive();
  }
}

/**
 * Recognise the area, select its text and copy it to the clipboard (Select
 * Text tool; started by TextBoxSelect's readArea, which shows the area as
 * being read). `current` turns false when the reading was cancelled.
 */
export async function readArea(page: number, box: VRect, current: () => boolean): Promise<void> {
  const s = useStore.getState();
  const notify = s.notify;
  const geom = s.geoms[page];
  // The result belongs to this document version and page geometry (zoom aside).
  const live = () => {
    const n = useStore.getState();
    return current() && n.docVersion === s.docVersion && n.pdf === s.pdf && n.geoms[page] === geom;
  };
  const stop = () => {
    if (current()) useTextBox.setState({ reading: null });
  };
  if (!can('copy')) {
    stop();
    return notify(tr('Copying is not allowed by this document’s security settings.'), 'error');
  }
  if (!s.pdf || !geom) return stop();
  // Offline without the engine's files (and none running): say so instead of failing while loading.
  const offline = cached ? null : await import('../lib/offline').then((m) => m.ocrOfflineProblem(storedLangs()));
  if (offline) {
    stop();
    return notify(offline, 'error');
  }
  try {
    const res = await recogniseArea(page, geom, box, (status) => {
      if (live()) useTextBox.setState((x) => ({ reading: x.reading && { ...x.reading, status } }));
    });
    if (!live()) return stop();
    useTextBox.setState({ reading: null });
    if (!res.text) return notify(tr('No text was recognised in this area.'));
    useTextBox.setState({ sel: { page, rects: res.rects, text: res.text } });
    try {
      await navigator.clipboard.writeText(res.text);
      notify(tr('Recognised text copied to the clipboard.'));
    } catch {
      // Some browsers allow clipboard writes only right after a click or key press.
      notify(tr('Text recognised and selected. Press Ctrl+C to copy it.'));
    }
  } catch (e) {
    if (!current()) return;
    stop();
    notify(tf('Text recognition failed: {error}', { error: e instanceof Error ? e.message : String(e) }), 'error');
  }
}

/** Stop the engine now (tests). */
export async function stopAreaEngine(): Promise<void> {
  clearTimeout(idle);
  const c = cached;
  cached = null;
  await c?.engine.then((e) => e.terminate()).catch(() => undefined);
}
