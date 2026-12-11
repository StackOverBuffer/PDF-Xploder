import type { Measure } from './measure';

/** A point in PDF user space (origin bottom-left, y up, units = points). */
export interface Pt {
  x: number;
  y: number;
}

/** An axis-aligned rectangle in PDF user space; (x, y) is the lower-left corner. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Page geometry needed to map between PDF user space and on-screen view space. */
export interface PageGeom {
  /** Visible page box [x0, y0, x1, y1] in user space (crop box). */
  view: [number, number, number, number];
  /** Displayed rotation in degrees, one of 0/90/180/270 (page rotation plus view rotation). */
  rotation: number;
  /** The page's own /Rotate when the view is rotated on top of it. */
  pageRotation?: number;
}

/** An answer to a comment, in its thread (a /Text annotation with /IRT in the file). */
export interface Reply {
  id: string;
  author: string;
  text: string;
  createdAt: number;
}

/** The review states of a comment, as Acrobat's StateModel 'Review' knows them. */
export type ReviewStatus = 'Accepted' | 'Rejected' | 'Cancelled' | 'Completed' | 'Reopened';

/** One review status change: who set which state when ('None' clears the status). */
export interface StatusEntry {
  id: string;
  state: ReviewStatus | 'None';
  author: string;
  at: number;
}

/**
 * An imported annotation's own dictionary keys, in PDF syntax, and (when our drawing
 * would differ) its own appearance. Written back as they were while the annotation is
 * unchanged (`of` is the model at import), so a save keeps what the model does not hold.
 */
export interface ForeignKeys {
  keys: Record<string, string>;
  of: string;
  /** Its drawing as a one-page PDF (base64), shown in `rect`. */
  ap?: string;
  rect?: Rect;
}

interface AnnotBase {
  id: string;
  color: string;
  opacity: number;
  author: string;
  createdAt: number;
  /** Review status, stored as a /State reply annotation in the file — see annotIO. */
  status?: ReviewStatus;
  /** Every status change, oldest first, as the file's /State replies hold it. */
  statusLog?: StatusEntry[];
  /** The annotation as another program (or an earlier save) wrote it — see foreignKeys. */
  foreign?: ForeignKeys;
  /** Optional comment attached to any annotation. */
  comment?: string;
  /** The title other editors give a comment (/Subj, e.g. a stamp's name), kept as is. */
  subject?: string;
  /** Answers to the comment, oldest first. */
  replies?: Reply[];
  /** The comment's popup window on the page (a /Popup annotation in the file). */
  popup?: PopupState;
}

/**
 * A popup window showing a comment's text on the page. `rect` is in user space with the
 * size in points at 100 % (popups keep their size when zooming, like /NoZoom); missing
 * until it is first placed.
 */
export interface PopupState {
  open: boolean;
  rect?: Rect;
}

/**
 * Annotations whose content has an "up" direction (text, stamps, images, text
 * markup) remember the page rotation they were created at, so they turn with
 * the page like any other page content.
 */
interface Oriented {
  rot?: number;
}

export type TextMarkupKind = 'highlight' | 'underline' | 'strikeout';

export interface TextMarkupAnnot extends AnnotBase, Oriented {
  type: TextMarkupKind;
  rects: Rect[];
  /** The text that was marked, if known. */
  text?: string;
}

export interface InkAnnot extends AnnotBase {
  type: 'ink';
  paths: Pt[][];
  width: number;
}

export interface ShapeAnnot extends AnnotBase {
  type: 'rect' | 'ellipse';
  rect: Rect;
  width: number;
  fill: string | null;
}

export interface LineAnnot extends AnnotBase {
  type: 'line' | 'arrow';
  p1: Pt;
  p2: Pt;
  width: number;
  /** A distance measurement (Measure tools). */
  measure?: Measure;
}

/** Polygon (closed), polyline (open) and cloud (closed, scalloped border). */
export interface PolygonAnnot extends AnnotBase {
  type: 'polygon' | 'polyline' | 'cloud';
  vertices: Pt[];
  width: number;
  fill: string | null;
  /** A perimeter (polyline) or area (polygon) measurement. */
  measure?: Measure;
}

export interface TextBoxAnnot extends AnnotBase, Oriented {
  type: 'text';
  rect: Rect;
  text: string;
  fontSize: number;
  border: boolean;
  /**
   * A callout: where its arrow points (user space). The line runs from there to the box
   * (see lib/callout); saved as /IT /FreeTextCallout with /CL.
   */
  callout?: Pt;
  /**
   * A text box made by another program: its own drawing, as a one-page PDF (base64).
   * While the box is unchanged it is drawn with it, on screen and when saving, so its
   * font and layout stay as they were; once edited it is drawn anew (see appearanceOf).
   */
  appearance?: string;
  /** The state of the box the appearance shows (textBoxKey). */
  appearanceOf?: string;
}

export interface NoteAnnot extends AnnotBase {
  type: 'note';
  /** Top-left anchor of the note icon. */
  at: Pt;
  text: string;
}

export interface ImageAnnot extends AnnotBase, Oriented {
  type: 'image';
  rect: Rect;
  /** PNG or JPEG data URL. */
  src: string;
  /** Signatures are images too; this only affects labelling in the UI. */
  signature?: boolean;
}

export interface StampAnnot extends AnnotBase, Oriented {
  type: 'stamp';
  rect: Rect;
  label: string;
  /** Fill & Sign mark drawn as a vector glyph instead of the boxed label. */
  kind?: 'check' | 'cross';
  /**
   * A stamp made by another program: its own drawing, as a one-page PDF (base64)
   * that is drawn into the rect, on screen and when saving. Without it the label is drawn.
   */
  appearance?: string;
  /** The stamp's /Name in that program (kept for round trips). */
  name?: string;
}

export interface RedactAnnot extends AnnotBase {
  type: 'redact';
  rect: Rect;
}

export type Annotation =
  | TextMarkupAnnot
  | InkAnnot
  | ShapeAnnot
  | LineAnnot
  | PolygonAnnot
  | TextBoxAnnot
  | NoteAnnot
  | ImageAnnot
  | StampAnnot
  | RedactAnnot;

export type AnnotType = Annotation['type'];

export type Tool =
  /** Select and move comments ("Edit comments"). */
  | 'select'
  /** Select page text only; comments are not picked up. */
  | 'selectText'
  | 'hand'
  /** Drag a box to copy that part of the page as an image. */
  | 'snapshot'
  /** Click to zoom in (Alt+click out), drag a box to zoom to it. */
  | 'zoom'
  | 'highlight'
  | 'underline'
  | 'strikeout'
  | 'ink'
  /** Rub out parts of pencil drawings. */
  | 'eraser'
  | 'rect'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'polygon'
  | 'polyline'
  | 'cloud'
  | 'text'
  /** A text box with an arrow: press where it points, drag to where the text goes. */
  | 'callout'
  | 'note'
  | 'stamp'
  /** Fill & Sign: a one-click vector mark (check or cross). */
  | 'signCheck'
  | 'signCross'
  /** Fill & Sign: a text box with today's date. */
  | 'signDate'
  /** Fill & Sign: the saved initials image. */
  | 'signInitials'
  | 'redact'
  /** Drag a box for a visible digital signature. */
  | 'sign'
  /** Form design: drag a box to create a field of that kind. */
  | 'fieldText'
  | 'fieldCheckbox'
  | 'fieldDropdown'
  | 'fieldList'
  | 'fieldRadio'
  | 'fieldDate'
  | 'fieldImage'
  /** Fill & Sign › Placeholder: a box for whoever receives the file to sign or fill in (a form field). */
  | 'placeholderSignature'
  | 'placeholderInitials'
  | 'placeholderDate'
  | 'placeholderName'
  /** Page content: select and edit objects; add text and shapes as content. */
  | 'content'
  | 'contentText'
  | 'contentRect'
  | 'contentEllipse'
  | 'contentLine'
  /** Measure tools: distance (drag), perimeter and area (click the points, double-click to finish). */
  | 'measureDistance'
  | 'measurePerimeter'
  | 'measureArea';

export const NOTE_SIZE = 20;
