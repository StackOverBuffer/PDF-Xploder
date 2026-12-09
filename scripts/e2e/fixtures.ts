/**
 * The document the end-to-end tests open: two pages of text with a form (a text field and a
 * check box) on the first, made with pdf-lib so the test needs no stored binary file.
 */
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';

export const FIELD_NAME = 'applicant';
export const FIELD_AGREE = 'agree';

export async function formPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle('End-to-end test form');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const form = doc.getForm();
  for (let i = 0; i < 2; i++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Application form, page ${i + 1}`, { x: 60, y: 770, size: 20, font });
    page.drawText('Please fill in your name and tick the box below.', { x: 60, y: 730, size: 12, font });
    if (i === 0) {
      page.drawText('Name:', { x: 60, y: 676, size: 12, font });
      form.createTextField(FIELD_NAME).addToPage(page, { x: 120, y: 670, width: 250, height: 22, font });
      page.drawText('I agree', { x: 90, y: 626, size: 12, font });
      form.createCheckBox(FIELD_AGREE).addToPage(page, { x: 60, y: 622, width: 18, height: 18 });
    }
  }
  return doc.save({ useObjectStreams: false });
}
