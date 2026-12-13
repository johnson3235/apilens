import { average } from '@apilens/core';
import { summarise, type LatencySummary, type SampledTrace } from './load';

/**
 * The part of an ApiLens Next SDK `ServerCall` the Studio reads. Calls come
 * from the app's control plane (`GET <controlUrl>/calls`): the BFF's own
 * spans, and the JCS → TMF → OSB calls the ApiLens relay recorded.
 */
export interface LayerCall {
  seq: number;
  spanId: string;
  traceId: string;
  parentSpanId: string | null;
  sessionId: string;
  serviceName: string;
  kind: 'server' | 'client';
  method: string;
  url: string;
  path: string;
  statusCode: number | null;
  status: 'ok' | 'error';
  startedAt: number;
  endedAt: number;
  durationMs: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  requestBody: CapturedBody | null;
  responseBody: CapturedBody | null;
  requestBodyOmitted?: string | null;
  responseBodyOmitted?: string | null;
  error: string | null;
  mockedBy: string | null;
  layer?: string | null;
}

/** A payload as the SDK and relay capture it: bounded, and redacted before it leaves the service. */
export interface CapturedBody {
  content: string;
  encoding: 'utf8' | 'base64';
  contentType: string | null;
  byteLength: number;
  truncated: boolean;
  redacted: boolean;
}

/** The body as text for display; base64 payloads are labelled, not decoded. */
export function capturedText(body: CapturedBody | null | undefined): string | null {
  if (!body) return null;
  return body.encoding === 'utf8' ? body.content : `[${body.byteLength} bytes, ${body.contentType ?? 'binary'}]`;
}

export interface LayerNode {
  call: LayerCall;
  /** BFF, JCS, TMF678, OSB…: what the row is, in the team's words. */
  label: string;
  depth: number;
  children: LayerNode[];
}

/** A short name for the layer a call belongs to. */
export function layerLabel(call: LayerCall): string {
  if (call.layer) {
    const layer = call.layer.trim();
    return /^tmf\d+$/i.test(layer) ? layer.toUpperCase() : layer.length <= 4 ? layer.toUpperCase() : layer;
  }
  if (call.kind === 'server') return 'BFF';
  // The BFF's own outgoing call: name it after the service it reached (usually a JCS service).
  try {
    const host = new URL(call.url).hostname;
    return /^[\d.]+$/.test(host) ? host : host.split('.')[0]!;
  } catch {
    return 'Backend';
  }
}

/**
 * A relayed call made by another relayed hop: the relay names the caller of an
 * OSB route `tmf676`, so the OSB call nests under the TMF676 call that was open
 * when it started (the same rule as the extension).
 */
function callerHop(node: LayerNode, all: LayerNode[]): LayerNode | undefined {
  const caller = node.call.layer ? node.call.serviceName?.toLowerCase() : '';
  if (!caller) return undefined;
  let best: LayerNode | undefined;
  for (const candidate of all) {
    const layer = candidate.call.layer?.toLowerCase();
    if (candidate === node || !layer || !layer.startsWith(caller)) continue;
    if (candidate.call.startedAt > node.call.startedAt || candidate.call.endedAt + 5 < node.call.endedAt) continue;
    if (!best || candidate.call.startedAt >= best.call.startedAt) best = candidate;
  }
  return best;
}

/** The calls of one trace as a tree, parents before children, siblings by start time. */
export function buildLayerTree(calls: LayerCall[], traceId: string): LayerNode[] {
  const wanted = traceId.toLowerCase();
  const inTrace = calls
    .filter((call) => call.traceId.toLowerCase() === wanted || call.traceId.toLowerCase().endsWith(wanted.slice(-16)))
    .sort((left, right) => left.startedAt - right.startedAt);
  const unique = new Map<string, LayerCall>();
  for (const call of inTrace) unique.set(call.spanId, call);

  const nodes = new Map<string, LayerNode>();
  for (const call of unique.values()) nodes.set(call.spanId, { call, label: layerLabel(call), depth: 0, children: [] });
  const all = [...nodes.values()];
  const roots: LayerNode[] = [];
  for (const node of all) {
    const parent = callerHop(node, all) ?? (node.call.parentSpanId ? nodes.get(node.call.parentSpanId) : undefined);
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const setDepth = (list: LayerNode[], depth: number) => {
    for (const node of list) {
      node.depth = depth;
      setDepth(node.children, depth + 1);
    }
  };
  setDepth(roots, 0);
  return roots;
}

export function flattenLayerTree(nodes: LayerNode[]): LayerNode[] {
  return nodes.flatMap((node) => [node, ...flattenLayerTree(node.children)]);
}

export interface LayerStats {
  label: string;
  /** A representative endpoint, e.g. `GET /tmf-api/customerBillManagement/v4/customerBill`. */
  endpoint: string;
  calls: number;
  errors: number;
  latency: LatencySummary;
  /** Average share of the end-to-end time spent in this layer's calls. */
  shareOfTotal: number;
}

export interface LayerBreakdown {
  /** Traced requests (each step of a sampled iteration is one). */
  tracesSampled: number;
  tracesWithLayers: number;
  layers: LayerStats[];
}

/**
 * Per layer latency during a load test, from the sampled iterations the relay
 * recorded. Answers "is it slow in JCS, in TMF622 or in OSB?".
 */
export function layerBreakdown(calls: LayerCall[], sampled: SampledTrace[]): LayerBreakdown {
  const byLayer = new Map<string, { endpoint: string; durations: number[]; errors: number; shares: number[] }>();
  let withLayers = 0;
  for (const trace of sampled) {
    const nodes = flattenLayerTree(buildLayerTree(calls, trace.traceId));
    if (nodes.length === 0) continue;
    withLayers += 1;
    for (const node of nodes) {
      const key = `${node.label} ${node.call.method} ${node.call.path}`;
      let entry = byLayer.get(key);
      if (!entry) {
        entry = { endpoint: `${node.call.method} ${node.call.path}`, durations: [], errors: 0, shares: [] };
        byLayer.set(key, entry);
      }
      entry.durations.push(node.call.durationMs);
      if (node.call.status === 'error' || (node.call.statusCode ?? 0) >= 400) entry.errors += 1;
      if (trace.durationMs > 0) entry.shares.push(Math.min(node.call.durationMs / trace.durationMs, 1));
    }
  }
  const layers = [...byLayer.entries()]
    .map(([key, entry]) => ({
      label: key.split(' ')[0]!,
      endpoint: entry.endpoint,
      calls: entry.durations.length,
      errors: entry.errors,
      latency: summarise(entry.durations),
      shareOfTotal: Math.round(average(entry.shares) * 1000) / 1000,
    }))
    .sort((left, right) => right.latency.p95 - left.latency.p95);
  return { tracesSampled: sampled.length, tracesWithLayers: withLayers, layers };
}

/** The slowest layer by p95, for a one-line verdict. */
export function slowestLayer(breakdown: LayerBreakdown): LayerStats | null {
  return breakdown.layers.reduce<LayerStats | null>((worst, layer) => (!worst || layer.latency.p95 > worst.latency.p95 ? layer : worst), null);
}

