/**
 * ApiLens Studio data model.
 *
 * Everything here is plain JSON so a workspace can live in a Git repository
 * next to the code it tests, be reviewed in a pull request and be run in CI.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export const HTTP_METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

export interface KeyValue {
  key: string;
  value: string;
  enabled?: boolean;
}

export type BodyMode = 'none' | 'json' | 'text' | 'xml' | 'urlencoded' | 'form';

export interface RequestBody {
  mode: BodyMode;
  /** Raw text for json / text / xml. */
  raw?: string;
  /** Fields for urlencoded / form. */
  fields?: KeyValue[];
}

export type RequestAuth =
  | { type: 'none' }
  | { type: 'inherit' }
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string }
  | { type: 'apikey'; key: string; value: string; in: 'header' | 'query' };

export type AssertionKind = 'status' | 'jsonPath' | 'header' | 'responseTime' | 'bodyContains';

export type AssertionOperator =
  | 'equals'
  | 'notEquals'
  | 'contains'
  | 'exists'
  | 'notExists'
  | 'lessThan'
  | 'greaterThan'
  | 'matches';

export interface Assertion {
  kind: AssertionKind;
  /** JSON path for `jsonPath`, header name for `header`; unused otherwise. */
  target?: string;
  operator: AssertionOperator;
  expected?: string;
  enabled?: boolean;
}

/** Saves part of a response into a variable for the next steps of a flow. */
export interface Extraction {
  variable: string;
  from: 'jsonPath' | 'header' | 'status';
  /** JSON path or header name. */
  path?: string;
}

/**
 * A check on the calls the backend made for a request (JCS → TMF → OSB), as
 * the ApiLens relay recorded them. `layer` is the label shown in the layers
 * view (`OSB`, `TMF676`, `BFF`…), or `*` for every layer.
 */
export interface LayerCheck {
  layer: string;
  /** Only calls whose path contains this text. */
  endpoint?: string;
  property: 'called' | 'notCalled' | 'count' | 'status' | 'duration' | 'requestJson' | 'responseJson' | 'noErrors';
  /** JSON path into the call's request or response body. */
  path?: string;
  operator?: AssertionOperator;
  expected?: string;
  enabled?: boolean;
}

export interface LayerCheckResult {
  check: LayerCheck;
  passed: boolean;
  actual: string;
  message: string;
}

export interface StudioRequest {
  kind: 'request';
  id: string;
  name: string;
  method: HttpMethod;
  url: string;
  query?: KeyValue[];
  headers?: KeyValue[];
  body?: RequestBody;
  auth?: RequestAuth;
  assertions?: Assertion[];
  extract?: Extraction[];
  /** Checks on the TMF / OSB calls behind this request. */
  layerChecks?: LayerCheck[];
  description?: string;
  /** Milliseconds; defaults to the workspace setting. */
  timeoutMs?: number;
}

export interface StudioFolder {
  kind: 'folder';
  id: string;
  name: string;
  items: CollectionItem[];
  auth?: RequestAuth;
  description?: string;
}

export type CollectionItem = StudioRequest | StudioFolder;

export interface Collection {
  id: string;
  name: string;
  items: CollectionItem[];
  variables?: KeyValue[];
  auth?: RequestAuth;
  description?: string;
}

export interface Environment {
  id: string;
  name: string;
  variables: KeyValue[];
  /**
   * The app's ApiLens control plane (Next SDK), for the JCS → TMF → OSB view:
   * e.g. `https://clear-dev.example.com/api/__apilens`.
   */
  controlUrl?: string;
  /** Name of a variable holding the control token, so the token itself never sits in the file. */
  controlTokenVariable?: string;
}

export type VariableScope = Record<string, string>;

export interface ExecutedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface Timings {
  /** Until response headers arrived. */
  ttfbMs: number;
  /** Until the whole body was read. */
  totalMs: number;
}

export interface ExecutedResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  /** Parsed body when it is JSON. */
  json?: unknown;
  sizeBytes: number;
  truncated: boolean;
}

export interface AssertionResult {
  assertion: Assertion;
  passed: boolean;
  actual: string;
  message: string;
}

export interface TraceContext {
  traceId: string;
  spanId: string;
  sessionId: string | null;
}

export interface ExecutionResult {
  requestId: string;
  name: string;
  startedAt: number;
  request: ExecutedRequest;
  response: ExecutedResponse | null;
  error: string | null;
  timings: Timings;
  assertions: AssertionResult[];
  extracted: VariableScope;
  trace: TraceContext;
  /** Set once the layer calls were read (only when the request has layer checks or a run asked for layers). */
  layerChecks?: LayerCheckResult[];
  /** The backend calls of this request, flattened, when they were read. */
  layers?: Array<{ label: string; depth: number; call: import('./layers').LayerCall }>;
}
