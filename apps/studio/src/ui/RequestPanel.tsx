import { useCallback, useEffect, useRef, useState } from 'react';
import type { Assertion, BodyMode, CapturedBody, ExecutionResult, Extraction, HttpMethod, LayerCall, LayerCheck, RequestAuth, StudioRequest } from '@apilens/studio-core';
import { api, type LayerRow } from './api';
import { BodyView, bytes, Count, HeadersTable, KeyValueEditor, ms, statusClass, Tabs } from './components';

function bodyText(body: CapturedBody | null | undefined): string | null {
  if (!body) return null;
  return body.encoding === 'utf8' ? body.content : `[${body.byteLength} bytes, ${body.contentType ?? 'binary'}]`;
}

const METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

type EditorTab = 'params' | 'headers' | 'body' | 'auth' | 'tests' | 'layerChecks' | 'extract';
type ResponseTab = 'body' | 'headers' | 'tests' | 'layers' | 'request';

/** Splits `?a=1&b=2` off the URL into query rows, so pasting a full URL just works. */
function absorbQuery(request: StudioRequest, url: string): StudioRequest {
  const at = url.indexOf('?');
  if (at < 0 || url.includes('{{', at) || url.length - at < 2) return { ...request, url };
  const params = new URLSearchParams(url.slice(at + 1));
  const query = [...(request.query ?? [])];
  params.forEach((value, key) => query.push({ key, value, enabled: true }));
  return { ...request, url: url.slice(0, at), query };
}

export function RequestPanel(props: {
  request: StudioRequest;
  onChange: (request: StudioRequest) => void;
  onSave: () => void;
  dirty: boolean;
  saveLabel: string;
  collectionId: string | null;
  environmentId: string | null;
  onLoadTest: () => void;
  onSent: () => void;
  /** “Break this call” on a layer row. */
  onBreak?: (label: string, call: LayerCall) => void;
}) {
  const { request, onChange } = props;
  const [tab, setTab] = useState<EditorTab>('params');
  const [responseTab, setResponseTab] = useState<ResponseTab>('body');
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<ExecutionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [layersAvailable, setLayersAvailable] = useState(false);
  const [record, setRecord] = useState(true);
  const [curl, setCurl] = useState<string | null>(null);
  const [layerRows, setLayerRows] = useState<LayerRow[]>([]);
  const [suggesting, setSuggesting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const lastId = useRef(request.id);

  useEffect(() => {
    if (lastId.current !== request.id) {
      lastId.current = request.id;
      setResult(null);
      setError(null);
      setCurl(null);
      setLayerRows([]);
      setNotice(null);
    }
  }, [request.id]);

  /** Reads the response (and the layers behind it) and proposes checks that would catch a regression. */
  const generateChecks = async () => {
    if (!result) return;
    setSuggesting(true);
    setNotice(null);
    try {
      const layers = result.layers?.length ? result.layers : layerRows;
      const answer = await api.suggest({ ...result, layers });
      const assertionKey = (item: Assertion) => `${item.kind}|${item.target ?? ''}|${item.operator}`;
      const layerKey = (item: LayerCheck) => `${item.layer}|${item.endpoint ?? ''}|${item.property}|${item.path ?? ''}`;
      const haveA = new Set((request.assertions ?? []).map(assertionKey));
      const haveL = new Set((request.layerChecks ?? []).map(layerKey));
      const newA = answer.assertions.filter((item) => !haveA.has(assertionKey(item)));
      const newL = answer.layerChecks.filter((item) => !haveL.has(layerKey(item)));
      onChange({ ...request, assertions: [...(request.assertions ?? []), ...newA], layerChecks: [...(request.layerChecks ?? []), ...newL] });
      setNotice(newA.length + newL.length ? `Added ${newA.length} response checks and ${newL.length} layer checks. Review them, then Save.` : 'Nothing new to add: your checks already cover this response.');
      setTab(newL.length && !newA.length ? 'layerChecks' : 'tests');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSuggesting(false);
    }
  };

  const sendNow = useCallback(async () => {
    setSending(true);
    setError(null);
    try {
      const answer = await api.send(request, props.collectionId, props.environmentId, record);
      setResult(answer.result);
      setLayersAvailable(answer.layersAvailable);
      props.onSent();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSending(false);
    }
  }, [request, props.collectionId, props.environmentId, record, props.onSent]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        void sendNow();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        props.onSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sendNow, props.onSave]);

  const bodyMode = request.body?.mode ?? 'none';
  const allChecks = [...(result?.assertions ?? []), ...(result?.layerChecks ?? [])];
  const failedChecks = allChecks.filter((item) => !item.passed).length;

  return (
    <div className="request-panel">
      <div className="request-title">
        <input className="name-input" value={request.name} onChange={(event) => onChange({ ...request, name: event.target.value })} aria-label="Request name" />
        <span className="tabs-spacer" />
        <label className="toggle" title="Send x-qa-session-id and a trace, so the ApiLens SDK and relay record what the backend does with this call">
          <input type="checkbox" checked={record} onChange={(event) => setRecord(event.target.checked)} /> Trace layers
        </label>
        <button
          onClick={async () => {
            try {
              setCurl((await api.curl(request, props.collectionId, props.environmentId)).curl);
            } catch (caught) {
              setError(caught instanceof Error ? caught.message : String(caught));
            }
          }}
        >
          cURL
        </button>
        <button onClick={props.onLoadTest} title="Load test this request">
          ⚡ Load test
        </button>
        <button className={props.dirty ? 'primary-outline' : ''} onClick={props.onSave} title="Ctrl/⌘ + S">
          {props.saveLabel}
        </button>
      </div>

      <div className="url-bar">
        <select className={`method m-${request.method}`} value={request.method} onChange={(event) => onChange({ ...request, method: event.target.value as HttpMethod })} aria-label="Method">
          {METHODS.map((method) => (
            <option key={method}>{method}</option>
          ))}
        </select>
        <input
          className="url mono"
          placeholder="{{baseUrl}}/api/v1/payments"
          value={request.url}
          onChange={(event) => onChange(absorbQuery(request, event.target.value))}
          aria-label="URL"
        />
        <button className="primary send" disabled={sending} onClick={() => void sendNow()} title="Ctrl/⌘ + Enter">
          {sending ? 'Sending…' : 'Send'}
        </button>
      </div>

      {curl && (
        <div className="curl-box">
          <pre className="code">{curl}</pre>
          <div className="row">
            <button onClick={() => void navigator.clipboard.writeText(curl)}>Copy</button>
            <button onClick={() => setCurl(null)}>Close</button>
          </div>
        </div>
      )}

      <Tabs<EditorTab>
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'params', label: <>Params <Count n={request.query?.length ?? 0} /></> },
          { id: 'headers', label: <>Headers <Count n={request.headers?.length ?? 0} /></> },
          { id: 'body', label: <>Body {bodyMode !== 'none' && <span className="dot" />}</> },
          { id: 'auth', label: 'Auth' },
          { id: 'tests', label: <>Checks <Count n={request.assertions?.length ?? 0} /></> },
          { id: 'layerChecks', label: <>Layer checks <Count n={request.layerChecks?.length ?? 0} /></> },
          { id: 'extract', label: <>Extract <Count n={request.extract?.length ?? 0} /></> },
        ]}
      />
      <div className="editor-body">
        {tab === 'params' && <KeyValueEditor rows={request.query} onChange={(query) => onChange({ ...request, query })} />}
        {tab === 'headers' && <KeyValueEditor rows={request.headers} onChange={(headers) => onChange({ ...request, headers })} keyPlaceholder="Header" />}
        {tab === 'body' && <BodyEditor request={request} onChange={onChange} />}
        {tab === 'auth' && <AuthEditor auth={request.auth ?? { type: 'inherit' }} onChange={(auth) => onChange({ ...request, auth })} />}
        {tab === 'tests' && <AssertionsEditor rows={request.assertions ?? []} onChange={(assertions) => onChange({ ...request, assertions })} />}
        {tab === 'layerChecks' && <LayerChecksEditor rows={request.layerChecks ?? []} onChange={(layerChecks) => onChange({ ...request, layerChecks })} />}
        {tab === 'extract' && <ExtractEditor rows={request.extract ?? []} onChange={(extract) => onChange({ ...request, extract })} />}
      </div>

      <div className="response">
        {error && <div className="banner err">{error}</div>}
        {!result && !error && <div className="empty big">Press Send (Ctrl/⌘ + Enter) to see the response.</div>}
        {result && (
          <>
            <div className="response-meta">
              {result.response ? (
                <span className={statusClass(result.response.status)}>
                  {result.response.status} {result.response.statusText}
                </span>
              ) : (
                <span className="status err">Failed</span>
              )}
              <span title={`Headers after ${ms(result.timings.ttfbMs)}`}>⏱ {ms(result.timings.totalMs)}</span>
              <span>{bytes(result.response?.sizeBytes)}</span>
              {allChecks.length > 0 && (
                <span className={failedChecks ? 'status err' : 'status ok'}>
                  {allChecks.length - failedChecks}/{allChecks.length} checks
                </span>
              )}
              {Object.keys(result.extracted).length > 0 && <span className="muted">set {Object.keys(result.extracted).map((key) => `{{${key}}}`).join(' ')}</span>}
              <span className="tabs-spacer" />
              <button className="magic" disabled={suggesting || !result.response} onClick={() => void generateChecks()} title="Write checks for this response and the TMF / OSB calls behind it">
                {suggesting ? 'Reading…' : '✨ Generate checks'}
              </button>
              <span className="muted mono small" title="Trace id: search it in Datadog too">
                trace {result.trace.traceId.slice(0, 12)}…
              </span>
            </div>
            {result.error && <div className="banner err">{result.error}</div>}
            {notice && <div className="banner ok">{notice}</div>}
            <Tabs<ResponseTab>
              active={responseTab}
              onChange={setResponseTab}
              tabs={[
                { id: 'body', label: 'Body' },
                { id: 'headers', label: <>Headers <Count n={Object.keys(result.response?.headers ?? {}).length} /></> },
                { id: 'tests', label: <>Checks <Count n={allChecks.length} /></> },
                { id: 'layers', label: <span className="layers-tab">JCS → TMF → OSB</span> },
                { id: 'request', label: 'Sent request' },
              ]}
            />
            <div className="response-body">
              {responseTab === 'body' && (
                <>
                  {result.response?.truncated && <div className="banner warn">Showing the first 2 MB of {bytes(result.response.sizeBytes)}.</div>}
                  <BodyView text={result.response?.body} json={result.response?.json} />
                </>
              )}
              {responseTab === 'headers' && <HeadersTable headers={result.response?.headers ?? {}} />}
              {responseTab === 'tests' && <CheckResults result={result} />}
              {responseTab === 'layers' && (
                <LayersView key={result.trace.traceId} result={result} traceId={result.trace.traceId} collectionId={props.collectionId} environmentId={props.environmentId} available={layersAvailable} recorded={record} onRows={setLayerRows} onBreak={props.onBreak} />
              )}
              {responseTab === 'request' && (
                <div>
                  <div className="mono wrap sent-line">
                    {result.request.method} {result.request.url}
                  </div>
                  <HeadersTable headers={result.request.headers} />
                  {result.request.body && <BodyView text={result.request.body} />}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function CheckResults({ result }: { result: ExecutionResult }) {
  const layers = result.layerChecks ?? [];
  if (result.assertions.length === 0 && layers.length === 0)
    return <div className="empty">No checks on this request. Add some in the Checks and Layer checks tabs, or press ✨ Generate checks.</div>;
  return (
    <ul className="checks">
      {result.assertions.map((item, index) => (
        <li key={index} className={item.passed ? 'pass' : 'fail'}>
          <span>{item.passed ? '✓' : '✗'}</span> {item.message}
        </li>
      ))}
      {layers.map((item, index) => (
        <li key={`l${index}`} className={item.passed ? 'pass' : 'fail'}>
          <span>{item.passed ? '✓' : '✗'}</span> <span className="layer-tag small-tag">{item.check.layer === '*' ? 'ALL' : item.check.layer}</span> {item.message}
        </li>
      ))}
    </ul>
  );
}

const LAYER_PROPERTIES: Array<{ value: LayerCheck['property']; label: string }> = [
  { value: 'called', label: 'is called' },
  { value: 'notCalled', label: 'is not called' },
  { value: 'count', label: 'call count' },
  { value: 'status', label: 'status code' },
  { value: 'duration', label: 'duration (ms)' },
  { value: 'requestJson', label: 'request JSON field' },
  { value: 'responseJson', label: 'response JSON field' },
  { value: 'noErrors', label: 'has no errors' },
];

/** Checks on what the backend did: which TMF / OSB calls, how many, what they sent and got back. */
function LayerChecksEditor({ rows, onChange }: { rows: LayerCheck[]; onChange: (rows: LayerCheck[]) => void }) {
  const update = (index: number, patch: Partial<LayerCheck>) => onChange(rows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  const needsOperator = (row: LayerCheck) => row.property === 'count' || row.property === 'status' || row.property === 'duration' || row.property === 'requestJson' || row.property === 'responseJson';
  return (
    <div>
      <table className="grid editable">
        <thead>
          <tr>
            <th />
            <th>Layer</th>
            <th>Endpoint contains</th>
            <th>Check</th>
            <th>JSON path</th>
            <th>Operator</th>
            <th>Expected</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              <td>
                <input type="checkbox" checked={row.enabled !== false} onChange={(event) => update(index, { enabled: event.target.checked })} />
              </td>
              <td>
                <input className="mono narrow" value={row.layer} placeholder="OSB" onChange={(event) => update(index, { layer: event.target.value })} />
              </td>
              <td>
                <input className="mono" value={row.endpoint ?? ''} placeholder="any" onChange={(event) => update(index, { endpoint: event.target.value || undefined })} />
              </td>
              <td>
                <select value={row.property} onChange={(event) => update(index, { property: event.target.value as LayerCheck['property'] })}>
                  {LAYER_PROPERTIES.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </td>
              <td>{(row.property === 'requestJson' || row.property === 'responseJson') && <input className="mono" value={row.path ?? ''} placeholder="$.amount" onChange={(event) => update(index, { path: event.target.value })} />}</td>
              <td>
                {needsOperator(row) && (
                  <select value={row.operator ?? 'equals'} onChange={(event) => update(index, { operator: event.target.value as LayerCheck['operator'] })}>
                    {['equals', 'notEquals', 'contains', 'exists', 'notExists', 'lessThan', 'greaterThan', 'matches'].map((operator) => (
                      <option key={operator}>{operator}</option>
                    ))}
                  </select>
                )}
              </td>
              <td>{needsOperator(row) && row.operator !== 'exists' && row.operator !== 'notExists' && <input className="mono" value={row.expected ?? ''} onChange={(event) => update(index, { expected: event.target.value })} />}</td>
              <td>
                <button className="icon" onClick={() => onChange(rows.filter((_, position) => position !== index))}>
                  ×
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        <button onClick={() => onChange([...rows, { layer: 'OSB', property: 'count', operator: 'equals', expected: '1' }])}>+ OSB called once</button>
        <button onClick={() => onChange([...rows, { layer: 'TMF', property: 'requestJson', path: '$.', operator: 'equals', expected: '' }])}>+ TMF got the right field</button>
        <button onClick={() => onChange([...rows, { layer: '*', property: 'noErrors' }])}>+ No layer failed</button>
        <button onClick={() => onChange([...rows, { layer: 'OSB', property: 'duration', operator: 'lessThan', expected: '500' }])}>+ OSB faster than</button>
      </div>
      <p className="hint">
        One request, three layers: these run against the calls the ApiLens SDK and relay recorded for this request. Layer matches the label in the JCS → TMF → OSB tab (TMF matches TMF676, TMF678, …; * is every layer). They run in flows and in CI too.
      </p>
    </div>
  );
}

function BodyEditor({ request, onChange }: { request: StudioRequest; onChange: (request: StudioRequest) => void }) {
  const body = request.body ?? { mode: 'none' as BodyMode };
  const modes: BodyMode[] = ['none', 'json', 'text', 'xml', 'urlencoded', 'form'];
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div>
      <div className="row radios">
        {modes.map((mode) => (
          <label key={mode}>
            <input type="radio" checked={body.mode === mode} onChange={() => onChange({ ...request, body: { ...body, mode } })} /> {mode === 'urlencoded' ? 'x-www-form-urlencoded' : mode}
          </label>
        ))}
        <span className="tabs-spacer" />
        {body.mode === 'json' && (
          <button
            onClick={() => {
              try {
                onChange({ ...request, body: { ...body, raw: JSON.stringify(JSON.parse(body.raw ?? ''), null, 2) } });
                setProblem(null);
              } catch (error) {
                setProblem(error instanceof Error ? error.message : String(error));
              }
            }}
          >
            Beautify
          </button>
        )}
      </div>
      {problem && <div className="banner warn">{problem}</div>}
      {(body.mode === 'json' || body.mode === 'text' || body.mode === 'xml') && (
        <textarea
          className="code-input mono"
          spellCheck={false}
          value={body.raw ?? ''}
          placeholder={body.mode === 'json' ? '{\n  "amount": 100,\n  "customerId": "{{customerId}}"\n}' : ''}
          onChange={(event) => onChange({ ...request, body: { ...body, raw: event.target.value } })}
          onKeyDown={(event) => {
            if (event.key === 'Tab') {
              event.preventDefault();
              const target = event.currentTarget;
              const { selectionStart, selectionEnd, value } = target;
              const next = `${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`;
              onChange({ ...request, body: { ...body, raw: next } });
              requestAnimationFrame(() => target.setSelectionRange(selectionStart + 2, selectionStart + 2));
            }
          }}
        />
      )}
      {(body.mode === 'urlencoded' || body.mode === 'form') && <KeyValueEditor rows={body.fields} onChange={(fields) => onChange({ ...request, body: { ...body, fields } })} />}
      {body.mode === 'none' && <div className="empty">This request has no body.</div>}
    </div>
  );
}

function AuthEditor({ auth, onChange }: { auth: RequestAuth; onChange: (auth: RequestAuth) => void }) {
  return (
    <div className="form">
      <label>
        Type
        <select
          value={auth.type}
          onChange={(event) => {
            const type = event.target.value as RequestAuth['type'];
            if (type === 'bearer') onChange({ type, token: '{{token}}' });
            else if (type === 'basic') onChange({ type, username: '', password: '' });
            else if (type === 'apikey') onChange({ type, key: 'x-api-key', value: '', in: 'header' });
            else onChange({ type } as RequestAuth);
          }}
        >
          <option value="inherit">Inherit from folder / collection</option>
          <option value="none">No auth</option>
          <option value="bearer">Bearer token</option>
          <option value="basic">Basic</option>
          <option value="apikey">API key</option>
        </select>
      </label>
      {auth.type === 'bearer' && (
        <label>
          Token
          <input className="mono" value={auth.token} onChange={(event) => onChange({ ...auth, token: event.target.value })} placeholder="{{token}}" />
        </label>
      )}
      {auth.type === 'basic' && (
        <>
          <label>
            Username
            <input className="mono" value={auth.username} onChange={(event) => onChange({ ...auth, username: event.target.value })} />
          </label>
          <label>
            Password
            <input className="mono" type="password" value={auth.password} onChange={(event) => onChange({ ...auth, password: event.target.value })} placeholder="{{password}}" />
          </label>
        </>
      )}
      {auth.type === 'apikey' && (
        <>
          <label>
            Key
            <input className="mono" value={auth.key} onChange={(event) => onChange({ ...auth, key: event.target.value })} />
          </label>
          <label>
            Value
            <input className="mono" value={auth.value} onChange={(event) => onChange({ ...auth, value: event.target.value })} />
          </label>
          <label>
            Add to
            <select value={auth.in} onChange={(event) => onChange({ ...auth, in: event.target.value as 'header' | 'query' })}>
              <option value="header">Header</option>
              <option value="query">Query</option>
            </select>
          </label>
        </>
      )}
      <p className="hint">Tip: keep tokens in the environment's local secrets and write {'{{token}}'} here, so they never land in Git.</p>
    </div>
  );
}

function AssertionsEditor({ rows, onChange }: { rows: Assertion[]; onChange: (rows: Assertion[]) => void }) {
  const update = (index: number, patch: Partial<Assertion>) => onChange(rows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  return (
    <div>
      <table className="grid editable">
        <thead>
          <tr>
            <th />
            <th>Check</th>
            <th>Path / header</th>
            <th>Operator</th>
            <th>Expected</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              <td>
                <input type="checkbox" checked={row.enabled !== false} onChange={(event) => update(index, { enabled: event.target.checked })} />
              </td>
              <td>
                <select value={row.kind} onChange={(event) => update(index, { kind: event.target.value as Assertion['kind'] })}>
                  <option value="status">Status code</option>
                  <option value="jsonPath">JSON field</option>
                  <option value="header">Header</option>
                  <option value="responseTime">Response time (ms)</option>
                  <option value="bodyContains">Body text</option>
                </select>
              </td>
              <td>
                {(row.kind === 'jsonPath' || row.kind === 'header') && (
                  <input className="mono" value={row.target ?? ''} placeholder={row.kind === 'jsonPath' ? '$.data.status' : 'content-type'} onChange={(event) => update(index, { target: event.target.value })} />
                )}
              </td>
              <td>
                <select value={row.operator} onChange={(event) => update(index, { operator: event.target.value as Assertion['operator'] })}>
                  {['equals', 'notEquals', 'contains', 'exists', 'notExists', 'lessThan', 'greaterThan', 'matches'].map((operator) => (
                    <option key={operator}>{operator}</option>
                  ))}
                </select>
              </td>
              <td>{row.operator !== 'exists' && row.operator !== 'notExists' && <input className="mono" value={row.expected ?? ''} onChange={(event) => update(index, { expected: event.target.value })} />}</td>
              <td>
                <button className="icon" onClick={() => onChange(rows.filter((_, position) => position !== index))}>
                  ×
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        <button onClick={() => onChange([...rows, { kind: 'status', operator: 'equals', expected: '200' }])}>+ Status is 200</button>
        <button onClick={() => onChange([...rows, { kind: 'jsonPath', target: '$.', operator: 'exists' }])}>+ JSON field</button>
        <button onClick={() => onChange([...rows, { kind: 'responseTime', operator: 'lessThan', expected: '1000' }])}>+ Faster than</button>
      </div>
      <p className="hint">Checks run on every send, in flows and on every request of a load test (a failed check counts as a failed request).</p>
    </div>
  );
}

function ExtractEditor({ rows, onChange }: { rows: Extraction[]; onChange: (rows: Extraction[]) => void }) {
  const update = (index: number, patch: Partial<Extraction>) => onChange(rows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  return (
    <div>
      <table className="grid editable">
        <thead>
          <tr>
            <th>Variable</th>
            <th>From</th>
            <th>Path / header</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              <td>
                <input className="mono" value={row.variable} placeholder="token" onChange={(event) => update(index, { variable: event.target.value })} />
              </td>
              <td>
                <select value={row.from} onChange={(event) => update(index, { from: event.target.value as Extraction['from'] })}>
                  <option value="jsonPath">JSON field</option>
                  <option value="header">Header</option>
                  <option value="status">Status code</option>
                </select>
              </td>
              <td>{row.from !== 'status' && <input className="mono" value={row.path ?? ''} placeholder={row.from === 'header' ? 'location' : '$.access_token'} onChange={(event) => update(index, { path: event.target.value })} />}</td>
              <td>
                <button className="icon" onClick={() => onChange(rows.filter((_, position) => position !== index))}>
                  ×
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={() => onChange([...rows, { variable: '', from: 'jsonPath', path: '$.' }])}>+ Save a value</button>
      <p className="hint">Saved values become {'{{variables}}'} for the next requests of the same flow and load-test iteration: log in once, then use the token.</p>
    </div>
  );
}

/** The calls the backend made for this request, from the ApiLens SDK and relay. */
function LayersView(props: {
  result: ExecutionResult;
  traceId: string;
  collectionId: string | null;
  environmentId: string | null;
  available: boolean;
  recorded: boolean;
  onRows?: (rows: LayerRow[]) => void;
  onBreak?: (label: string, call: LayerCall) => void;
}) {
  const [rows, setRows] = useState<LayerRow[] | null>(null);
  const [configured, setConfigured] = useState(props.available);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [polling, setPolling] = useState(true);

  useEffect(() => {
    if (!props.recorded) return;
    let cancelled = false;
    // The relay ships its calls in batches; look again a few times.
    const delays = [300, 1200, 2500, 5000];
    let attempt = 0;
    const tick = async () => {
      try {
        const answer = await api.layers(props.traceId, props.collectionId, props.environmentId);
        if (cancelled) return;
        setConfigured(answer.configured);
        setRows(answer.nodes);
        props.onRows?.(answer.nodes);
        setError(null);
        if (!answer.configured) {
          setPolling(false);
          return;
        }
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      }
      attempt += 1;
      if (!cancelled && attempt < delays.length) setTimeout(() => void tick(), delays[attempt]);
      else if (!cancelled) setPolling(false);
    };
    const timer = setTimeout(() => void tick(), delays[0]);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [props.traceId, props.collectionId, props.environmentId, props.recorded]);

  if (!props.recorded) return <div className="empty">This request was sent without tracing. Turn on “Trace layers” and send it again.</div>;
  if (!configured)
    return (
      <div className="empty left">
        <p>
          <b>See every layer behind this call.</b> Open <b>Environments</b>, set the app's <b>ApiLens control plane URL</b> (for example <span className="mono">https://clear-dev…/api/__apilens</span>) and a secret{' '}
          <span className="mono">apilensControlToken</span>.
        </p>
        <p>The Studio then shows the BFF, JCS, TMF and OSB calls this request caused, with their bodies, from the ApiLens SDK and relay.</p>
      </div>
    );
  if (error) return <div className="banner err">{error}</div>;
  if (!rows || rows.length === 0)
    return (
      <div className="empty left">
        {polling ? 'Looking for the backend calls of this trace…' : 'No backend calls were recorded for this trace.'}
        {!polling && (
          <ul className="hint">
            <li>The service you called must be behind the ApiLens SDK (BFF) or call its TMFs through the relay.</li>
            <li>The backend must pass on <span className="mono">x-qa-session-id</span> / <span className="mono">baggage</span>, or continue the trace (Datadog, OpenTelemetry).</li>
            <li>The trace id is <span className="mono">{props.traceId}</span>: search it in Datadog APM.</li>
          </ul>
        )}
      </div>
    );

  // The request you sent is the root: everything below happened inside it.
  const start = Math.min(props.result.startedAt, ...rows.map((row) => row.call.startedAt));
  const end = Math.max(props.result.startedAt + props.result.timings.totalMs, ...rows.map((row) => row.call.endedAt));
  const total = Math.max(end - start, 1);
  const bar = (from: number, duration: number, failed: boolean) => {
    const left = Math.min(((from - start) / total) * 100, 99);
    const width = Math.min(Math.max((duration / total) * 100, 0.8), 100 - left);
    return (
      <span className="waterfall">
        <span className={failed ? 'bar err' : 'bar'} style={{ marginLeft: `${left}%`, width: `${width}%` }} />
      </span>
    );
  };
  const rootStatus = props.result.response?.status ?? null;
  let host = '';
  try {
    host = new URL(props.result.request.url).host;
  } catch {
    host = '';
  }
  return (
    <div className="layers">
      <div className="layer-row root">
        <span className="layer-tag l-you">YOU</span>
        <span className="mono">{props.result.request.method}</span>
        <span className="mono path" title={props.result.request.url}>
          {host} {(() => {
            try {
              return new URL(props.result.request.url).pathname;
            } catch {
              return props.result.request.url;
            }
          })()}
        </span>
        <span className={statusClass(rootStatus)}>{rootStatus ?? 'ERR'}</span>
        {bar(props.result.startedAt, props.result.timings.totalMs, rootStatus === null || rootStatus >= 400)}
        <span className="mono small">{ms(props.result.timings.totalMs)}</span>
      </div>
      {rows.map((row) => {
        const call = row.call;
        const key = call.spanId;
        const failed = call.status === 'error' || (call.statusCode ?? 0) >= 400;
        return (
          <div key={key} className="layer">
            <button className="layer-row" style={{ paddingLeft: 26 + row.depth * 18 }} onClick={() => setOpen(open === key ? null : key)} aria-expanded={open === key}>
              <span className={`layer-tag l-${row.label.replace(/\W/g, '').toLowerCase().slice(0, 4)}`}>{row.label}</span>
              <span className="mono">{call.method}</span>
              <span className="mono path" title={call.url}>
                {call.path}
              </span>
              {call.mockedBy && <span className="pill">mock: {call.mockedBy}</span>}
              <span className={statusClass(call.statusCode)}>{call.statusCode ?? 'ERR'}</span>
              {bar(call.startedAt, call.durationMs, failed)}
              <span className="mono small">{ms(call.durationMs)}</span>
            </button>
            {open === key && (
              <div className="layer-detail">
                {call.error && <div className="banner err">{call.error}</div>}
                {props.onBreak && call.layer && (
                  <div className="row break-row">
                    <span className="muted small">What does the endpoint do when {row.label} misbehaves?</span>
                    <span className="tabs-spacer" />
                    <button className="danger-outline" onClick={() => props.onBreak?.(row.label, call)}>
                      💥 Break this call
                    </button>
                  </div>
                )}
                <div className="split">
                  <div>
                    <h4>Request</h4>
                    <div className="mono wrap small">{call.url}</div>
                    <details>
                      <summary>Headers ({Object.keys(call.requestHeaders).length})</summary>
                      <HeadersTable headers={call.requestHeaders} />
                    </details>
                    {call.requestBody?.redacted && <div className="muted small">Some values were redacted before leaving the service.</div>}
                    <BodyView text={bodyText(call.requestBody)} empty={call.requestBodyOmitted ?? 'No body'} maxHeight={360} />
                  </div>
                  <div>
                    <h4>Response · {call.statusCode ?? 'no answer'} · {ms(call.durationMs)}</h4>
                    <details>
                      <summary>Headers ({Object.keys(call.responseHeaders).length})</summary>
                      <HeadersTable headers={call.responseHeaders} />
                    </details>
                    {call.responseBody?.truncated && <div className="banner warn">Captured the first {bytes(call.responseBody.byteLength)} only.</div>}
                    <BodyView text={bodyText(call.responseBody)} empty={call.responseBodyOmitted ?? 'No body'} maxHeight={360} />
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })}
      {polling && <div className="muted small">Still listening for late calls…</div>}
    </div>
  );
}
