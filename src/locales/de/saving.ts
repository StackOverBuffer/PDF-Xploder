/** German strings of saving: the check of every saved file (lib/saveCheck, store/commands). */
const DE_SAVING: Record<string, string> = {
  'Save check failed': 'Prüfung beim Speichern fehlgeschlagen',
  'PDF-Xploder reads every file back before saving it, and this one did not pass:':
    'PDF-Xploder liest jede Datei vor dem Speichern noch einmal ein, und diese hat die Prüfung nicht bestanden:',
  'The new file could not be read back.': 'Die neue Datei ließ sich nicht wieder einlesen.',
  'The new file does not open with its password.': 'Die neue Datei lässt sich mit ihrem Kennwort nicht öffnen.',
  'The new file has {found} pages instead of {expected}.': 'Die neue Datei hat {found} Seiten statt {expected}.',
  'Comments are missing on page {page} of the new file.': 'Auf Seite {page} der neuen Datei fehlen Kommentare.',
  'Form fields are missing from the new file: {names}.': 'In der neuen Datei fehlen Formularfelder: {names}.',
  '“{name}” was left unchanged.': '„{name}“ wurde nicht verändert.',
  'The file was not downloaded.': 'Die Datei wurde nicht heruntergeladen.',
  'Your changes are still open here. You can download the new file separately to look at it.':
    'Ihre Änderungen sind hier weiterhin geöffnet. Sie können die neue Datei getrennt herunterladen, um sie anzusehen.',
  'Download new file': 'Neue Datei herunterladen',
  unchecked: 'ungeprüft',
};

export default DE_SAVING;
