import { useEffect, useRef, useState } from 'react';
import type { Fault, FaultKind, LayerCall, ResilienceCell, ResilienceReport } from '@apilens/studio-core';
import { api } from './api';
import { BodyView, Modal, ms, statusClass } from './components';
import { uid } from './tree';

export function faultLabel(fault: Fault): string {
  switch (fault.kind) {
    case 'latency':
      return `${fault.layer} +${ms(fault.delayMs ?? 0)}`;
    case 'status':
      return `${fault.layer} → ${fault.statusCode ?? 500}`;
    case 'timeout':
      return `${fault.layer} times out (${ms(fault.delayMs ?? 30_000)})`;
    case 'network':
      return `${fault.layer} connection drop`;
    case 'empty':
      return `${fault.layer} empty body`;
    case 'corrupt':
      return `${fault.layer} ${fault.operation ?? 'set'} ${fault.path}${(fault.operation ?? 'set') === 'set' ? ` = ${fault.value ?? ''}` : ''}`;
  }
}

/** Glob over the upstream call's URL, without the query. */
function patternFor(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}*`;
  } catch {
    return `${url.split('?')[0]}*`;
  }
}

const KINDS: Array<{ kind: FaultKind; title: string; hint: string }> = [
  { kind: 'latency', title: 'Slow', hint: 'The real call, but later' },
  { kind: 'status', title: 'Error', hint: 'Answer with an error status' },
  { kind: 'timeout', title: 'Timeout', hint: 'Hold, then drop the connection' },
  { kind: 'network', title: 'Down', hint: 'Connection refused / dropped' },
  { kind: 'corrupt', title: 'Corrupt', hint: 'Change a field in the real answer' },
  { kind: 'empty', title: 'Empty', hint: '200 with no body' },
];

/** "Break this call": turns one recorded layer call into a fault for this session. */
export function FaultDialog(props: { label: string; call: LayerCall; onAdd: (fault: Fault) => void; onClose: () => void }) {
  const [kind, setKind] = useState<FaultKind>('latency');
  const [delayMs, setDelayMs] = useState(3000);
  const [statusCode, setStatusCode] = useState(500);
  const [body, setBody] = useState('');
  const [path, setPath] = useState('$.status');
  const [operation, setOperation] = useState<'set' | 'delete' | 'nullify' | 'changeType'>('set');
  const [value, setValue] = useState('"FAILED"');
  const [urlPattern, setUrlPattern] = useState(patternFor(props.call.url));

  const add = () =>
    props.onAdd({
      id: uid(),
      layer: props.label,
      method: props.call.method,
      urlPattern,
      kind,
      delayMs: kind === 'latency' || kind === 'timeout' ? delayMs : undefined,
      statusCode: kind === 'status' ? statusCode : undefined,
      body: kind === 'status' && body ? body : undefined,
      path: kind === 'corrupt' ? path : undefined,
      operation: kind === 'corrupt' ? operation : undefined,
      value: kind === 'corrupt' && operation === 'set' ? value : undefined,
    });

  return (
    <Modal
      title={`Break ${props.label} ${props.call.method} ${props.call.path}`}
      onClose={props.onClose}
      footer={
        <>
          <span className="muted small">Only your QA session sees this. Other testers and squads are not affected.</span>
          <span className="tabs-spacer" />
          <button onClick={props.onClose}>Cancel</button>
          <button className="danger" onClick={add}>
            Inject fault
          </button>
        </>
      }
    >
      <div className="fault-kinds">
        {KINDS.map((item) => (
          <button key={item.kind} className={kind === item.kind ? 'fault-kind active' : 'fault-kind'} onClick={() => setKind(item.kind)}>
            <b>{item.title}</b>
            <span>{item.hint}</span>
          </button>
        ))}
      </div>
      <div className="form">
        {(kind === 'latency' || kind === 'timeout') && (
          <label>
            {kind === 'latency' ? 'Added delay (ms)' : 'Hold for (ms) before dropping'}
            <input type="number" min={0} max={120000} value={delayMs} onChange={(event) => setDelayMs(Number(event.target.value))} />
          </label>
        )}
        {kind === 'status' && (
          <>
            <label>
              Status
              <select value={statusCode} onChange={(event) => setStatusCode(Number(event.target.value))}>
                {[400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504].map((code) => (
                  <option key={code}>{code}</option>
                ))}
              </select>
            </label>
            <label>
              Body (optional)
              <textarea className="mono" rows={3} value={body} placeholder='{"code":"OSB-5001","message":"Service unavailable"}' onChange={(event) => setBody(event.target.value)} />
            </label>
          </>
        )}
        {kind === 'corrupt' && (
          <>
            <label>
              Field (JSON path in the real answer)
              <input className="mono" value={path} onChange={(event) => setPath(event.target.value)} />
            </label>
            <label>
              Change
              <select value={operation} onChange={(event) => setOperation(event.target.value as typeof operation)}>
                <option value="set">Set to</option>
                <option value="nullify">Make null</option>
                <option value="delete">Remove</option>
                <option value="changeType">Change its type</option>
              </select>
            </label>
            {operation === 'set' && (
              <label>
                Value (JSON)
                <input className="mono" value={value} onChange={(event) => setValue(event.target.value)} />
              </label>
            )}
            {props.call.responseBody?.encoding === 'utf8' && <BodyView text={props.call.responseBody.content} maxHeight={180} />}
          </>
        )}
        <label>
          Calls it applies to (URL glob)
          <input className="mono" value={urlPattern} onChange={(event) => setUrlPattern(event.target.value)} />
        </label>
      </div>
    </Modal>
  );
}

/** The faults in place for this environment, under the top bar. */
export function FaultsBar(props: { faults: Fault[]; busy: boolean; onRemove: (id: string) => void; onClear: () => void }) {
  if (props.faults.length === 0) return null;
  return (
    <div className="faults-bar">
      <span className="faults-title">⚠ Chaos on</span>
      {props.faults.map((fault) => (
        <span key={fault.id} className="fault-chip" title={fault.urlPattern}>
          {faultLabel(fault)}
          <button className="icon" title="Remove this fault" disabled={props.busy} onClick={() => props.onRemove(fault.id)}>
            ×
          </button>
        </span>
      ))}
      <span className="tabs-spacer" />
      <span className="muted small">{props.busy ? 'Updating the relays…' : 'Applies to your QA session only'}</span>
      <button disabled={props.busy} onClick={props.onClear}>
        Clear all
      </button>
    </div>
  );
}

const OUTCOME: Record<ResilienceCell['outcome'], { label: string; className: string }> = {
  resilient: { label: 'Absorbed', className: 'o-resilient' },
  graceful: { label: 'Graceful', className: 'o-graceful' },
  poor: { label: 'Leaks', className: 'o-poor' },
  hang: { label: 'Hangs', className: 'o-hang' },
  'not-reached': { label: 'Not reached', className: 'o-skip' },
};

function columnOf(cell: ResilienceCell): string {
  const fault = cell.fault;
  if (fault.kind === 'latency') return `Slow +${ms(fault.delayMs ?? 0)}`;
  if (fault.kind === 'status') return `${fault.statusCode}`;
  if (fault.kind === 'timeout') return 'Timeout';
  if (fault.kind === 'network') return 'Down';
  return fault.kind;
}

/** Breaks every relayed call behind a flow in turn and shows what the endpoint did. */
export function ResiliencePanel(props: { title: string; collectionId: string; targetId: string | null; environmentId: string | null; environmentName: string; onClose: () => void }) {
  const [slowMs, setSlowMs] = useState(3000);
  const [jobId, setJobId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [cells, setCells] = useState<ResilienceCell[]>([]);
  const [total, setTotal] = useState(0);
  const [report, setReport] = useState<ResilienceReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ResilienceCell | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const running = jobId !== null && !report && !error;

  useEffect(() => () => stop.current?.(), []);

  const start = async () => {
    setCells([]);
    setReport(null);
    setError(null);
    setTotal(0);
    setStatus('Starting…');
    try {
      const { jobId: id } = await api.startResilience(props.collectionId, props.targetId, props.environmentId, slowMs);
      setJobId(id);
      stop.current = api.watchResilience(id, {
        status: setStatus,
        cell: (cell, _index, count) => {
          setTotal(count);
          setCells((current) => [...current, cell]);
        },
        report: (value) => {
          setReport(value);
          setStatus(null);
        },
        failed: (message) => {
          setError(message);
          setStatus(null);
        },
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setStatus(null);
    }
  };

  const rows = [...new Map(cells.map((cell) => [`${cell.target.method} ${cell.target.urlPattern}`, cell.target])).values()];
  const columns = [...new Set(cells.map(columnOf))];
  const exercised = cells.filter((cell) => cell.outcome !== 'not-reached');
  const score = exercised.length ? exercised.filter((cell) => cell.outcome === 'resilient' || cell.outcome === 'graceful').length / exercised.length : 0;

  return (
    <div className="resilience-panel">
      <div className="request-title">
        <h2>🛡 Resilience report · {props.title}</h2>
        <span className="muted">{props.environmentName}</span>
        <span className="tabs-spacer" />
        <label className="toggle">
          Slow by
          <input type="number" min={500} step={500} value={slowMs} disabled={running} onChange={(event) => setSlowMs(Number(event.target.value))} style={{ width: 90 }} /> ms
        </label>
        {running ? (
          <button className="danger-outline" onClick={() => jobId && void api.stopJob(jobId)}>
            Stop
          </button>
        ) : (
          <button className="primary" onClick={() => void start()}>
            {report ? 'Run again' : 'Start'}
          </button>
        )}
        <button onClick={props.onClose}>Back</button>
      </div>
      <p className="hint">
        Runs the flow once to find every TMF / OSB call behind it, then breaks each one in turn (slow, 500, 503, timeout, connection drop), for your QA session only, and records what the endpoint did. It takes about
        3 seconds per fault while the relays pick up each one.
      </p>
      {error && <div className="banner err">{error}</div>}
      {status && (
        <div className="banner ok">
          {status} {total > 0 && `(${cells.length}/${total})`}
        </div>
      )}
      {running && total > 0 && (
        <div className="progress">
          <div style={{ width: `${(cells.length / total) * 100}%` }} />
        </div>
      )}
      {cells.length > 0 && (
        <>
          <div className="tiles">
            <div className={score >= 0.8 ? 'tile' : 'tile bad'}>
              <div className="tile-value">{Math.round(score * 100)}%</div>
              <div className="tile-label">Resilience score</div>
            </div>
            {(['resilient', 'graceful', 'poor', 'hang', 'not-reached'] as const).map((outcome) => (
              <div key={outcome} className={`tile ${OUTCOME[outcome].className}`}>
                <div className="tile-value">{cells.filter((cell) => cell.outcome === outcome).length}</div>
                <div className="tile-label">{OUTCOME[outcome].label}</div>
              </div>
            ))}
          </div>
          <table className="grid matrix">
            <thead>
              <tr>
                <th>When this breaks…</th>
                {columns.map((column) => (
                  <th key={column}>{column}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((target) => (
                <tr key={`${target.method} ${target.urlPattern}`}>
                  <td className="left">
                    <span className={`layer-tag l-${target.layer.replace(/\W/g, '').toLowerCase().slice(0, 4)}`}>{target.layer}</span> <span className="mono small">{target.method} {target.endpoint}</span>
                  </td>
                  {columns.map((column) => {
                    const cell = cells.find((item) => item.target.urlPattern === target.urlPattern && item.target.method === target.method && columnOf(item) === column);
                    if (!cell) return <td key={column} className="cell pending">{running ? '…' : ''}</td>;
                    return (
                      <td key={column} className={`cell ${OUTCOME[cell.outcome].className}`}>
                        <button onClick={() => setOpen(cell)} title={cell.summary}>
                          <b>{OUTCOME[cell.outcome].label}</b>
                          <span className="mono small">
                            {cell.status ?? 'no answer'} · {ms(cell.totalMs)}
                          </span>
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="legend-list">
            <li>
              <b className="o-resilient">Absorbed</b> every check still passed (retry, fallback or cache worked).
            </li>
            <li>
              <b className="o-graceful">Graceful</b> it failed on purpose: an error status with a JSON body.
            </li>
            <li>
              <b className="o-poor">Leaks</b> a bare 500, a non-JSON body, a dropped connection, or a success that hides the failure.
            </li>
            <li>
              <b className="o-hang">Hangs</b> the caller waited 15 s and gave up: a missing timeout.
            </li>
          </ul>
        </>
      )}
      {!cells.length && !running && !error && <div className="empty big">One click: every layer behind this flow, broken every way, and what your endpoint did about it.</div>}
      {open && (
        <Modal title={`${open.label}: ${OUTCOME[open.outcome].label}`} onClose={() => setOpen(null)}>
          <p>{open.summary}</p>
          {open.steps.map((step, index) => (
            <div key={index} className="run-step">
              <div className="layer-row root">
                <span className={step.passed ? 'status ok' : 'status err'}>{step.passed ? '✓' : '✗'}</span>
                <span>{step.name}</span>
                <span className="tabs-spacer" />
                <span className={statusClass(step.status)}>{step.status ?? 'ERR'}</span>
                <span className="mono small">{ms(step.ms)}</span>
              </div>
              {step.error && <div className="banner err">{step.error}</div>}
              {step.body && <BodyView text={step.body} maxHeight={200} />}
            </div>
          ))}
        </Modal>
      )}
    </div>
  );
}
