/**
 * Error messages for people. PDF-Xploder's own errors say what went wrong in words
 * the user understands; errors from the PDF libraries or the browser ("Expected instance
 * of PDFDict, but got instance of undefined", minified class names, TypeErrors) do not,
 * so the user gets a plain message instead and the details stay in the console.
 */

/** Shown instead of a technical error (an English key, translated where it is shown). */
export const TECHNICAL_ERROR = 'This did not work: the document contains something PDF-Xploder cannot process here. Technical details are in the browser console.';

/** Error types thrown by the JavaScript runtime itself, never by our own checks. */
const RUNTIME_ERRORS = new Set(['TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'InternalError', 'EvalError', 'URIError']);

/** Messages of pdf-lib, pdf.js and the runtime, by their wording. */
const TECHNICAL = [
  /instance of/i,
  /\bpdf-?lib\b|PDFDocument\.|useObjectStreams|ignoreEncryption/,
  /Failed to parse|Trying to parse|No PDF header|Invalid object ref|Bad XRef|Invalid PDF structure|Unknown (?:filter|compression)/i,
  /Cannot (?:read|set) propert|is not a function|is not defined|is not iterable|is not a constructor|Maximum call stack/i,
  /\b(?:undefined|null)\b/,
  /Unexpected (?:token|end of)|out of (?:range|bounds|memory)|Array buffer allocation|Invalid (?:array|typed array) length/i,
];

/** The error comes from a library or the runtime rather than from PDF-Xploder's own checks. */
export function isTechnicalError(e: unknown): boolean {
  const err = e as { name?: unknown; message?: unknown } | null;
  if (typeof err?.name === 'string' && RUNTIME_ERRORS.has(err.name)) return true;
  const msg = typeof err?.message === 'string' ? err.message : String(e);
  return !msg.trim() || TECHNICAL.some((re) => re.test(msg));
}

/** Shown when a part of the app that loads on first use could not be fetched. */
export const CHUNK_ERROR = 'This part of the app could not be loaded. A new version was probably published: reload the page to use it (open documents are restored).';

/**
 * A part of the app that loads on first use could not be fetched: the browsers' wordings for
 * a failed dynamic import or CSS preload. Usually a new version was published while the tab
 * was open and the old files are gone.
 */
export function isChunkLoadError(e: unknown): boolean {
  const msg = typeof (e as { message?: unknown })?.message === 'string' ? (e as Error).message : String(e);
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Loading (?:CSS )?chunk \S+ failed/i.test(msg);
}

/** pdf.js found no PDF in the file at all: it is empty, or another kind of file. */
export const NOT_A_PDF = 'This file is empty or is not a PDF.';

/** What to tell the user about `e` (an English key or an already translated message). */
export function userMessage(e: unknown): string {
  if (isChunkLoadError(e)) return CHUNK_ERROR;
  // pdf.js's own wording ("The PDF file is empty, i.e. its size is zero bytes.", "Invalid PDF
  // structure.") is English only, and the second one says nothing to most people.
  if ((e as { name?: unknown } | null)?.name === 'InvalidPDFException') return NOT_A_PDF;
  if (isTechnicalError(e)) return TECHNICAL_ERROR;
  return (e as Error)?.message || String(e);
}
