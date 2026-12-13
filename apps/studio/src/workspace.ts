import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Baseline, Collection, Environment, ExecutionResult, KeyValue, VariableScope } from '@apilens/studio-core';
import { scopeFrom } from '@apilens/studio-core';

export interface HistoryEntry {
  id: string;
  at: number;
  name: string;
  method: string;
  url: string;
  status: number | null;
  durationMs: number;
  error: string | null;
  traceId: string;
  /** The request as it was in the editor, so it can be reopened. */
  request: unknown;
}

const SAFE_ID = /^[\w.-]{1,80}$/;
const HISTORY_LIMIT = 200;

/**
 * A Studio workspace is a folder of JSON files meant to be committed:
 *
 *   collections/<id>.json    requests, folders (flows), assertions
 *   environments/<id>.json   variables and the app's control plane URL
 *   baselines/<collection>--<target>.json   golden runs, layer calls included
 *   .local/                  never committed: secrets and history
 *     secrets.json           { "<environmentId>": [{ key, value }] } overriding environment values
 *     history.json
 */
export class Workspace {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
    for (const dir of ['collections', 'environments', 'baselines', '.local']) mkdirSync(join(this.root, dir), { recursive: true });
    const ignore = join(this.root, '.gitignore');
    if (!existsSync(ignore)) writeFileSync(ignore, '# Secrets and history stay on this machine.\n.local/\n');
  }

  private dir(kind: 'collections' | 'environments'): string {
    return join(this.root, kind);
  }

  private readAll<T>(kind: 'collections' | 'environments'): T[] {
    return readdirSync(this.dir(kind))
      .filter((file) => file.endsWith('.json'))
      .sort()
      .flatMap((file) => {
        try {
          return [JSON.parse(readFileSync(join(this.dir(kind), file), 'utf8')) as T];
        } catch {
          return [];
        }
      });
  }

  private write(path: string, value: unknown): void {
    // Write then rename, so a crash never leaves half a collection behind.
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temp, path);
  }

  private file(kind: 'collections' | 'environments', id: string): string {
    if (!SAFE_ID.test(id)) throw new Error(`Invalid id "${id}".`);
    return join(this.dir(kind), `${id}.json`);
  }

  collections(): Collection[] {
    return this.readAll<Collection>('collections');
  }

  collection(id: string): Collection | null {
    const path = this.file('collections', id);
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Collection) : null;
  }

  saveCollection(collection: Collection): void {
    this.write(this.file('collections', collection.id), collection);
  }

  deleteCollection(id: string): void {
    rmSync(this.file('collections', id), { force: true });
  }

  environments(): Environment[] {
    return this.readAll<Environment>('environments');
  }

  environment(id: string | null | undefined): Environment | null {
    if (!id) return null;
    const path = this.file('environments', id);
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Environment) : null;
  }

  saveEnvironment(environment: Environment): void {
    this.write(this.file('environments', environment.id), environment);
  }

  deleteEnvironment(id: string): void {
    rmSync(this.file('environments', id), { force: true });
  }

  private baselineFile(collectionId: string, targetId: string | null): string {
    const target = targetId ?? 'all';
    if (!SAFE_ID.test(collectionId) || !SAFE_ID.test(target)) throw new Error('Invalid id.');
    return join(this.root, 'baselines', `${collectionId}--${target}.json`);
  }

  baseline(collectionId: string, targetId: string | null): Baseline | null {
    const path = this.baselineFile(collectionId, targetId);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Baseline;
    } catch {
      return null;
    }
  }

  saveBaseline(baseline: Baseline): void {
    mkdirSync(join(this.root, 'baselines'), { recursive: true });
    this.write(this.baselineFile(baseline.collectionId, baseline.targetId), baseline);
  }

  private localFile(name: string): string {
    return join(this.root, '.local', name);
  }

  secrets(): Record<string, KeyValue[]> {
    const path = this.localFile('secrets.json');
    if (!existsSync(path)) return {};
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, KeyValue[]>;
    } catch {
      return {};
    }
  }

  saveSecrets(environmentId: string, values: KeyValue[]): void {
    if (!SAFE_ID.test(environmentId)) throw new Error('Invalid environment id.');
    const all = this.secrets();
    all[environmentId] = values;
    this.write(this.localFile('secrets.json'), all);
  }

  /** Collection variables, then the environment's, then this machine's secrets for it. */
  scope(collection: Collection | null, environment: Environment | null): VariableScope {
    return scopeFrom(collection?.variables, environment?.variables, environment ? this.secrets()[environment.id] : undefined);
  }

  history(): HistoryEntry[] {
    const path = this.localFile('history.json');
    if (!existsSync(path)) return [];
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as HistoryEntry[];
    } catch {
      return [];
    }
  }

  addHistory(result: ExecutionResult, request: unknown): HistoryEntry {
    const entry: HistoryEntry = {
      id: `${result.startedAt}-${result.trace.spanId}`,
      at: result.startedAt,
      name: result.name,
      method: result.request.method,
      url: result.request.url,
      status: result.response?.status ?? null,
      durationMs: Math.round(result.timings.totalMs),
      error: result.error,
      traceId: result.trace.traceId,
      request,
    };
    this.write(this.localFile('history.json'), [entry, ...this.history()].slice(0, HISTORY_LIMIT));
    return entry;
  }

  clearHistory(): void {
    this.write(this.localFile('history.json'), []);
  }
}
