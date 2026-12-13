import { describeFault, patternForCall, standardFaults, type Fault } from './faults';
import { stepPassed, type FlowRunResult } from './flow';
import type { LayerRow } from './layer-checks';
import type { ExecutionResult } from './types';

/**
 * The resilience report: break each layer behind a flow in each standard way,
 * one at a time, and record what the endpoint under test did about it.
 */

export type ResilienceOutcome =
  /** Every check still passed: the fault was absorbed (retry, fallback, cache). */
  | 'resilient'
  /** It failed, but cleanly: a deliberate error status with a JSON body, in reasonable time. */
  | 'graceful'
  /** It leaked the failure: a bare 500, a non-JSON body, or a dropped connection. */
  | 'poor'
  /** It made the caller wait until the client gave up. */
  | 'hang'
  /** The faulty call never happened, so the fault was not exercised. */
  | 'not-reached';

export interface ResilienceTarget {
  layer: string;
  method: string;
  endpoint: string;
  urlPattern: string;
}

export interface ResilienceCell {
  target: ResilienceTarget;
  fault: Omit<Fault, 'id'>;
  label: string;
  outcome: ResilienceOutcome;
  /** One line: what the endpoint did. */
  summary: string;
  /** The first step that failed, or the last one. */
  status: number | null;
  totalMs: number;
  steps: Array<{ name: string; status: number | null; ms: number; error: string | null; passed: boolean; body: string | null }>;
}

export interface ResilienceReport {
  startedAt: number;
  durationMs: number;
  targets: ResilienceTarget[];
  cells: ResilienceCell[];
  /** Share of exercised cells that were resilient or graceful, 0..1. */
  score: number;
  cancelled: boolean;
}

/** The distinct relayed calls behind a run: what the report will break. */
export function resilienceTargets(rows: LayerRow[]): ResilienceTarget[] {
  const seen = new Map<string, ResilienceTarget>();
  for (const row of rows) {
    if (!row.call.layer) continue; // only calls through the relay can be broken
    const urlPattern = patternForCall(row.call.url);
    const key = `${row.call.method} ${urlPattern}`;
    if (!seen.has(key)) seen.set(key, { layer: row.label, method: row.call.method, endpoint: row.call.path, urlPattern });
  }
  return [...seen.values()];
}

function isJson(body: string | null | undefined): boolean {
  if (!body) return false;
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

function faultFired(results: ExecutionResult[]): boolean {
  return results.some((result) => (result.layers ?? []).some((row) => (row.call.mockedBy ?? '').startsWith('Studio:')));
}

export function classify(run: FlowRunResult, fault: Omit<Fault, 'id'>): { outcome: ResilienceOutcome; summary: string; status: number | null } {
  const failedStep = run.results.find((result) => !stepPassed(result));
  const last = failedStep ?? run.results[run.results.length - 1];
  const status = last?.response?.status ?? null;
  // A step that never answered: the relay records the held call only once it drops it, often after we gave up
  // waiting, so the hang is the evidence (the clean discovery run answered).
  if (failedStep && !failedStep.response && /timed out/i.test(failedStep.error ?? '')) {
    return { outcome: 'hang', summary: `${failedStep.name} never answered: the caller waited until it gave up.`, status: null };
  }
  if (!faultFired(run.results)) return { outcome: 'not-reached', summary: 'The faulty call was not made (or not through the relay).', status };
  if (!failedStep) {
    const total = run.results.reduce((sum, result) => sum + result.timings.totalMs, 0);
    return { outcome: 'resilient', summary: `All checks passed${fault.kind === 'latency' ? `, in ${Math.round(total)} ms` : ''}: the fault was absorbed.`, status };
  }
  const name = failedStep.name;
  if (!failedStep.response) {
    if (/timed out/i.test(failedStep.error ?? '')) return { outcome: 'hang', summary: `${name} never answered: the caller waited until it gave up.`, status: null };
    return { outcome: 'poor', summary: `${name} dropped the connection (${failedStep.error}).`, status: null };
  }
  const answer = failedStep.response;
  if (answer.status === 500) return { outcome: 'poor', summary: `${name} answered a bare 500${isJson(answer.body) ? '' : ' without a JSON body'}.`, status: 500 };
  if (!isJson(answer.body)) return { outcome: 'poor', summary: `${name} answered ${answer.status} with a non-JSON body.`, status: answer.status };
  if (answer.status < 400) {
    const failed = [...failedStep.assertions.filter((item) => !item.passed).map((item) => item.assertion.kind), ...(failedStep.layerChecks ?? []).filter((item) => !item.passed).map((item) => item.check.property)];
    if (failed.length > 0 && failed.every((kind) => kind === 'responseTime' || kind === 'duration')) {
      return { outcome: 'poor', summary: `${name} answered ${answer.status} correctly but in ${Math.round(failedStep.timings.totalMs)} ms, slower than its checks allow: the delay went straight through to the caller.`, status: answer.status };
    }
    return { outcome: 'poor', summary: `${name} answered ${answer.status} but its checks failed: the failure was hidden from the caller.`, status: answer.status };
  }
  return { outcome: 'graceful', summary: `${name} answered ${answer.status} with a JSON error in ${Math.round(failedStep.timings.totalMs)} ms.`, status: answer.status };
}

export interface ResilienceOptions {
  targets: ResilienceTarget[];
  /** Faults per target; the standard set by default. */
  faultsFor?: (target: ResilienceTarget) => Array<Omit<Fault, 'id'>>;
  /** Puts exactly this fault in place (or none), and waits for the relays to see it. */
  applyFault: (fault: Fault | null) => Promise<void>;
  /** Runs the flow once, reading each step's layer calls. */
  runFlow: () => Promise<FlowRunResult>;
  onCell?: (cell: ResilienceCell, index: number, total: number) => void;
  signal?: AbortSignal;
}

export async function runResilience(options: ResilienceOptions): Promise<ResilienceReport> {
  const begin = Date.now();
  const plan = options.targets.flatMap((target) => (options.faultsFor ? options.faultsFor(target) : standardFaults(target.layer, target.method, target.urlPattern)).map((fault) => ({ target, fault })));
  const cells: ResilienceCell[] = [];
  try {
    for (const [index, item] of plan.entries()) {
      if (options.signal?.aborted) break;
      await options.applyFault({ ...item.fault, id: `r${index}` });
      const run = await options.runFlow();
      const verdict = classify(run, item.fault);
      const cell: ResilienceCell = {
        target: item.target,
        fault: item.fault,
        label: describeFault({ ...item.fault, id: '' }),
        ...verdict,
        totalMs: Math.round(run.durationMs),
        steps: run.results.map((result) => ({
          name: result.name,
          status: result.response?.status ?? null,
          ms: Math.round(result.timings.totalMs),
          error: result.error,
          passed: stepPassed(result),
          body: result.response?.body?.slice(0, 2_000) ?? null,
        })),
      };
      cells.push(cell);
      options.onCell?.(cell, index, plan.length);
    }
  } finally {
    await options.applyFault(null).catch(() => undefined);
  }
  const exercised = cells.filter((cell) => cell.outcome !== 'not-reached');
  const good = exercised.filter((cell) => cell.outcome === 'resilient' || cell.outcome === 'graceful').length;
  return {
    startedAt: begin,
    durationMs: Date.now() - begin,
    targets: options.targets,
    cells,
    score: exercised.length ? Math.round((good / exercised.length) * 100) / 100 : 0,
    cancelled: options.signal?.aborted ?? false,
  };
}
