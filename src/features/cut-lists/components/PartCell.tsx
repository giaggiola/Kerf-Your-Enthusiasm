'use client';

import { useRef, useState } from 'react';
import type { UnitSystem } from '@/types';
import type { Part } from '../domain/parts';
import { editPartField, fieldLabels, isDimension, partFieldText, type PartField } from '../domain/inline-parts';

export function PartCell({ part, field, units, disabled, onChange, onValidity, onEditing }: {
  part: Part; field: PartField; units: UnitSystem; disabled: boolean;
  onChange: (part: Part) => void;
  onValidity: (field: PartField, invalid: boolean) => void;
  onEditing: (editing: boolean) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const cancel = useRef(false);
  const readOnly = !!part.source && isDimension(field);
  const label = `${fieldLabels[field]} for ${part.name}`;
  const errorId = `${part.id}-${field}-error`;
  const display = partFieldText(part, field, units);
  const optional = field === 'thickness' || field === 'material';

  // Keep partial input (especially fractions like "1 1/") out of the
  // document. Blur or Enter commits once, and Escape needs no undo write.
  function finish() {
    onEditing(false);
    if (cancel.current) {
      cancel.current = false;
      setText(null);
      setError('');
      if (error) onValidity(field, false);
      return;
    }
    if (text === null || error) return;
    const { part: next } = editPartField(part, field, text, units);
    if (next && next[field] !== part[field]) onChange(next);
    setText(null);
  }

  return (
    <div className="part-cell">
      <span className="parts-mobile-label" aria-hidden="true">{fieldLabels[field]}</span>
      <input
        className="part-cell-input"
        aria-label={label}
        title={readOnly ? 'Dimensions follow the CAD source.' : display ? `${display}${isDimension(field) ? ` ${units}` : ''}` : 'Matches any stock'}
        value={text ?? display}
        placeholder={optional ? 'Any' : undefined}
        readOnly={readOnly}
        disabled={disabled}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        inputMode={field === 'quantity' ? 'numeric' : isDimension(field) && units === 'mm' ? 'decimal' : 'text'}
        maxLength={200}
        list={field === 'material' ? 'inline-part-materials' : undefined}
        onChange={(event) => {
          const value = event.target.value;
          setText(value);
          onEditing(value !== display);
          const result = editPartField(part, field, value, units);
          if (!!result.error !== !!error) onValidity(field, !!result.error);
          setError(result.error ?? '');
        }}
        onBlur={finish}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter' || event.key === 'Escape') {
            event.preventDefault();
            cancel.current = event.key === 'Escape';
            if (cancel.current || !error) event.currentTarget.blur();
          }
        }}
      />
      {error && <span className="part-cell-error" id={errorId} role="alert">{error}</span>}
    </div>
  );
}
