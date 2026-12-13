import { flattenJson } from '@apilens/core';
import type { Assertion, ExecutionResult } from './types';

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const HEXISH = /^[\da-f]{12,}$/i;
const TOKENISH = /^[\w-]{24,}={0,2}$/;
/** `PAY-b27e3f`, `OSB-2C5EEC3B`: a prefix and a generated part. */
const GENERATED_ID = /^[A-Za-z]{2,10}[-_][\dA-Za-z]{4,}$/;

/** Values that differ on every run: ids, timestamps, tokens. */
export function looksVolatile(value: unknown, path = ''): boolean {
  if (/(^|\.|\[)(id|uuid|guid|timestamp|createdAt|updatedAt|date|time|token|nonce|requestId|correlationId|traceId|reference|href)\b/i.test(path)) return true;
  if (typeof value === 'number') return value > 1_000_000_000 && value < 10_000_000_000_000; // epoch s or ms
  if (typeof value !== 'string') return false;
  return UUID.test(value) || ISO_DATE.test(value) || HEXISH.test(value) || TOKENISH.test(value) || (GENERATED_ID.test(value) && /\d/.test(value));
}

/**
 * Checks worth having, read off one good response: its status, its speed with
 * headroom, and its fields. Stable values (status words, codes, flags) are
 * checked for their value; generated ones (ids, dates) only for presence.
 */
export function suggestAssertions(result: ExecutionResult, limit = 12): Assertion[] {
  const checks: Assertion[] = [];
  if (!result.response) return checks;
  checks.push({ kind: 'status', operator: 'equals', expected: String(result.response.status) });
  checks.push({ kind: 'responseTime', operator: 'lessThan', expected: String(Math.max(200, Math.ceil((result.timings.totalMs * 3) / 100) * 100)) });
  const contentType = Object.entries(result.response.headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1];
  if (contentType) checks.push({ kind: 'header', target: 'content-type', operator: 'contains', expected: contentType.split(';')[0]!.trim() });
  if (result.response.json === undefined) return checks;

  const leaves = [...flattenJson(result.response.json).entries()]
    // Shallow paths first: they are the contract; deep ones are usually data.
    .sort((left, right) => left[0].split(/[.[]/).length - right[0].split(/[.[]/).length)
    // One array element stands for the rest.
    .filter(([path]) => !/\[[1-9]\d*\]/.test(path));
  for (const [path, value] of leaves) {
    if (checks.length >= limit + 3) break;
    const jsonPath = `$.${path}`.replace(/\.\[/g, '[');
    const stable = (typeof value === 'string' && value.length <= 40) || typeof value === 'boolean' || (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 1000);
    if (looksVolatile(value, path) || !stable) checks.push({ kind: 'jsonPath', target: jsonPath, operator: 'exists' });
    else checks.push({ kind: 'jsonPath', target: jsonPath, operator: 'equals', expected: typeof value === 'string' ? value : JSON.stringify(value) });
  }
  return checks;
}
