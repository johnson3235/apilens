import { getJsonPath, hasJsonPath } from '@apilens/core';
import type { Assertion, AssertionResult, ExecutedResponse, Extraction, Timings, VariableScope } from './types';

function stringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function compare(actual: unknown, operator: Assertion['operator'], expected: string | undefined, present: boolean): boolean {
  const text = stringify(actual);
  const wanted = expected ?? '';
  switch (operator) {
    case 'exists':
      return present;
    case 'notExists':
      return !present;
    case 'equals':
      return present && (text === wanted || (typeof actual === 'number' && Number(wanted) === actual));
    case 'notEquals':
      return !(present && (text === wanted || (typeof actual === 'number' && Number(wanted) === actual)));
    case 'contains':
      return present && text.includes(wanted);
    case 'lessThan':
      return present && Number(actual) < Number(wanted);
    case 'greaterThan':
      return present && Number(actual) > Number(wanted);
    case 'matches':
      try {
        return present && new RegExp(wanted).test(text);
      } catch {
        return false;
      }
    default:
      return false;
  }
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === wanted);
  return entry?.[1];
}

export function evaluateAssertions(
  assertions: Assertion[] | undefined,
  response: ExecutedResponse | null,
  timings: Timings,
): AssertionResult[] {
  return (assertions ?? [])
    .filter((assertion) => assertion.enabled !== false)
    .map((assertion) => {
      let actual: unknown;
      let present = true;
      switch (assertion.kind) {
        case 'status':
          actual = response?.status;
          present = response !== null;
          break;
        case 'responseTime':
          actual = Math.round(timings.totalMs);
          break;
        case 'header':
          actual = response ? headerValue(response.headers, assertion.target ?? '') : undefined;
          present = actual !== undefined;
          break;
        case 'bodyContains':
          actual = response?.body ?? '';
          present = response !== null;
          break;
        case 'jsonPath': {
          const root = response?.json;
          present = root !== undefined && hasJsonPath(root, assertion.target ?? '$');
          actual = present ? getJsonPath(root, assertion.target ?? '$') : undefined;
          break;
        }
      }
      const operator = assertion.kind === 'bodyContains' && assertion.operator === 'equals' ? 'contains' : assertion.operator;
      const passed = compare(actual, operator, assertion.expected, present);
      const label = assertion.kind === 'jsonPath' || assertion.kind === 'header' ? `${assertion.kind} ${assertion.target}` : assertion.kind;
      const expectation = operator === 'exists' || operator === 'notExists' ? operator : `${operator} ${assertion.expected ?? ''}`;
      const shown = stringify(actual);
      return {
        assertion,
        passed,
        actual: shown.length > 200 ? `${shown.slice(0, 200)}…` : shown,
        message: passed ? `${label} ${expectation}` : `${label} expected ${expectation}, got ${shown.length > 80 ? `${shown.slice(0, 80)}…` : shown}`,
      };
    });
}

export function extractVariables(extractions: Extraction[] | undefined, response: ExecutedResponse | null): VariableScope {
  const scope: VariableScope = {};
  if (!response) return scope;
  for (const extraction of extractions ?? []) {
    if (!extraction.variable) continue;
    let value: unknown;
    if (extraction.from === 'status') value = response.status;
    else if (extraction.from === 'header') value = headerValue(response.headers, extraction.path ?? '');
    else if (response.json !== undefined) value = getJsonPath(response.json, extraction.path ?? '$');
    if (value !== undefined && value !== null) scope[extraction.variable] = stringify(value);
  }
  return scope;
}
