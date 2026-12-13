import { average, percentile } from '@apilens/core';
import { executeRequest } from './executor';
import type { FlowStep } from './flow';
import type { ExecutionResult, VariableScope } from './types';
import { scopeFrom } from './variables';

export type ThresholdMetric = 'avg' | 'p50' | 'p90' | 'p95' | 'p99' | 'max' | 'errorRate' | 'rps';

export interface Threshold {
  metric: ThresholdMetric;
  operator: '<' | '<=' | '>' | '>=';
  value: number;
  /** Apply to one step only; the whole test when absent. */
  stepId?: string;
}

export interface LoadOptions {
  /** Concurrent virtual users. Each runs the steps in order, again and again. */
  vus: number;
  /** How long to keep starting iterations. One of durationMs / iterations is required. */
  durationMs?: number;
  /** Total iterations across all VUs. */
  iterations?: number;
  /** Starts the VUs evenly over this time. */
  rampUpMs?: number;
  /** Pause after each iteration, per VU. */
  thinkTimeMs?: number;
  /** Cap on requests per second across all VUs (protects shared environments). */
  maxRps?: number;
  thresholds?: Threshold[];
  scope?: VariableScope;
  /**
   * Share of iterations that carry the QA session id, so the relay records
   * their JCS → TMF → OSB calls. The rest pass through it unrecorded. 0 to 1.
   */
  traceSampleRate?: number;
  sessionId?: string | null;
  timeoutMs?: number;
  /** Progress callback, about once a second. */
  onProgress?: (progress: LoadProgress) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface LatencySummary {
  count: number;
  avg: number;
  min: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
}

export interface StepStats {
  stepId: string;
  name: string;
  method: string;
  url: string;
  requests: number;
  failures: number;
  /** Requests that failed only because an assertion did not hold. */
  checkFailures: number;
  errorRate: number;
  rps: number;
  latency: LatencySummary;
  ttfb: LatencySummary;
  statuses: Record<string, number>;
  /** Most frequent error messages. */
  errors: Array<{ message: string; count: number }>;
  bytesReceived: number;
}

export interface TimelinePoint {
  /** Seconds since the start. */
  second: number;
  requests: number;
  failures: number;
  p95: number;
  avg: number;
  activeVus: number;
}

export interface SampledTrace {
  traceId: string;
  stepId: string;
  status: number | null;
  durationMs: number;
  at: number;
}

export interface ThresholdResult {
  threshold: Threshold;
  actual: number;
  passed: boolean;
  label: string;
}

export interface LoadReport {
  startedAt: number;
  durationMs: number;
  vus: number;
  iterations: number;
  requests: number;
  failures: number;
  errorRate: number;
  rps: number;
  latency: LatencySummary;
  steps: StepStats[];
  timeline: TimelinePoint[];
  thresholds: ThresholdResult[];
  passed: boolean;
  cancelled: boolean;
  sampledTraces: SampledTrace[];
}

export interface LoadProgress {
  elapsedMs: number;
  activeVus: number;
  iterations: number;
  requests: number;
  failures: number;
  rps: number;
  p95: number;
  timeline: TimelinePoint[];
}

const RESERVOIR = 50_000;
const MAX_SAMPLED_TRACES = 500;

/** Keeps at most RESERVOIR samples with uniform probability, so long tests stay in bounded memory. */
class Reservoir {
  readonly values: number[] = [];
  seen = 0;
  add(value: number): void {
    this.seen += 1;
    if (this.values.length < RESERVOIR) this.values.push(value);
    else {
      const slot = Math.floor(Math.random() * this.seen);
      if (slot < RESERVOIR) this.values[slot] = value;
    }
  }
}

export function summarise(values: number[]): LatencySummary {
  if (values.length === 0) return { count: 0, avg: 0, min: 0, p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
  const round = (value: number) => Math.round(value * 10) / 10;
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return {
    count: values.length,
    avg: round(average(values)),
    min: round(min),
    p50: round(percentile(values, 0.5)),
    p90: round(percentile(values, 0.9)),
    p95: round(percentile(values, 0.95)),
    p99: round(percentile(values, 0.99)),
    max: round(max),
  };
}

interface StepAccumulator {
  step: FlowStep;
  latency: Reservoir;
  ttfb: Reservoir;
  requests: number;
  failures: number;
  checkFailures: number;
  statuses: Map<string, number>;
  errors: Map<string, number>;
  bytes: number;
}

interface SecondBucket {
  requests: number;
  failures: number;
  latencies: number[];
  activeVus: number;
}

function failed(result: ExecutionResult): { failed: boolean; checkOnly: boolean } {
  const transport = result.error !== null || (result.response?.status ?? 0) >= 400;
  const checks = result.assertions.some((assertion) => !assertion.passed);
  return { failed: transport || checks, checkOnly: !transport && checks };
}

function errorLabel(result: ExecutionResult): string | null {
  if (result.error) return result.error;
  if (result.response && result.response.status >= 400) return `HTTP ${result.response.status}`;
  const assertion = result.assertions.find((item) => !item.passed);
  return assertion ? `Check failed: ${assertion.message}` : null;
}

function compareThreshold(actual: number, threshold: Threshold): boolean {
  switch (threshold.operator) {
    case '<':
      return actual < threshold.value;
    case '<=':
      return actual <= threshold.value;
    case '>':
      return actual > threshold.value;
    case '>=':
      return actual >= threshold.value;
  }
}

function metricOf(metric: ThresholdMetric, latency: LatencySummary, errorRate: number, rps: number): number {
  if (metric === 'errorRate') return errorRate;
  if (metric === 'rps') return rps;
  return latency[metric];
}

export function evaluateThresholds(thresholds: Threshold[], report: Pick<LoadReport, 'latency' | 'errorRate' | 'rps' | 'steps'>): ThresholdResult[] {
  return thresholds.map((threshold) => {
    const step = threshold.stepId ? report.steps.find((item) => item.stepId === threshold.stepId) : undefined;
    const actual = step
      ? metricOf(threshold.metric, step.latency, step.errorRate, step.rps)
      : metricOf(threshold.metric, report.latency, report.errorRate, report.rps);
    const unit = threshold.metric === 'errorRate' ? '' : threshold.metric === 'rps' ? ' req/s' : ' ms';
    const shown = threshold.metric === 'errorRate' ? `${(threshold.value * 100).toFixed(2)}%` : `${threshold.value}${unit}`;
    return {
      threshold,
      actual: Math.round(actual * 1000) / 1000,
      passed: step || !threshold.stepId ? compareThreshold(actual, threshold) : false,
      label: `${step ? `${step.name}: ` : threshold.stepId ? `${threshold.stepId} (not in this run): ` : ''}${threshold.metric} ${threshold.operator} ${shown}`,
    };
  });
}

/** Parses `p95<800`, `errorRate<0.01`, `errorRate<1%`, `rps>=50`. */
export function parseThreshold(text: string): Threshold {
  const match = /^\s*(avg|p50|p90|p95|p99|max|errorRate|rps)\s*(<=|>=|<|>)\s*([\d.]+)\s*(%|ms|s)?\s*$/i.exec(text);
  if (!match) throw new Error(`Cannot read threshold "${text}". Use e.g. p95<800, errorRate<1%, rps>=50.`);
  const metric = (match[1]!.toLowerCase() === 'errorrate' ? 'errorRate' : match[1]!.toLowerCase()) as ThresholdMetric;
  let value = Number(match[3]);
  if (match[4] === '%') value /= 100;
  if (match[4] === 's') value *= 1000;
  return { metric, operator: match[2] as Threshold['operator'], value };
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/**
 * Runs a load test over a request or a flow.
 *
 * Each virtual user runs the steps in order with its own variables, so a
 * token or id extracted by step 1 is used by step 2 of the same iteration,
 * exactly as in a single flow run.
 */
export async function runLoadTest(steps: FlowStep[], options: LoadOptions): Promise<LoadReport> {
  if (steps.length === 0) throw new Error('Nothing to run: the selection has no requests.');
  const vus = Math.max(1, Math.min(Math.floor(options.vus), 2_000));
  if (!options.durationMs && !options.iterations) throw new Error('Set a duration or a number of iterations.');

  const startedAt = Date.now();
  const begin = performance.now();
  const deadline = options.durationMs ? begin + options.durationMs : Infinity;
  const iterationLimit = options.iterations ?? Infinity;
  const sampleRate = Math.min(Math.max(options.traceSampleRate ?? 0, 0), 1);
  const internal = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, internal.signal]) : internal.signal;

  const accumulators = steps.map<StepAccumulator>((step) => ({
    step,
    latency: new Reservoir(),
    ttfb: new Reservoir(),
    requests: 0,
    failures: 0,
    checkFailures: 0,
    statuses: new Map(),
    errors: new Map(),
    bytes: 0,
  }));
  const overall = new Reservoir();
  const seconds: SecondBucket[] = [];
  const sampledTraces: SampledTrace[] = [];
  let iterationsStarted = 0;
  let iterationsDone = 0;
  let activeVus = 0;
  let requests = 0;
  let failures = 0;
  let nextSlot = 0;

  const bucket = (at: number): SecondBucket => {
    const index = Math.max(0, Math.floor((at - begin) / 1000));
    while (seconds.length <= index) seconds.push({ requests: 0, failures: 0, latencies: [], activeVus });
    return seconds[index]!;
  };

  const throttle = async () => {
    if (!options.maxRps || options.maxRps <= 0) return;
    const interval = 1000 / options.maxRps;
    const now = performance.now();
    const slot = Math.max(now, nextSlot);
    nextSlot = slot + interval;
    await sleep(slot - now, signal);
  };

  const keepGoing = () => !signal.aborted && performance.now() < deadline && iterationsStarted < iterationLimit;

  const timeline = (): TimelinePoint[] =>
    seconds.map((item, second) => ({
      second,
      requests: item.requests,
      failures: item.failures,
      p95: Math.round(percentile(item.latencies, 0.95)),
      avg: Math.round(average(item.latencies)),
      activeVus: item.activeVus,
    }));

  const progress = (): LoadProgress => {
    const elapsedMs = performance.now() - begin;
    const recent = seconds.slice(-6, -1);
    const recentRequests = recent.reduce((total, item) => total + item.requests, 0);
    return {
      elapsedMs,
      activeVus,
      iterations: iterationsDone,
      requests,
      failures,
      rps: recent.length ? Math.round((recentRequests / recent.length) * 10) / 10 : requests / Math.max(elapsedMs / 1000, 1),
      p95: Math.round(percentile(seconds.slice(-6).flatMap((item) => item.latencies), 0.95)),
      timeline: timeline(),
    };
  };

  const ticker = options.onProgress
    ? setInterval(() => {
        bucket(performance.now()).activeVus = activeVus;
        options.onProgress?.(progress());
      }, 1000)
    : null;

  async function virtualUser(index: number): Promise<void> {
    if (options.rampUpMs && vus > 1) await sleep((options.rampUpMs * index) / vus, signal);
    if (!keepGoing()) return;
    activeVus += 1;
    try {
      while (keepGoing()) {
        iterationsStarted += 1;
        const sampled = sampleRate > 0 && Math.random() < sampleRate;
        const scope = scopeFrom(options.scope);
        for (const [stepIndex, step] of steps.entries()) {
          if (signal.aborted) break;
          await throttle();
          if (signal.aborted) break;
          const result = await executeRequest(step.request, {
            scope,
            inheritedAuth: step.inheritedAuth,
            sessionId: sampled ? (options.sessionId ?? null) : null,
            timeoutMs: options.timeoutMs,
            keepBody: (step.request.extract?.length ?? 0) > 0 || (step.request.assertions ?? []).some((item) => item.kind === 'jsonPath' || item.kind === 'bodyContains'),
            maxBodyBytes: 256 * 1024,
            signal,
            fetchImpl: options.fetchImpl,
          });
          if (result.error === 'Cancelled') break;
          Object.assign(scope, result.extracted);

          const accumulator = accumulators[stepIndex]!;
          const outcome = failed(result);
          const ms = result.timings.totalMs;
          accumulator.requests += 1;
          accumulator.latency.add(ms);
          accumulator.ttfb.add(result.timings.ttfbMs);
          accumulator.bytes += result.response?.sizeBytes ?? 0;
          const status = result.response ? String(result.response.status) : 'error';
          accumulator.statuses.set(status, (accumulator.statuses.get(status) ?? 0) + 1);
          overall.add(ms);
          requests += 1;
          const second = bucket(performance.now());
          second.requests += 1;
          second.latencies.push(ms);
          if (outcome.failed) {
            failures += 1;
            second.failures += 1;
            accumulator.failures += 1;
            if (outcome.checkOnly) accumulator.checkFailures += 1;
            const label = errorLabel(result) ?? 'Failed';
            accumulator.errors.set(label, (accumulator.errors.get(label) ?? 0) + 1);
          }
          if (sampled && sampledTraces.length < MAX_SAMPLED_TRACES) {
            sampledTraces.push({
              traceId: result.trace.traceId,
              stepId: step.request.id,
              status: result.response?.status ?? null,
              durationMs: Math.round(ms * 10) / 10,
              at: result.startedAt,
            });
          }
        }
        iterationsDone += 1;
        if (options.thinkTimeMs) await sleep(options.thinkTimeMs, signal);
      }
    } finally {
      activeVus -= 1;
    }
  }

  try {
    await Promise.all(Array.from({ length: vus }, (_, index) => virtualUser(index)));
  } finally {
    if (ticker) clearInterval(ticker);
  }

  const durationMs = performance.now() - begin;
  const seconds_ = Math.max(durationMs / 1000, 0.001);
  const stepStats: StepStats[] = accumulators.map((item) => ({
    stepId: item.step.request.id,
    name: item.step.request.name,
    method: item.step.request.method,
    url: item.step.request.url,
    requests: item.requests,
    failures: item.failures,
    checkFailures: item.checkFailures,
    errorRate: item.requests ? item.failures / item.requests : 0,
    rps: Math.round((item.requests / seconds_) * 10) / 10,
    latency: summarise(item.latency.values),
    ttfb: summarise(item.ttfb.values),
    statuses: Object.fromEntries(item.statuses),
    errors: [...item.errors.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 5)
      .map(([message, count]) => ({ message, count })),
    bytesReceived: item.bytes,
  }));

  const partial = {
    latency: summarise(overall.values),
    errorRate: requests ? failures / requests : 0,
    rps: Math.round((requests / seconds_) * 10) / 10,
    steps: stepStats,
  };
  const thresholdResults = evaluateThresholds(options.thresholds ?? [], partial);
  const cancelled = options.signal?.aborted ?? false;
  return {
    startedAt,
    durationMs: Math.round(durationMs),
    vus,
    iterations: iterationsDone,
    requests,
    failures,
    ...partial,
    timeline: timeline(),
    thresholds: thresholdResults,
    // With no thresholds, any failed request fails the run.
    passed: !cancelled && (thresholdResults.length > 0 ? thresholdResults.every((item) => item.passed) : failures === 0),
    cancelled,
    sampledTraces,
  };
}
