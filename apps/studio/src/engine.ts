import {
  collectLayers,
  ControlPlaneClient,
  evaluateLayerChecks,
  FaultController,
  resilienceTargets,
  runFlow,
  runResilience,
  standardFaults,
  type FaultKind,
  type Environment,
  type ExecutionResult,
  type FlowRunResult,
  type FlowStep,
  type ResilienceCell,
  type ResilienceReport,
  type VariableScope,
} from '@apilens/studio-core';

/**
 * What the server and the CLI share: reaching an environment's control plane,
 * and runs that read the layer calls behind each request.
 */

/** The environment's control plane client, or null when it has no URL or token. */
export function controlFor(environment: Environment | null, scope: VariableScope, cache?: Map<string, ControlPlaneClient>): ControlPlaneClient | null {
  if (!environment?.controlUrl) return null;
  const url = environment.controlUrl.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, name: string) => scope[name] ?? match);
  const token = scope[environment.controlTokenVariable || 'apilensControlToken'] ?? '';
  if (!token) return null;
  const key = `${url}|${token}`;
  let client = cache?.get(key);
  if (!client) {
    client = new ControlPlaneClient({ url, token });
    cache?.set(key, client);
  }
  return client;
}

/** Reads the request's layer calls and evaluates its layer checks, in place. */
export async function attachLayers(result: ExecutionResult, control: ControlPlaneClient, checks = result.layerChecks?.map((item) => item.check), maxWaitMs = 4_000, scope?: VariableScope): Promise<void> {
  if (!result.trace.sessionId) return;
  const rows = await collectLayers(control, result.trace.traceId, { maxWaitMs });
  result.layers = rows;
  if (checks?.length) result.layerChecks = evaluateLayerChecks(checks, rows, scope);
}

export interface LayeredRunOptions {
  scope: VariableScope;
  sessionId: string;
  control: ControlPlaneClient | null;
  bail?: boolean;
  timeoutMs?: number;
  /** Read each step's layer calls even when it has no layer checks (baselines, resilience). */
  alwaysLayers?: boolean;
  onStep?: (result: ExecutionResult, index: number) => void;
  signal?: AbortSignal;
}

/** A flow run in which every step's layer checks are evaluated against what the relay recorded. */
export function runLayeredFlow(steps: FlowStep[], options: LayeredRunOptions): Promise<FlowRunResult> {
  return runFlow(steps, {
    scope: options.scope,
    sessionId: options.sessionId,
    bail: options.bail,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    onStep: options.onStep,
    afterStep: async (result, step, scope) => {
      const checks = step.request.layerChecks?.filter((check) => check.enabled !== false) ?? [];
      if (!options.control) {
        if (checks.length) {
          result.layerChecks = checks.map((check) => ({ check, passed: false, actual: 'not configured', message: 'Layer checks need the environment’s control plane URL and token.' }));
        }
        return;
      }
      if (checks.length || options.alwaysLayers) await attachLayers(result, options.control, checks, 3_000, scope);
    },
  });
}

export interface ResilienceRunOptions {
  steps: FlowStep[];
  scope: VariableScope;
  sessionId: string;
  control: ControlPlaneClient;
  faults: FaultController;
  slowMs?: number;
  /** Only these kinds of fault (default: slow, 500, 503, timeout, down). */
  kinds?: FaultKind[];
  onCell?: (cell: ResilienceCell, index: number, total: number) => void;
  onStatus?: (message: string) => void;
  signal?: AbortSignal;
}

/** Discovers the layers behind a flow with one clean run, then breaks each in turn. */
export async function runResilienceReport(options: ResilienceRunOptions): Promise<ResilienceReport> {
  options.onStatus?.('Running the flow once to find its layers…');
  await options.faults.apply([], false);
  const discovery = await runLayeredFlow(options.steps, { scope: options.scope, sessionId: options.sessionId, control: options.control, alwaysLayers: true, timeoutMs: 15_000 });
  const targets = resilienceTargets(discovery.results.flatMap((result) => result.layers ?? []));
  if (targets.length === 0) {
    throw new Error('No calls through the ApiLens relay were recorded for this flow, so there is nothing to break. Check the environment’s control plane settings and that the backend passes on x-qa-session-id or the trace.');
  }
  options.onStatus?.(`Found ${targets.length} relayed call(s). Breaking each in turn…`);
  return runResilience({
    targets,
    faultsFor: (target) => standardFaults(target.layer, target.method, target.urlPattern, options.slowMs ?? 3_000).filter((fault) => !options.kinds?.length || options.kinds.includes(fault.kind)),
    // Waits on the final clear too, so nothing is left broken when the report arrives.
    applyFault: (fault) => options.faults.apply(fault ? [fault] : [], true),
    runFlow: () => runLayeredFlow(options.steps, { scope: options.scope, sessionId: options.sessionId, control: options.control, alwaysLayers: true, timeoutMs: 15_000, signal: options.signal }),
    onCell: options.onCell,
    signal: options.signal,
  });
}
