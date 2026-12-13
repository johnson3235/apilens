import { useEffect, useRef, useState } from 'react';
import type { LayerBreakdown, LoadProgress, LoadReport, StudioRequest, Threshold, TimelinePoint } from '@apilens/studio-core';
import { api, type LoadSettings } from './api';
import { ms } from './components';

export interface LoadTarget {
  /** Shown in the header: a request name, a flow name or a collection. */
  title: string;
  /** For the CI command line. */
  collectionName?: string;
  collectionId: string | null;
  targetId?: string | null;
  /** An unsaved request from the editor. */
  request?: StudioRequest;
  steps: Array<{ id: string; name: string; method: string }>;
}

interface Settings {
  vus: number;
  mode: 'duration' | 'iterations';
  duration: number;
  iterations: number;
  rampUp: number;
  think: number;
  maxRps: number;
  sample: number;
  thresholds: string;
}

const DEFAULTS: Settings = { vus: 10, mode: 'duration', duration: 30, iterations: 100, rampUp: 5, think: 0, maxRps: 0, sample: 5, thresholds: 'p95 < 800\nerrorRate < 1%' };

const PRESETS: Array<{ label: string; hint: string; settings: Partial<Settings> }> = [
  { label: 'Smoke', hint: '1 user, 1 minute: does it work at all under a loop?', settings: { vus: 1, mode: 'duration', duration: 60, rampUp: 0 } },
  { label: 'Load', hint: 'Expected traffic for 5 minutes', settings: { vus: 20, mode: 'duration', duration: 300, rampUp: 30 } },
  { label: 'Stress', hint: 'Well above normal, to find the breaking point', settings: { vus: 100, mode: 'duration', duration: 300, rampUp: 120 } },
  { label: 'Spike', hint: 'Everyone at once', settings: { vus: 150, mode: 'duration', duration: 60, rampUp: 0 } },
];

/** `p95 < 800`, `errorRate < 1%`, `rps >= 50`, one per line; the server checks them again. */
function parseThresholds(text: string): { thresholds: Threshold[]; problems: string[] } {
  const thresholds: Threshold[] = [];
  const problems: string[] = [];
  for (const line of text.split('\n').map((item) => item.trim()).filter(Boolean)) {
    const match = /^(avg|p50|p90|p95|p99|max|errorRate|rps)\s*(<=|>=|<|>)\s*([\d.]+)\s*(%|ms|s)?$/i.exec(line);
    if (!match) {
      problems.push(line);
      continue;
    }
    let value = Number(match[3]);
    if (match[4] === '%') value /= 100;
    if (match[4] === 's') value *= 1000;
    const metric = (match[1]!.toLowerCase() === 'errorrate' ? 'errorRate' : match[1]!.toLowerCase()) as Threshold['metric'];
    thresholds.push({ metric, operator: match[2] as Threshold['operator'], value });
  }
  return { thresholds, problems };
}

function storageKey(target: LoadTarget): string {
  return `studio.load.${target.collectionId ?? 'draft'}.${target.targetId ?? target.request?.id ?? 'all'}`;
}

export function LoadPanel(props: { target: LoadTarget; environmentId: string | null; environmentName: string; onClose: () => void }) {
  const [settings, setSettings] = useState<Settings>(() => {
    try {
      return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(storageKey(props.target)) ?? '{}') as Partial<Settings>) };
    } catch {
      return DEFAULTS;
    }
  });
  const [runId, setRunId] = useState<string | null>(null);
  const [progress, setProgress] = useState<LoadProgress | null>(null);
  const [report, setReport] = useState<LoadReport | null>(null);
  const [layers, setLayers] = useState<LayerBreakdown | null>(null);
  const [layersError, setLayersError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stopWatching = useRef<(() => void) | null>(null);
  const running = runId !== null && report === null && error === null;

  useEffect(() => () => stopWatching.current?.(), []);
  useEffect(() => localStorage.setItem(storageKey(props.target), JSON.stringify(settings)), [settings, props.target]);

  const parsed = parseThresholds(settings.thresholds);
  const set = (patch: Partial<Settings>) => setSettings((current) => ({ ...current, ...patch }));

  const start = async () => {
    setError(null);
    setReport(null);
    setProgress(null);
    setLayers(null);
    setLayersError(null);
    if (parsed.problems.length) {
      setError(`Cannot read: ${parsed.problems.join(', ')}. Use e.g. p95 < 800, errorRate < 1%, rps >= 50.`);
      return;
    }
    const options: LoadSettings = {
      vus: settings.vus,
      durationMs: settings.mode === 'duration' ? settings.duration * 1000 : undefined,
      iterations: settings.mode === 'iterations' ? settings.iterations : undefined,
      rampUpMs: settings.rampUp * 1000,
      thinkTimeMs: settings.think,
      maxRps: settings.maxRps || undefined,
      traceSampleRate: settings.sample / 100,
      thresholds: parsed.thresholds,
    };
    try {
      const { runId: id } = await api.startLoad({ collectionId: props.target.collectionId, targetId: props.target.targetId, environmentId: props.environmentId, request: props.target.request, options });
      setRunId(id);
      stopWatching.current = api.watchLoad(id, {
        progress: setProgress,
        report: (value) => {
          setReport(value);
          if (settings.sample > 0) void loadLayers(id);
        },
        failed: setError,
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const loadLayers = async (id: string) => {
    setLayersError(null);
    // Give the relay a moment to ship the last batch.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    try {
      setLayers(await api.loadLayers(id));
    } catch (caught) {
      setLayersError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const exportReport = () => {
    if (!report) return;
    const blob = new Blob([JSON.stringify({ target: props.target.title, environment: props.environmentName, settings, report, layers }, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `load-test-${props.target.title.replace(/\W+/g, '-').toLowerCase()}-${new Date(report.startedAt).toISOString().slice(0, 16).replace(/:/g, '')}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  const timeline: TimelinePoint[] = report?.timeline ?? progress?.timeline ?? [];
  const elapsed = report ? report.durationMs : (progress?.elapsedMs ?? 0);
  const totalMs = settings.mode === 'duration' ? settings.duration * 1000 : 0;

  return (
    <div className="load-panel">
      <div className="request-title">
        <h2>⚡ Load test · {props.target.title}</h2>
        <span className="muted">
          {props.target.steps.length} step{props.target.steps.length === 1 ? '' : 's'} · {props.environmentName}
        </span>
        <span className="tabs-spacer" />
        <button onClick={props.onClose}>Back</button>
      </div>

      <div className="load-layout">
        <div className="load-config">
          <div className="presets">
            {PRESETS.map((preset) => (
              <button key={preset.label} title={preset.hint} disabled={running} onClick={() => set(preset.settings)}>
                {preset.label}
              </button>
            ))}
          </div>
          <label>
            Virtual users
            <input type="number" min={1} max={2000} value={settings.vus} disabled={running} onChange={(event) => set({ vus: Number(event.target.value) })} />
          </label>
          <div className="row radios">
            <label>
              <input type="radio" checked={settings.mode === 'duration'} disabled={running} onChange={() => set({ mode: 'duration' })} /> Duration
            </label>
            <label>
              <input type="radio" checked={settings.mode === 'iterations'} disabled={running} onChange={() => set({ mode: 'iterations' })} /> Iterations
            </label>
          </div>
          {settings.mode === 'duration' ? (
            <label>
              Duration (s)
              <input type="number" min={1} value={settings.duration} disabled={running} onChange={(event) => set({ duration: Number(event.target.value) })} />
            </label>
          ) : (
            <label>
              Iterations (total)
              <input type="number" min={1} value={settings.iterations} disabled={running} onChange={(event) => set({ iterations: Number(event.target.value) })} />
            </label>
          )}
          <label>
            Ramp-up (s)
            <input type="number" min={0} value={settings.rampUp} disabled={running} onChange={(event) => set({ rampUp: Number(event.target.value) })} />
          </label>
          <label>
            Think time between iterations (ms)
            <input type="number" min={0} value={settings.think} disabled={running} onChange={(event) => set({ think: Number(event.target.value) })} />
          </label>
          <label title="Protects shared environments: the test never sends more than this, whatever the VUs">
            Max requests / s (0 = no cap)
            <input type="number" min={0} value={settings.maxRps} disabled={running} onChange={(event) => set({ maxRps: Number(event.target.value) })} />
          </label>
          <label title="These iterations carry the QA session, so the relay records their TMF and OSB calls. The rest pass through it unrecorded.">
            Trace layers on % of iterations
            <input type="number" min={0} max={100} value={settings.sample} disabled={running} onChange={(event) => set({ sample: Number(event.target.value) })} />
          </label>
          <label>
            Pass / fail thresholds (one per line)
            <textarea className="mono" rows={4} value={settings.thresholds} disabled={running} onChange={(event) => set({ thresholds: event.target.value })} />
          </label>
          {parsed.problems.length > 0 && <div className="banner warn">Not understood: {parsed.problems.join(', ')}</div>}
          {running ? (
            <button className="danger" onClick={() => runId && void api.stopLoad(runId)}>
              Stop
            </button>
          ) : (
            <button className="primary" onClick={() => void start()}>
              Start load test
            </button>
          )}
          <p className="hint">
            Same test in CI:{' '}
            <span className="mono">
              apilens-studio run "{props.target.collectionName ?? 'collection'}"{props.target.targetId && props.target.collectionName !== props.target.title ? ` --folder "${props.target.title}"` : ''} --env "{props.environmentName}" --vus {settings.vus} {settings.mode === 'duration' ? `--duration ${settings.duration}s` : `--iterations ${settings.iterations}`}{' '}
            {parsed.thresholds.map((item) => `--threshold "${item.metric}${item.operator}${item.metric === 'errorRate' ? `${+(item.value * 100).toFixed(4)}%` : item.value}"`).join(' ')}
            </span>
          </p>
        </div>

        <div className="load-results">
          {error && <div className="banner err">{error}</div>}
          {!progress && !report && !error && (
            <div className="empty big">
              Each virtual user runs {props.target.steps.length > 1 ? 'the steps in order, with values extracted by one step used by the next,' : 'the request'} again and again. Results appear live.
            </div>
          )}
          {(progress || report) && (
            <>
              {running && totalMs > 0 && (
                <div className="progress">
                  <div style={{ width: `${Math.min((elapsed / totalMs) * 100, 100)}%` }} />
                </div>
              )}
              <div className="tiles">
                <Tile label="Requests" value={(report?.requests ?? progress?.requests ?? 0).toLocaleString()} />
                <Tile label="Req / s" value={String(report?.rps ?? progress?.rps ?? 0)} />
                <Tile label="p95" value={ms(report?.latency.p95 ?? progress?.p95)} />
                <Tile label="p99" value={report ? ms(report.latency.p99) : '…'} />
                <Tile
                  label="Failed"
                  value={`${(((report?.failures ?? progress?.failures ?? 0) / Math.max(report?.requests ?? progress?.requests ?? 1, 1)) * 100).toFixed(2)}%`}
                  bad={(report?.failures ?? progress?.failures ?? 0) > 0}
                />
                <Tile label={running ? 'Active VUs' : 'VUs'} value={String(running ? (progress?.activeVus ?? 0) : (report?.vus ?? settings.vus))} />
                <Tile label="Elapsed" value={`${Math.round(elapsed / 1000)} s`} />
              </div>
              <Chart timeline={timeline} />
            </>
          )}
          {report && (
            <>
              <div className={report.cancelled ? 'verdict warn' : report.passed ? 'verdict ok' : 'verdict err'}>
                {report.cancelled ? 'Stopped' : report.passed ? 'PASSED' : 'FAILED'}
                <span className="tabs-spacer" />
                <button onClick={exportReport}>Export JSON</button>
              </div>
              {report.thresholds.length > 0 && (
                <ul className="checks">
                  {report.thresholds.map((item, index) => (
                    <li key={index} className={item.passed ? 'pass' : 'fail'}>
                      <span>{item.passed ? '✓' : '✗'}</span> {item.label} <span className="muted">· actual {item.threshold.metric === 'errorRate' ? `${(item.actual * 100).toFixed(2)}%` : item.actual}</span>
                    </li>
                  ))}
                </ul>
              )}
              <h3>Per step</h3>
              <table className="grid numbers">
                <thead>
                  <tr>
                    <th>Step</th>
                    <th>Requests</th>
                    <th>Failed</th>
                    <th>avg</th>
                    <th>p50</th>
                    <th>p90</th>
                    <th>p95</th>
                    <th>p99</th>
                    <th>max</th>
                    <th>Req/s</th>
                    <th>Statuses</th>
                  </tr>
                </thead>
                <tbody>
                  {report.steps.map((step) => (
                    <tr key={step.stepId}>
                      <td className="left">
                        <span className={`m-${step.method} mono small`}>{step.method}</span> {step.name}
                      </td>
                      <td>{step.requests}</td>
                      <td className={step.failures ? 'bad' : ''}>{(step.errorRate * 100).toFixed(2)}%</td>
                      <td>{step.latency.avg}</td>
                      <td>{step.latency.p50}</td>
                      <td>{step.latency.p90}</td>
                      <td>{step.latency.p95}</td>
                      <td>{step.latency.p99}</td>
                      <td>{step.latency.max}</td>
                      <td>{step.rps}</td>
                      <td className="left mono small">
                        {Object.entries(step.statuses)
                          .map(([status, count]) => `${status}×${count}`)
                          .join(' ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {report.steps.some((step) => step.errors.length) && (
                <>
                  <h3>Errors</h3>
                  <ul className="errors">
                    {report.steps.flatMap((step) =>
                      step.errors.map((item) => (
                        <li key={`${step.stepId}${item.message}`}>
                          <b>{item.count}×</b> {step.name}: {item.message}
                        </li>
                      )),
                    )}
                  </ul>
                </>
              )}
              <h3>Where the time goes: JCS → TMF → OSB</h3>
              {settings.sample === 0 && <div className="empty left">Layer tracing was off for this run (0% of iterations).</div>}
              {settings.sample > 0 && !layers && !layersError && <div className="muted">Reading the sampled traces from the app…</div>}
              {layersError && <div className="empty left">{layersError}</div>}
              {layers && <LayerTable breakdown={layers} />}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Tile(props: { label: string; value: string; bad?: boolean }) {
  return (
    <div className={props.bad ? 'tile bad' : 'tile'}>
      <div className="tile-value">{props.value}</div>
      <div className="tile-label">{props.label}</div>
    </div>
  );
}

function LayerTable({ breakdown }: { breakdown: LayerBreakdown }) {
  if (breakdown.layers.length === 0) {
    return (
      <div className="empty left">
        None of the {breakdown.tracesSampled} traced requests had backend calls recorded. Check the environment's control plane settings, and that the backend passes on <span className="mono">x-qa-session-id</span> or continues the
        trace.
      </div>
    );
  }
  const slowest = breakdown.layers[0]!;
  return (
    <>
      <p>
        From {breakdown.tracesWithLayers} of {breakdown.tracesSampled} traced requests. Slowest: <b>{slowest.label}</b> <span className="mono">{slowest.endpoint}</span>, p95 {ms(slowest.latency.p95)} (
        {Math.round(slowest.shareOfTotal * 100)}% of the end-to-end time).
      </p>
      <table className="grid numbers">
        <thead>
          <tr>
            <th>Layer</th>
            <th>Endpoint</th>
            <th>Calls</th>
            <th>Errors</th>
            <th>p50</th>
            <th>p95</th>
            <th>p99</th>
            <th>Share of total</th>
          </tr>
        </thead>
        <tbody>
          {breakdown.layers.map((layer) => (
            <tr key={`${layer.label}${layer.endpoint}`}>
              <td className="left">
                <span className={`layer-tag l-${layer.label.replace(/\W/g, '').toLowerCase().slice(0, 4)}`}>{layer.label}</span>
              </td>
              <td className="left mono small">{layer.endpoint}</td>
              <td>{layer.calls}</td>
              <td className={layer.errors ? 'bad' : ''}>{layer.errors}</td>
              <td>{layer.latency.p50}</td>
              <td>{layer.latency.p95}</td>
              <td>{layer.latency.p99}</td>
              <td>
                <span className="share">
                  <span style={{ width: `${Math.round(layer.shareOfTotal * 100)}%` }} />
                </span>{' '}
                {Math.round(layer.shareOfTotal * 100)}%
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** Requests per second as bars, p95 as a line, failures in red. */
function Chart({ timeline }: { timeline: TimelinePoint[] }) {
  const width = 760;
  const height = 180;
  const pad = { left: 44, right: 48, top: 12, bottom: 22 };
  const points = timeline.length ? timeline : [{ second: 0, requests: 0, failures: 0, p95: 0, avg: 0, activeVus: 0 }];
  const maxRequests = Math.max(...points.map((point) => point.requests), 1);
  const maxLatency = Math.max(...points.map((point) => point.p95), 1);
  const innerWidth = width - pad.left - pad.right;
  const innerHeight = height - pad.top - pad.bottom;
  const step = innerWidth / Math.max(points.length, 1);
  const x = (index: number) => pad.left + index * step;
  const yRequests = (value: number) => pad.top + innerHeight - (value / maxRequests) * innerHeight;
  const yLatency = (value: number) => pad.top + innerHeight - (value / maxLatency) * innerHeight;
  const line = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${x(index) + step / 2},${yLatency(point.p95)}`).join(' ');
  const labelEvery = Math.max(1, Math.ceil(points.length / 10));
  return (
    <div className="chart">
      <div className="legend">
        <span className="lg-bar" /> requests / s <span className="lg-err" /> failed <span className="lg-line" /> p95 latency
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Requests per second and p95 latency over time">
        {[0, 0.5, 1].map((fraction) => (
          <g key={fraction}>
            <line x1={pad.left} x2={width - pad.right} y1={pad.top + innerHeight * (1 - fraction)} y2={pad.top + innerHeight * (1 - fraction)} className="gridline" />
            <text x={pad.left - 6} y={pad.top + innerHeight * (1 - fraction) + 4} className="axis" textAnchor="end">
              {Math.round(maxRequests * fraction)}
            </text>
            <text x={width - pad.right + 6} y={pad.top + innerHeight * (1 - fraction) + 4} className="axis">
              {Math.round(maxLatency * fraction)}ms
            </text>
          </g>
        ))}
        {points.map((point, index) => (
          <g key={index}>
            <rect x={x(index) + 1} width={Math.max(step - 2, 1)} y={yRequests(point.requests)} height={pad.top + innerHeight - yRequests(point.requests)} className="bar-ok">
              <title>{`${point.second}s: ${point.requests} req, ${point.failures} failed, p95 ${point.p95} ms`}</title>
            </rect>
            {point.failures > 0 && <rect x={x(index) + 1} width={Math.max(step - 2, 1)} y={yRequests(point.failures)} height={pad.top + innerHeight - yRequests(point.failures)} className="bar-err" />}
            {index % labelEvery === 0 && (
              <text x={x(index) + step / 2} y={height - 6} className="axis" textAnchor="middle">
                {point.second}s
              </text>
            )}
          </g>
        ))}
        <path d={line} className="latency-line" />
      </svg>
    </div>
  );
}
