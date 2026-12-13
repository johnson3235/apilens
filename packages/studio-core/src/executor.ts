import { randomBytes } from 'node:crypto';
import { evaluateAssertions, extractVariables } from './assertions';
import { enabledPairs, resolveTemplate } from './variables';
import type {
  ExecutedRequest,
  ExecutedResponse,
  ExecutionResult,
  RequestAuth,
  StudioRequest,
  TraceContext,
  VariableScope,
} from './types';

export interface ExecuteOptions {
  /** Variables visible to the request (environment, collection, earlier flow steps). */
  scope?: VariableScope;
  /** Auth inherited from the folder / collection when the request says `inherit`. */
  inheritedAuth?: RequestAuth;
  /**
   * QA session to tag the call with. When set, the request carries
   * `x-qa-session-id` and a W3C `baggage` entry, so the ApiLens SDK and relay
   * record what the backend does with it (JCS → TMF → OSB).
   */
  sessionId?: string | null;
  timeoutMs?: number;
  /** Largest response body kept in the result; the call itself is never cut. */
  maxBodyBytes?: number;
  /** Keep the response body at all (load tests only need status and timing). */
  keepBody?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export const SESSION_HEADER = 'x-qa-session-id';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

export function newTraceContext(sessionId: string | null = null): TraceContext {
  return { traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'), sessionId };
}

export function traceparent(trace: TraceContext): string {
  return `00-${trace.traceId}-${trace.spanId}-01`;
}

function effectiveAuth(request: StudioRequest, inherited: RequestAuth | undefined): RequestAuth {
  const own = request.auth ?? { type: 'inherit' };
  if (own.type === 'inherit') return inherited && inherited.type !== 'inherit' ? inherited : { type: 'none' };
  return own;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const wanted = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === wanted);
}

/** Turns a saved request into the exact method, URL, headers and body that will be sent. */
export function buildRequest(request: StudioRequest, options: ExecuteOptions = {}, trace?: TraceContext): ExecutedRequest {
  const scope = options.scope ?? {};
  const resolve = (value: string) => resolveTemplate(value, scope);

  let rawUrl = resolve(request.url.trim());
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(rawUrl)) rawUrl = `http://${rawUrl}`;
  const url = new URL(rawUrl);
  for (const pair of enabledPairs(request.query)) url.searchParams.append(resolve(pair.key), resolve(pair.value));

  const headers: Record<string, string> = {};
  for (const pair of enabledPairs(request.headers)) headers[resolve(pair.key)] = resolve(pair.value);

  const auth = effectiveAuth(request, options.inheritedAuth);
  if (auth.type === 'bearer' && auth.token) headers.authorization = `Bearer ${resolve(auth.token)}`;
  if (auth.type === 'basic') {
    headers.authorization = `Basic ${Buffer.from(`${resolve(auth.username)}:${resolve(auth.password)}`).toString('base64')}`;
  }
  if (auth.type === 'apikey' && auth.key) {
    if (auth.in === 'query') url.searchParams.set(resolve(auth.key), resolve(auth.value));
    else headers[resolve(auth.key)] = resolve(auth.value);
  }

  let body: string | null = null;
  const mode = request.body?.mode ?? 'none';
  if (mode !== 'none' && request.method !== 'GET' && request.method !== 'HEAD') {
    if (mode === 'urlencoded' || mode === 'form') {
      const params = new URLSearchParams();
      for (const pair of enabledPairs(request.body?.fields)) params.append(resolve(pair.key), resolve(pair.value));
      body = params.toString();
      if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/x-www-form-urlencoded';
    } else {
      body = resolve(request.body?.raw ?? '');
      if (!hasHeader(headers, 'content-type')) {
        headers['content-type'] = mode === 'json' ? 'application/json' : mode === 'xml' ? 'application/xml' : 'text/plain';
      }
    }
  }

  if (trace) {
    if (!hasHeader(headers, 'traceparent')) headers.traceparent = traceparent(trace);
    if (trace.sessionId) {
      headers[SESSION_HEADER] = trace.sessionId;
      const baggage = `${SESSION_HEADER}=${encodeURIComponent(trace.sessionId)}`;
      const existing = Object.keys(headers).find((key) => key.toLowerCase() === 'baggage');
      if (existing) headers[existing] = `${headers[existing]},${baggage}`;
      else headers.baggage = baggage;
    }
  }

  return { method: request.method, url: url.toString(), headers, body };
}

function responseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  });
  return headers;
}

function parseJson(body: string, contentType: string | undefined): unknown {
  const looksJson = /json/i.test(contentType ?? '') || /^\s*[[{]/.test(body);
  if (!looksJson || body.length === 0) return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/** Sends one request and evaluates its assertions and extractions. */
export async function executeRequest(request: StudioRequest, options: ExecuteOptions = {}): Promise<ExecutionResult> {
  const trace = newTraceContext(options.sessionId ?? null);
  const startedAt = Date.now();
  let built: ExecutedRequest;
  try {
    built = buildRequest(request, options, trace);
  } catch (error) {
    return {
      requestId: request.id,
      name: request.name,
      startedAt,
      request: { method: request.method, url: request.url, headers: {}, body: null },
      response: null,
      error: `Invalid request: ${error instanceof Error ? error.message : String(error)}`,
      timings: { ttfbMs: 0, totalMs: 0 },
      assertions: [],
      extracted: {},
      trace,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('timeout')), options.timeoutMs ?? request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const begin = performance.now();
  let ttfbMs = 0;
  let response: ExecutedResponse | null = null;
  let error: string | null = null;
  try {
    const fetchImpl = options.fetchImpl ?? fetch;
    const raw = await fetchImpl(built.url, {
      method: built.method,
      headers: built.headers,
      body: built.body ?? undefined,
      redirect: 'follow',
      signal: controller.signal,
    });
    ttfbMs = performance.now() - begin;
    const bytes = Buffer.from(await raw.arrayBuffer());
    const keep = options.keepBody !== false;
    const cap = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const text = keep ? bytes.subarray(0, cap).toString('utf8') : '';
    const headers = responseHeaders(raw);
    response = {
      status: raw.status,
      statusText: raw.statusText,
      headers,
      body: text,
      json: keep ? parseJson(text, headers['content-type']) : undefined,
      sizeBytes: bytes.length,
      truncated: keep && bytes.length > cap,
    };
  } catch (caught) {
    const reason = caught instanceof Error ? caught : new Error(String(caught));
    const cause = (reason as Error & { cause?: { code?: string; message?: string } }).cause;
    if (controller.signal.aborted && !options.signal?.aborted) error = `Timed out after ${options.timeoutMs ?? request.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`;
    else if (options.signal?.aborted) error = 'Cancelled';
    else error = cause?.code ? `${cause.code}: ${cause.message ?? reason.message}` : reason.message;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onAbort);
  }
  const totalMs = performance.now() - begin;
  const timings = { ttfbMs: ttfbMs || totalMs, totalMs };

  return {
    requestId: request.id,
    name: request.name,
    startedAt,
    request: built,
    response,
    error,
    timings,
    assertions: evaluateAssertions(request.assertions, response, timings),
    extracted: extractVariables(request.extract, response),
    trace,
  };
}
