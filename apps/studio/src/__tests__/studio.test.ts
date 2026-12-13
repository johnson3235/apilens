import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BaselineComparison, Collection, Environment, ExecutionResult, Fault, FlowRunResult, LayerBreakdown, LoadReport, ResilienceReport, StudioRequest } from '@apilens/studio-core';
import { startDemoStack, type DemoStack } from '../demo/stack';
import { startStudio, type StudioHandle } from '../server';
import { Workspace } from '../workspace';
import { junitForLoad } from '../report';

let stack: DemoStack;
let studio: StudioHandle;
let root: string;

const collection: Collection = {
  id: 'payments',
  name: 'Payments',
  variables: [{ key: 'amount', value: '450' }],
  items: [
    {
      kind: 'folder',
      id: 'pay-flow',
      name: 'Pay my bill',
      items: [
        { kind: 'request', id: 'bills', name: 'Get bills', method: 'GET', url: '{{baseUrl}}/api/v1/bills', extract: [{ variable: 'billId', from: 'jsonPath', path: '$.bills[0].id' }] },
        {
          kind: 'request',
          id: 'pay',
          name: 'Pay',
          method: 'POST',
          url: '{{baseUrl}}/api/v1/payments',
          body: { mode: 'json', raw: '{"amount": {{amount}}, "billId": "{{billId}}"}' },
          assertions: [
            { kind: 'status', operator: 'equals', expected: '201' },
            { kind: 'jsonPath', target: '$.payment.status', operator: 'equals', expected: 'succeeded' },
          ],
        },
      ],
    },
  ],
};

async function call<T>(path: string, init: { method?: string; body?: unknown; token?: string | null; host?: string } = {}): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.token !== null) headers['x-studio-token'] = init.token ?? studio.token;
  if (init.host) headers.host = init.host;
  const response = await fetch(`${studio.url}${path}`, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  return { status: response.status, body: (await response.json().catch(() => null)) as T };
}

beforeAll(async () => {
  stack = await startDemoStack({ quiet: true });
  root = mkdtempSync(join(tmpdir(), 'studio-'));
  const workspace = new Workspace(root);
  workspace.saveCollection(collection);
  const environment: Environment = { id: 'demo', name: 'Demo', variables: [{ key: 'baseUrl', value: stack.jcs }], controlUrl: stack.control, controlTokenVariable: 'apilensControlToken' };
  workspace.saveEnvironment(environment);
  workspace.saveSecrets('demo', [{ key: 'apilensControlToken', value: stack.token }]);
  // The demo relay reads its rules every second: a fault is live after that.
  studio = await startStudio({ workspace: root, port: 0, sessionId: 'qa-studio-test', log: () => undefined, faultArmMs: 1_300 });
});

afterAll(async () => {
  await studio?.close();
  await stack?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('ApiLens Studio server', () => {
  it('refuses calls without the page token or with a foreign Host', async () => {
    expect((await call('/api/workspace', { token: null })).status).toBe(401);
    expect((await call('/api/workspace', { token: 'x'.repeat(48) })).status).toBe(401);
    // A DNS-rebinding page reaches 127.0.0.1 under its own host name: refused before any route runs.
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${studio.url}/api/workspace`, { headers: { host: 'evil.example:7070', 'x-studio-token': studio.token } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on('error', reject);
      request.end();
    });
    expect(status).toBe(421);
  });

  it('lists the workspace without revealing secrets', async () => {
    const { body } = await call<{ collections: Collection[]; secretKeys: Record<string, string[]>; sessionId: string }>('/api/workspace');
    expect(body.collections.map((item) => item.name)).toEqual(['Payments']);
    expect(body.secretKeys).toEqual({ demo: ['apilensControlToken'] });
    expect(JSON.stringify(body)).not.toContain(stack.token);
    expect(body.sessionId).toBe('qa-studio-test');
  });

  it('sends a request and shows the TMF and OSB calls behind it', async () => {
    const pay = (collection.items[0] as { items: Collection['items'] }).items[1]!;
    const { status, body } = await call<{ result: { response: { status: number }; trace: { traceId: string }; assertions: Array<{ passed: boolean }> }; layersAvailable: boolean }>('/api/send', {
      method: 'POST',
      body: { request: pay, collectionId: 'payments', environmentId: 'demo' },
    });
    expect(status).toBe(200);
    expect(body.result.response.status).toBe(201);
    expect(body.result.assertions.every((item) => item.passed)).toBe(true);
    expect(body.layersAvailable).toBe(true);

    let nodes: Array<{ label: string; depth: number; call: { requestBody: { content: string } | null; responseBody: { content: string } | null } }> = [];
    for (let attempt = 0; attempt < 20 && nodes.length < 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      nodes = (await call<{ nodes: typeof nodes }>('/api/layers', { method: 'POST', body: { traceId: body.result.trace.traceId, environmentId: 'demo' } })).body.nodes;
    }
    expect(nodes.map((node) => `${node.depth}:${node.label}`)).toEqual(['0:TMF678', '0:TMF676', '1:OSB']);
    const tmf676 = nodes[1]!.call;
    // Card numbers are redacted by the relay before they leave the service.
    expect(tmf676.requestBody?.content).toContain('"amount": 450');
    expect(tmf676.requestBody?.content).not.toContain('4111111111111111');
    expect(nodes[2]!.call.responseBody?.content).toContain('authorised');
  });

  it('runs a flow, passing extracted values to the next step', async () => {
    const { body } = await call<{ passed: boolean; scope: Record<string, string> }>('/api/run', { method: 'POST', body: { collectionId: 'payments', targetId: 'pay-flow', environmentId: 'demo' } });
    expect(body.passed).toBe(true);
    expect(body.scope.billId).toBe('CB-2024-11');
  });

  it('load tests a flow with live progress and a per-layer breakdown', async () => {
    const started = await call<{ runId: string }>('/api/load', {
      method: 'POST',
      body: { collectionId: 'payments', targetId: 'pay-flow', environmentId: 'demo', options: { vus: 4, iterations: 24, traceSampleRate: 0.5, thresholds: [{ metric: 'errorRate', operator: '<', value: 0.01 }] } },
    });
    expect(started.status).toBe(200);
    const events = await fetch(`${studio.url}/api/load/${started.body.runId}/events?token=${studio.token}`);
    const text = await events.text();
    const reportFrame = text.split('\n\n').find((frame) => frame.startsWith('event: report'))!;
    const report = JSON.parse(reportFrame.split('data: ')[1]!) as LoadReport;
    expect(report.requests).toBe(48);
    expect(report.failures).toBe(0);
    expect(report.passed).toBe(true);
    expect(report.steps.map((step) => step.name)).toEqual(['Get bills', 'Pay']);
    expect(report.sampledTraces.length).toBeGreaterThan(0);
    expect(junitForLoad('Payments', report)).toContain('failures="0"');

    await new Promise((resolve) => setTimeout(resolve, 400));
    const layers = await call<LayerBreakdown>(`/api/load/${started.body.runId}/layers`, { method: 'POST' });
    expect(layers.status).toBe(200);
    expect(layers.body.tracesWithLayers).toBeGreaterThan(0);
    expect(layers.body.layers.map((layer) => layer.label).sort()).toEqual(['OSB', 'TMF676', 'TMF678']);
  });

  it('imports a cURL command and exports one back', async () => {
    const imported = await call<{ request: { method: string; url: string } }>('/api/import', { method: 'POST', body: { kind: 'curl', text: `curl -X POST '${stack.jcs}/api/v1/payments' --json '{"amount":1}'` } });
    expect(imported.body.request).toMatchObject({ method: 'POST', url: `${stack.jcs}/api/v1/payments` });
    const exported = await call<{ curl: string }>('/api/export/curl', { method: 'POST', body: { request: imported.body.request, environmentId: 'demo' } });
    expect(exported.body.curl).toContain(`curl -X POST '${stack.jcs}/api/v1/payments'`);
  });
});

describe('Testing leap: layers, chaos, baselines, resilience', () => {
  const pay = (collection.items[0] as { items: StudioRequest[] }).items[1]!;
  const send = (request: StudioRequest) => call<{ result: ExecutionResult }>('/api/send', { method: 'POST', body: { request, collectionId: 'payments', environmentId: 'demo' } });
  const withBill = { ...pay, body: { mode: 'json' as const, raw: '{"amount": {{amount}}, "billId": "CB-2024-11"}' } };

  it('checks the TMF and OSB calls of one request, with {{variables}}', async () => {
    const request: StudioRequest = {
      ...withBill,
      layerChecks: [
        { layer: 'TMF676', property: 'requestJson', path: '$.amount', operator: 'equals', expected: '{{amount}}' },
        { layer: 'OSB', property: 'count', operator: 'equals', expected: '1' },
        { layer: '*', property: 'noErrors' },
        { layer: 'OSB', property: 'responseJson', path: '$.authorised', operator: 'equals', expected: 'false' },
      ],
    };
    const { body } = await send(request);
    const results = body.result.layerChecks ?? [];
    expect(results.map((item) => item.passed)).toEqual([true, true, true, false]);
    expect(results[0]!.message).toContain('450');
    expect(body.result.layers?.map((row) => row.label)).toEqual(expect.arrayContaining(['TMF678', 'TMF676', 'OSB']));

    const suggested = await call<{ assertions: unknown[]; layerChecks: Array<{ layer: string; property: string }> }>('/api/suggest', { method: 'POST', body: { result: body.result } });
    expect(suggested.body.assertions.length).toBeGreaterThan(2);
    expect(suggested.body.layerChecks).toEqual(expect.arrayContaining([expect.objectContaining({ layer: '*', property: 'noErrors' }), expect.objectContaining({ layer: 'OSB', property: 'count' })]));
  });

  it('breaks the OSB for this QA session only, and repairs it', async () => {
    const fault: Fault = { id: 'f1', layer: 'OSB', method: 'POST', urlPattern: '*/payments/authorise*', kind: 'status', statusCode: 500, body: '{"code":"OSB-500"}' };
    const applied = await call<{ faults: Fault[] }>('/api/faults', { method: 'PUT', body: { environmentId: 'demo', faults: [fault] } });
    expect(applied.status).toBe(200);
    const broken = await send(withBill);
    expect(broken.body.result.response?.status).toBe(502);

    // Another tester (another session) still gets the real OSB.
    const other = await fetch(`${stack.jcs}/api/v1/payments`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-qa-session-id': 'someone-else' }, body: '{"amount": 10}' });
    expect(other.status).toBe(201);

    const slow: Fault = { id: 'f2', layer: 'OSB', method: 'POST', urlPattern: '*/payments/authorise*', kind: 'latency', delayMs: 700 };
    await call('/api/faults', { method: 'PUT', body: { environmentId: 'demo', faults: [slow] } });
    const delayed = await send({ ...withBill, layerChecks: [{ layer: 'OSB', property: 'duration', operator: 'greaterThan', expected: '650' }] });
    expect(delayed.body.result.response?.status).toBe(201);
    expect(delayed.body.result.layerChecks?.[0]?.passed).toBe(true);

    await call('/api/faults', { method: 'PUT', body: { environmentId: 'demo', faults: [] } });
    expect((await send(withBill)).body.result.response?.status).toBe(201);
  }, 30_000);

  it('saves a baseline that ignores noise and catches a real change', async () => {
    const saved = await call<{ saved: boolean; volatile: number }>('/api/baseline', { method: 'POST', body: { collectionId: 'payments', targetId: 'pay-flow', environmentId: 'demo', action: 'save' } });
    expect(saved.body.saved).toBe(true);
    expect(saved.body.volatile).toBeGreaterThan(0);

    const same = await call<{ comparison: BaselineComparison; run: FlowRunResult }>('/api/baseline', { method: 'POST', body: { collectionId: 'payments', targetId: 'pay-flow', environmentId: 'demo', action: 'compare' } });
    expect(same.body.comparison.breaking).toBe(0);
    expect(same.body.comparison.changes.filter((change) => change.severity !== 'info' && change.kind !== 'slower')).toEqual([]);

    // The OSB starts answering without `authorised`: the baseline sees it two layers down.
    await call('/api/faults', { method: 'PUT', body: { environmentId: 'demo', faults: [{ id: 'c', layer: 'OSB', method: 'POST', urlPattern: '*/payments/authorise*', kind: 'corrupt', path: '$.authorised', operation: 'delete' }] } });
    const changed = await call<{ comparison: BaselineComparison }>('/api/baseline', { method: 'POST', body: { collectionId: 'payments', targetId: 'pay-flow', environmentId: 'demo', action: 'compare' } });
    await call('/api/faults', { method: 'PUT', body: { environmentId: 'demo', faults: [] } });
    expect(changed.body.comparison.breaking).toBeGreaterThan(0);
    expect(changed.body.comparison.changes).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'breaking', path: expect.stringContaining('authorised'), where: expect.stringContaining('OSB') })]));
  }, 30_000);

  it('grades how the endpoint copes when each layer fails', async () => {
    const started = await call<{ jobId: string }>('/api/resilience', { method: 'POST', body: { collectionId: 'payments', targetId: 'pay', environmentId: 'demo', kinds: ['status', 'network'] } });
    expect(started.status).toBe(200);
    const stream = await fetch(`${studio.url}/api/jobs/${started.body.jobId}/events?token=${studio.token}`);
    const text = await stream.text();
    const frame = text.split('\n\n').find((item) => item.startsWith('event: report'));
    expect(frame, text.slice(0, 500)).toBeDefined();
    const report = JSON.parse(frame!.slice(frame!.indexOf('data: ') + 6)) as ResilienceReport;
    expect(report.targets.map((target) => target.layer).sort()).toEqual(['OSB', 'TMF676', 'TMF678']);
    expect(report.cells).toHaveLength(3 * 3);
    // Every fault really fired, and the demo JCS answers 502 instead of hanging: graceful or leaking, never hanging.
    expect(report.cells.every((cell) => cell.outcome !== 'not-reached' && cell.outcome !== 'hang')).toBe(true);
    // Afterwards nothing is left broken.
    expect((await send(withBill)).body.result.response?.status).toBe(201);
  }, 90_000);
});
