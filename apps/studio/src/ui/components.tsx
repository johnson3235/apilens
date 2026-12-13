import { useMemo, useState, type ReactNode } from 'react';
import type { KeyValue } from '@apilens/studio-core';

export function Tabs<T extends string>(props: { tabs: Array<{ id: T; label: ReactNode }>; active: T; onChange: (id: T) => void; right?: ReactNode }) {
  return (
    <div className="tabs" role="tablist">
      {props.tabs.map((tab) => (
        <button key={tab.id} role="tab" aria-selected={tab.id === props.active} className={tab.id === props.active ? 'tab active' : 'tab'} onClick={() => props.onChange(tab.id)}>
          {tab.label}
        </button>
      ))}
      <span className="tabs-spacer" />
      {props.right}
    </div>
  );
}

export function Count({ n }: { n: number }) {
  return n > 0 ? <span className="count">{n}</span> : null;
}

/** An editable list of key / value rows with an always-present empty row at the end. */
export function KeyValueEditor(props: { rows: KeyValue[] | undefined; onChange: (rows: KeyValue[]) => void; keyPlaceholder?: string; valuePlaceholder?: string; secret?: boolean }) {
  const rows = props.rows ?? [];
  const update = (index: number, patch: Partial<KeyValue>) => {
    const next = [...rows];
    if (index === rows.length) next.push({ key: '', value: '', enabled: true, ...patch });
    else next[index] = { ...next[index]!, ...patch };
    props.onChange(next.filter((row, position) => position === index || row.key !== '' || row.value !== ''));
  };
  return (
    <table className="kv">
      <tbody>
        {[...rows, { key: '', value: '', enabled: true }].map((row, index) => (
          <tr key={index} className={row.enabled === false ? 'disabled' : ''}>
            <td className="kv-check">
              {index < rows.length && <input type="checkbox" aria-label="Enabled" checked={row.enabled !== false} onChange={(event) => update(index, { enabled: event.target.checked })} />}
            </td>
            <td>
              <input className="mono" placeholder={props.keyPlaceholder ?? 'Key'} value={row.key} onChange={(event) => update(index, { key: event.target.value })} />
            </td>
            <td>
              <input
                className="mono"
                type={props.secret ? 'password' : 'text'}
                placeholder={props.valuePlaceholder ?? 'Value'}
                value={row.value}
                onChange={(event) => update(index, { value: event.target.value })}
              />
            </td>
            <td className="kv-remove">
              {index < rows.length && (
                <button className="icon" title="Remove" onClick={() => props.onChange(rows.filter((_, position) => position !== index))}>
                  ×
                </button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function highlight(json: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const pattern = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  let index = 0;
  for (const match of json.matchAll(pattern)) {
    if (match.index! > last) parts.push(json.slice(last, match.index));
    const className = match[1] ? (match[2] ? 'j-key' : 'j-str') : match[3] ? 'j-lit' : 'j-num';
    parts.push(
      <span key={index++} className={className}>
        {match[1] ?? match[0]}
      </span>,
    );
    if (match[2]) parts.push(match[2]);
    last = match.index! + match[0].length;
  }
  parts.push(json.slice(last));
  return parts;
}

export function prettyBody(text: string | undefined | null, json?: unknown): { text: string; isJson: boolean } {
  if (json !== undefined) return { text: JSON.stringify(json, null, 2), isJson: true };
  if (!text) return { text: '', isJson: false };
  try {
    return { text: JSON.stringify(JSON.parse(text), null, 2), isJson: true };
  } catch {
    return { text, isJson: false };
  }
}

/** A read-only body with JSON highlighting and a filter box. */
export function BodyView(props: { text: string | undefined | null; json?: unknown; empty?: string; maxHeight?: number }) {
  const [filter, setFilter] = useState('');
  const pretty = useMemo(() => prettyBody(props.text, props.json), [props.text, props.json]);
  if (!pretty.text) return <div className="empty">{props.empty ?? 'No body'}</div>;
  const lines = filter ? pretty.text.split('\n').filter((line) => line.toLowerCase().includes(filter.toLowerCase())) : null;
  const shown = lines ? lines.join('\n') : pretty.text;
  const large = shown.length > 400_000;
  return (
    <div className="body-view">
      <div className="body-tools">
        <input placeholder="Filter lines…" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <button onClick={() => void navigator.clipboard.writeText(pretty.text)}>Copy</button>
      </div>
      <pre className="code" style={props.maxHeight ? { maxHeight: props.maxHeight } : undefined}>
        {pretty.isJson && !large ? highlight(shown) : shown}
      </pre>
    </div>
  );
}

export function HeadersTable({ headers }: { headers: Record<string, string> }) {
  const entries = Object.entries(headers);
  if (entries.length === 0) return <div className="empty">No headers</div>;
  return (
    <table className="grid">
      <tbody>
        {entries.map(([key, value]) => (
          <tr key={key}>
            <td className="mono muted">{key}</td>
            <td className="mono wrap">{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function statusClass(status: number | null | undefined): string {
  if (!status) return 'status err';
  if (status >= 500) return 'status err';
  if (status >= 400) return 'status warn';
  if (status >= 300) return 'status info';
  return 'status ok';
}

export function ms(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}

export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(2)} MB`;
}

export function Modal(props: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && props.onClose()}>
      <div className="modal" role="dialog" aria-label={props.title} onKeyDown={(event) => event.key === 'Escape' && props.onClose()}>
        <div className="modal-head">
          <h2>{props.title}</h2>
          <button className="icon" title="Close" onClick={props.onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  );
}
