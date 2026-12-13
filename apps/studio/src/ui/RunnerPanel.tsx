import { useState } from 'react';
import type { ExecutionResult, FlowRunResult } from '@apilens/studio-core';
import { api } from './api';
import { BodyView, ms, statusClass } from './components';

export function RunnerPanel(props: { title: string; collectionId: string; targetId: string | null; environmentId: string | null; steps: number; onClose: () => void; onLoadTest: () => void }) {
  const [running, setRunning] = useState(false);
  const [bail, setBail] = useState(false);
  const [run, setRun] = useState<FlowRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);

  const start = async () => {
    setRunning(true);
    setError(null);
    setRun(null);
    try {
      setRun(await api.run(props.collectionId, props.targetId, props.environmentId, bail));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRunning(false);
    }
  };

  const passed = (result: ExecutionResult) => result.error === null && result.assertions.every((item) => item.passed);

  return (
    <div className="runner-panel">
      <div className="request-title">
        <h2>▶ Run flow · {props.title}</h2>
        <span className="muted">{props.steps} requests, in order. Values a step extracts are used by the next ones.</span>
        <span className="tabs-spacer" />
        <label className="toggle">
          <input type="checkbox" checked={bail} onChange={(event) => setBail(event.target.checked)} /> Stop at first failure
        </label>
        <button onClick={props.onLoadTest}>⚡ Load test this flow</button>
        <button className="primary" disabled={running} onClick={() => void start()}>
          {running ? 'Running…' : 'Run'}
        </button>
        <button onClick={props.onClose}>Back</button>
      </div>
      {error && <div className="banner err">{error}</div>}
      {run && (
        <div className={run.passed ? 'verdict ok' : 'verdict err'}>
          {run.passed ? 'PASSED' : 'FAILED'} · {run.results.filter(passed).length}/{run.results.length} requests · {ms(run.durationMs)}
        </div>
      )}
      {run?.results.map((result, index) => (
        <div key={index} className="run-step">
          <button className="layer-row" onClick={() => setOpen(open === index ? null : index)}>
            <span className={passed(result) ? 'status ok' : 'status err'}>{passed(result) ? '✓' : '✗'}</span>
            <span className={`mono m-${result.request.method}`}>{result.request.method}</span>
            <span>{result.name}</span>
            <span className="mono path muted">{result.request.url}</span>
            <span className={statusClass(result.response?.status)}>{result.response?.status ?? 'ERR'}</span>
            <span className="mono small">{ms(result.timings.totalMs)}</span>
          </button>
          {open === index && (
            <div className="layer-detail">
              {result.error && <div className="banner err">{result.error}</div>}
              {result.assertions.length > 0 && (
                <ul className="checks">
                  {result.assertions.map((item, position) => (
                    <li key={position} className={item.passed ? 'pass' : 'fail'}>
                      <span>{item.passed ? '✓' : '✗'}</span> {item.message}
                    </li>
                  ))}
                </ul>
              )}
              {Object.keys(result.extracted).length > 0 && (
                <div className="mono small">
                  {Object.entries(result.extracted).map(([key, value]) => (
                    <div key={key}>
                      {`{{${key}}}`} = {value.length > 80 ? `${value.slice(0, 80)}…` : value}
                    </div>
                  ))}
                </div>
              )}
              <BodyView text={result.response?.body} json={result.response?.json} maxHeight={300} />
            </div>
          )}
        </div>
      ))}
      {!run && !running && !error && <div className="empty big">Run the {props.steps} requests of this flow in order and see each one's checks.</div>}
    </div>
  );
}
