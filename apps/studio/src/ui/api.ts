import type {
  Collection,
  Environment,
  ExecutionResult,
  FlowRunResult,
  LayerBreakdown,
  LayerCall,
  LoadOptions,
  LoadProgress,
  LoadReport,
  StudioRequest,
} from '@apilens/studio-core';

export interface HistoryItem {
  id: string;
  at: number;
  name: string;
  method: string;
  url: string;
  status: number | null;
  durationMs: number;
  error: string | null;
  traceId: string;
}

export interface WorkspaceData {
  version: string;
  root: string;
  sessionId: string;
  collections: Collection[];
  environments: Environment[];
  secretKeys: Record<string, string[]>;
  history: HistoryItem[];
}

export interface LayerRow {
  label: string;
  depth: number;
  call: LayerCall;
}

const token = document.querySelector<HTMLMetaElement>('meta[name="studio-token"]')?.content ?? '';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-studio-token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error ?? `HTTP ${response.status}`);
  return payload;
}

export type LoadSettings = Omit<LoadOptions, 'scope' | 'sessionId' | 'onProgress' | 'signal' | 'fetchImpl'>;

export const api = {
  workspace: () => call<WorkspaceData>('GET', '/api/workspace'),
  saveCollection: (collection: Collection) => call('PUT', `/api/collections/${collection.id}`, collection),
  deleteCollection: (id: string) => call('DELETE', `/api/collections/${id}`),
  saveEnvironment: (environment: Environment) => call('PUT', `/api/environments/${environment.id}`, environment),
  deleteEnvironment: (id: string) => call('DELETE', `/api/environments/${id}`),
  saveSecrets: (id: string, values: Array<{ key: string; value: string }>) => call('PUT', `/api/environments/${id}/secrets`, { values }),
  send: (request: StudioRequest, collectionId: string | null, environmentId: string | null, record: boolean) =>
    call<{ result: ExecutionResult; layersAvailable: boolean }>('POST', '/api/send', { request, collectionId, environmentId, record }),
  historyEntry: (id: string) => call<HistoryItem & { request: StudioRequest }>('GET', `/api/history/${id}`),
  clearHistory: () => call('DELETE', '/api/history'),
  run: (collectionId: string, targetId: string | null, environmentId: string | null, bail: boolean) =>
    call<FlowRunResult>('POST', '/api/run', { collectionId, targetId, environmentId, bail }),
  startLoad: (body: { collectionId: string | null; targetId?: string | null; environmentId: string | null; request?: StudioRequest; options: LoadSettings }) =>
    call<{ runId: string }>('POST', '/api/load', body),
  stopLoad: (runId: string) => call('POST', `/api/load/${runId}/stop`),
  loadLayers: (runId: string) => call<LayerBreakdown>('POST', `/api/load/${runId}/layers`),
  layers: (traceId: string, collectionId: string | null, environmentId: string | null) =>
    call<{ configured: boolean; nodes: LayerRow[] }>('POST', '/api/layers', { traceId, collectionId, environmentId }),
  controlHealth: (environmentId: string) => call<{ health: unknown }>('POST', '/api/control/health', { environmentId }),
  importText: (kind: 'postman' | 'postman-environment' | 'curl', text: string) =>
    call<{ collection?: Collection; environment?: Environment; request?: StudioRequest }>('POST', '/api/import', { kind, text }),
  curl: (request: StudioRequest, collectionId: string | null, environmentId: string | null) =>
    call<{ curl: string }>('POST', '/api/export/curl', { request, collectionId, environmentId }),
  /** Live progress of a load test; returns a function that stops listening. */
  watchLoad(runId: string, handlers: { progress: (value: LoadProgress) => void; report: (value: LoadReport) => void; failed: (error: string) => void }): () => void {
    const source = new EventSource(`/api/load/${runId}/events?token=${encodeURIComponent(token)}`);
    source.addEventListener('progress', (event) => handlers.progress(JSON.parse((event as MessageEvent).data)));
    source.addEventListener('report', (event) => {
      handlers.report(JSON.parse((event as MessageEvent).data));
      source.close();
    });
    source.addEventListener('failed', (event) => {
      handlers.failed(JSON.parse((event as MessageEvent).data).error);
      source.close();
    });
    return () => source.close();
  },
};
