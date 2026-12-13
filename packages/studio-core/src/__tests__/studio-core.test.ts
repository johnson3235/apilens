import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildLayerTree,
  buildRequest,
  ControlPlaneClient,
  executeRequest,
  flattenLayerTree,
  importCurl,
  importPostmanCollection,
  layerBreakdown,
  parseThreshold,
  resolveTemplate,
  runFlow,
  runLoadTest,
  stepsFor,
  toCurl,
  type Collection,
  type LayerCall,
  type StudioRequest,
} from '../index';

let server: Server;
let base = '';
const seen: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body });
      if (req.url === '/login' && req.method === 'POST') {
        const parsed = JSON.parse(body || '{}') as { user?: string };
        res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'abc' });
        res.end(JSON.stringify({ token: `tok-${parsed.user}`, user: { id: 42 } }));
        return;
      }
      if (req.url?.startsWith('/me')) {
        const ok = req.headers.authorization === 'Bearer tok-john';
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ok ? { id: 42, name: 'John' } : { error: 'unauthorised' }));
        return;
      }
      if (req.url === '/slow') {
        setTimeout(() => res.end('ok'), 30);
        return;
      }
      if (req.url === '/fail') {
        res.writeHead(503);
        res.end('down');
        return;
      }
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const request = (partial: Partial<StudioRequest>): StudioRequest => ({ kind: 'request', id: partial.id ?? 'r', name: partial.name ?? 'r', method: 'GET', url: `${base}/`, ...partial });

describe('variables', () => {
  it('resolves nested and dynamic variables and leaves unknown ones', () => {
    const scope = { host: 'api.test', base: 'https://{{host}}/v1' };
    expect(resolveTemplate('{{base}}/bills/{{id}}', scope)).toBe('https://api.test/v1/bills/{{id}}');
    expect(resolveTemplate('{{$uuid}}', {})).toMatch(/^[\da-f-]{36}$/);
  });
});

describe('buildRequest', () => {
  it('applies query, auth, body and the QA trace headers', () => {
    const built = buildRequest(
      request({ method: 'POST', url: '{{base}}/x?a=1', query: [{ key: 'b', value: '2' }, { key: 'c', value: '3', enabled: false }], auth: { type: 'bearer', token: '{{t}}' }, body: { mode: 'json', raw: '{"n":"{{n}}"}' } }),
      { scope: { base: 'http://h', t: 'secret', n: 'v' } },
      { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sessionId: 'qa-1' },
    );
    expect(built.url).toBe('http://h/x?a=1&b=2');
    expect(built.headers.authorization).toBe('Bearer secret');
    expect(built.headers['content-type']).toBe('application/json');
    expect(built.body).toBe('{"n":"v"}');
    expect(built.headers.traceparent).toBe(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`);
    expect(built.headers['x-qa-session-id']).toBe('qa-1');
    expect(built.headers.baggage).toBe('x-qa-session-id=qa-1');
  });
});

describe('executeRequest', () => {
  it('runs assertions and extractions', async () => {
    const result = await executeRequest(
      request({
        method: 'POST',
        url: `${base}/login`,
        body: { mode: 'json', raw: '{"user":"john"}' },
        assertions: [
          { kind: 'status', operator: 'equals', expected: '200' },
          { kind: 'jsonPath', target: '$.user.id', operator: 'equals', expected: '42' },
          { kind: 'header', target: 'X-Request-Id', operator: 'equals', expected: 'abc' },
          { kind: 'jsonPath', target: '$.missing', operator: 'exists' },
        ],
        extract: [{ variable: 'token', from: 'jsonPath', path: '$.token' }],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.assertions.map((item) => item.passed)).toEqual([true, true, true, false]);
    expect(result.extracted).toEqual({ token: 'tok-john' });
  });

  it('reports connection failures as errors, not exceptions', async () => {
    const result = await executeRequest(request({ url: 'http://127.0.0.1:1/' }));
    expect(result.response).toBeNull();
    expect(result.error).toMatch(/ECONNREFUSED|fetch failed/);
  });
});

describe('flows', () => {
  const collection: Collection = {
    id: 'c',
    name: 'Account',
    items: [
      {
        kind: 'folder',
        id: 'login-flow',
        name: 'Login then profile',
        items: [
          request({ id: 'login', name: 'Login', method: 'POST', url: '{{base}}/login', body: { mode: 'json', raw: '{"user":"john"}' }, extract: [{ variable: 'token', from: 'jsonPath', path: 'token' }] }),
          request({ id: 'me', name: 'Me', url: '{{base}}/me', auth: { type: 'bearer', token: '{{token}}' }, assertions: [{ kind: 'status', operator: 'equals', expected: '200' }] }),
        ],
      },
      request({ id: 'other', url: '{{base}}/other' }),
    ],
  };

  it('selects a folder and passes extracted values to the next step', async () => {
    const steps = stepsFor(collection, 'login-flow');
    expect(steps.map((step) => step.request.id)).toEqual(['login', 'me']);
    const run = await runFlow(steps, { scope: { base } });
    expect(run.passed).toBe(true);
    expect(run.scope.token).toBe('tok-john');
  });
});

describe('load testing', () => {
  it('parses thresholds', () => {
    expect(parseThreshold('p95<800')).toEqual({ metric: 'p95', operator: '<', value: 800 });
    expect(parseThreshold('errorRate < 1%')).toEqual({ metric: 'errorRate', operator: '<', value: 0.01 });
    expect(parseThreshold('p99<=2s')).toEqual({ metric: 'p99', operator: '<=', value: 2000 });
    expect(() => parseThreshold('p42<1')).toThrow();
  });

  it('runs a flow with virtual users and evaluates thresholds', async () => {
    const steps = stepsFor({
      id: 'c',
      name: 'c',
      items: [
        request({ id: 'login', name: 'Login', method: 'POST', url: `${base}/login`, body: { mode: 'json', raw: '{"user":"john"}' }, extract: [{ variable: 'token', from: 'jsonPath', path: 'token' }] }),
        request({ id: 'me', name: 'Me', url: `${base}/me`, auth: { type: 'bearer', token: '{{token}}' } }),
      ],
    });
    const before = seen.length;
    const report = await runLoadTest(steps, {
      vus: 4,
      iterations: 20,
      traceSampleRate: 1,
      sessionId: 'qa-load',
      thresholds: [parseThreshold('errorRate<1%'), parseThreshold('p95<2000'), { metric: 'p95', operator: '<', value: 0, stepId: 'me' }],
    });
    expect(report.iterations).toBe(20);
    expect(report.requests).toBe(40);
    expect(report.failures).toBe(0);
    expect(report.steps.map((step) => step.requests)).toEqual([20, 20]);
    expect(report.steps[1]!.statuses).toEqual({ '200': 20 });
    expect(report.thresholds.map((item) => item.passed)).toEqual([true, true, false]);
    expect(report.passed).toBe(false);
    expect(report.sampledTraces).toHaveLength(40);
    const sent = seen.slice(before);
    expect(sent.every((item) => item.headers['x-qa-session-id'] === 'qa-load')).toBe(true);
  });

  it('counts failures, stops on duration and honours the rate cap', async () => {
    const report = await runLoadTest([{ request: request({ id: 'f', url: `${base}/fail` }), path: [] }], { vus: 3, durationMs: 600, maxRps: 20 });
    expect(report.failures).toBe(report.requests);
    expect(report.requests).toBeLessThanOrEqual(15);
    expect(report.steps[0]!.errors[0]!.message).toBe('HTTP 503');
    expect(report.passed).toBe(false);
  });

  it('can be cancelled', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const report = await runLoadTest([{ request: request({ url: `${base}/slow` }), path: [] }], { vus: 2, durationMs: 10_000, signal: controller.signal });
    expect(report.cancelled).toBe(true);
    expect(report.durationMs).toBeLessThan(2_000);
  });
});

describe('layers', () => {
  const trace = 'f'.repeat(32);
  const call = (partial: Partial<LayerCall>): LayerCall => ({
    seq: 1, spanId: 's', traceId: trace, parentSpanId: null, sessionId: 'qa', serviceName: 'clear', kind: 'client', method: 'GET', url: 'http://x/', path: '/',
    statusCode: 200, status: 'ok', startedAt: 0, endedAt: 1, durationMs: 1, requestHeaders: {}, responseHeaders: {}, requestBody: null, responseBody: null, error: null, mockedBy: null,
    ...partial,
  });
  const calls = [
    call({ spanId: 'bff', kind: 'server', path: '/api/bills', durationMs: 400, startedAt: 1 }),
    call({ spanId: 'jcs', parentSpanId: 'bff', url: 'http://bill-analysis.dev/bills', path: '/bills', durationMs: 350, startedAt: 2 }),
    call({ spanId: 'tmf', parentSpanId: 'jcs', layer: 'tmf678', path: '/customerBill', durationMs: 300, startedAt: 3 }),
    call({ spanId: 'osb', parentSpanId: 'tmf', layer: 'osb', path: '/osb/bill', durationMs: 250, startedAt: 4, statusCode: 500, status: 'error' }),
    call({ spanId: 'other', traceId: 'e'.repeat(32) }),
  ];

  it('nests BFF → JCS → TMF → OSB for one trace', () => {
    const flat = flattenLayerTree(buildLayerTree(calls, trace));
    expect(flat.map((node) => `${node.depth}:${node.label}`)).toEqual(['0:BFF', '1:bill-analysis', '2:TMF678', '3:OSB']);
  });

  it('breaks load test latency down per layer', () => {
    const breakdown = layerBreakdown(calls, [{ traceId: trace, stepId: 'x', status: 200, durationMs: 500, at: 0 }]);
    expect(breakdown.tracesWithLayers).toBe(1);
    const osb = breakdown.layers.find((layer) => layer.label === 'OSB')!;
    expect(osb.errors).toBe(1);
    expect(osb.shareOfTotal).toBe(0.5);
  });

  it('reads calls from a control plane with per-process cursors', async () => {
    const requests: string[] = [];
    const fake: typeof fetch = async (input) => {
      requests.push(String(input));
      return new Response(JSON.stringify({ processId: 'p1', latestSeq: 2, calls: calls.slice(0, 2).map((item, index) => ({ ...item, seq: index + 1 })) }), { status: 200 });
    };
    const client = new ControlPlaneClient({ url: 'https://app/api/__apilens/', token: 't'.repeat(32), fetchImpl: fake });
    await client.poll();
    expect(requests[0]).toBe('https://app/api/__apilens/calls?limit=500&since=0');
    expect(requests[1]).toContain('cursors=p1%3A2');
    expect(client.callsForTraces([trace])).toHaveLength(2);
  });
});

describe('importers', () => {
  it('imports a Chrome "copy as cURL" command', () => {
    const imported = importCurl(`curl 'https://api.test/v1/pay?x=1' \\
  -H 'content-type: application/json' \\
  -H 'authorization: Bearer abc' \\
  --data-raw '{"amount":10}'`);
    expect(imported.method).toBe('POST');
    expect(imported.url).toBe('https://api.test/v1/pay?x=1');
    expect(imported.headers).toHaveLength(2);
    expect(imported.body?.mode).toBe('json');
    expect(JSON.parse(imported.body!.raw!)).toEqual({ amount: 10 });
  });

  it('round-trips through toCurl', () => {
    const imported = importCurl(`curl -X PUT "https://h/x" -H "A: it's"`);
    expect(importCurl(toCurl(imported)).headers).toEqual([{ key: 'A', value: "it's", enabled: true }]);
  });

  it('imports a Postman v2.1 collection with folders, auth and tests', () => {
    const collection = importPostmanCollection({
      info: { name: 'Payments', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}' }] },
      variable: [{ key: 'base', value: 'https://api.test' }],
      item: [
        {
          name: 'Checkout',
          item: [
            {
              name: 'Pay',
              request: {
                method: 'POST',
                url: { raw: '{{base}}/pay?dry=1', query: [{ key: 'dry', value: '1' }] },
                header: [{ key: 'X-Channel', value: 'web' }],
                body: { mode: 'raw', raw: '{"amount":1}', options: { raw: { language: 'json' } } },
              },
              event: [{ listen: 'test', script: { exec: ['pm.response.to.have.status(201);', 'pm.expect(pm.response.responseTime).to.be.below(500);'] } }],
            },
          ],
        },
      ],
    });
    expect(collection.name).toBe('Payments');
    expect(collection.auth).toEqual({ type: 'bearer', token: '{{token}}' });
    const pay = stepsFor(collection)[0]!;
    expect(pay.inheritedAuth).toEqual({ type: 'bearer', token: '{{token}}' });
    expect(pay.request.url).toBe('{{base}}/pay');
    expect(pay.request.query).toEqual([{ key: 'dry', value: '1', enabled: true }]);
    expect(pay.request.body).toEqual({ mode: 'json', raw: '{"amount":1}' });
    expect(pay.request.assertions).toEqual([
      { kind: 'status', operator: 'equals', expected: '201' },
      { kind: 'responseTime', operator: 'lessThan', expected: '500' },
    ]);
  });
});
