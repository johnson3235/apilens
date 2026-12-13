import type { LayerCall } from './layers';

export interface ControlClientOptions {
  /** e.g. `https://clear-dev.example.com/api/__apilens` */
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** Calls kept in memory, newest first out. */
  maxCalls?: number;
}

const PAGE = 500;

/**
 * Reads what the ApiLens Next SDK and relay recorded, from the app's control
 * plane. Keeps one cursor per app process (pods behind a load balancer each
 * answer for themselves), like the extension does.
 */
export class ControlPlaneClient {
  private readonly cursors = new Map<string, number>();
  private readonly calls = new Map<string, LayerCall>();
  private readonly maxCalls: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ControlClientOptions) {
    this.maxCalls = options.maxCalls ?? 20_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get base(): string {
    return this.options.url.replace(/\/+$/, '');
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await this.fetchImpl(`${this.base}/${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.options.token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
      signal: init.signal ?? AbortSignal.timeout(10_000),
    });
    if (response.status === 401) throw new Error('The control token does not match the app (HTTP 401).');
    if (response.status === 404) throw new Error('No ApiLens control plane at this URL, or it is disabled (HTTP 404).');
    if (response.status === 429) throw new Error('The control plane is rate limiting; try again in a moment (HTTP 429).');
    return response;
  }

  async health(): Promise<unknown> {
    const response = await this.request('health');
    return response.json();
  }

  /**
   * Tells the app whose trace these are, so a relay recognises a backend's
   * calls by trace even when the request did not pass through the app.
   * Needs a Next SDK with the `traces` control operation (added with ApiLens
   * Studio); older apps answer 404, and the session header alone is used.
   */
  async registerTraces(traces: Array<{ traceId: string; sessionId: string }>): Promise<number> {
    if (traces.length === 0) return 0;
    let registered = 0;
    for (let index = 0; index < traces.length; index += 100) {
      const response = await this.request('traces', { method: 'POST', body: JSON.stringify({ traces: traces.slice(index, index + 100) }) }).catch(() => null);
      if (!response?.ok) return registered;
      const payload = (await response.json().catch(() => ({}))) as { registered?: number };
      registered += payload.registered ?? 0;
    }
    return registered;
  }

  /** Fetches new calls from every process that answers, a few requests at most. */
  async poll(rounds = 4): Promise<number> {
    let added = 0;
    for (let round = 0; round < rounds; round += 1) {
      const cursors = [...this.cursors.entries()].map(([id, seq]) => `${id}:${seq}`).join(',');
      const response = await this.request(`calls?limit=${PAGE}${cursors ? `&cursors=${encodeURIComponent(cursors)}` : '&since=0'}`);
      if (!response.ok) throw new Error(`Control plane answered HTTP ${response.status}.`);
      const payload = (await response.json()) as { processId: string; latestSeq: number; calls: LayerCall[] };
      const known = this.cursors.has(payload.processId);
      let highest = this.cursors.get(payload.processId) ?? 0;
      for (const call of payload.calls ?? []) {
        const key = `${payload.processId}:${call.seq}:${call.spanId}`;
        if (!this.calls.has(key)) added += 1;
        this.calls.set(key, call);
        if (call.seq > highest) highest = call.seq;
      }
      this.cursors.set(payload.processId, highest);
      while (this.calls.size > this.maxCalls) this.calls.delete(this.calls.keys().next().value as string);
      // Done when this pod has no more pages and it was not a pod we had never seen.
      if ((payload.calls?.length ?? 0) < PAGE && known) break;
    }
    return added;
  }

  callsForTraces(traceIds: string[]): LayerCall[] {
    const keys = new Set(traceIds.map((id) => id.toLowerCase().slice(-16)));
    return [...this.calls.values()].filter((call) => keys.has(call.traceId.toLowerCase().slice(-16)));
  }

  allCalls(): LayerCall[] {
    return [...this.calls.values()];
  }
}
