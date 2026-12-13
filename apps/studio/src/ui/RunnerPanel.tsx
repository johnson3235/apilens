import { useEffect, useState } from 'react';
import type { BaselineComparison, ExecutionResult, FlowRunResult } from '@apilens/studio-core';
import { api } from './api';
import { BodyView, ms, statusClass } from './components';
import { CheckResults } from './RequestPanel';

type BaselineInfo = Awaited<ReturnType<typeof api.baseline>>['baseline'];

function short(value: unknown): string {
  if (value === undefined) return '—';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

export function RunnerPanel(props: {
  title: string;
  collectionId: string;
  targetId: string | null;
  environmentId: string | null;
  steps: number;
  onClose: () => void;
  onLoadTest: () => void;
  onResilience: () => void;
}) {
  const [running, setRunning] = useState(false);
  const [bail, setBail] = useState(false);
  const [run, setRun] = useState<FlowRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [baseline, setBaseline] = useState<BaselineInfo>(null);
  const [comparison, setComparison] = useState<BaselineComparison | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    api.baseline(props.collectionId, props.targetId, props.environmentId).then((answer) => setBaseline(answer.baseline), () => setBaseline(null));
  }, [props.collectionId, props.targetId, props.environmentId]);

  const saveBaseline = async () => {
    setBusy('Recording the baseline: running the flow twice to learn which fields change on every call…');
    setError(null);
    setComparison(null);
    try {
      const answer = await api.saveBaseline(props.collectionId, props.targetId, props.environmentId);
      setBaseline((await api.baseline(props.collectionId, props.targetId, props.environmentId)).baseline);
      if (!answer.passed) setError('Saved, but the flow did not pass while recording. Check it is the behaviour you want to keep.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const compare = async () => {
    setBusy('Running the flow and comparing every layer with the baseline…');
    setError(null);
    try {
      const answer = await api.compareBaseline(props.collectionId, props.targetId, props.environmentId);
      setComparison(answer.comparison);
      setRun(answer.run);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const start = async () => {
    setRunning(true);
    setError(null);
    setRun(null);
    setComparison(null);
    try {
      setRun(await api.run(props.collectionId, props.targetId, props.environmentId, bail));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRunning(false);
    }
  };

  const passed = (result: ExecutionResult) => result.error === null && result.assertions.every((item) => item.passed) && (result.layerChecks ?? []).every((item) => item.passed);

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
        <button onClick={props.onResilience} title="Break every TMF / OSB call behind this flow in turn and grade how the endpoint copes">
          🛡 Resilience
        </button>
        <button className="primary" disabled={running || busy !== null} onClick={() => void start()}>
          {running ? 'Running…' : 'Run'}
        </button>
        <button onClick={props.onClose}>Back</button>
      </div>
      <div className="baseline-bar">
        <span>
          <b>Baseline</b>{' '}
          {baseline ? (
            <span className="muted">
              {new Date(baseline.createdAt).toLocaleString()} · {baseline.steps} requests · {baseline.calls} layer calls{baseline.environment ? ` · ${baseline.environment}` : ''}
            </span>
          ) : (
            <span className="muted">none yet. Save one when the flow works, then compare any build with it: every field of the response and of every TMF / OSB call.</span>
          )}
        </span>
        <span className="tabs-spacer" />
        <button disabled={busy !== null || running} onClick={() => void saveBaseline()}>
          {baseline ? 'Re-record baseline' : '📌 Save as baseline'}
        </button>
        <button className={baseline ? 'primary-outline' : ''} disabled={!baseline || busy !== null || running} onClick={() => void compare()}>
          ⇄ Compare with baseline
        </button>
      </div>
      {busy && <div className="banner info">{busy}</div>}
      {error && <div className="banner err">{error}</div>}
      {comparison && <ComparisonView comparison={comparison} />}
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
              {(result.assertions.length > 0 || (result.layerChecks?.length ?? 0) > 0) && <CheckResults result={result} />}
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
      {!run && !running && !error && !busy && <div className="empty big">Run the {props.steps} requests of this flow in order and see each one's checks.</div>}
    </div>
  );
}

/** What changed since the baseline, in the response and in every layer call behind it. */
function ComparisonView({ comparison }: { comparison: BaselineComparison }) {
  const [showInfo, setShowInfo] = useState(false);
  if (comparison.identical)
    return <div className="verdict ok">SAME AS BASELINE · every response and every TMF / OSB call matches (ignoring ids, dates and other values that change on every call)</div>;
  const visible = comparison.changes.filter((change) => showInfo || change.severity !== 'info');
  const info = comparison.changes.length - comparison.changes.filter((change) => change.severity !== 'info').length;
  return (
    <div className="comparison">
      <div className={comparison.breaking ? 'verdict err' : 'verdict warn'}>
        {comparison.breaking ? `${comparison.breaking} BREAKING` : 'NO BREAKING CHANGES'} · {comparison.changed} changed · {info} added
      </div>
      <table className="grid changes">
        <thead>
          <tr>
            <th />
            <th>Where</th>
            <th>Field</th>
            <th>Baseline</th>
            <th>Now</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((change, index) => (
            <tr key={index} className={`sev-${change.severity}`}>
              <td>
                <span className={`sev sev-${change.severity}`}>{change.severity}</span>
              </td>
              <td>{change.where}</td>
              <td className="mono">
                {change.path || '(whole)'} <span className="muted small">{change.kind}</span>
              </td>
              <td className="mono small">{short(change.before)}</td>
              <td className="mono small">{short(change.after)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {info > 0 && (
        <button className="link" onClick={() => setShowInfo(!showInfo)}>
          {showInfo ? 'Hide' : 'Show'} {info} added fields
        </button>
      )}
    </div>
  );
}
