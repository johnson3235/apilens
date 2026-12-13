import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Collection, Environment, LayerBreakdown, LoadReport } from '@apilens/studio-core';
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
  studio = await startStudio({ workspace: root, port: 0, sessionId: 'qa-studio-test', log: () => undefined });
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
