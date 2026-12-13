import { diffJson } from '@apilens/api-diff';
import { flattenJson } from '@apilens/core';
import type { CapturedBody } from './layers';
import { looksVolatile } from './suggest';
import type { ExecutionResult } from './types';

/**
 * A golden run of a flow: each step's answer and every TMF / OSB call behind
 * it, with the fields that change on every run (ids, timestamps) learned by
 * running the flow twice, so a later comparison reports only real changes.
 */
export interface BaselineCall {
  label: string;
  method: string;
  path: string;
  status: number | null;
  requestBody: string | null;
  responseBody: string | null;
}

export interface BaselineStep {
  requestId: string;
  name: string;
  method: string;
  status: number | null;
  body: string | null;
  durationMs: number;
  calls: BaselineCall[];
}

export interface Baseline {
  version: 1;
  collectionId: string;
  targetId: string | null;
  name: string;
  createdAt: number;
  environment: string | null;
  steps: BaselineStep[];
  /** Paths ignored when comparing, per place: `step:<requestId>` or `call:<requestId>:<label> <method> <path>:request|response`. */
  volatile: Record<string, string[]>;
}

export type ChangeSeverity = 'breaking' | 'changed' | 'info';

export interface BaselineChange {
  severity: ChangeSeverity;
  /** Where: `Pay the bill → response` or `Pay the bill → OSB POST /payments/authorise → request`. */
  where: string;
  path: string;
  kind: 'added' | 'removed' | 'changed' | 'type-changed' | 'status' | 'call-missing' | 'call-new' | 'slower';
  before: unknown;
  after: unknown;
}

export interface BaselineComparison {
  baseline: { name: string; createdAt: number };
  identical: boolean;
  breaking: number;
  changed: number;
  changes: BaselineChange[];
}

function bodyText(body: CapturedBody | null | undefined): string | null {
  if (!body) return null;
  return body.encoding === 'utf8' ? body.content : null;
}

function callKey(requestId: string, call: { label: string; method: string; path: string }): string {
  return `call:${requestId}:${call.label} ${call.method} ${call.path}`;
}

export function baselineSteps(results: ExecutionResult[]): BaselineStep[] {
  return results.map((result) => ({
    requestId: result.requestId,
    name: result.name,
    method: result.request.method,
    status: result.response?.status ?? null,
    body: result.response?.body ?? null,
    durationMs: Math.round(result.timings.totalMs),
    calls: (result.layers ?? []).map((row) => ({
      label: row.label,
      method: row.call.method,
      path: row.call.path,
      status: row.call.statusCode,
      requestBody: bodyText(row.call.requestBody),
      responseBody: bodyText(row.call.responseBody),
    })),
  }));
}

/** Paths whose values differ between two runs, or look generated. */
function noisyPaths(first: string | null, second: string | null): string[] {
  const parse = (text: string | null) => {
    if (!text) return null;
    try {
      return flattenJson(JSON.parse(text));
    } catch {
      return null;
    }
  };
  const left = parse(first);
  const right = parse(second);
  if (!left) return [];
  const noisy = new Set<string>();
  for (const [path, value] of left) {
    if (looksVolatile(value, path)) noisy.add(path);
    else if (right && right.has(path) && JSON.stringify(right.get(path)) !== JSON.stringify(value)) noisy.add(path);
  }
  return [...noisy];
}

/** Builds a baseline from two runs of the same flow (the second only teaches what is noise). */
export function createBaseline(
  info: { collectionId: string; targetId: string | null; name: string; environment: string | null },
  first: ExecutionResult[],
  second: ExecutionResult[] | null,
): Baseline {
  const steps = baselineSteps(first);
  const again = second ? baselineSteps(second) : [];
  const volatile: Record<string, string[]> = {};
  steps.forEach((step, index) => {
    const twin = again[index];
    const responseNoise = noisyPaths(step.body, twin?.requestId === step.requestId ? twin.body : null);
    if (responseNoise.length) volatile[`step:${step.requestId}`] = responseNoise;
    step.calls.forEach((call, callIndex) => {
      const other = twin?.calls.find((item, position) => position === callIndex && item.label === call.label && item.path === call.path);
      const key = callKey(step.requestId, call);
      const request = noisyPaths(call.requestBody, other?.requestBody ?? null);
      const response = noisyPaths(call.responseBody, other?.responseBody ?? null);
      if (request.length) volatile[`${key}:request`] = request;
      if (response.length) volatile[`${key}:response`] = response;
    });
  });
  return { version: 1, ...info, createdAt: Date.now(), steps, volatile };
}

function bodyChanges(where: string, before: string | null, after: string | null, ignore: string[], changes: BaselineChange[]): void {
  if (before === null && after === null) return;
  if (before === null || after === null) {
    changes.push({ severity: 'changed', where, path: '(body)', kind: before === null ? 'added' : 'removed', before, after });
    return;
  }
  const diff = diffJson(before, after, { ignorePaths: ignore });
  if (diff.parseError) {
    if (before !== after) changes.push({ severity: 'changed', where, path: '(body)', kind: 'changed', before: before.slice(0, 200), after: after.slice(0, 200) });
    return;
  }
  for (const entry of diff.entries) {
    if (entry.kind === 'unchanged') continue;
    // A field that disappeared or changed type breaks whoever reads it; a new one rarely does.
    const severity: ChangeSeverity = entry.kind === 'removed' || entry.kind === 'type-changed' ? 'breaking' : entry.kind === 'added' ? 'info' : 'changed';
    changes.push({ severity, where, path: entry.path, kind: entry.kind, before: entry.left, after: entry.right });
  }
}

/**
 * Compares a new run with its baseline, step by step and layer by layer.
 * Learned noise is ignored; a call that stopped happening (or a new one) is
 * reported, as is a step or a call that became more than twice as slow.
 */
export function compareWithBaseline(baseline: Baseline, results: ExecutionResult[]): BaselineComparison {
  const current = baselineSteps(results);
  const changes: BaselineChange[] = [];
  for (const step of baseline.steps) {
    const now = current.find((item) => item.requestId === step.requestId);
    if (!now) {
      changes.push({ severity: 'breaking', where: step.name, path: '', kind: 'call-missing', before: `${step.method} ${step.status}`, after: 'not run' });
      continue;
    }
    if (step.status !== now.status) {
      const severity: ChangeSeverity = (now.status ?? 999) >= 400 && (step.status ?? 0) < 400 ? 'breaking' : 'changed';
      changes.push({ severity, where: `${step.name} → status`, path: '', kind: 'status', before: step.status, after: now.status });
    }
    bodyChanges(`${step.name} → response`, step.body, now.body, baseline.volatile[`step:${step.requestId}`] ?? [], changes);
    if (step.durationMs >= 50 && now.durationMs > step.durationMs * 2) {
      changes.push({ severity: 'changed', where: `${step.name} → time`, path: '', kind: 'slower', before: step.durationMs, after: now.durationMs });
    }

    const remaining = [...now.calls];
    for (const call of step.calls) {
      const index = remaining.findIndex((item) => item.label === call.label && item.method === call.method && item.path === call.path);
      const where = `${step.name} → ${call.label} ${call.method} ${call.path}`;
      if (index < 0) {
        changes.push({ severity: 'breaking', where, path: '', kind: 'call-missing', before: 'called', after: 'not called' });
        continue;
      }
      const [match] = remaining.splice(index, 1);
      if (call.status !== match!.status) {
        changes.push({ severity: (match!.status ?? 999) >= 400 ? 'breaking' : 'changed', where: `${where} → status`, path: '', kind: 'status', before: call.status, after: match!.status });
      }
      const key = callKey(step.requestId, call);
      bodyChanges(`${where} → request`, call.requestBody, match!.requestBody, baseline.volatile[`${key}:request`] ?? [], changes);
      bodyChanges(`${where} → response`, call.responseBody, match!.responseBody, baseline.volatile[`${key}:response`] ?? [], changes);
    }
    for (const extra of remaining) {
      changes.push({ severity: 'changed', where: `${step.name} → ${extra.label} ${extra.method} ${extra.path}`, path: '', kind: 'call-new', before: 'not called', after: 'called' });
    }
  }
  const breaking = changes.filter((change) => change.severity === 'breaking').length;
  const changed = changes.filter((change) => change.severity === 'changed').length;
  return { baseline: { name: baseline.name, createdAt: baseline.createdAt }, identical: changes.filter((change) => change.severity !== 'info').length === 0, breaking, changed, changes };
}
