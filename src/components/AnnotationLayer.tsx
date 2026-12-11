import { memo, useEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { styleFor, uid, useStore } from '../store/store';
import { useCan } from '../store/permissions';
import { frameGeom, frameMatrix, pdfRectToView, pdfToView, rectFromPoints, viewRectToPdf, viewToPdf, type VRect } from '../lib/geometry';
import { hasRect, resizePatch, translatePatch, viewBounds, cloudEdges, cloudRadius } from '../lib/annotGeom';
import type { Annotation, PageGeom, Pt, Tool } from '../lib/types';
import { NOTE_SIZE } from '../lib/types';
import { useDialog } from './Dialogs';
import { addField, addPlaceholder } from '../store/commands';
import { savedInitials, snapshotRegion } from '../store/extras';
import { zoomAt, zoomToBox } from '../store/viewActions';
import { stampViewSize, usePendingStamp } from '../store/contentActions';
import { viewSize } from '../lib/geometry';
import type { NewFieldKind } from '../lib/forms';
import type { PlaceholderKind } from '../lib/placeholders';
import { useLang, useT } from '../lib/i18n';
import { formatSignedDate, materializeStampLabel } from '../lib/fillSign';
import { formatMeasure, labelAnchor, measuredValue, type MeasureKind, type MeasureUnit } from '../lib/measure';
import { useAppearanceImage } from '../lib/appearanceImage';
import { keepsAppearance } from '../lib/foreignAppearance';
import { annotationsAt } from '../lib/annotHit';
import { hasPopup } from '../lib/popups';
import { inActivePane } from '../lib/activeViewer';
import { setPopupOpen } from '../store/popups';
import { useSpell } from '../store/spellState';
import { useDocLang } from '../lib/docLang';
import { fingerMayDraw } from '../lib/penInput';
import { endSnap, snapMovedBox, snapPagePoint } from '../store/layoutAids';
import { calloutArrow, calloutLine, CALLOUT_WIDTH } from '../lib/callout';

/** The eraser's code, loaded when the tool is first picked (see store/eraser). */
let eraser: typeof import('../store/eraser') | null = null;
const loadEraser = () => import('../store/eraser').then((m) => (eraser = m));

interface Props {
  index: number;
  pageId: string;
  geom: PageGeom;
  scale: number;
  width: number;
  height: number;
}

const FIELD_TOOLS: Partial<Record<Tool, NewFieldKind>> = {
  fieldText: 'text', fieldCheckbox: 'checkbox', fieldDropdown: 'dropdown', fieldList: 'list', fieldRadio: 'radio', fieldDate: 'date', fieldImage: 'image',
};
/** Fill & Sign › Placeholder tools: a box for whoever receives the file (click, or drag to size it). */
const PLACEHOLDER_TOOLS: Partial<Record<Tool, PlaceholderKind>> = { placeholderSignature: 'signature', placeholderInitials: 'initials', placeholderDate: 'date', placeholderName: 'name' };
const DRAW_TOOLS: Tool[] = ['zoom', 'snapshot', 'ink', 'eraser', 'callout', 'rect', 'ellipse', 'line', 'arrow', 'polygon', 'polyline', 'cloud', 'measureDistance', 'measurePerimeter', 'measureArea', 'text', 'note', 'stamp', 'signCheck', 'signCross', 'signDate', 'signInitials', 'redact', 'sign', ...(Object.keys(FIELD_TOOLS) as Tool[]), ...(Object.keys(PLACEHOLDER_TOOLS) as Tool[])];
const EMPTY: Annotation[] = [];
/** Tools that collect clicked points (double-click to finish). */
const PATH_TOOLS: Tool[] = ['polygon', 'polyline', 'cloud', 'measurePerimeter', 'measureArea'];
/** Tools whose points do not snap to guides and the grid: free drawing, and picking an area to view or copy. */
const FREE_TOOLS: Tool[] = ['ink', 'eraser', 'zoom', 'snapshot'];

type Draft =
  | { kind: 'ink'; points: Pt[] }
  | { kind: 'path'; points: Pt[] }
  | { kind: 'box'; start: Pt; end: Pt }
  | null;

type Drag =
  | { mode: 'move'; id: string; orig: Annotation; start: Pt; moved: boolean }
  | { mode: 'resize'; id: string; orig: VRect; annot: Annotation; start: Pt; moved: boolean }
  /** A callout's arrow tip, dragged on its own. */
  | { mode: 'tip'; id: string; annot: Annotation; start: Pt; moved: boolean }
  | null;

/** SVG overlay that displays a page's annotations and handles drawing/selection. */
export const AnnotationLayer = memo(function AnnotationLayer({ index, pageId, geom, scale, width, height }: Props) {
  const annots = useStore((s) => s.annotations[pageId] ?? EMPTY);
  const tool = useStore((s) => s.tool);
  const selected = useStore((s) => (s.selected?.pageId === pageId ? s.selected.id : null));
  const editing = useStore((s) => s.editing);
  const editable = useCan('annotate');
  const canDesign = useCan('designForms');
  const canSign = useCan('fillForms');
  const canCopy = useCan('copy');
  const hits = useStore((s) => s.search.hits);
  const hitIndex = useStore((s) => s.search.index);
  const spellIssues = useSpell((s) => s.issues);
  const spellIndex = useSpell((s) => s.index);
  const svgRef = useRef<SVGSVGElement>(null);
  const [draft, setDraft] = useState<Draft>(null);
  const drag = useRef<Drag>(null);
  const zoomOut = useRef(false);
  const pending = usePendingStamp((x) => x.stamp);
  /** Pointer position for the stamp preview that follows the mouse. */
  const [hover, setHover] = useState<Pt | null>(null);

  const drawing = DRAW_TOOLS.includes(tool) && (FIELD_TOOLS[tool] || PLACEHOLDER_TOOLS[tool] ? canDesign : tool === 'sign' ? canSign : tool === 'snapshot' ? canCopy : tool === 'zoom' ? true : editable);

  /** Pointer position in view space (scale 1). */
  const viewPt = (e: { clientX: number; clientY: number }): Pt => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
  };
  /** Pointer position for placing or drawing, snapped to guides, the grid and other objects (View › Snap). */
  const placePt = (e: { clientX: number; clientY: number; ctrlKey?: boolean; metaKey?: boolean }): Pt =>
    FREE_TOOLS.includes(tool) ? viewPt(e) : snapPagePoint(index, geom, viewPt(e), scale, e);

  // ------------------------------------------------------------ drawing
  /** Where the previous click of a polygon/polyline/cloud landed, to detect the closing double click. */
  const lastClick = useRef<Pt | null>(null);
  const inkFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(inkFrame.current), []);
  /** The eraser stroke under way: where it was last, and whether it erased anything yet (one undo step). */
  const erasing = useRef<{ last: Pt | null; changed: boolean } | null>(null);
  const eraseTo = (p: Pt) => {
    const st = erasing.current;
    if (!st || !eraser) return;
    eraser.eraseAlong(pageId, geom, st.last, p, styleFor('eraser').width / 2, st);
    st.last = p;
  };
  useEffect(() => {
    if (tool === 'eraser' && !eraser) void loadEraser();
  }, [tool]);
  const onPointerDown = (e: RPointerEvent<SVGSVGElement>) => {
    // Once a pen has been used, fingers scroll and zoom instead (see penInput).
    if (!drawing || e.button !== 0 || !fingerMayDraw(e)) return;
    e.preventDefault();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = placePt(e);
    zoomOut.current = e.altKey;
    if (tool === 'stamp' && pending) {
      placePendingStamp(p);
      return;
    }
    if (tool === 'ink') setDraft({ kind: 'ink', points: [p] });
    else if (tool === 'eraser') {
      erasing.current = { last: null, changed: false };
      eraseTo(p);
    }
    else if (PATH_TOOLS.includes(tool)) {
      // A click near the previous one (a double click) closes the shape.
      const prev = lastClick.current;
      lastClick.current = p;
      if (prev && draft?.kind === 'path' && Math.hypot(p.x - prev.x, p.y - prev.y) < 4) {
        commitDraft(draft);
        setDraft(null);
        lastClick.current = null;
        return;
      }
      // The last point is the rubber band that follows the pointer: fix it here and start a new one.
      setDraft({ kind: 'path', points: draft?.kind === 'path' ? [...draft.points.slice(0, -1), p, p] : [p, p] });
    }
    else if (tool === 'note') createNote(p);
    else if (tool === 'signCheck' || tool === 'signCross' || tool === 'signDate' || tool === 'signInitials') placeSign(p);
    else setDraft({ kind: 'box', start: p, end: p });
  };

  const onPointerMove = (e: RPointerEvent<SVGSVGElement>) => {
    if (drag.current) return onDragMove(e);
    if (tool === 'stamp' && drawing) setHover(placePt(e));
    if (tool === 'eraser' && drawing) {
      const p = viewPt(e);
      setHover(p);
      eraseTo(p);
      return;
    }
    if (!draft) return;
    const p = draft.kind === 'ink' ? viewPt(e) : placePt(e);
    if (draft.kind === 'ink') {
      // Collect every point, redraw once per frame.
      draft.points.push(p);
      if (!inkFrame.current) inkFrame.current = requestAnimationFrame(() => {
        inkFrame.current = 0;
        setDraft((d) => (d?.kind === 'ink' ? { kind: 'ink', points: d.points } : d));
      });
    }
    else if (draft.kind === 'path') {
      // The rubber band follows the pointer: only the trailing point moves.
      setDraft({ ...draft, points: [...draft.points.slice(0, -1), p] });
    }
    else setDraft({ ...draft, end: e.shiftKey ? constrain(draft.start, p, tool) : p });
  };

  const onPointerUp = (e: RPointerEvent) => {
    endSnap();
    erasing.current = null;
    if (drag.current) {
      // Apply the last position before letting go.
      cancelAnimationFrame(moveFrame.current);
      moveFrame.current = 0;
      if (pendingMove.current) applyDragMove(pendingMove.current);
      pendingMove.current = null;
      const d = drag.current;
      drag.current = null;
      // A click (no drag) on the spot of the previous one: the next annotation underneath.
      const p = pick.current;
      if (!d.moved && d.mode === 'move' && p?.cycle) {
        const i = (p.ids.indexOf(d.id) + 1) % p.ids.length;
        useStore.getState().select({ pageId, id: p.ids[i] });
        showHint(e, i, p.ids.length);
        p.cycle = false;
      }
      return;
    }
    if (!draft) return;
    if (draft.kind === 'path') return; // Vertices are added on pointer down; keep collecting.
    commitDraft(draft);
    setDraft(null);
  };

  function base(t: string) {
    const st = styleFor(t);
    return { id: uid('annot'), color: st.color, opacity: st.opacity, author: useStore.getState().author, createdAt: Date.now() };
  }

  function createNote(p: Pt) {
    const a: Annotation = { ...base('note'), type: 'note', at: viewToPdf(geom, { x: p.x - NOTE_SIZE / 2, y: p.y - NOTE_SIZE / 2 }), text: '' };
    useStore.getState().addAnnotation(index, a);
    useStore.getState().setTool('select');
    useStore.getState().select({ pageId, id: a.id });
    // Typed into its popup, as in PDF-XChange.
    setPopupOpen(pageId, a.id, true, { focus: true });
  }

  /** Fill & Sign tools: check, cross, date and initials are placed with one click. */
  function placeSign(p: Pt) {
    const store = useStore.getState();
    if (tool === 'signCheck' || tool === 'signCross') {
      const kind = tool === 'signCheck' ? 'check' : 'cross';
      // Centred on the click: an 18 pt square in the view, converted as a whole (the
      // view's top-left corner is not the PDF rect's bottom-left one, and pages rotate).
      const rect = viewRectToPdf(geom, { left: p.x - 9, top: p.y - 9, width: 18, height: 18 });
      const a: Annotation = { ...base(tool), type: 'stamp', kind, rect, rot: geom.rotation, label: kind === 'check' ? 'Check' : 'Cross' };
      store.addAnnotation(index, a);
      store.setTool('select');
      store.select({ pageId, id: a.id });
      return;
    }
    if (tool === 'signDate') {
      const size = styleFor('text').fontSize;
      const rect = viewRectToPdf(geom, { left: p.x, top: p.y, width: 110, height: size * 1.6 });
      const a: Annotation = { ...base('signDate'), type: 'text', rect, rot: geom.rotation, text: formatSignedDate(useLang.getState().lang), fontSize: size, border: false };
      store.addAnnotation(index, a);
      store.setTool('select');
      store.select({ pageId, id: a.id });
      // Edited in place, like any new text box.
      store.setEditing(a.id);
      return;
    }
    const saved = savedInitials();
    if (!saved) {
      store.notify('Draw or type your initials with the Signature tool first (Comment › Signature) and tick “Keep as initials”.');
      store.setTool('select');
      return;
    }
    // Fitted to 24 pt height, keeping the saved image's proportions.
    const rect = viewRectToPdf(geom, { left: p.x, top: p.y, width: (24 * saved.width) / saved.height, height: 24 });
    const a: Annotation = { ...base('signInitials'), type: 'image', rect, rot: geom.rotation, src: saved.src, signature: true };
    store.addAnnotation(index, a);
    store.setTool('select');
    store.select({ pageId, id: a.id });
  }

  /**
   * A callout: the arrow points at `tip`, the box sits where the drag ended (beside it,
   * on the side the drag went), or up and to the right of a plain click. Then typed into.
   */
  function placeCallout(tip: Pt, end: Pt | null) {
    const store = useStore.getState();
    const st = styleFor('callout');
    // Room for two lines; it can be resized like any text box.
    const [w, h] = [180, Math.round(st.fontSize * 1.2 * 2 + 10)];
    const at = end ?? { x: tip.x + 48, y: tip.y - 48 };
    const page = viewSize(geom);
    const left = Math.max(0, Math.min(page.width - w, at.x >= tip.x ? at.x : at.x - w));
    const top = Math.max(0, Math.min(page.height - h, at.y - h / 2));
    const rect = viewRectToPdf(geom, { left, top, width: w, height: h });
    const a: Annotation = { ...base('callout'), type: 'text', rect, rot: geom.rotation, text: '', fontSize: st.fontSize, border: true, callout: viewToPdf(geom, tip) };
    store.addAnnotation(index, a);
    store.setTool('select');
    store.select({ pageId, id: a.id });
    store.setEditing(a.id);
  }

  function placePendingStamp(p: Pt) {
    const s = pending!;
    const store = useStore.getState();
    const { width: w, height: h } = stampViewSize(s, viewSize(geom));
    const rect = viewRectToPdf(geom, { left: p.x - w / 2, top: p.y - h / 2, width: w, height: h });
    const a: Annotation = { id: uid('annot'), type: 'image', rect, rot: geom.rotation, src: s.src, signature: s.signature, color: '#000000', opacity: 1, author: store.author, createdAt: Date.now() };
    store.addAnnotation(index, a);
    usePendingStamp.setState({ stamp: null });
    store.setTool('select');
    store.select({ pageId, id: a.id });
    setHover(null);
  }

  function commitDraft(d: NonNullable<Draft>) {
    const store = useStore.getState();
    const st = styleFor(tool);
    if (d.kind === 'ink') {
      if (d.points.length < 2) return;
      store.addAnnotation(index, { ...base('ink'), type: 'ink', width: st.width, paths: [simplify(d.points).map((p) => viewToPdf(geom, p))] });
      return;
    }
    if (d.kind === 'path') {
      // Every point but the trailing rubber band is a clicked vertex; at least an edge is needed.
      const clicked = d.points.slice(0, -1);
      if (clicked.length < 2) return;
      const vertices = simplify(clicked).map((p) => viewToPdf(geom, p));
      if (vertices.length < 2) return;
      if (tool === 'measurePerimeter' || tool === 'measureArea') {
        if (tool === 'measureArea' && vertices.length < 3) return;
        const kind = tool === 'measureArea' ? 'area' : 'perimeter';
        store.addAnnotation(index, { ...base(tool), type: kind === 'area' ? 'polygon' : 'polyline', width: st.width, fill: st.fill, vertices, measure: { kind, scale: store.measureScale } });
        lastClick.current = null;
        return;
      }
      store.addAnnotation(index, { ...base(tool), type: tool as 'polygon' | 'polyline' | 'cloud', width: st.width, fill: st.fill, vertices });
      lastClick.current = null;
      if (tool !== 'polyline') store.setTool('select');
      return;
    }
    const dx = Math.abs(d.end.x - d.start.x);
    const dy = Math.abs(d.end.y - d.start.y);
    const click = dx < 3 && dy < 3;
    if (tool === 'callout') {
      placeCallout(d.start, click ? null : d.end);
      return;
    }
    if (tool === 'line' || tool === 'arrow') {
      if (click) return;
      store.addAnnotation(index, { ...base(tool), type: tool, width: st.width, p1: viewToPdf(geom, d.start), p2: viewToPdf(geom, d.end) });
      return;
    }
    if (tool === 'measureDistance') {
      if (click) return;
      // Measurements stay on: measure the next distance right away.
      store.addAnnotation(index, { ...base(tool), type: 'line', width: st.width, p1: viewToPdf(geom, d.start), p2: viewToPdf(geom, d.end), measure: { kind: 'distance', scale: store.measureScale } });
      return;
    }
    const defaults: Record<string, [number, number]> = {
      text: [200, 40], stamp: [160, 50], rect: [100, 70], ellipse: [100, 70], redact: [120, 20], sign: [200, 60],
      fieldText: [180, 22], fieldCheckbox: [14, 14], fieldRadio: [14, 14], fieldDropdown: [140, 22], fieldList: [140, 60],
      fieldDate: [120, 22], fieldImage: [120, 90],
      // As PLACEHOLDER_SIZE in lib/placeholders (loaded on demand).
      placeholderSignature: [180, 40], placeholderInitials: [60, 26], placeholderDate: [110, 22], placeholderName: [180, 22],
    };
    if (tool === 'zoom') {
      if (click) zoomAt(index, d.start, zoomOut.current ? 1 / 1.25 : 1.25);
      else zoomToBox(index, { left: Math.min(d.start.x, d.end.x), top: Math.min(d.start.y, d.end.y), width: dx, height: dy });
      return;
    }
    if (tool === 'snapshot') {
      // The tool stays active, as in PDF-XChange, so several regions can be copied in a row.
      if (!click) snapshotRegion(index, viewRectToPdf(geom, { left: Math.min(d.start.x, d.end.x), top: Math.min(d.start.y, d.end.y), width: dx, height: dy }));
      return;
    }
    const [dw, dh] = defaults[tool] ?? [100, 70];
    const box: VRect = click
      ? tool === 'stamp'
        ? { left: d.start.x - dw / 2, top: d.start.y - dh / 2, width: dw, height: dh }
        : { left: d.start.x, top: d.start.y, width: dw, height: dh }
      : { left: Math.min(d.start.x, d.end.x), top: Math.min(d.start.y, d.end.y), width: dx, height: dy };
    const rect = viewRectToPdf(geom, box);
    const fieldKind = FIELD_TOOLS[tool];
    if (fieldKind) {
      // Check boxes and radio buttons stay square.
      const square = fieldKind === 'checkbox' || fieldKind === 'radio';
      const r = square && !click ? viewRectToPdf(geom, { ...box, width: Math.min(box.width, box.height), height: Math.min(box.width, box.height) }) : rect;
      store.setTool('select');
      addField(fieldKind, index, r);
      return;
    }
    const placeholder = PLACEHOLDER_TOOLS[tool];
    if (placeholder) {
      store.setTool('select');
      addPlaceholder(placeholder, index, rect);
      return;
    }
    switch (tool) {
      case 'sign':
        store.setTool('select');
        useDialog.getState().show('sign', { page: index, rect });
        break;
      case 'rect':
      case 'ellipse':
        store.addAnnotation(index, { ...base(tool), type: tool, rect, width: st.width, fill: st.fill });
        break;
      case 'redact':
        store.addAnnotation(index, { ...base(tool), type: 'redact', rect });
        break;
      case 'stamp':
        // A dynamic label fills in author and date at placement time (never in a selector:
        // two stamps placed apart must show two different dates).
        store.addAnnotation(index, { ...base(tool), type: 'stamp', rect, rot: geom.rotation, label: materializeStampLabel(st.stampLabel || 'Approved', useStore.getState().author, useLang.getState().lang) });
        break;
      case 'text': {
        const a: Annotation = { ...base(tool), type: 'text', rect, rot: geom.rotation, text: '', fontSize: st.fontSize, border: false };
        store.addAnnotation(index, a);
        store.setTool('select');
        store.select({ pageId, id: a.id });
        store.setEditing(a.id);
        break;
      }
    }
  }

  // ------------------------------------------------------------ picking
  /** The last pick: where it was, what was under the pointer, and whether a click there goes to the next one. */
  const pick = useRef<{ client: Pt; ids: string[]; cycle: boolean } | null>(null);
  const [hint, setHint] = useState<{ at: Pt; text: string } | null>(null);
  const hintTimer = useRef(0);
  const showHint = (e: { clientX: number; clientY: number }, i: number, n: number) => {
    window.clearTimeout(hintTimer.current);
    setHint({ at: viewPt(e), text: `${i + 1} / ${n}` });
    hintTimer.current = window.setTimeout(() => setHint(null), 1400);
  };
  useEffect(() => () => window.clearTimeout(hintTimer.current), []);

  /**
   * Select (and start moving) the annotation under the pointer. Overlapping ones: the
   * selected one stays picked where it is hit (to drag it), a click on the same spot
   * without moving goes to the next one underneath, Alt+click straight to the next.
   */
  function pickAndDrag(e: RPointerEvent | PointerEvent, hit?: Annotation): boolean {
    if (tool !== 'select' || e.button !== 0) return false;
    let cands = annotationsAt(annots, geom, viewPt(e), 5 / scale);
    if (hit && !cands.some((c) => c.id === hit.id)) cands = [hit, ...cands];
    if (!cands.length) return false;
    const sel = useStore.getState().selected;
    const cur = sel?.pageId === pageId ? cands.findIndex((c) => c.id === sel.id) : -1;
    const prev = pick.current;
    const same = !!prev && Math.hypot(e.clientX - prev.client.x, e.clientY - prev.client.y) <= 4;
    let target = cur >= 0 ? cands[cur] : cands[0];
    if (e.altKey && cands.length > 1) {
      const i = cur >= 0 ? (cur + 1) % cands.length : 1;
      target = cands[i];
      showHint(e, i, cands.length);
    }
    pick.current = { client: { x: e.clientX, y: e.clientY }, ids: cands.map((c) => c.id), cycle: !e.altKey && same && cur >= 0 && cands.length > 1 };
    startDrag(e, target, 'move');
    return true;
  }

  // Tab / Shift+Tab: the next / previous comment on the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey) return;
      // In a split view the page is in both panes: only the active one answers.
      if (!inActivePane(svgRef.current)) return;
      const s = useStore.getState();
      if (s.tool !== 'select' || !annots.length) return;
      if ((e.target as Element)?.closest?.('input, textarea, select, [contenteditable="true"], .modal, .rmenu')) return;
      const mine = s.selected?.pageId === pageId;
      if (!mine && (s.selected || s.currentPage !== index)) return;
      e.preventDefault();
      const i = mine ? annots.findIndex((a) => a.id === s.selected!.id) : -1;
      const next = annots[(i + (e.shiftKey ? -1 : 1) + annots.length + (i < 0 && e.shiftKey ? 1 : 0)) % annots.length];
      s.select({ pageId, id: next.id });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [annots, pageId, index]);

  // ------------------------------------------------------------ selecting / moving
  const startDrag = (e: RPointerEvent | PointerEvent, a: Annotation, mode: 'move' | 'resize' | 'tip') => {
    if (tool !== 'select' || e.button !== 0) return;
    e.stopPropagation();
    useStore.getState().select({ pageId, id: a.id });
    if (!editable || editing === a.id) return;
    e.preventDefault();
    svgRef.current?.setPointerCapture(e.pointerId);
    const start = viewPt(e);
    drag.current =
      mode === 'move'
        ? { mode, id: a.id, orig: a, start, moved: false }
        : mode === 'tip'
          ? { mode, id: a.id, annot: a, start, moved: false }
          : { mode, id: a.id, orig: viewBounds(a, geom), annot: a, start, moved: false };
  };

  // Pointer moves can come faster than frames: apply the latest one once per frame.
  const pendingMove = useRef<{ clientX: number; clientY: number; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean } | null>(null);
  const moveFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(moveFrame.current), []);
  function onDragMove(e: RPointerEvent) {
    pendingMove.current = { clientX: e.clientX, clientY: e.clientY, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey };
    if (moveFrame.current) return;
    moveFrame.current = requestAnimationFrame(() => {
      moveFrame.current = 0;
      const m = pendingMove.current;
      if (m && drag.current) applyDragMove(m);
    });
  }

  function applyDragMove(e: { clientX: number; clientY: number; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) {
    const d = drag.current!;
    const p = viewPt(e);
    if (!d.moved) {
      if (Math.abs(p.x - d.start.x) + Math.abs(p.y - d.start.y) < 2) return;
      useStore.getState().checkpoint();
      d.moved = true;
    }
    const store = useStore.getState();
    if (d.mode === 'tip') {
      // The arrow's tip snaps like any point placed on the page.
      store.updateAnnotation(pageId, d.id, { callout: viewToPdf(geom, snapPagePoint(index, geom, p, scale, e, { annotation: d.id })) }, { history: false });
      return;
    }
    if (d.mode === 'move') {
      // Its edges or middle line up with guides, the grid and other objects nearby.
      const b = viewBounds(d.orig, geom);
      const shift = snapMovedBox(index, geom, { ...b, left: b.left + p.x - d.start.x, top: b.top + p.y - d.start.y }, scale, e, { annotation: d.id });
      p.x += shift.x;
      p.y += shift.y;
      const a0 = viewToPdf(geom, d.start);
      const a1 = viewToPdf(geom, p);
      const patch = translatePatch(d.orig, a1.x - a0.x, a1.y - a0.y);
      // A callout's box moves, its arrow keeps pointing where it did.
      if (d.orig.type === 'text') delete (patch as { callout?: Pt }).callout;
      store.updateAnnotation(pageId, d.id, patch, { history: false });
    } else {
      // The corner being dragged lines up with guides, the grid and other objects nearby.
      const corner = snapPagePoint(index, geom, { x: d.orig.left + d.orig.width + p.x - d.start.x, y: d.orig.top + d.orig.height + p.y - d.start.y }, scale, e, { annotation: d.id });
      p.x = corner.x - d.orig.left - d.orig.width + d.start.x;
      p.y = corner.y - d.orig.top - d.orig.height + d.start.y;
      const v = { ...d.orig, width: d.orig.width + p.x - d.start.x, height: d.orig.height + p.y - d.start.y };
      // Pictures, signatures and stamps keep their proportions (Shift: freely); shapes and
      // text boxes the other way round, as usual.
      const keepRatio = KEEP_RATIO.has(d.annot.type) !== e.shiftKey;
      if (keepRatio && d.orig.width > 0 && d.orig.height > 0) {
        const k = Math.max(v.width / d.orig.width, v.height / d.orig.height, 4 / Math.min(d.orig.width, d.orig.height));
        v.width = d.orig.width * k;
        v.height = d.orig.height * k;
      }
      store.updateAnnotation(pageId, d.id, resizePatch(geom, v), { history: false });
    }
  }

  const onDoubleClick = (a: Annotation) => {
    if (a.type === 'text' && editable) {
      useStore.getState().armCheckpoint();
      useStore.getState().setEditing(a.id);
    } else if (hasPopup(a)) {
      // The comment's popup, with the cursor in its text.
      setPopupOpen(pageId, a.id, true, { focus: true });
    }
  };

  const pickAndDragRef = useRef(pickAndDrag);
  pickAndDragRef.current = pickAndDrag;

  // Clicking empty page space in select mode clears the selection.
  useEffect(() => {
    if (!svgRef.current) return;
    const page = svgRef.current.parentElement!;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element;
      // Near a thin line or an unfilled shape's outline (the browser only counts its exact pixels).
      if (useStore.getState().tool === 'select' && !target.closest('.annot, .selection, .widget, .pdf-link, input, textarea, select, button') && pickAndDragRef.current(e)) return;
      if (useStore.getState().tool === 'select' && !target.closest('.annot')) {
        const s = useStore.getState();
        if (s.selected?.pageId === pageId) s.select(null);
        if (s.selectedField && !(e.target as Element).closest('.field-box')) useStore.setState({ selectedField: null });
      }
    };
    page.addEventListener('pointerdown', onDown);
    // Escape abandons a partly drawn polygon/polyline/cloud, or a move/resize in progress.
    const onCancel = () => {
      endSnap();
      erasing.current = null;
      setDraft(null);
      lastClick.current = null;
      const d = drag.current;
      drag.current = null;
      pendingMove.current = null;
      if (d?.moved) {
        const s = useStore.getState();
        s.updateAnnotation(pageId, d.id, d.mode === 'move' ? d.orig : d.annot, { history: false });
        // The undo point taken when the drag began is not needed any more.
        useStore.setState({ past: s.past.slice(0, -1) });
      }
    };
    window.addEventListener('awesome-pdf:cancel-draft', onCancel);
    return () => {
      page.removeEventListener('pointerdown', onDown);
      window.removeEventListener('awesome-pdf:cancel-draft', onCancel);
    };
  }, [pageId]);

  // Starting another tool or leaving the page abandons a partly drawn shape.
  useEffect(() => {
    if (draft?.kind === 'path' && !PATH_TOOLS.includes(tool)) {
      setDraft(null);
      lastClick.current = null;
    }
  }, [tool, draft?.kind]);

  const pageHits = hits.map((h, i) => ({ h, i })).filter(({ h }) => h.page === index);
  const S = scale;

  return (
    <svg
      ref={svgRef}
      className={`annot-layer ${drawing ? 'drawing' : ''} tool-${tool}`}
      width={width}
      height={height}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      style={tool === 'eraser' && drawing ? { cursor: 'none' } : undefined}
      onPointerLeave={() => {
        setHover(null);
        if (!drag.current && !draft) endSnap();
      }}
      onDoubleClick={(e) => {
        // Here, not on the comment: the layer holds the pointer from the first click (dragging).
        if (tool !== 'select') return;
        const under = annotationsAt(annots, geom, viewPt(e), 5 / scale);
        const a = under.find((x) => x.id === useStore.getState().selected?.id) ?? under[0];
        if (a) onDoubleClick(a);
      }}
    >
      {pageHits.map(({ h, i }) => {
        const v = pdfRectToView(geom, h.rect);
        return <rect key={`hit${i}`} className={`search-hit ${i === hitIndex ? 'current' : ''}`} x={v.left * S} y={v.top * S} width={v.width * S} height={v.height * S} />;
      })}
      {spellIssues.map((h, i) => {
        if (h.page !== index || !h.rect) return null;
        const v = pdfRectToView(geom, h.rect);
        return i === spellIndex
          ? <rect key={`spell${h.key}`} className="spell-hit" x={v.left * S} y={v.top * S} width={v.width * S} height={v.height * S} />
          : <line key={`spell${h.key}`} className="spell-mark" x1={v.left * S} x2={(v.left + v.width) * S} y1={(v.top + v.height) * S - 1} y2={(v.top + v.height) * S - 1} />;
      })}
      {annots.map((a) => (
        <g
          key={a.id}
          className={`annot annot-${a.type}`}
          onPointerDown={(e) => pickAndDrag(e, a)}
        >
          <AnnotShape a={a} pageId={pageId} geom={geom} scale={S} editing={editing === a.id} />
          {a.comment || a.type === 'note' || a.replies?.length ? (
            <title>{[`${a.author}: ${a.type === 'note' ? a.text : a.comment ?? ''}`, ...(a.replies ?? []).map((r) => `↳ ${r.author}: ${r.text}`)].join('\n')}</title>
          ) : null}
        </g>
      ))}
      {selected && <Selection a={annots.find((a) => a.id === selected)} geom={geom} scale={S} onResize={startDrag} />}
      {draft && <DraftShape draft={draft} tool={tool} scale={S} />}
      {hint && (
        <g className="pick-hint" transform={`translate(${hint.at.x * S + 12},${hint.at.y * S + 14})`}>
          <rect width={hint.text.length * 7 + 12} height={20} rx={10} />
          <text x={6} y={14}>{hint.text}</text>
        </g>
      )}
      {tool === 'stamp' && drawing && hover && !draft && <StampPreview at={hover} scale={S} pending={pending} geom={geom} />}
      {tool === 'eraser' && drawing && hover && <circle className="eraser-ring" cx={hover.x * S} cy={hover.y * S} r={(styleFor('eraser').width / 2) * S} fill="rgba(255,255,255,0.35)" stroke="#555" strokeWidth={1} strokeDasharray="3 2" pointerEvents="none" />}
    </svg>
  );
});

/** The stamp hanging on the pointer: a custom image stamp or the current text stamp. */
function StampPreview({ at, scale: S, pending, geom }: { at: Pt; scale: number; pending: ReturnType<typeof usePendingStamp.getState>['stamp']; geom: PageGeom }) {
  if (pending) {
    const { width: w, height: h } = stampViewSize(pending, viewSize(geom));
    return <image className="stamp-preview" href={pending.src} x={(at.x - w / 2) * S} y={(at.y - h / 2) * S} width={w * S} height={h * S} preserveAspectRatio="none" />;
  }
  // Same drawing as a placed stamp (see AnnotShape), at the default size.
  const st = styleFor('stamp');
  const [w, h] = [160, 50];
  const label = materializeStampLabel(st.stampLabel || 'Approved', useStore.getState().author, useLang.getState().lang).toUpperCase();
  let size = h * 0.55;
  const est = label.length * size * 0.68;
  if (est > w * 0.9) size *= (w * 0.9) / est;
  const left = at.x - w / 2;
  const top = at.y - h / 2;
  return (
    <g className="stamp-preview" transform={`scale(${S})`}>
      <rect x={left} y={top} width={w} height={h} fill="transparent" stroke={st.color} strokeWidth={3} />
      <text x={at.x} y={at.y + size * 0.35} fill={st.color} fontSize={size} fontFamily={FONT} fontWeight="bold" textAnchor="middle">{label}</text>
    </g>
  );
}

/** A measurement's value on a light background, readable over a busy drawing. */
function MeasureLabel({ kind, value, unit, at, color, S }: { kind: MeasureKind; value: number; unit: MeasureUnit; at: Pt; color: string; S: number }) {
  const lang = useLang((l) => l.lang);
  const text = formatMeasure(kind, value, unit, lang);
  const size = Math.max(9, 9 * S);
  const w = text.length * size * 0.56 + size * 0.8;
  return (
    <g className="measure-label" pointerEvents="none">
      <rect x={at.x - w / 2} y={at.y - size * 0.9} width={w} height={size * 1.5} rx={size * 0.25} fill="#ffffff" fillOpacity={0.88} stroke={color} strokeWidth={0.75} />
      <text x={at.x} y={at.y + size * 0.15} fill={color} stroke="none" fontSize={size} fontFamily={FONT} textAnchor="middle" dominantBaseline="middle">{text}</text>
    </g>
  );
}

/** Short ticks across both ends of a distance line, as on dimension lines. */
function endTicks(a: Pt, b: Pt, len: number): string {
  const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const nx = (-(b.y - a.y) / l) * len;
  const ny = ((b.x - a.x) / l) * len;
  return `M${a.x - nx},${a.y - ny} L${a.x + nx},${a.y + ny} M${b.x - nx},${b.y - ny} L${b.x + nx},${b.y + ny}`;
}

function constrain(start: Pt, p: Pt, tool: Tool): Pt {
  const dx = p.x - start.x;
  const dy = p.y - start.y;
  if (tool === 'line' || tool === 'arrow' || tool === 'measureDistance') {
    // Snap to multiples of 45°.
    const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const len = Math.hypot(dx, dy);
    return { x: start.x + Math.cos(ang) * len, y: start.y + Math.sin(ang) * len };
  }
  const m = Math.max(Math.abs(dx), Math.abs(dy));
  return { x: start.x + Math.sign(dx) * m, y: start.y + Math.sign(dy) * m };
}

/** Drop points closer than 1pt to their predecessor to keep ink paths small. */
function simplify(points: Pt[]): Pt[] {
  const out = [points[0]];
  for (const p of points.slice(1)) {
    const q = out[out.length - 1];
    if (Math.hypot(p.x - q.x, p.y - q.y) >= 1) out.push(p);
  }
  if (out.length === 1) out.push(points[points.length - 1]);
  return out;
}

function arrowHead(x1: number, y1: number, x2: number, y2: number, len: number): string {
  const ang = Math.atan2(y2 - y1, x2 - x1);
  const pts = [-1, 1].map((s) => {
    const t = ang + Math.PI + s * (Math.PI / 7);
    return `${x2 + Math.cos(t) * len},${y2 + Math.sin(t) * len}`;
  });
  return `M${pts[0]} L${x2},${y2} L${pts[1]}`;
}

/** SVG path of the scalloped preview for the cloud tool (same geometry as the PDF appearance). */
function cloudPreviewPath(points: Pt[], S: number, width: number): string {
  const scaled = points.map((p) => ({ x: p.x * S, y: p.y * S }));
  const segs = cloudEdges(scaled, cloudRadius(width) * S, true);
  if (!segs.length) return '';
  let d = `M${segs[0].a.x},${segs[0].a.y}`;
  for (const s of segs) d += ` Q${s.c.x},${s.c.y} ${s.b.x},${s.b.y}`;
  return `${d} Z`;
}

function DraftShape({ draft, tool, scale: S }: { draft: NonNullable<Draft>; tool: Tool; scale: number }) {
  const st = styleFor(tool);
  if (draft.kind === 'ink') {
    return <polyline className="draft" points={draft.points.map((p) => `${p.x * S},${p.y * S}`).join(' ')} fill="none" stroke={st.color} strokeWidth={st.width * S} strokeLinecap="round" strokeLinejoin="round" opacity={st.opacity} />;
  }
  if (draft.kind === 'path') {
    const pts = draft.points.map((p) => `${p.x * S},${p.y * S}`);
    const closed = tool !== 'polyline' && tool !== 'measurePerimeter';
    const d = pts.length < 2 ? '' : closed
      ? `M${pts[0]} L${pts.slice(1).join(' L')} Z`
      : `M${pts[0]} L${pts.slice(1).join(' L')}`;
    const preview = tool === 'cloud' && pts.length > 1 ? cloudPreviewPath(draft.points, S, st.width) : null;
    return (
      <g className="draft" opacity={st.opacity}>
        {d && <path d={preview ?? d} fill={st.fill ?? 'none'} stroke={st.color} strokeWidth={st.width * S} strokeLinecap="round" strokeLinejoin="round" />}
        {draft.points.map((p, i) => (
          <circle key={i} cx={p.x * S} cy={p.y * S} r={2.5} fill={st.color} />
        ))}
        {(tool === 'measurePerimeter' || tool === 'measureArea') && draft.points.length > 1 && (() => {
          // View space at scale 1 is in points: the value can be shown while drawing.
          const kind = tool === 'measureArea' ? 'area' : 'perimeter';
          const scale = useStore.getState().measureScale;
          return <MeasureLabel kind={kind} value={measuredValue(kind, draft.points, scale)} unit={scale.unit} at={labelAnchor(kind, draft.points.map((p) => ({ x: p.x * S, y: p.y * S })))} color={st.color} S={S} />;
        })()}
      </g>
    );
  }
  const { start, end } = draft;
  if (tool === 'measureDistance') {
    const scale = useStore.getState().measureScale;
    const a = { x: start.x * S, y: start.y * S };
    const b = { x: end.x * S, y: end.y * S };
    return (
      <g className="draft" stroke={st.color} strokeWidth={st.width * S} strokeLinecap="round" fill="none">
        <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
        <path d={endTicks(a, b, 5 * S)} />
        <MeasureLabel kind="distance" value={measuredValue('distance', [start, end], scale)} unit={scale.unit} at={labelAnchor('distance', [a, b])} color={st.color} S={S} />
      </g>
    );
  }
  if (tool === 'callout') {
    // The arrow from where it points to where the box goes.
    return (
      <g className="draft" stroke={st.color} strokeWidth={CALLOUT_WIDTH * S} fill="none">
        <line x1={start.x * S} y1={start.y * S} x2={end.x * S} y2={end.y * S} />
        <path d={arrowHead(end.x * S, end.y * S, start.x * S, start.y * S, 7 * S)} />
      </g>
    );
  }
  if (tool === 'line' || tool === 'arrow') {
    return (
      <g className="draft" stroke={st.color} strokeWidth={st.width * S} strokeLinecap="round" fill="none">
        <line x1={start.x * S} y1={start.y * S} x2={end.x * S} y2={end.y * S} />
        {tool === 'arrow' && <path d={arrowHead(start.x * S, start.y * S, end.x * S, end.y * S, Math.max(8, st.width * 4) * S)} />}
      </g>
    );
  }
  const r = rectFromPoints(start, end);
  const props = { x: r.x * S, y: r.y * S, width: r.w * S, height: r.h * S };
  if (tool === 'ellipse') {
    return <ellipse className="draft" cx={(r.x + r.w / 2) * S} cy={(r.y + r.h / 2) * S} rx={(r.w / 2) * S} ry={(r.h / 2) * S} fill={st.fill ?? 'none'} stroke={st.color} strokeWidth={st.width * S} />;
  }
  return <rect className="draft draft-box" {...props} fill={tool === 'rect' ? st.fill ?? 'none' : 'rgba(30,136,229,0.08)'} stroke={tool === 'rect' ? st.color : '#1e88e5'} strokeWidth={tool === 'rect' ? st.width * S : 1} strokeDasharray={tool === 'rect' ? undefined : '4 3'} />;
}

/** Annotations whose proportions resizing keeps unless Shift is held. */
const KEEP_RATIO = new Set<Annotation['type']>(['image', 'stamp']);

function Selection({ a, geom, scale: S, onResize }: { a?: Annotation; geom: PageGeom; scale: number; onResize: (e: RPointerEvent, a: Annotation, mode: 'move' | 'resize' | 'tip') => void }) {
  if (!a) return null;
  const v = viewBounds(a, geom);
  const pad = 3;
  return (
    <g className="selection">
      <rect x={v.left * S - pad} y={v.top * S - pad} width={v.width * S + 2 * pad} height={v.height * S + 2 * pad} />
      {hasRect(a) && (
        <rect className="handle annot" x={(v.left + v.width) * S - 5} y={(v.top + v.height) * S - 5} width={10} height={10} onPointerDown={(e) => onResize(e, a, 'resize')} />
      )}
      {a.type === 'text' && a.callout && (() => {
        const tip = pdfToView(geom, a.callout);
        return <circle className="handle annot callout-tip" cx={tip.x * S} cy={tip.y * S} r={5} style={{ cursor: 'crosshair' }} onPointerDown={(e) => onResize(e, a, 'tip')} />;
      })()}
    </g>
  );
}

const FONT = "'Noto Sans', 'Noto Sans Symbols 2', sans-serif";

// Memoised: while one annotation is dragged, the others on the page need not be redrawn.
const AnnotShape = memo(function AnnotShape({ a, pageId, geom, scale: S, editing }: { a: Annotation; pageId: string; geom: PageGeom; scale: number; editing: boolean }) {
  const view = (p: Pt) => {
    const v = pdfToView(geom, p);
    return { x: v.x * S, y: v.y * S };
  };
  switch (a.type) {
    case 'highlight':
      return (
        <g opacity={a.opacity} style={{ mixBlendMode: 'multiply' }}>
          {a.rects.map((r, i) => {
            const v = pdfRectToView(geom, r);
            return <rect key={i} x={v.left * S} y={v.top * S} width={v.width * S} height={v.height * S} fill={a.color} />;
          })}
        </g>
      );
    case 'underline':
    case 'strikeout': {
      const fg = frameGeom(geom, a.rot);
      return (
        <g opacity={a.opacity} stroke={a.color} transform={`matrix(${frameMatrix(geom, fg, S).join(' ')})`}>
          {a.rects.map((r, i) => {
            const v = pdfRectToView(fg, r);
            const y = a.type === 'underline' ? v.top + v.height * 0.94 : v.top + v.height * 0.55;
            return (
              <g key={i}>
                <rect x={v.left} y={v.top} width={v.width} height={v.height} fill="transparent" stroke="none" />
                <line x1={v.left} x2={v.left + v.width} y1={y} y2={y} strokeWidth={Math.max(0.8, v.height * 0.07)} />
              </g>
            );
          })}
        </g>
      );
    }
    case 'ink':
      return (
        <g opacity={a.opacity}>
          {a.paths.map((path, i) => (
            <polyline key={i} points={path.map((p) => { const v = view(p); return `${v.x},${v.y}`; }).join(' ')} fill="none" stroke={a.color} strokeWidth={a.width * S} strokeLinecap="round" strokeLinejoin="round" />
          ))}
          {/* Wider invisible stroke makes thin lines easier to click. */}
          {a.paths.map((path, i) => (
            <polyline key={`hit${i}`} points={path.map((p) => { const v = view(p); return `${v.x},${v.y}`; }).join(' ')} fill="none" stroke="transparent" strokeWidth={Math.max(8, a.width * S)} />
          ))}
        </g>
      );
    case 'rect':
    case 'ellipse': {
      const v = pdfRectToView(geom, a.rect);
      const common = { stroke: a.color, strokeWidth: a.width * S, fill: a.fill ?? 'transparent', opacity: a.opacity };
      return a.type === 'rect' ? (
        <rect x={v.left * S} y={v.top * S} width={v.width * S} height={v.height * S} {...common} />
      ) : (
        <ellipse cx={(v.left + v.width / 2) * S} cy={(v.top + v.height / 2) * S} rx={(v.width / 2) * S} ry={(v.height / 2) * S} {...common} />
      );
    }
    case 'line':
    case 'arrow': {
      const p1 = view(a.p1);
      const p2 = view(a.p2);
      return (
        <g stroke={a.color} strokeWidth={a.width * S} strokeLinecap="round" fill="none" opacity={a.opacity}>
          <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} />
          <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke="transparent" strokeWidth={Math.max(8, a.width * S)} />
          {a.type === 'arrow' && <path d={arrowHead(p1.x, p1.y, p2.x, p2.y, Math.max(8, a.width * 4) * S)} />}
          {a.measure && <path d={endTicks(p1, p2, 5 * S)} />}
          {a.measure && <MeasureLabel kind="distance" value={measuredValue('distance', [a.p1, a.p2], a.measure.scale)} unit={a.measure.scale.unit} at={labelAnchor('distance', [p1, p2])} color={a.color} S={S} />}
        </g>
      );
    }
    case 'polygon':
    case 'polyline': {
      const pts = a.vertices.map(view);
      const points = pts.map((v) => `${v.x},${v.y}`).join(' ');
      // A polyline stays open.
      const Shape = a.type === 'polyline' ? 'polyline' : 'polygon';
      const m = a.measure;
      return (
        <g opacity={a.opacity}>
          <Shape points={points} fill={a.type === 'polyline' ? 'none' : a.fill ?? 'none'} stroke={a.color} strokeWidth={a.width * S} strokeLinecap="round" strokeLinejoin="round" />
          <Shape points={points} fill="none" stroke="transparent" strokeWidth={Math.max(8, a.width * S)} />
          {m && <MeasureLabel kind={m.kind} value={measuredValue(m.kind, a.vertices, m.scale)} unit={m.scale.unit} at={labelAnchor(m.kind, pts)} color={a.color} S={S} />}
        </g>
      );
    }
    case 'cloud': {
      const segs = cloudEdges(a.vertices.map(view), cloudRadius(a.width) * S, true);
      if (!segs.length) return null;
      let d = `M${segs[0].a.x},${segs[0].a.y}`;
      for (const s of segs) d += ` Q${s.c.x},${s.c.y} ${s.b.x},${s.b.y}`;
      return (
        <g opacity={a.opacity}>
          <path d={`${d} Z`} fill={a.fill ?? 'none'} stroke={a.color} strokeWidth={a.width * S} strokeLinecap="round" strokeLinejoin="round" />
          <path d={`${d} Z`} fill="none" stroke="transparent" strokeWidth={Math.max(8, a.width * S)} />
        </g>
      );
    }
    case 'text': {
      // Another program's box, unchanged: its own drawing (drawn in the page's user space, like
      // in the file); editing shows the text, and any change makes it drawn anew.
      if (!editing && keepsAppearance(a)) return <ForeignStamp a={{ ...a, rot: 0 }} geom={geom} scale={S} />;
      const fg = frameGeom(geom, a.rot);
      const v = pdfRectToView(fg, a.rect);
      const box = (
        <g transform={`matrix(${frameMatrix(geom, fg, S).join(' ')})`}>
          <foreignObject x={v.left} y={v.top} width={v.width} height={v.height} opacity={a.opacity}>
            <TextBox a={a} pageId={pageId} scale={1} editing={editing} />
          </foreignObject>
        </g>
      );
      const line = a.callout ? calloutLine(a.rect, a.callout) : [];
      if (!line.length) return box;
      // A callout: the line and its arrow, drawn as in the saved file (see appearance).
      const pts = line.map(view).map((q) => `${q.x},${q.y}`).join(' ');
      const head = [calloutArrow(line[1], line[0], CALLOUT_WIDTH)[0], line[0], calloutArrow(line[1], line[0], CALLOUT_WIDTH)[1]].map(view).map((q) => `${q.x},${q.y}`).join(' ');
      return (
        <g>
          <g opacity={a.opacity} fill="none" stroke={a.color} strokeWidth={CALLOUT_WIDTH * S} strokeLinejoin="round">
            <polyline points={pts} />
            <polyline points={head} />
            <polyline points={pts} stroke="transparent" strokeWidth={8} />
          </g>
          {box}
        </g>
      );
    }
    case 'note': {
      const p = view(a.at);
      const s = NOTE_SIZE * S;
      return (
        <g transform={`translate(${p.x},${p.y}) scale(${s / 24})`}>
          <path d="M3 3h18v14H8l-5 4z" fill={a.color} stroke="#5d4037" strokeWidth={1.2} strokeLinejoin="round" />
          <path d="M7 8h10M7 12h7" stroke="#5d4037" strokeWidth={1.2} />
        </g>
      );
    }
    case 'image': {
      const fg = frameGeom(geom, a.rot);
      const v = pdfRectToView(fg, a.rect);
      return (
        <g transform={`matrix(${frameMatrix(geom, fg, S).join(' ')})`}>
          <image href={a.src} x={v.left} y={v.top} width={v.width} height={v.height} preserveAspectRatio="none" opacity={a.opacity} />
        </g>
      );
    }
    case 'stamp': {
      if (a.appearance) return <ForeignStamp a={a} geom={geom} scale={S} />;
      const fg = frameGeom(geom, a.rot);
      const v = pdfRectToView(fg, a.rect);
      const label = a.label.toUpperCase();
      let size = v.height * 0.55;
      const est = label.length * size * 0.68;
      if (est > v.width * 0.9) size *= (v.width * 0.9) / est;
      return (
        <g opacity={a.opacity} transform={`matrix(${frameMatrix(geom, fg, S).join(' ')})`}>
          <rect x={v.left} y={v.top} width={v.width} height={v.height} fill="transparent" stroke={a.color} strokeWidth={3} />
          <text x={v.left + v.width / 2} y={v.top + v.height / 2 + size * 0.35} fill={a.color} fontSize={size} fontFamily={FONT} fontWeight="bold" textAnchor="middle">
            {label}
          </text>
        </g>
      );
    }
    case 'redact': {
      const v = pdfRectToView(geom, a.rect);
      return <rect className="redact-mark" x={v.left * S} y={v.top * S} width={v.width * S} height={v.height * S} />;
    }
  }
});

/** A stamp or text box made by another program: its own drawing (rendered once), placed in the rect. */
function ForeignStamp({ a, geom, scale }: { a: Extract<Annotation, { type: 'stamp' | 'text' }>; geom: PageGeom; scale: number }) {
  const url = useAppearanceImage(a.appearance);
  const fg = frameGeom(geom, a.rot);
  const v = pdfRectToView(fg, a.rect);
  return (
    <g opacity={a.opacity} transform={`matrix(${frameMatrix(geom, fg, scale).join(' ')})`}>
      {/* Transparent while rendering, so it can already be picked up. */}
      <rect x={v.left} y={v.top} width={v.width} height={v.height} fill="transparent" />
      {url && <image href={url} x={v.left} y={v.top} width={v.width} height={v.height} preserveAspectRatio="none" />}
    </g>
  );
}

function TextBox({ a, pageId, scale, editing }: { a: Extract<Annotation, { type: 'text' }>; pageId: string; scale: number; editing: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const lang = useDocLang();
  const t = useT();
  const style = {
    fontSize: a.fontSize * scale,
    color: a.color,
    fontFamily: FONT,
    lineHeight: 1.2,
    padding: 4 * scale,
    border: a.border ? `${scale}px solid ${a.color}` : undefined,
    // A callout covers what is under its box (as in Acrobat and PDF-XChange), so it can be read.
    background: a.callout ? '#ffffff' : undefined,
  };
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);
  if (!editing) {
    return (
      <div className={`textbox ${a.text ? '' : 'empty'}`} style={style}>
        {a.text || t('Double-click to edit')}
      </div>
    );
  }
  const finish = () => {
    const s = useStore.getState();
    if (s.editing === a.id) s.setEditing(null);
  };
  return (
    <textarea
      ref={ref}
      className="textbox editing"
      style={style}
      value={a.text}
      spellCheck
      lang={lang}
      onPointerDown={(e) => e.stopPropagation()}
      onChange={(e) => {
        useStore.getState().updateAnnotation(pageId, a.id, { text: e.target.value }, { history: false });
      }}
      onBlur={finish}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') (e.target as HTMLTextAreaElement).blur();
      }}
    />
  );
}
