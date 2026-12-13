import { stepPassed, type BaselineComparison, type FlowRunResult, type LayerBreakdown, type LoadReport, type ResilienceReport } from '@apilens/studio-core';

const pad = (value: string | number, size: number) => String(value).padEnd(size);
const padLeft = (value: string | number, size: number) => String(value).padStart(size);
const pct = (value: number) => `${(value * 100).toFixed(2)}%`;

export function formatFlowRun(run: FlowRunResult): string {
  const failed = run.results.filter((result) => !stepPassed(result));
  const lines = [`\n${run.results.length} request(s) in ${Math.round(run.durationMs)} ms — ${run.passed ? 'PASSED' : `FAILED (${failed.length})`}`];
  for (const result of failed) {
    lines.push(`  ✗ ${result.name}`);
    if (result.error) lines.push(`      ${result.error}`);
    for (const assertion of result.assertions.filter((item) => !item.passed)) lines.push(`      ${assertion.message}`);
    for (const check of (result.layerChecks ?? []).filter((item) => !item.passed)) lines.push(`      layer: ${check.message}`);
  }
  return lines.join('\n');
}

export function formatLoadReport(report: LoadReport, layers: LayerBreakdown | null = null): string {
  const lines = [
    '',
    `${report.requests} requests, ${report.iterations} iterations, ${report.vus} VUs, ${(report.durationMs / 1000).toFixed(1)}s — ${report.rps} req/s, ${pct(report.errorRate)} failed`,
    `latency  avg ${report.latency.avg}  p50 ${report.latency.p50}  p90 ${report.latency.p90}  p95 ${report.latency.p95}  p99 ${report.latency.p99}  max ${report.latency.max} ms`,
    '',
    `${pad('step', 34)}${padLeft('reqs', 7)}${padLeft('fail', 9)}${padLeft('p50', 8)}${padLeft('p95', 8)}${padLeft('p99', 8)}${padLeft('rps', 8)}`,
  ];
  for (const step of report.steps) {
    lines.push(
      `${pad(`${step.method} ${step.name}`.slice(0, 33), 34)}${padLeft(step.requests, 7)}${padLeft(pct(step.errorRate), 9)}${padLeft(step.latency.p50, 8)}${padLeft(step.latency.p95, 8)}${padLeft(step.latency.p99, 8)}${padLeft(step.rps, 8)}`,
    );
    for (const error of step.errors.slice(0, 3)) lines.push(`    ${error.count}× ${error.message}`);
  }
  if (layers && layers.layers.length) {
    lines.push('', `Layers (from ${layers.tracesWithLayers} of ${layers.tracesSampled} traced requests):`);
    for (const layer of layers.layers) {
      lines.push(`  ${pad(layer.label, 16)}${pad(layer.endpoint.slice(0, 50), 52)} p95 ${padLeft(layer.latency.p95, 7)} ms  ${padLeft(Math.round(layer.shareOfTotal * 100), 3)}% of total  ${layer.errors} errors`);
    }
  }
  if (report.thresholds.length) {
    lines.push('', 'Thresholds:');
    for (const threshold of report.thresholds) {
      const actual = threshold.threshold.metric === 'errorRate' ? pct(threshold.actual) : threshold.actual;
      lines.push(`  ${threshold.passed ? '✓' : '✗'} ${threshold.label}   (actual ${actual})`);
    }
  }
  lines.push('', report.cancelled ? 'CANCELLED' : report.passed ? 'PASSED' : 'FAILED');
  return lines.join('\n');
}

const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function junitForFlow(suite: string, run: FlowRunResult): string {
  const cases = run.results.map((result) => {
    const failures = [result.error, ...result.assertions.filter((item) => !item.passed).map((item) => item.message), ...(result.layerChecks ?? []).filter((item) => !item.passed).map((item) => `layer: ${item.message}`)].filter(Boolean) as string[];
    const body = failures.length ? `<failure message="${xml(failures[0]!)}">${xml(failures.join('\n'))}</failure>` : '';
    return `    <testcase classname="${xml(suite)}" name="${xml(result.name)}" time="${(result.timings.totalMs / 1000).toFixed(3)}">${body}</testcase>`;
  });
  const failed = run.results.filter((result) => !stepPassed(result)).length;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="${xml(suite)}" tests="${run.results.length}" failures="${failed}" time="${(run.durationMs / 1000).toFixed(3)}">\n${cases.join('\n')}\n  </testsuite>\n</testsuites>\n`;
}

export function junitForLoad(suite: string, report: LoadReport): string {
  const cases = report.thresholds.map((threshold) => {
    const body = threshold.passed ? '' : `<failure message="${xml(`${threshold.label}: actual ${threshold.actual}`)}"/>`;
    return `    <testcase classname="${xml(suite)} load" name="${xml(threshold.label)}">${body}</testcase>`;
  });
  if (cases.length === 0) {
    const body = report.failures ? `<failure message="${report.failures} of ${report.requests} requests failed"/>` : '';
    cases.push(`    <testcase classname="${xml(suite)} load" name="no failed requests">${body}</testcase>`);
  }
  const failed = cases.filter((item) => item.includes('<failure')).length;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="${xml(suite)} load test" tests="${cases.length}" failures="${failed}" time="${(report.durationMs / 1000).toFixed(3)}">\n${cases.join('\n')}\n  </testsuite>\n</testsuites>\n`;
}

const show = (value: unknown) => {
  const text = value === undefined ? '—' : typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};

export function formatComparison(comparison: BaselineComparison): string {
  const lines = [`\nCompared with the baseline "${comparison.baseline.name}" of ${new Date(comparison.baseline.createdAt).toISOString().slice(0, 16)}:`];
  if (comparison.identical) lines.push('  No changes in any response or layer call (generated ids and times ignored).');
  for (const change of comparison.changes) {
    const mark = change.severity === 'breaking' ? '✗' : change.severity === 'changed' ? '~' : '+';
    lines.push(`  ${mark} ${change.where}${change.path ? ` ${change.path}` : ''}: ${change.kind} ${show(change.before)} → ${show(change.after)}`);
  }
  lines.push('', comparison.breaking ? `BREAKING (${comparison.breaking})` : comparison.identical ? 'SAME AS BASELINE' : `CHANGED (${comparison.changed})`);
  return lines.join('\n');
}

export function formatResilience(report: ResilienceReport): string {
  const counts = report.cells.reduce<Record<string, number>>((total, cell) => ({ ...total, [cell.outcome]: (total[cell.outcome] ?? 0) + 1 }), {});
  return [
    '',
    `Resilience: ${report.cells.length} faults on ${report.targets.length} call(s) in ${(report.durationMs / 1000).toFixed(0)} s — score ${Math.round(report.score * 100)}%`,
    `  ${Object.entries(counts).map(([outcome, count]) => `${outcome} ${count}`).join(' · ')}`,
    report.cancelled ? 'CANCELLED' : '',
  ].join('\n');
}

export function junitForResilience(suite: string, report: ResilienceReport): string {
  const cases = report.cells.map((cell) => {
    const bad = cell.outcome === 'poor' || cell.outcome === 'hang';
    const body = bad ? `<failure message="${xml(cell.summary)}"/>` : cell.outcome === 'not-reached' ? '<skipped/>' : '';
    return `    <testcase classname="${xml(suite)} resilience" name="${xml(cell.label)}" time="${(cell.totalMs / 1000).toFixed(3)}">${body}</testcase>`;
  });
  const failed = report.cells.filter((cell) => cell.outcome === 'poor' || cell.outcome === 'hang').length;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="${xml(suite)} resilience" tests="${cases.length}" failures="${failed}" time="${(report.durationMs / 1000).toFixed(3)}">\n${cases.join('\n')}\n  </testsuite>\n</testsuites>\n`;
}
