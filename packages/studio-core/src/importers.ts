import { randomUUID } from 'node:crypto';
import { buildRequest } from './executor';
import type {
  Assertion,
  Collection,
  CollectionItem,
  Environment,
  HttpMethod,
  KeyValue,
  RequestAuth,
  RequestBody,
  StudioRequest,
} from './types';
import { HTTP_METHODS } from './types';

export const newId = (): string => randomUUID().slice(0, 8);

function method(value: unknown): HttpMethod {
  const upper = typeof value === 'string' ? value.toUpperCase() : 'GET';
  return (HTTP_METHODS as string[]).includes(upper) ? (upper as HttpMethod) : 'GET';
}

/* ------------------------------------------------------------------ Postman */

type PostmanKv = { key?: string; value?: unknown; disabled?: boolean; type?: string };

function kv(list: unknown): KeyValue[] {
  if (!Array.isArray(list)) return [];
  return (list as PostmanKv[])
    .filter((item) => item && typeof item.key === 'string')
    .map((item) => ({ key: item.key!, value: item.value === undefined || item.value === null ? '' : String(item.value), enabled: !item.disabled }));
}

function postmanAuth(auth: unknown): RequestAuth | undefined {
  if (!auth || typeof auth !== 'object') return undefined;
  const value = auth as { type?: string } & Record<string, unknown>;
  const field = (name: string): string => {
    const list = value[value.type ?? ''];
    if (!Array.isArray(list)) return '';
    const entry = (list as PostmanKv[]).find((item) => item.key === name);
    return entry?.value === undefined ? '' : String(entry.value);
  };
  switch (value.type) {
    case 'noauth':
      return { type: 'none' };
    case 'bearer':
      return { type: 'bearer', token: field('token') };
    case 'basic':
      return { type: 'basic', username: field('username'), password: field('password') };
    case 'apikey':
      return { type: 'apikey', key: field('key'), value: field('value'), in: field('in') === 'query' ? 'query' : 'header' };
    default:
      return undefined;
  }
}

function postmanBody(body: unknown): RequestBody | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const value = body as { mode?: string; raw?: string; urlencoded?: unknown; formdata?: unknown; options?: { raw?: { language?: string } } };
  if (value.mode === 'raw') {
    const language = value.options?.raw?.language;
    const raw = value.raw ?? '';
    const mode = language === 'json' || (!language && /^\s*[[{]/.test(raw)) ? 'json' : language === 'xml' ? 'xml' : 'text';
    return { mode, raw };
  }
  if (value.mode === 'urlencoded') return { mode: 'urlencoded', fields: kv(value.urlencoded) };
  if (value.mode === 'formdata') return { mode: 'form', fields: kv(value.formdata).filter((field) => field.key) };
  return undefined;
}

/** Turns simple `pm.expect(...)` / `pm.response.to.have.status(...)` tests into assertions. */
function postmanTests(events: unknown): Assertion[] {
  if (!Array.isArray(events)) return [];
  const script = (events as Array<{ listen?: string; script?: { exec?: string[] | string } }>)
    .filter((event) => event.listen === 'test')
    .map((event) => (Array.isArray(event.script?.exec) ? event.script!.exec.join('\n') : (event.script?.exec ?? '')))
    .join('\n');
  const assertions: Assertion[] = [];
  for (const match of script.matchAll(/to\.have\.status\((\d{3})\)/g)) assertions.push({ kind: 'status', operator: 'equals', expected: match[1] });
  for (const match of script.matchAll(/responseTime\)\.to\.be\.below\((\d+)\)/g)) {
    assertions.push({ kind: 'responseTime', operator: 'lessThan', expected: match[1] });
  }
  return assertions;
}

function postmanUrl(url: unknown): { url: string; query: KeyValue[] } {
  if (typeof url === 'string') return { url, query: [] };
  if (!url || typeof url !== 'object') return { url: '', query: [] };
  const value = url as { raw?: string; query?: unknown };
  const raw = value.raw ?? '';
  const query = kv(value.query);
  // The query lives in `query`; keep the URL without it so it is not sent twice.
  return { url: query.length ? raw.split('?')[0]! : raw, query };
}

function postmanItems(items: unknown): CollectionItem[] {
  if (!Array.isArray(items)) return [];
  return (items as Array<Record<string, unknown>>).map((item): CollectionItem => {
    if (Array.isArray(item.item)) {
      return { kind: 'folder', id: newId(), name: String(item.name ?? 'Folder'), items: postmanItems(item.item), auth: postmanAuth(item.auth) };
    }
    const request = (typeof item.request === 'string' ? { url: item.request } : (item.request ?? {})) as Record<string, unknown>;
    const { url, query } = postmanUrl(request.url);
    return {
      kind: 'request',
      id: newId(),
      name: String(item.name ?? url ?? 'Request'),
      method: method(request.method),
      url,
      query,
      headers: kv(request.header),
      body: postmanBody(request.body),
      auth: postmanAuth(request.auth) ?? { type: 'inherit' },
      assertions: postmanTests(item.event),
      description: typeof request.description === 'string' ? request.description : undefined,
    };
  });
}

/** Imports a Postman collection (v2.0 / v2.1 JSON export). */
export function importPostmanCollection(input: unknown): Collection {
  const value = (typeof input === 'string' ? JSON.parse(input) : input) as Record<string, unknown>;
  const collection = (value.collection ?? value) as Record<string, unknown>;
  const info = (collection.info ?? {}) as { name?: string; description?: string };
  if (!Array.isArray(collection.item)) throw new Error('Not a Postman collection: no "item" list.');
  return {
    id: newId(),
    name: info.name ?? 'Imported collection',
    description: typeof info.description === 'string' ? info.description : undefined,
    items: postmanItems(collection.item),
    variables: kv(collection.variable),
    auth: postmanAuth(collection.auth),
  };
}

/** Imports a Postman environment export. */
export function importPostmanEnvironment(input: unknown): Environment {
  const value = (typeof input === 'string' ? JSON.parse(input) : input) as { name?: string; values?: Array<PostmanKv & { enabled?: boolean }> };
  if (!Array.isArray(value.values)) throw new Error('Not a Postman environment: no "values" list.');
  return {
    id: newId(),
    name: value.name ?? 'Imported environment',
    variables: value.values.map((item) => ({ key: item.key ?? '', value: item.value === undefined ? '' : String(item.value), enabled: item.enabled !== false })),
  };
}

/* --------------------------------------------------------------------- cURL */

/** Splits a shell command line, honouring quotes and line continuations. */
export function shellSplit(input: string): string[] {
  const text = input.replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ');
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote) {
      if (char === quote) quote = null;
      else if (char === '\\' && quote === '"' && index + 1 < text.length && '"\\$`'.includes(text[index + 1]!)) current += text[++index]!;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (char === '$' && text[index + 1] === "'") {
      quote = "'";
      started = true;
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) tokens.push(current);
      current = '';
      started = false;
      continue;
    }
    if (char === '\\' && index + 1 < text.length) {
      current += text[++index]!;
      started = true;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

/** Imports a `curl` command, as copied from Chrome DevTools, the ApiLens extension or a terminal. */
export function importCurl(command: string): StudioRequest {
  const tokens = shellSplit(command.trim());
  if (tokens[0]?.toLowerCase() !== 'curl') throw new Error('Expected a command starting with curl.');
  let url = '';
  let verb: string | null = null;
  const headers: KeyValue[] = [];
  const data: string[] = [];
  let auth: RequestAuth = { type: 'inherit' };
  let forceGet = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const next = () => tokens[++index] ?? '';
    if (token === '-X' || token === '--request') verb = next();
    else if (token.startsWith('-X') && token.length > 2) verb = token.slice(2);
    else if (token === '-H' || token === '--header') {
      const header = next();
      const colon = header.indexOf(':');
      if (colon > 0) headers.push({ key: header.slice(0, colon).trim(), value: header.slice(colon + 1).trim(), enabled: true });
    } else if (['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json'].includes(token)) {
      if (token === '--json' && !headers.some((item) => item.key.toLowerCase() === 'content-type')) {
        headers.push({ key: 'Content-Type', value: 'application/json', enabled: true });
      }
      data.push(next());
    } else if (token === '-u' || token === '--user') {
      const [username, ...rest] = next().split(':');
      auth = { type: 'basic', username: username ?? '', password: rest.join(':') };
    } else if (token === '-b' || token === '--cookie') headers.push({ key: 'Cookie', value: next(), enabled: true });
    else if (token === '-A' || token === '--user-agent') headers.push({ key: 'User-Agent', value: next(), enabled: true });
    else if (token === '-e' || token === '--referer') headers.push({ key: 'Referer', value: next(), enabled: true });
    else if (token === '-G' || token === '--get') forceGet = true;
    else if (token === '--url') url = next();
    else if (['-o', '--output', '-w', '--write-out', '--connect-timeout', '-m', '--max-time', '--retry', '-x', '--proxy', '--cacert', '--cert', '--key', '-F', '--form'].includes(token)) next();
    else if (!token.startsWith('-') && !url) url = token;
  }
  if (!url) throw new Error('No URL found in the curl command.');

  const contentType = headers.find((item) => item.key.toLowerCase() === 'content-type')?.value ?? '';
  const raw = data.join('&');
  let body: RequestBody | undefined;
  let query: KeyValue[] = [];
  if (raw && forceGet) {
    query = raw.split('&').map((pair) => {
      const [key, ...rest] = pair.split('=');
      return { key: decodeURIComponent(key ?? ''), value: decodeURIComponent(rest.join('=')), enabled: true };
    });
  } else if (raw) {
    const mode = /json/i.test(contentType) || /^\s*[[{]/.test(raw) ? 'json' : /xml/i.test(contentType) ? 'xml' : /urlencoded/i.test(contentType) || (!contentType && raw.includes('=')) ? 'urlencoded' : 'text';
    body =
      mode === 'urlencoded'
        ? {
            mode,
            fields: raw.split('&').map((pair) => {
              const [key, ...rest] = pair.split('=');
              return { key: decodeURIComponent(key ?? ''), value: decodeURIComponent(rest.join('=').replace(/\+/g, ' ')), enabled: true };
            }),
          }
        : { mode, raw: mode === 'json' ? prettyJson(raw) : raw };
  }

  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    /* keep the URL as the name */
  }
  return {
    kind: 'request',
    id: newId(),
    name: `${(verb ?? (raw && !forceGet ? 'POST' : 'GET')).toUpperCase()} ${path}`,
    method: method(verb ?? (raw && !forceGet ? 'POST' : 'GET')),
    url,
    query,
    headers,
    body,
    auth,
  };
}

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** The request as a curl command, variables resolved. */
export function toCurl(request: StudioRequest, scope: Record<string, string> = {}): string {
  const built = buildRequest(request, { scope });
  const parts = [`curl -X ${built.method} ${shellQuote(built.url)}`];
  for (const [key, value] of Object.entries(built.headers)) parts.push(`-H ${shellQuote(`${key}: ${value}`)}`);
  if (built.body !== null) parts.push(`--data-raw ${shellQuote(built.body)}`);
  return parts.join(' \\\n  ');
}
