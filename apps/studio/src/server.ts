import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildLayerTree,
  compareWithBaseline,
  ControlPlaneClient,
  createBaseline,
  executeRequest,
  FaultController,
  findItem,
  suggestAssertions,
  suggestLayerChecks,
  flattenLayerTree,
  importCurl,
  importPostmanCollection,
  importPostmanEnvironment,
  layerBreakdown,
  newId,
  runLoadTest,
  stepsFor,
  toCurl,
  type Collection,
  type Environment,
  type ExecutionResult,
  type Fault,
  type FaultKind,
  type LoadOptions,
  type LoadProgress,
  type LoadReport,
  type RequestAuth,
  type StudioRequest,
  type VariableScope,
} from '@apilens/studio-core';
import { attachLayers, controlFor as resolveControl, runLayeredFlow, runResilienceReport } from './engine';
import { Workspace } from './workspace';

export const STUDIO_VERSION = '0.1.0';
const MAX_BODY = 16 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export interface StudioOptions {
  workspace: string;
  port?: number;
  host?: string;
  /** QA session sent with requests so the SDK and relay record them. */
  sessionId?: string;
  uiDir?: string;
  log?: (message: string) => void;
  /** How long to wait for relays to pick up new fault rules (they poll every 2 s). */
  faultArmMs?: number;
}

export interface StudioHandle {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

interface LoadRun {
  id: string;
  controller: AbortController;
  progress: LoadProgress | null;
  report: LoadReport | null;
  error: string | null;
  listeners: Set<ServerResponse>;
  environmentId: string | null;
  collectionId: string;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function readBody(message: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    message.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Body over 16 MB.'));
        message.destroy();
        return;
      }
      chunks.push(chunk);
    });
    message.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(text));
      } catch {
        reject(new HttpError(400, 'Body is not valid JSON.'));
      }
    });
    message.on('error', reject);
  });
}

function send(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

function defaultUiDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, 'ui'), join(here, '../dist/ui')]) {
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return join(here, 'ui');
}

/** The auth a request inherits from its folders and collection. */
function inheritedAuthFor(collection: Collection | null, requestId: string | undefined): RequestAuth | undefined {
  if (!collection || !requestId) return collection?.auth;
  return stepsFor(collection).find((step) => step.request.id === requestId)?.inheritedAuth ?? collection.auth;
}

/**
 * The Studio's local server: serves the UI and sends requests on its behalf,
 * so there is no CORS and the browser never holds the targets' cookies.
 *
 * Only loopback, and every API call needs the token printed in the page, so a
 * web page open in the same browser cannot use the Studio to reach internal
 * hosts (DNS rebinding is refused by the Host check).
 */
export async function startStudio(options: StudioOptions): Promise<StudioHandle> {
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK.has(host) && process.env.APILENS_STUDIO_ALLOW_REMOTE !== '1') {
    throw new Error(`Refusing to listen on ${host}: ApiLens Studio sends requests for whoever can reach it. Use 127.0.0.1.`);
  }
  const log = options.log ?? ((message: string) => console.log(message));
  const workspace = new Workspace(options.workspace);
  const token = randomBytes(24).toString('hex');
  const tokenBuffer = Buffer.from(token);
  const sessionId = options.sessionId ?? `studio-${randomBytes(4).toString('hex')}`;
  const uiDir = options.uiDir ?? defaultUiDir();
  const runs = new Map<string, LoadRun>();
  const clients = new Map<string, ControlPlaneClient>();

  const context = (collectionId: string | null | undefined, environmentId: string | null | undefined) => {
    const collection = collectionId ? workspace.collection(collectionId) : null;
    const environment = workspace.environment(environmentId ?? null);
    return { collection, environment, scope: workspace.scope(collection, environment) };
  };

  const controlFor = (environment: Environment | null, scope: VariableScope) => resolveControl(environment, scope, clients);

  /** Faults the user turned on, per environment; this session's rules in that app. */
  const faults = new Map<string, Fault[]>();
  const faultControllers = new Map<string, FaultController>();
  const faultsFor = (environment: Environment | null, scope: VariableScope): FaultController | null => {
    const control = controlFor(environment, scope);
    if (!control || !environment) return null;
    let controller = faultControllers.get(environment.id);
    if (!controller) {
      controller = new FaultController(control, sessionId, options.faultArmMs ?? 2_500);
      faultControllers.set(environment.id, controller);
    }
    return controller;
  };

  /** Long jobs (resilience reports) stream their events to the page. */
  interface Job {
    controller: AbortController;
    frames: string[];
    done: boolean;
    listeners: Set<ServerResponse>;
  }
  const jobs = new Map<string, Job>();
  const emit = (job: Job, event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    job.frames.push(frame);
    for (const listener of job.listeners) listener.write(frame);
  };
  const finish = (job: Job) => {
    job.done = true;
    for (const listener of job.listeners) listener.end();
    job.listeners.clear();
  };

  const authorised = (message: IncomingMessage): boolean => {
    const presented = Buffer.from(String(message.headers['x-studio-token'] ?? ''));
    return presented.length === tokenBuffer.length && timingSafeEqual(presented, tokenBuffer);
  };

  const hostAllowed = (message: IncomingMessage): boolean => {
    const value = String(message.headers.host ?? '');
    const name = value.startsWith('[') ? value.slice(0, value.indexOf(']') + 1) : value.split(':')[0]!;
    return LOOPBACK.has(name) || process.env.APILENS_STUDIO_ALLOW_REMOTE === '1';
  };

  const broadcast = (run: LoadRun, event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const listener of run.listeners) listener.write(frame);
  };

  async function api(message: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const method = message.method ?? 'GET';

    if (path === '/api/workspace' && method === 'GET') {
      const secrets = workspace.secrets();
      return send(response, 200, {
        version: STUDIO_VERSION,
        root: workspace.root,
        sessionId,
        collections: workspace.collections(),
        environments: workspace.environments(),
        // Names only: values stay on the server side of the page.
        secretKeys: Object.fromEntries(Object.entries(secrets).map(([id, values]) => [id, values.map((item) => item.key)])),
        history: workspace.history().map(({ request: _request, ...entry }) => entry),
      });
    }

    const collectionMatch = /^\/api\/collections\/([\w.-]+)$/.exec(path);
    if (collectionMatch && method === 'PUT') {
      const collection = (await readBody(message)) as Collection;
      if (!collection || collection.id !== collectionMatch[1] || !Array.isArray(collection.items)) throw new HttpError(400, 'Expected a collection with this id.');
      workspace.saveCollection(collection);
      return send(response, 200, { saved: collection.id });
    }
    if (collectionMatch && method === 'DELETE') {
      workspace.deleteCollection(collectionMatch[1]!);
      return send(response, 200, { deleted: collectionMatch[1] });
    }

    const environmentMatch = /^\/api\/environments\/([\w.-]+)$/.exec(path);
    if (environmentMatch && method === 'PUT') {
      const environment = (await readBody(message)) as Environment;
      if (!environment || environment.id !== environmentMatch[1] || !Array.isArray(environment.variables)) throw new HttpError(400, 'Expected an environment with this id.');
      workspace.saveEnvironment(environment);
      return send(response, 200, { saved: environment.id });
    }
    if (environmentMatch && method === 'DELETE') {
      workspace.deleteEnvironment(environmentMatch[1]!);
      return send(response, 200, { deleted: environmentMatch[1] });
    }

    const secretsMatch = /^\/api\/environments\/([\w.-]+)\/secrets$/.exec(path);
    if (secretsMatch && method === 'PUT') {
      const body = (await readBody(message)) as { values?: Array<{ key: string; value?: string }> };
      const existing = new Map((workspace.secrets()[secretsMatch[1]!] ?? []).map((item) => [item.key, item.value]));
      // An empty value keeps what is stored, so the page never needs to read a secret back.
      const values = (body.values ?? [])
        .filter((item) => item.key)
        .map((item) => ({ key: item.key, value: item.value ? item.value : (existing.get(item.key) ?? ''), enabled: true }));
      workspace.saveSecrets(secretsMatch[1]!, values);
      return send(response, 200, { saved: values.map((item) => item.key) });
    }

    if (path === '/api/send' && method === 'POST') {
      const body = (await readBody(message)) as { request: StudioRequest; collectionId?: string; environmentId?: string; record?: boolean };
      if (!body.request?.url) throw new HttpError(400, 'Request URL is empty.');
      const { collection, environment, scope } = context(body.collectionId, body.environmentId);
      const control = controlFor(environment, scope);
      const record = body.record !== false;
      const result = await executeRequest(body.request, {
        scope,
        inheritedAuth: inheritedAuthFor(collection, body.request.id),
        sessionId: record ? sessionId : null,
      });
      // Lets the relay recognise the backend's calls by trace too, when the app's SDK supports it. Best effort.
      if (record && control) void control.registerTraces([{ traceId: result.trace.traceId, sessionId }]).catch(() => 0);
      const layerChecks = body.request.layerChecks?.filter((check) => check.enabled !== false) ?? [];
      if (layerChecks.length) {
        if (record && control) await attachLayers(result, control, layerChecks, 4_000, scope);
        else result.layerChecks = layerChecks.map((check) => ({ check, passed: false, actual: 'not read', message: control ? 'Layer checks need “Trace layers” on.' : 'Layer checks need the environment’s control plane URL and token.' }));
      }
      workspace.addHistory(result, body.request);
      return send(response, 200, { result, layersAvailable: control !== null });
    }

    if (path === '/api/history' && method === 'DELETE') {
      workspace.clearHistory();
      return send(response, 200, { cleared: true });
    }

    const historyMatch = /^\/api\/history\/([\w.-]+)$/.exec(path);
    if (historyMatch && method === 'GET') {
      const entry = workspace.history().find((item) => item.id === historyMatch[1]);
      if (!entry) throw new HttpError(404, 'Not in history.');
      return send(response, 200, entry);
    }

    if (path === '/api/run' && method === 'POST') {
      const body = (await readBody(message)) as { collectionId: string; targetId?: string; environmentId?: string; bail?: boolean };
      const { collection, environment, scope } = context(body.collectionId, body.environmentId);
      if (!collection) throw new HttpError(404, 'Collection not found.');
      const steps = stepsFor(collection, body.targetId);
      if (steps.length === 0) throw new HttpError(400, 'Nothing to run in this selection.');
      const control = controlFor(environment, scope);
      const run = await runLayeredFlow(steps, { scope, sessionId, bail: body.bail, control, alwaysLayers: control !== null });
      return send(response, 200, run);
    }

    if (path === '/api/suggest' && method === 'POST') {
      const body = (await readBody(message)) as { result: ExecutionResult };
      if (!body.result) throw new HttpError(400, 'Expected a result.');
      return send(response, 200, { assertions: suggestAssertions(body.result), layerChecks: suggestLayerChecks(body.result.layers ?? []) });
    }

    if (path === '/api/faults' && (method === 'POST' || method === 'PUT')) {
      const body = (await readBody(message)) as { environmentId?: string; faults?: Fault[] };
      const { environment, scope } = context(null, body.environmentId);
      if (method === 'POST') return send(response, 200, { faults: environment ? (faults.get(environment.id) ?? []) : [] });
      const controller = faultsFor(environment, scope);
      if (!controller || !environment) throw new HttpError(400, 'Faults need the environment’s control plane URL and token.');
      const next = (body.faults ?? []).slice(0, 20);
      await controller.apply(next);
      faults.set(environment.id, next);
      return send(response, 200, { faults: next });
    }

    if (path === '/api/baseline' && method === 'POST') {
      const body = (await readBody(message)) as { collectionId: string; targetId?: string | null; environmentId?: string; action: 'get' | 'save' | 'compare' };
      const { collection, environment, scope } = context(body.collectionId, body.environmentId);
      if (!collection) throw new HttpError(404, 'Collection not found.');
      const targetId = body.targetId ?? null;
      const existing = workspace.baseline(collection.id, targetId);
      if (body.action === 'get') return send(response, 200, { baseline: existing ? { name: existing.name, createdAt: existing.createdAt, environment: existing.environment, steps: existing.steps.length, calls: existing.steps.reduce((total, step) => total + step.calls.length, 0) } : null });
      const steps = stepsFor(collection, targetId);
      if (steps.length === 0) throw new HttpError(400, 'Nothing to run in this selection.');
      const control = controlFor(environment, scope);
      const runOnce = () => runLayeredFlow(steps, { scope, sessionId, control, alwaysLayers: control !== null });
      if (body.action === 'save') {
        const first = await runOnce();
        // A second run teaches which values change on their own (ids, references, times).
        const second = await runOnce();
        const name = (targetId ? findItem(collection.items, targetId)?.name : null) ?? collection.name;
        const baseline = createBaseline({ collectionId: collection.id, targetId, name, environment: environment?.name ?? null }, first.results, second.results);
        workspace.saveBaseline(baseline);
        return send(response, 200, { saved: true, passed: first.passed, steps: baseline.steps.length, calls: baseline.steps.reduce((total, step) => total + step.calls.length, 0), volatile: Object.values(baseline.volatile).reduce((total, list) => total + list.length, 0) });
      }
      if (!existing) throw new HttpError(404, 'No baseline yet for this flow. Save one first.');
      const run = await runOnce();
      return send(response, 200, { comparison: compareWithBaseline(existing, run.results), run });
    }

    if (path === '/api/resilience' && method === 'POST') {
      const body = (await readBody(message)) as { collectionId: string; targetId?: string | null; environmentId?: string; slowMs?: number; kinds?: FaultKind[] };
      const { collection, environment, scope } = context(body.collectionId, body.environmentId);
      if (!collection) throw new HttpError(404, 'Collection not found.');
      const steps = stepsFor(collection, body.targetId ?? null);
      if (steps.length === 0) throw new HttpError(400, 'Nothing to run in this selection.');
      const control = controlFor(environment, scope);
      const controller = faultsFor(environment, scope);
      if (!control || !controller || !environment) throw new HttpError(400, 'The resilience report needs the environment’s control plane URL and token.');
      const id = newId();
      const job: Job = { controller: new AbortController(), frames: [], done: false, listeners: new Set() };
      jobs.set(id, job);
      while (jobs.size > 20) jobs.delete(jobs.keys().next().value as string);
      const userFaults = faults.get(environment.id) ?? [];
      runResilienceReport({
        steps,
        scope,
        sessionId,
        control,
        faults: controller,
        slowMs: body.slowMs,
        kinds: body.kinds,
        signal: job.controller.signal,
        onStatus: (text) => emit(job, 'status', { text }),
        onCell: (cell, index, total) => emit(job, 'cell', { cell, index, total }),
      })
        .then((report) => {
          emit(job, 'report', report);
          log(`Resilience report: ${report.cells.length} faults, score ${Math.round(report.score * 100)}%`);
        })
        .catch((error: unknown) => emit(job, 'failed', { error: error instanceof Error ? error.message : String(error) }))
        // Put back the faults the user had turned on by hand.
        .finally(() => void (userFaults.length ? controller.apply(userFaults, true) : Promise.resolve()).catch(() => undefined).finally(() => finish(job)));
      return send(response, 200, { jobId: id });
    }

    const jobMatch = /^\/api\/jobs\/([\w.-]+)\/(events|stop)$/.exec(path);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]!);
      if (!job) throw new HttpError(404, 'Job not found.');
      if (jobMatch[2] === 'stop' && method === 'POST') {
        job.controller.abort();
        return send(response, 200, { stopping: true });
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      for (const frame of job.frames) response.write(frame);
      if (job.done) {
        response.end();
        return;
      }
      job.listeners.add(response);
      message.on('close', () => job.listeners.delete(response));
      return;
    }

    if (path === '/api/load' && method === 'POST') {
      const body = (await readBody(message)) as {
        collectionId: string;
        targetId?: string;
        environmentId?: string;
        request?: StudioRequest;
        options: Omit<LoadOptions, 'scope' | 'sessionId' | 'onProgress' | 'signal'>;
      };
      const { collection, scope } = context(body.collectionId, body.environmentId);
      // An unsaved request from the editor can be load tested as is.
      const steps = body.request
        ? [{ request: body.request, inheritedAuth: inheritedAuthFor(collection, body.request.id), path: [] }]
        : collection
          ? stepsFor(collection, body.targetId)
          : [];
      if (steps.length === 0) throw new HttpError(400, 'Nothing to run in this selection.');
      const id = newId();
      const run: LoadRun = { id, controller: new AbortController(), progress: null, report: null, error: null, listeners: new Set(), environmentId: body.environmentId ?? null, collectionId: body.collectionId };
      runs.set(id, run);
      while (runs.size > 20) runs.delete(runs.keys().next().value as string);
      const loadOptions: LoadOptions = {
        ...body.options,
        scope,
        sessionId,
        signal: run.controller.signal,
        onProgress: (progress) => {
          run.progress = progress;
          broadcast(run, 'progress', progress);
        },
      };
      runLoadTest(steps, loadOptions)
        .then((report) => {
          run.report = report;
          broadcast(run, 'report', report);
          log(`Load test ${id}: ${report.requests} requests, ${(report.errorRate * 100).toFixed(2)}% failed, p95 ${report.latency.p95} ms — ${report.passed ? 'passed' : 'failed'}`);
        })
        .catch((error: unknown) => {
          run.error = error instanceof Error ? error.message : String(error);
          broadcast(run, 'failed', { error: run.error });
        })
        .finally(() => {
          for (const listener of run.listeners) listener.end();
          run.listeners.clear();
        });
      return send(response, 200, { runId: id });
    }

    const loadMatch = /^\/api\/load\/([\w.-]+)\/(events|stop|layers)$/.exec(path);
    if (loadMatch) {
      const run = runs.get(loadMatch[1]!);
      if (!run) throw new HttpError(404, 'Load test not found.');
      if (loadMatch[2] === 'stop' && method === 'POST') {
        run.controller.abort();
        return send(response, 200, { stopping: true });
      }
      if (loadMatch[2] === 'events' && method === 'GET') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        if (run.progress) response.write(`event: progress\ndata: ${JSON.stringify(run.progress)}\n\n`);
        if (run.report || run.error) {
          response.end(run.report ? `event: report\ndata: ${JSON.stringify(run.report)}\n\n` : `event: failed\ndata: ${JSON.stringify({ error: run.error })}\n\n`);
          return;
        }
        run.listeners.add(response);
        message.on('close', () => run.listeners.delete(response));
        return;
      }
      if (loadMatch[2] === 'layers' && method === 'POST') {
        if (!run.report) throw new HttpError(409, 'The load test has not finished yet.');
        const { environment, scope } = context(run.collectionId, run.environmentId);
        const control = controlFor(environment, scope);
        if (!control) throw new HttpError(400, 'Set the app control plane URL and token on the environment to see layers.');
        await control.poll(8);
        const calls = control.callsForTraces(run.report.sampledTraces.map((item) => item.traceId));
        return send(response, 200, layerBreakdown(calls, run.report.sampledTraces));
      }
    }

    if (path === '/api/layers' && method === 'POST') {
      const body = (await readBody(message)) as { environmentId?: string; collectionId?: string; traceId: string };
      const { environment, scope } = context(body.collectionId, body.environmentId);
      const control = controlFor(environment, scope);
      if (!control) {
        return send(response, 200, { configured: false, nodes: [] });
      }
      await control.poll();
      const tree = buildLayerTree(control.callsForTraces([body.traceId]), body.traceId);
      return send(response, 200, { configured: true, nodes: flattenLayerTree(tree).map((node) => ({ label: node.label, depth: node.depth, call: node.call })) });
    }

    if (path === '/api/control/health' && method === 'POST') {
      const body = (await readBody(message)) as { environmentId?: string };
      const { environment, scope } = context(null, body.environmentId);
      const control = controlFor(environment, scope);
      if (!control) throw new HttpError(400, 'Set the control plane URL and a token variable on this environment first.');
      return send(response, 200, { health: await control.health() });
    }

    if (path === '/api/import' && method === 'POST') {
      const body = (await readBody(message)) as { kind: 'postman' | 'postman-environment' | 'curl'; text: string };
      try {
        if (body.kind === 'curl') return send(response, 200, { request: importCurl(body.text) });
        if (body.kind === 'postman-environment') {
          const environment = importPostmanEnvironment(body.text);
          workspace.saveEnvironment(environment);
          return send(response, 200, { environment });
        }
        const collection = importPostmanCollection(body.text);
        workspace.saveCollection(collection);
        return send(response, 200, { collection });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    }

    if (path === '/api/export/curl' && method === 'POST') {
      const body = (await readBody(message)) as { request: StudioRequest; collectionId?: string; environmentId?: string };
      const { scope } = context(body.collectionId, body.environmentId);
      return send(response, 200, { curl: toCurl(body.request, scope) });
    }

    throw new HttpError(404, `No route for ${method} ${path}.`);
  }

  function serveUi(response: ServerResponse, path: string): void {
    const files: Record<string, string> = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/studio.css': 'studio.css' };
    const name = files[path];
    if (!name || !existsSync(join(uiDir, name))) {
      response.writeHead(name ? 503 : 404, { 'content-type': 'text/plain' });
      response.end(name ? 'The Studio UI is not built. Run: pnpm --filter @apilens/studio build' : 'Not found');
      return;
    }
    let content = readFileSync(join(uiDir, name));
    const type = name.endsWith('.html') ? 'text/html; charset=utf-8' : name.endsWith('.css') ? 'text/css' : 'text/javascript';
    if (name === 'index.html') content = Buffer.from(content.toString('utf8').replace('__STUDIO_TOKEN__', token));
    response.writeHead(200, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    });
    response.end(content);
  }

  const server: Server = createServer((message, response) => {
    const url = new URL(message.url ?? '/', 'http://studio.local');
    if (!hostAllowed(message)) {
      response.writeHead(421, { 'content-type': 'text/plain' });
      response.end('Unexpected Host header.');
      return;
    }
    if (!url.pathname.startsWith('/api/')) return serveUi(response, url.pathname);
    // EventSource cannot send headers, so the event stream takes the token in the query.
    const streamToken = url.pathname.endsWith('/events') ? url.searchParams.get('token') : null;
    if (streamToken !== null) message.headers['x-studio-token'] = streamToken;
    if (!authorised(message)) return send(response, 401, { error: 'Missing or wrong Studio token. Reload the page.' });
    api(message, response, url.pathname).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (!response.headersSent) send(response, status, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 7070, host, () => resolvePromise());
  });
  const port = (server.address() as AddressInfo).port;
  const url = `http://${host === '::1' ? '[::1]' : host}:${port}`;
  log(`ApiLens Studio ${STUDIO_VERSION} on ${url}`);
  log(`Workspace: ${workspace.root}`);
  log(`QA session: ${sessionId}`);

  return {
    url,
    port,
    token,
    async close() {
      for (const run of runs.values()) run.controller.abort();
      for (const job of jobs.values()) job.controller.abort();
      // Never leave a fault behind in a shared environment.
      await Promise.all([...faultControllers.values()].map((controller) => controller.clear().catch(() => undefined)));
      await new Promise<void>((resolvePromise) => {
        server.closeAllConnections?.();
        server.close(() => resolvePromise());
      });
    },
  };
}

