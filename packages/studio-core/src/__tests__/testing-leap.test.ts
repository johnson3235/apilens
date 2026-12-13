import { describe, expect, it } from 'vitest';
import {
  classify,
  compareWithBaseline,
  createBaseline,
  evaluateLayerChecks,
  faultToRule,
  resilienceTargets,
  suggestAssertions,
  suggestLayerChecks,
  type ExecutionResult,
  type LayerCall,
  type LayerRow,
} from '../index';

const body = (value: unknown) => ({ content: JSON.stringify(value), encoding: 'utf8' as const, contentType: 'application/json', byteLength: 10, truncated: false, redacted: false });

function call(partial: Partial<LayerCall>): LayerCall {
  return {
    seq: 1, spanId: Math.random().toString(16).slice(2), traceId: 'a'.repeat(32), parentSpanId: null, sessionId: 'qa', serviceName: 'payment-js', kind: 'client', method: 'POST',
    url: 'http://osb.dev/payments/authorise?x=1', path: '/payments/authorise', statusCode: 200, status: 'ok', startedAt: 0, endedAt: 50, durationMs: 50,
    requestHeaders: {}, responseHeaders: {}, requestBody: null, responseBody: null, error: null, mockedBy: null, layer: 'osb',
    ...partial,
  };
}

const rows = (): LayerRow[] => [
  { label: 'TMF678', depth: 0, call: call({ method: 'GET', path: '/customerBill', url: 'http://tmf/customerBill', layer: 'tmf678', durationMs: 20, responseBody: body([{ id: 'CB-1', state: 'settled' }]) }) },
  { label: 'TMF676', depth: 0, call: call({ path: '/payment', url: 'http://tmf/payment', layer: 'tmf676', durationMs: 90, requestBody: body({ amount: 450, currency: 'EGP' }), statusCode: 201 }) },
  { label: 'OSB', depth: 1, call: call({ requestBody: body({ amount: 450 }), responseBody: body({ authorised: true }) }) },
];

function result(partial: Partial<ExecutionResult> & { status?: number | null; json?: unknown }): ExecutionResult {
  const text = partial.json === undefined ? '' : JSON.stringify(partial.json);
  return {
    requestId: 'pay', name: 'Pay', startedAt: 0, request: { method: 'POST', url: 'http://jcs/pay', headers: {}, body: null },
    response: partial.status === null ? null : { status: partial.status ?? 201, statusText: '', headers: { 'content-type': 'application/json' }, body: text, json: partial.json, sizeBytes: text.length, truncated: false },
    error: null, timings: { ttfbMs: 40, totalMs: 60 }, assertions: [], extracted: {}, trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sessionId: 'qa' },
    ...partial,
  };
}

describe('layer checks', () => {
  it('asserts on what the backend sent and received', () => {
    const results = evaluateLayerChecks(
      [
        { layer: 'OSB', property: 'called' },
        { layer: 'osb', property: 'count', operator: 'equals', expected: '1' },
        { layer: 'TMF676', property: 'requestJson', path: '$.amount', operator: 'equals', expected: '450' },
        { layer: 'TMF676', property: 'requestJson', path: '$.currency', operator: 'equals', expected: 'USD' },
        { layer: 'OSB', property: 'responseJson', path: '$.authorised', operator: 'equals', expected: 'true' },
        { layer: '*', property: 'noErrors' },
        { layer: 'TMF676', property: 'duration', operator: 'lessThan', expected: '50' },
        { layer: 'Vesta', property: 'notCalled' },
        { layer: 'Vesta', property: 'called' },
      ],
      rows(),
    );
    expect(results.map((item) => item.passed)).toEqual([true, true, true, false, true, true, false, true, false]);
    expect(results[3]!.message).toContain('got EGP');
    expect(results[8]!.message).toContain('no such call was recorded');
  });

  it('suggests checks from one good run', () => {
    const suggested = suggestLayerChecks(rows());
    expect(suggested[0]).toEqual({ layer: '*', property: 'noErrors' });
    expect(suggested).toContainEqual({ layer: 'OSB', endpoint: '/payments/authorise', property: 'count', operator: 'equals', expected: '1' });
    expect(evaluateLayerChecks(suggested, rows()).every((item) => item.passed)).toBe(true);
  });
});

describe('suggested response checks', () => {
  it('checks stable values and only the presence of generated ones', () => {
    const checks = suggestAssertions(result({ json: { payment: { id: 'PAY-b27e3f', status: 'succeeded', createdAt: '2026-12-13T10:00:00Z', authorised: true } } }));
    expect(checks).toContainEqual({ kind: 'status', operator: 'equals', expected: '201' });
    expect(checks).toContainEqual({ kind: 'jsonPath', target: '$.payment.status', operator: 'equals', expected: 'succeeded' });
    expect(checks).toContainEqual({ kind: 'jsonPath', target: '$.payment.id', operator: 'exists' });
    expect(checks).toContainEqual({ kind: 'jsonPath', target: '$.payment.createdAt', operator: 'exists' });
    expect(checks).toContainEqual({ kind: 'jsonPath', target: '$.payment.authorised', operator: 'equals', expected: 'true' });
  });
});

describe('faults', () => {
  it('scopes every fault to the QA session', () => {
    const rule = faultToRule({ id: 'f1', layer: 'OSB', method: 'POST', urlPattern: 'http://osb.dev/payments/authorise*', kind: 'latency', delayMs: 3000 }, 'qa-john');
    expect(rule.match).toMatchObject({ sessionId: 'qa-john', urlPattern: 'http://osb.dev/payments/authorise*', kind: 'client' });
    expect(rule.action).toEqual({ type: 'passthrough-mutate', delayMs: 3000, fieldMutations: [] });
    const corrupt = faultToRule({ id: 'f2', layer: 'TMF676', method: 'ANY', urlPattern: 'x*', kind: 'corrupt', path: '$.status', operation: 'set', value: '"failed"' }, 'qa');
    expect(corrupt.action.fieldMutations).toEqual([{ path: 'status', operation: 'set', value: 'failed' }]);
  });

  it('finds the relayed calls a resilience report can break', () => {
    const targets = resilienceTargets([...rows(), { label: 'BFF', depth: 0, call: call({ layer: null, kind: 'server' }) }]);
    expect(targets.map((target) => `${target.layer} ${target.urlPattern}`)).toEqual(['TMF678 http://tmf/customerBill*', 'TMF676 http://tmf/payment*', 'OSB http://osb.dev/payments/authorise*']);
  });

  it('classifies what the endpoint did about a fault', () => {
    const hit = [{ label: 'OSB', depth: 0, call: call({ mockedBy: 'Studio: OSB answers 500' }) }];
    const fault = { layer: 'OSB', method: 'POST', urlPattern: 'x', kind: 'status' as const, statusCode: 500 };
    const run = (r: ExecutionResult) => ({ results: [r], passed: false, scope: {}, durationMs: 10 });
    expect(classify(run(result({ status: 502, json: { error: 'OSB unavailable' }, layers: hit, assertions: [{ assertion: { kind: 'status', operator: 'equals' }, passed: false, actual: '502', message: '' }] })), fault).outcome).toBe('graceful');
    expect(classify(run(result({ status: 500, json: { error: 'x' }, layers: hit, assertions: [{ assertion: { kind: 'status', operator: 'equals' }, passed: false, actual: '500', message: '' }] })), fault).outcome).toBe('poor');
    expect(classify(run(result({ status: null, error: 'Timed out after 15000 ms', layers: hit })), fault).outcome).toBe('hang');
    expect(classify({ ...run(result({ layers: hit })), passed: true }, fault).outcome).toBe('resilient');
    expect(classify(run(result({ status: 201, layers: [] })), fault).outcome).toBe('not-reached');
  });
});

describe('baselines', () => {
  const run = (amount: number, id: string, osbRef: string, extraCall = false): ExecutionResult[] => [
    result({
      json: { payment: { id, status: 'succeeded', amount } },
      layers: [
        { label: 'TMF676', depth: 0, call: call({ path: '/payment', layer: 'tmf676', requestBody: body({ amount, currency: 'EGP' }), responseBody: body({ id, status: 'succeeded' }) }) },
        { label: 'OSB', depth: 1, call: call({ requestBody: body({ amount }), responseBody: body({ osbReference: osbRef, authorised: true }) }) },
        ...(extraCall ? [{ label: 'OSB', depth: 1, call: call({ path: '/payments/capture' }) }] : []),
      ],
    }),
  ];

  it('learns noise from two runs and reports only real changes, layer by layer', () => {
    const baseline = createBaseline({ collectionId: 'c', targetId: 'f', name: 'Pay', environment: 'DEV' }, run(450, 'PAY-1a2b3c', 'OSB-AAAA1111'), run(450, 'PAY-9f8e7d', 'OSB-BBBB2222'));
    expect(compareWithBaseline(baseline, run(450, 'PAY-777777', 'OSB-CCCC3333')).identical).toBe(true);

    const drift = compareWithBaseline(baseline, run(900, 'PAY-777777', 'OSB-CCCC3333', true));
    expect(drift.identical).toBe(false);
    expect(drift.changes.map((change) => `${change.where} ${change.path} ${change.kind}`)).toEqual([
      'Pay → response payment.amount changed',
      'Pay → TMF676 POST /payment → request amount changed',
      'Pay → OSB POST /payments/authorise → request amount changed',
      'Pay → OSB POST /payments/capture  call-new',
    ]);
  });
});
