import { useStore } from '../store/store';
import { useCan } from '../store/permissions';
import type { FieldValue } from '../lib/pdfOps';
import { fieldValue, fillBlockers } from '../lib/forms';
import { chooseFieldImage, fillForm, resetFormEdits, setFieldImage } from '../store/commands';
import { formatDate, fromIso, normaliseDate, parseDate, pickerFits, toIso } from '../lib/formDates';
import { tf, useT } from '../lib/i18n';
import { ask } from '../lib/ask';
import './FormsPanel.css';

export function FormsPanel() {
  const t = useT();
  const fields = useStore((s) => s.fields);
  const edits = useStore((s) => s.formValues);
  const editable = useCan('fillForms');
  const canFlatten = useCan('modify');
  const highlight = useStore((s) => s.highlightFields);
  const set = (name: string, v: FieldValue, history = true) => useStore.getState().setFormValue(name, v, { history });
  const checkpoint = () => useStore.getState().armCheckpoint();
  const pending = Object.keys(edits).length;

  return (
    <div className="panel">
      <div className="panel-title">{t('Form fields')} <span className="muted">({fields.length})</span></div>
      <label className="pad inline small">
        <input type="checkbox" checked={highlight} onChange={(e) => useStore.setState({ highlightFields: e.target.checked })} /> {t('Highlight fields on the page')}
      </label>
      {fields.length === 0 && <p className="muted pad">{t('This document has no fillable form fields.')}</p>}
      <div className="form-fields">
        {fields.map((f) => {
          const disabled = !editable || f.readOnly;
          const v = fieldValue(f, edits);
          return (
            <label key={f.name} className={`field${f.kind === 'checkbox' ? ' field-check' : ''}`}>
              <span className="field-name" title={f.name}>{f.name}{f.name in edits ? ' •' : ''}</span>
              {fillBlockers(f).length > 0 && <span className="muted small">{tf('Cannot be filled in: {reasons}.', { reasons: fillBlockers(f).map(t).join(', ') })}</span>}
              {f.kind === 'text' && f.props.dateFormat && pickerFits(f.props.dateFormat) && !f.multiline ? (
                <span className="field-date">
                  <input disabled={disabled} value={String(v ?? '')} placeholder={f.props.dateFormat} onFocus={checkpoint} onChange={(e) => set(f.name, e.target.value, false)} onBlur={(e) => { const n = normaliseDate(e.target.value, f.props.dateFormat!); if (n !== e.target.value) set(f.name, n, false); }} />
                  <input type="date" aria-label={t('Choose a date')} title={t('Choose a date')} disabled={disabled} value={(() => { const d = parseDate(String(v ?? ''), f.props.dateFormat!); return d ? toIso(d) : ''; })()} onChange={(e) => { const d = fromIso(e.target.value); if (d) { checkpoint(); set(f.name, formatDate(d, f.props.dateFormat!)); } }} />
                </span>
              ) : f.kind === 'text' && (f.multiline ? (
                <textarea disabled={disabled} value={String(v ?? '')} onFocus={checkpoint} onChange={(e) => set(f.name, e.target.value, false)} />
              ) : (
                <input disabled={disabled} value={String(v ?? '')} onFocus={checkpoint} onChange={(e) => set(f.name, e.target.value, false)} />
              ))}
              {f.kind === 'checkbox' && <input type="checkbox" disabled={disabled} checked={v === true} onChange={(e) => set(f.name, e.target.checked)} />}
              {(f.kind === 'radio' || f.kind === 'dropdown') && (
                <select disabled={disabled} value={String(v ?? '')} onChange={(e) => set(f.name, e.target.value)}>
                  <option value="">—</option>
                  {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              )}
              {f.kind === 'list' && (
                <select multiple disabled={disabled} value={(v as string[]) ?? []} onChange={(e) => set(f.name, Array.from(e.target.selectedOptions).map((o) => o.value))}>
                  {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              )}
              {f.kind === 'image' && (
                <span className="field-image">
                  <button disabled={disabled} onClick={(e) => { e.preventDefault(); chooseFieldImage(f.name); }}>{t(f.hasImage ? 'Replace image…' : 'Choose image…')}</button>
                  {f.hasImage && <button disabled={disabled} onClick={(e) => { e.preventDefault(); setFieldImage(f.name, null); }}>{t('Remove image')}</button>}
                </span>
              )}
              {f.kind === 'other' && <span className="muted small">{t('Unsupported field type')}</span>}
            </label>
          );
        })}
      </div>
      {fields.length > 0 && (
        <div className="panel-actions">
          <span className="muted small">{pending ? tf('{n} field(s) changed — saved with the document.', { n: pending }) : t('Fill fields here or directly on the page.')}</span>
          <button disabled={!pending} onClick={resetFormEdits}>{t('Reset changes')}</button>
          <button disabled={!canFlatten} onClick={async () => (await ask({ title: 'Flatten form', message: t('Flatten the form? Fields will no longer be editable.'), ok: 'Flatten form', danger: true })) && fillForm(true)}>{t('Flatten form')}</button>
        </div>
      )}
    </div>
  );
}
