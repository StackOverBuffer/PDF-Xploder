/**
 * The check every save runs before the new file replaces the old one: read the new file
 * back with pdf.js (a different PDF reader than pdf-lib, which wrote it) and compare it with
 * the document in the editor. It must open, have the same number of pages, and keep the
 * comments and form fields. A file that fails is not written over the original.
 *
 * pdf.js reads the new file in pieces (openPdfInPieces): only what the check looks at, not a
 * full copy. For a 300 MB scan a copy would be the biggest single cost of saving.
 */
import { closePdf, openPdfInPieces, PasswordCancelled, type PDFDocumentProxy } from './pdfjs';

export interface SaveExpectation {
  /** Pages the document has in the editor. */
  pages: number;
  /** Comments the editor writes on each page (by page index). */
  commentsPerPage: number[];
  /** Names of the form fields the document has. */
  fields: string[];
  /** Passwords the new file may need to open (the user password it was saved with). */
  passwords?: string[];
}

export type SaveProblem =
  | { kind: 'unreadable'; error: string }
  | { kind: 'password' }
  | { kind: 'pages'; found: number; expected: number }
  | { kind: 'comments'; page: number; found: number; expected: number }
  | { kind: 'fields'; missing: string[] };

/** Annotations that are not comments: popups belong to a comment, widgets to a form field. */
const NOT_COMMENTS = new Set(['Popup', 'Widget', 'Link']);

/** Field names pdf.js finds (getFieldObjects: a Map since pdf.js 6). */
export async function fieldNames(pdf: PDFDocumentProxy): Promise<string[]> {
  const fields: Map<string, unknown> | Record<string, unknown> | null = await pdf.getFieldObjects();
  if (!fields) return [];
  return fields instanceof Map ? [...fields.keys()] : Object.keys(fields);
}

/** Check the bytes about to be saved. Returns the first problem found, or null when the file is fine. */
export async function checkSavedFile(bytes: Uint8Array, expect: SaveExpectation): Promise<SaveProblem | null> {
  const passwords = [...new Set((expect.passwords ?? []).filter((p) => p !== ''))];
  let tried = 0;
  let pdf: PDFDocumentProxy;
  try {
    ({ pdf } = await openPdfInPieces(bytes, () => passwords[tried++] ?? null));
  } catch (e) {
    if (e instanceof PasswordCancelled || (e as Error)?.name === 'PasswordException') {
      // Saved with a password the editor does not know (an encrypted file kept as it was):
      // it cannot be read here, which says nothing about whether it is damaged.
      return passwords.length ? { kind: 'password' } : null;
    }
    return { kind: 'unreadable', error: errorText(e) };
  }
  try {
    if (pdf.numPages !== expect.pages) return { kind: 'pages', found: pdf.numPages, expected: expect.pages };
    for (let i = 0; i < expect.commentsPerPage.length; i++) {
      const expected = expect.commentsPerPage[i] ?? 0;
      if (!expected) continue;
      const page = await pdf.getPage(i + 1);
      const annots = (await page.getAnnotations({ intent: 'any' })) as { subtype?: string }[];
      const found = annots.filter((a) => !NOT_COMMENTS.has(a.subtype ?? '')).length;
      if (found < expected) return { kind: 'comments', page: i + 1, found, expected };
    }
    if (expect.fields.length) {
      const have = new Set(await fieldNames(pdf));
      const missing = expect.fields.filter((n) => !have.has(n));
      if (missing.length) return { kind: 'fields', missing };
    }
    return null;
  } catch (e) {
    return { kind: 'unreadable', error: errorText(e) };
  } finally {
    closePdf(pdf);
  }
}

const errorText = (e: unknown) => {
  const err = e as { name?: unknown; message?: unknown } | null;
  return `${typeof err?.name === 'string' ? err.name : 'Error'}: ${typeof err?.message === 'string' ? err.message : String(e)}`;
};

/**
 * The problem for the error report, in English and without document content: field names are
 * counted, not listed (they can be personal, such as "Name of the patient").
 */
export function describeProblemForReport(p: SaveProblem): string {
  switch (p.kind) {
    case 'unreadable':
      return `the saved file could not be read back (${p.error})`;
    case 'password':
      return 'the saved file does not open with its password';
    case 'pages':
      return `the saved file has ${p.found} pages, expected ${p.expected}`;
    case 'comments':
      return `page ${p.page} of the saved file has ${p.found} comments, expected ${p.expected}`;
    case 'fields':
      return `${p.missing.length} form field(s) missing from the saved file`;
  }
}
