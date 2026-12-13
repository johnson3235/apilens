import { getJsonPath, hasJsonPath } from '@apilens/core';
import type { ControlPlaneClient } from './control-client';
import { buildLayerTree, flattenLayerTree, type CapturedBody, type LayerCall } from './layers';
import type { AssertionOperator, LayerCheck, LayerCheckResult, VariableScope } from './types';
import { resolveTemplate } from './variables';

export interface LayerRow {
  label: string;
  depth: number;
  call: LayerCall;
}

/**
 * Waits until the relay has delivered the calls of a trace: polls until at
 * least one call arrived and the count stayed the same for `settleMs`, or
 * `maxWaitMs` passed. The relay ships in batches (every 250 ms by default).
 */
export async function collectLayers(
  control: ControlPlaneClient,
  traceId: string,
  options: { maxWaitMs?: number; settleMs?: number; intervalMs?: number } = {},
): Promise<LayerRow[]> {
  const maxWaitMs = options.maxWaitMs ?? 4_000;
  const settleMs = options.settleMs ?? 600;
  const intervalMs = options.intervalMs ?? 200;
  const begin = Date.now();
  let count = -1;
  let stableSince = Date.now();
  let rows: LayerRow[] = [];
  while (Date.now() - begin < maxWaitMs) {
    await control.poll().catch(() => 0);
    rows = flattenLayerTree(buildLayerTree(control.callsForTraces([traceId]), traceId)).map((node) => ({ label: node.label, depth: node.depth, call: node.call }));
    if (rows.length !== count) {
      count = rows.length;
      stableSince = Date.now();
    } else if (count > 0 && Date.now() - stableSince >= settleMs) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return rows;
}

function bodyJson(body: CapturedBody | null | undefined): unknown {
  if (!body || body.encoding !== 'utf8') return undefined;
  try {
    return JSON.parse(body.content) as unknown;
  } catch {
    return undefined;
  }
}

function compare(actual: unknown, operator: AssertionOperator, expected: string | undefined): boolean {
  const text = typeof actual === 'string' ? actual : JSON.stringify(actual);
  const wanted = expected ?? '';
  const numeric = typeof actual === 'number' && wanted.trim() !== '' && !Number.isNaN(Number(wanted));
  switch (operator) {
    case 'equals':
      return numeric ? actual === Number(wanted) : text === wanted;
    case 'notEquals':
      return numeric ? actual !== Number(wanted) : text !== wanted;
    case 'contains':
      return text.includes(wanted);
    case 'lessThan':
      return Number(actual) < Number(wanted);
    case 'greaterThan':
      return Number(actual) > Number(wanted);
    case 'matches':
      try {
        return new RegExp(wanted).test(text);
      } catch {
        return false;
      }
    case 'exists':
      return actual !== undefined;
    case 'notExists':
      return actual === undefined;
    default:
      return false;
  }
}

function matching(rows: LayerRow[], check: LayerCheck): LayerRow[] {
  const layer = check.layer.trim().toLowerCase();
  return rows.filter(
    (row) =>
      (layer === '*' || layer === '' || row.label.toLowerCase() === layer || row.call.layer?.toLowerCase() === layer) &&
      (!check.endpoint || row.call.path.toLowerCase().includes(check.endpoint.toLowerCase())),
  );
}

const short = (value: unknown) => {
  const text = value === undefined ? 'nothing' : typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
};

export function describeLayerCheck(check: LayerCheck): string {
  const target = `${check.layer === '*' || !check.layer ? 'every layer' : check.layer}${check.endpoint ? ` ${check.endpoint}` : ''}`;
  switch (check.property) {
    case 'called':
      return `${target} is called`;
    case 'notCalled':
      return `${target} is not called`;
    case 'noErrors':
      return `${target} answers without errors`;
    case 'count':
      return `${target} call count ${check.operator ?? 'equals'} ${check.expected ?? ''}`;
    case 'status':
      return `${target} status ${check.operator ?? 'equals'} ${check.expected ?? ''}`;
    case 'duration':
      return `${target} time ${check.operator ?? 'lessThan'} ${check.expected ?? ''} ms`;
    case 'requestJson':
      return `${target} request ${check.path} ${check.operator ?? 'equals'}${check.operator === 'exists' || check.operator === 'notExists' ? '' : ` ${check.expected ?? ''}`}`;
    case 'responseJson':
      return `${target} response ${check.path} ${check.operator ?? 'equals'}${check.operator === 'exists' || check.operator === 'notExists' ? '' : ` ${check.expected ?? ''}`}`;
  }
}

/**
 * Evaluates checks on the backend calls of one request. A check over several
 * calls (e.g. TMF678 called twice) passes only when every matching call passes.
 */
export function evaluateLayerChecks(checks: LayerCheck[] | undefined, rows: LayerRow[], scope?: VariableScope): LayerCheckResult[] {
  return (checks ?? [])
    .filter((check) => check.enabled !== false)
    .map((original) => {
      // {{variables}} in a check (e.g. TMF got {{amount}}) take the values the request was sent with.
      const check: LayerCheck = scope
        ? { ...original, expected: original.expected === undefined ? undefined : resolveTemplate(original.expected, scope), endpoint: original.endpoint === undefined ? undefined : resolveTemplate(original.endpoint, scope) }
        : original;
      const calls = matching(rows, check);
      const label = describeLayerCheck(check);
      const result = (passed: boolean, actual: string, why?: string): LayerCheckResult => ({ check, passed, actual, message: passed ? label : `${label}: ${why ?? `got ${actual}`}` });
      switch (check.property) {
        case 'called':
          return result(calls.length > 0, `${calls.length} call(s)`, 'no such call was recorded');
        case 'notCalled':
          return result(calls.length === 0, `${calls.length} call(s)`, `called ${calls.length} time(s)`);
        case 'count':
          return result(compare(calls.length, check.operator ?? 'equals', check.expected), String(calls.length));
        case 'noErrors': {
          const failed = calls.filter((row) => row.call.error || (row.call.statusCode ?? 0) >= 400);
          return result(failed.length === 0, failed.length ? failed.map((row) => `${row.label} ${row.call.statusCode ?? row.call.error}`).join(', ') : 'no errors');
        }
        case 'status':
        case 'duration': {
          if (calls.length === 0) return result(false, 'no call', 'no such call was recorded');
          const values = calls.map((row) => (check.property === 'status' ? (row.call.statusCode ?? 0) : Math.round(row.call.durationMs)));
          const operator = check.operator ?? (check.property === 'duration' ? 'lessThan' : 'equals');
          const bad = values.filter((value) => !compare(value, operator, check.expected));
          return result(bad.length === 0, values.join(', '));
        }
        case 'requestJson':
        case 'responseJson': {
          if (calls.length === 0) return result(false, 'no call', 'no such call was recorded');
          const operator = check.operator ?? 'equals';
          const values = calls.map((row) => {
            const root = bodyJson(check.property === 'requestJson' ? row.call.requestBody : row.call.responseBody);
            if (root === undefined) return { value: undefined, present: false, readable: false };
            const present = hasJsonPath(root, check.path ?? '$');
            return { value: present ? getJsonPath(root, check.path ?? '$') : undefined, present, readable: true };
          });
          if (values.every((item) => !item.readable)) return result(false, 'no JSON body', 'the body was not captured or is not JSON');
          const passed = values.every((item) => compare(item.present ? item.value : undefined, operator, check.expected));
          return result(passed, values.map((item) => short(item.value)).join(', '));
        }
      }
    });
}

/**
 * Checks worth having, read off the calls one good run made: each layer is
 * called as often as now, answers without errors, within 3× its time.
 */
export function suggestLayerChecks(rows: LayerRow[]): LayerCheck[] {
  const checks: LayerCheck[] = [];
  if (rows.length === 0) return checks;
  checks.push({ layer: '*', property: 'noErrors' });
  const groups = new Map<string, LayerRow[]>();
  for (const row of rows) {
    const key = `${row.label}|${row.call.path}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    const first = group[0]!;
    const endpoint = first.call.path;
    checks.push({ layer: first.label, endpoint, property: 'count', operator: 'equals', expected: String(group.length) });
    const slowest = Math.max(...group.map((row) => row.call.durationMs));
    checks.push({ layer: first.label, endpoint, property: 'duration', operator: 'lessThan', expected: String(Math.max(100, Math.ceil((slowest * 3) / 50) * 50)) });
  }
  return checks;
}
