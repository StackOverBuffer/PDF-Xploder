/** Which files are converted from text (Markdown, plain text) when opened or inserted. */

export type TextKind = 'markdown' | 'text' | 'word' | 'sheet';

/** For file inputs: PDFs plus the text and Office formats. */
export const OPEN_ACCEPT = 'application/pdf,.pdf,text/markdown,.md,.markdown,text/plain,.txt,application/vnd.openxmlformats-officedocument.wordprocessingml.document,.docx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.xlsx';

/** For file inputs: the text and Office formats only. */
export const TEXT_ACCEPT = 'text/markdown,.md,.markdown,text/plain,.txt,application/vnd.openxmlformats-officedocument.wordprocessingml.document,.docx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.xlsx';

/** For the open picker (File System Access API). */
export const TEXT_PICKER_ACCEPT: Record<string, string[]> = {
  'text/markdown': ['.md', '.markdown'],
  'text/plain': ['.txt'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
};

export function textKind(f: { name: string; type: string }): TextKind | null {
  if (/\.docx$/i.test(f.name) || f.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'word';
  if (/\.xlsx$/i.test(f.name) || f.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'sheet';
  if (/\.(md|markdown|mdown|mkd)$/i.test(f.name) || f.type === 'text/markdown' || f.type === 'text/x-markdown') return 'markdown';
  if (/\.txt$/i.test(f.name) || f.type === 'text/plain') return 'text';
  return null;
}

export const isPdfFile = (f: { name: string; type: string }) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

/** "notes.md" → "notes.pdf". */
export const pdfNameFor = (name: string) => `${name.replace(/\.[^.]+$/, '') || 'document'}.pdf`;
