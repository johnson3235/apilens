import { randomUUID } from 'node:crypto';
import type { KeyValue, VariableScope } from './types';

const PLACEHOLDER = /\{\{\s*([$\w.-]+)\s*\}\}/g;
const HAS_PLACEHOLDER = /\{\{\s*[$\w.-]+\s*\}\}/;

/** Postman-compatible dynamic variables, evaluated on every use. */
const DYNAMIC: Record<string, () => string> = {
  $guid: () => randomUUID(),
  $uuid: () => randomUUID(),
  $randomUUID: () => randomUUID(),
  $timestamp: () => Math.floor(Date.now() / 1000).toString(),
  $isoTimestamp: () => new Date().toISOString(),
  $randomInt: () => Math.floor(Math.random() * 1001).toString(),
  $randomEmail: () => `qa.${Math.random().toString(36).slice(2, 10)}@example.test`,
  $randomPhone: () => `01${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`,
};

export function enabledPairs(pairs: KeyValue[] | undefined): KeyValue[] {
  return (pairs ?? []).filter((pair) => pair.enabled !== false && pair.key.trim() !== '');
}

export function scopeFrom(...layers: Array<KeyValue[] | VariableScope | undefined>): VariableScope {
  const scope: VariableScope = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (Array.isArray(layer)) {
      for (const pair of enabledPairs(layer)) scope[pair.key] = pair.value;
    } else {
      Object.assign(scope, layer);
    }
  }
  return scope;
}

/**
 * Replaces `{{name}}` with its value. Variables may reference other variables
 * (resolved up to a fixed depth so a cycle cannot hang a run). Unknown names
 * are left as written, so the user sees exactly what was not defined.
 */
export function resolveTemplate(input: string, scope: VariableScope, depth = 0): string {
  if (!input.includes('{{')) return input;
  const output = input.replace(PLACEHOLDER, (match, name: string) => {
    if (name in scope) return scope[name]!;
    const dynamic = DYNAMIC[name];
    return dynamic ? dynamic() : match;
  });
  if (output !== input && depth < 5 && HAS_PLACEHOLDER.test(output)) {
    return resolveTemplate(output, scope, depth + 1);
  }
  return output;
}

/** Names used in `input` that the scope does not define (dynamic variables excluded). */
export function unresolvedVariables(input: string, scope: VariableScope): string[] {
  const missing = new Set<string>();
  for (const match of input.matchAll(PLACEHOLDER)) {
    const name = match[1]!;
    if (!(name in scope) && !(name in DYNAMIC)) missing.add(name);
  }
  return [...missing];
}
