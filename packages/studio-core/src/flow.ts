import { executeRequest, type ExecuteOptions } from './executor';
import type { Collection, CollectionItem, ExecutionResult, RequestAuth, StudioRequest, VariableScope } from './types';
import { scopeFrom } from './variables';

/** A request as it runs inside a flow: with the auth it inherits from its folders. */
export interface FlowStep {
  request: StudioRequest;
  inheritedAuth?: RequestAuth;
  /** Folder names from the collection root, for labels. */
  path: string[];
}

function inherit(parent: RequestAuth | undefined, own: RequestAuth | undefined): RequestAuth | undefined {
  return own && own.type !== 'inherit' ? own : parent;
}

/** Every request under `items`, in order, depth first. */
export function flattenItems(items: CollectionItem[], auth?: RequestAuth, path: string[] = []): FlowStep[] {
  const steps: FlowStep[] = [];
  for (const item of items) {
    if (item.kind === 'request') steps.push({ request: item, inheritedAuth: auth, path });
    else steps.push(...flattenItems(item.items, inherit(auth, item.auth), [...path, item.name]));
  }
  return steps;
}

export function findItem(items: CollectionItem[], id: string): CollectionItem | null {
  for (const item of items) {
    if (item.id === id) return item;
    if (item.kind === 'folder') {
      const found = findItem(item.items, id);
      if (found) return found;
    }
  }
  return null;
}

/**
 * The steps of `targetId` in `collection`: a single request, or every request
 * in a folder (a flow). With no target, the whole collection.
 */
export function stepsFor(collection: Collection, targetId?: string | null): FlowStep[] {
  const all = flattenItems(collection.items, collection.auth);
  if (!targetId || targetId === collection.id) return all;
  const target = findItem(collection.items, targetId);
  if (!target) return [];
  const ids = new Set(target.kind === 'request' ? [target.id] : flattenItems(target.items).map((step) => step.request.id));
  return all.filter((step) => ids.has(step.request.id));
}

export interface FlowRunOptions extends Omit<ExecuteOptions, 'scope' | 'inheritedAuth'> {
  scope?: VariableScope;
  /** Stop at the first failed request or assertion (default: carry on). */
  bail?: boolean;
  onStep?: (result: ExecutionResult, index: number) => void;
  /**
   * Runs after each request, before the next one starts: reads the request's
   * layer calls and evaluates its layer checks (set by the Studio server).
   */
  afterStep?: (result: ExecutionResult, step: FlowStep, scope: VariableScope) => Promise<void>;
}

export interface FlowRunResult {
  results: ExecutionResult[];
  passed: boolean;
  /** Variables at the end, including everything the steps extracted. */
  scope: VariableScope;
  durationMs: number;
}

export function stepPassed(result: ExecutionResult): boolean {
  return result.error === null && result.assertions.every((assertion) => assertion.passed) && (result.layerChecks ?? []).every((check) => check.passed);
}

/** Runs steps in order. Values a step extracts are visible to the steps after it. */
export async function runFlow(steps: FlowStep[], options: FlowRunOptions = {}): Promise<FlowRunResult> {
  const begin = performance.now();
  const scope = scopeFrom(options.scope);
  const results: ExecutionResult[] = [];
  for (const [index, step] of steps.entries()) {
    if (options.signal?.aborted) break;
    const result = await executeRequest(step.request, { ...options, scope, inheritedAuth: step.inheritedAuth });
    Object.assign(scope, result.extracted);
    if (options.afterStep) await options.afterStep(result, step, scope);
    results.push(result);
    options.onStep?.(result, index);
    if (options.bail && !stepPassed(result)) break;
  }
  return {
    results,
    passed: results.length === steps.length && results.every(stepPassed),
    scope,
    durationMs: performance.now() - begin,
  };
}
