/**
 * Chaos for one tester: break a layer (slow it down, make it fail, drop the
 * connection, corrupt a field) for the Studio's QA session only.
 *
 * A fault becomes an ApiLens server mock rule scoped to the session. The relay
 * and the Next SDK already apply such rules to that session's calls and to no
 * one else's, so other squads on the same environment never see the fault.
 */

export type FaultKind = 'latency' | 'status' | 'timeout' | 'network' | 'corrupt' | 'empty';

export interface Fault {
  id: string;
  /** The layer label the user picked (`OSB`, `TMF676`), for display. */
  layer: string;
  method: string;
  /** Glob over the upstream URL, e.g. `http://osb.dev:8080/payments/authorise*`. */
  urlPattern: string;
  kind: FaultKind;
  /** latency: added before the real call; timeout: how long before the drop. */
  delayMs?: number;
  /** status: the status to answer with. */
  statusCode?: number;
  /** status: the body to answer with (JSON or text). */
  body?: string;
  /** corrupt: the field to change in the real answer. */
  path?: string;
  operation?: 'set' | 'delete' | 'nullify' | 'changeType';
  value?: string;
  enabled?: boolean;
}

/** The shape of `@apilens/next-sdk`'s ServerMockRule, as the control plane takes it. */
export interface MockRule {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  priority: number;
  match: { method: string; urlPattern: string; matchType: 'glob'; kind: 'client' | 'server' | 'any'; sessionId: string | null };
  action: {
    type: 'status-code' | 'custom-body' | 'empty-response' | 'invalid-json' | 'network-error' | 'timeout' | 'passthrough-mutate';
    statusCode?: number;
    body?: string;
    headers?: Record<string, string>;
    delayMs?: number;
    fieldMutations?: Array<{ path: string; operation: string; value?: unknown }>;
  };
  applyMode: 'always';
  appliedCount: number;
  createdAt: number;
  updatedAt: number;
}

export const FAULT_RULE_PREFIX = 'studio-fault-';

export function describeFault(fault: Fault): string {
  switch (fault.kind) {
    case 'latency':
      return `${fault.layer} +${fault.delayMs ?? 0} ms`;
    case 'status':
      return `${fault.layer} answers ${fault.statusCode ?? 500}`;
    case 'timeout':
      return `${fault.layer} times out after ${Math.round((fault.delayMs ?? 30_000) / 1000)} s`;
    case 'network':
      return `${fault.layer} connection dropped`;
    case 'empty':
      return `${fault.layer} empty body`;
    case 'corrupt':
      return `${fault.layer} ${fault.operation ?? 'set'} ${fault.path}${fault.operation === 'set' || !fault.operation ? ` = ${fault.value ?? ''}` : ''}`;
  }
}

function parseValue(value: string | undefined): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** The mock rule that makes `fault` happen, for `sessionId` only. */
export function faultToRule(fault: Fault, sessionId: string, now = Date.now()): MockRule {
  const base = {
    id: `${FAULT_RULE_PREFIX}${fault.id}`,
    name: `Studio: ${describeFault(fault)}`.slice(0, 120),
    description: 'Injected by ApiLens Studio for one QA session. Removed when the Studio clears its faults.',
    enabled: fault.enabled !== false,
    // Ahead of rules testers made by hand in the extension.
    priority: 1,
    match: { method: fault.method || 'ANY', urlPattern: fault.urlPattern, matchType: 'glob' as const, kind: 'client' as const, sessionId },
    applyMode: 'always' as const,
    appliedCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  switch (fault.kind) {
    case 'latency':
      return { ...base, action: { type: 'passthrough-mutate', delayMs: fault.delayMs ?? 3_000, fieldMutations: [] } };
    case 'status':
      return {
        ...base,
        action: {
          type: 'status-code',
          statusCode: fault.statusCode ?? 500,
          body: fault.body || JSON.stringify({ error: 'Injected by ApiLens Studio', status: fault.statusCode ?? 500 }),
          headers: { 'content-type': 'application/json' },
          delayMs: fault.delayMs,
        },
      };
    case 'timeout':
      return { ...base, action: { type: 'timeout', delayMs: fault.delayMs ?? 30_000 } };
    case 'network':
      return { ...base, action: { type: 'network-error' } };
    case 'empty':
      return { ...base, action: { type: 'empty-response', statusCode: 200 } };
    case 'corrupt':
      return {
        ...base,
        action: {
          type: 'passthrough-mutate',
          fieldMutations: [{ path: (fault.path ?? '').replace(/^\$\.?/, ''), operation: fault.operation ?? 'set', value: parseValue(fault.value) }],
        },
      };
  }
}

/** A glob that matches the upstream call `url` (query ignored). */
export function patternForCall(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}*`;
  } catch {
    return `${url.split('?')[0]}*`;
  }
}

/**
 * The faults the resilience report tries on every layer, one at a time.
 * Kept short enough for a flow to run them all in a minute or two.
 */
export function standardFaults(layer: string, method: string, urlPattern: string, slowMs = 3_000): Array<Omit<Fault, 'id'>> {
  return [
    { layer, method, urlPattern, kind: 'latency', delayMs: slowMs },
    { layer, method, urlPattern, kind: 'status', statusCode: 500 },
    { layer, method, urlPattern, kind: 'status', statusCode: 503 },
    { layer, method, urlPattern, kind: 'timeout', delayMs: 10_000 },
    { layer, method, urlPattern, kind: 'network' },
  ];
}
