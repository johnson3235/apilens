import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Collection, CollectionItem, Environment, Fault, LayerCall, StudioRequest } from '@apilens/studio-core';
import { api, type WorkspaceData } from './api';
import { FaultDialog, FaultsBar, ResiliencePanel } from './chaos';
import { Modal } from './components';
import { EnvironmentPanel } from './EnvironmentPanel';
import { LoadPanel, type LoadTarget } from './LoadPanel';
import { RequestPanel } from './RequestPanel';
import { RunnerPanel } from './RunnerPanel';
import { Sidebar } from './Sidebar';
import { addItem, countRequests, findItem, moveItem, newFolder, newRequest, removeItem, replaceItem, uid } from './tree';

type View =
  | { kind: 'welcome' }
  | { kind: 'request'; collectionId: string | null; requestId: string | null }
  | { kind: 'runner'; collectionId: string; targetId: string | null }
  | { kind: 'load'; target: LoadTarget; back: View }
  | { kind: 'resilience'; collectionId: string; targetId: string | null; back: View }
  | { kind: 'environment'; id: string };

function requestsUnder(items: CollectionItem[]): StudioRequest[] {
  return items.flatMap((item) => (item.kind === 'request' ? [item] : requestsUnder(item.items)));
}

function App() {
  const [data, setData] = useState<WorkspaceData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [environmentId, setEnvironmentId] = useState<string | null>(() => localStorage.getItem('studio.environment'));
  const [view, setView] = useState<View>({ kind: 'welcome' });
  const [draft, setDraft] = useState<StudioRequest | null>(null);
  const [saved, setSaved] = useState<string>('');
  const [importing, setImporting] = useState(false);
  const [saveAs, setSaveAs] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [faults, setFaults] = useState<Fault[]>([]);
  const [faultsBusy, setFaultsBusy] = useState(false);
  const [breaking, setBreaking] = useState<{ label: string; call: LayerCall } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setData(await api.workspace());
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (environmentId) localStorage.setItem('studio.environment', environmentId);
    else localStorage.removeItem('studio.environment');
  }, [environmentId]);

  useEffect(() => {
    setFaults([]);
    if (!environmentId) return;
    api.faults(environmentId).then((answer) => setFaults(answer.faults), () => setFaults([]));
  }, [environmentId]);

  const applyFaults = async (next: Fault[]) => {
    if (!environmentId) {
      setToast('Choose an environment with a control plane first');
      return;
    }
    setFaultsBusy(true);
    try {
      setFaults((await api.setFaults(environmentId, next)).faults);
      setToast(next.length ? 'Fault armed. Send the request again.' : 'Chaos off');
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    } finally {
      setFaultsBusy(false);
    }
  };

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 2500);
    return () => clearTimeout(timer);
  }, [toast]);

  const collections = data?.collections ?? [];
  const environments = data?.environments ?? [];
  const environment = environments.find((item) => item.id === environmentId) ?? null;
  const dirty = draft !== null && JSON.stringify(draft) !== saved;

  const confirmLeave = () => !dirty || window.confirm('Discard unsaved changes to this request?');

  const openDraft = (request: StudioRequest, collectionId: string | null, persisted: boolean) => {
    setDraft(request);
    setSaved(persisted ? JSON.stringify(request) : '');
    setView({ kind: 'request', collectionId, requestId: request.id });
  };

  const saveCollection = async (collection: Collection) => {
    await api.saveCollection(collection);
    await refresh();
  };

  const collectionById = (id: string) => collections.find((item) => item.id === id) ?? null;

  const saveDraft = async (targetCollectionId?: string) => {
    if (!draft) return;
    const collectionId = targetCollectionId ?? (view.kind === 'request' ? view.collectionId : null);
    const collection = collectionId ? collectionById(collectionId) : null;
    if (!collection) {
      if (collections.length === 0) {
        const created: Collection = { id: uid(), name: 'My collection', items: [draft], variables: [] };
        await saveCollection(created);
        setSaved(JSON.stringify(draft));
        setView({ kind: 'request', collectionId: created.id, requestId: draft.id });
      } else setSaveAs(true);
      return;
    }
    const exists = findItem(collection.items, draft.id) !== null;
    const next = exists ? { ...collection, items: replaceItem(collection.items, draft.id, draft) } : addItem(collection, null, draft);
    await saveCollection(next);
    setSaved(JSON.stringify(draft));
    setView({ kind: 'request', collectionId: collection.id, requestId: draft.id });
    setToast('Saved');
  };

  const loadTargetFor = (collectionId: string, targetId: string | null): LoadTarget | null => {
    const collection = collectionById(collectionId);
    if (!collection) return null;
    const item = targetId ? findItem(collection.items, targetId) : null;
    const requests = item ? (item.kind === 'request' ? [item] : requestsUnder(item.items)) : requestsUnder(collection.items);
    return {
      title: item?.name ?? collection.name,
      collectionName: collection.name,
      collectionId,
      targetId,
      steps: requests.map((request) => ({ id: request.id, name: request.name, method: request.method })),
    };
  };

  const actions = {
    openRequest: (collectionId: string, requestId: string) => {
      if (!confirmLeave()) return;
      const item = findItem(collectionById(collectionId)?.items ?? [], requestId);
      if (item?.kind === 'request') openDraft(structuredClone(item), collectionId, true);
    },
    runFlow: (collectionId: string, targetId: string | null) => confirmLeave() && setView({ kind: 'runner', collectionId, targetId }),
    loadTest: (collectionId: string, targetId: string | null) => {
      const target = loadTargetFor(collectionId, targetId);
      if (target && confirmLeave()) setView({ kind: 'load', target, back: view });
    },
    resilience: (collectionId: string, targetId: string | null) => confirmLeave() && setView({ kind: 'resilience', collectionId, targetId, back: view }),
    addRequest: async (collectionId: string, parentId: string | null) => {
      const collection = collectionById(collectionId);
      if (!collection || !confirmLeave()) return;
      const request = newRequest();
      await saveCollection(addItem(collection, parentId, request));
      openDraft(request, collectionId, true);
    },
    addFolder: async (collectionId: string, parentId: string | null) => {
      const collection = collectionById(collectionId);
      const name = window.prompt('Flow (folder) name', 'Payment journey');
      if (!collection || !name) return;
      await saveCollection(addItem(collection, parentId, { ...newFolder(name.trim()) }));
    },
    rename: async (collectionId: string, itemId: string | null, name: string) => {
      const collection = collectionById(collectionId);
      if (!collection) return;
      if (!itemId) return saveCollection({ ...collection, name });
      const item = findItem(collection.items, itemId);
      if (item) await saveCollection({ ...collection, items: replaceItem(collection.items, itemId, { ...item, name }) });
    },
    remove: async (collectionId: string, itemId: string | null) => {
      const collection = collectionById(collectionId);
      if (!collection) return;
      if (!itemId) {
        await api.deleteCollection(collectionId);
        await refresh();
        setView({ kind: 'welcome' });
        setDraft(null);
        return;
      }
      await saveCollection({ ...collection, items: removeItem(collection.items, itemId) });
      if (draft?.id === itemId) {
        setDraft(null);
        setView({ kind: 'welcome' });
      }
    },
    move: async (collectionId: string, itemId: string, delta: -1 | 1) => {
      const collection = collectionById(collectionId);
      if (collection) await saveCollection({ ...collection, items: moveItem(collection.items, itemId, delta) });
    },
    newCollection: async () => {
      const name = window.prompt('Collection name', 'Payments');
      if (!name) return;
      await saveCollection({ id: uid(), name: name.trim(), items: [], variables: [] });
    },
    importData: () => setImporting(true),
    openHistory: async (id: string) => {
      if (!confirmLeave()) return;
      const entry = await api.historyEntry(id);
      const request = { ...(entry.request as StudioRequest) };
      const owner = collections.find((collection) => findItem(collection.items, request.id));
      openDraft(request, owner?.id ?? null, false);
    },
    clearHistory: async () => {
      await api.clearHistory();
      await refresh();
    },
    openEnvironment: (id: string) => confirmLeave() && setView({ kind: 'environment', id }),
    newEnvironment: async () => {
      const name = window.prompt('Environment name', 'DEV');
      if (!name) return;
      const created: Environment = { id: uid(), name: name.trim(), variables: [{ key: 'baseUrl', value: 'https://', enabled: true }], controlTokenVariable: 'apilensControlToken' };
      await api.saveEnvironment(created);
      await refresh();
      setEnvironmentId(created.id);
      setView({ kind: 'environment', id: created.id });
    },
  };

  const activeId = view.kind === 'request' ? view.requestId : view.kind === 'runner' ? view.targetId : null;

  const renderMain = () => {
    if (!data) return null;
    if (view.kind === 'request' && draft) {
      return (
        <RequestPanel
          request={draft}
          onChange={setDraft}
          onSave={() => void saveDraft()}
          dirty={dirty}
          saveLabel={view.collectionId ? (dirty ? 'Save' : 'Saved') : 'Save to…'}
          collectionId={view.collectionId}
          environmentId={environmentId}
          onSent={() => void refresh()}
          onBreak={(label, call) => setBreaking({ label, call })}
          onLoadTest={() =>
            setView({
              kind: 'load',
              back: view,
              target: { title: draft.name, collectionName: view.collectionId ? collectionById(view.collectionId)?.name : undefined, collectionId: view.collectionId, request: draft, steps: [{ id: draft.id, name: draft.name, method: draft.method }] },
            })
          }
        />
      );
    }
    if (view.kind === 'runner') {
      const collection = collectionById(view.collectionId);
      if (!collection) return null;
      const item = view.targetId ? findItem(collection.items, view.targetId) : null;
      return (
        <RunnerPanel
          key={`${view.collectionId}${view.targetId}`}
          title={item?.name ?? collection.name}
          collectionId={view.collectionId}
          targetId={view.targetId}
          environmentId={environmentId}
          steps={item ? (item.kind === 'folder' ? countRequests(item.items) : 1) : countRequests(collection.items)}
          onClose={() => setView({ kind: 'welcome' })}
          onLoadTest={() => actions.loadTest(view.collectionId, view.targetId)}
          onResilience={() => actions.resilience(view.collectionId, view.targetId)}
        />
      );
    }
    if (view.kind === 'load') {
      return <LoadPanel key={JSON.stringify(view.target.steps)} target={view.target} environmentId={environmentId} environmentName={environment?.name ?? 'no environment'} onClose={() => setView(view.back)} />;
    }
    if (view.kind === 'resilience') {
      const collection = collectionById(view.collectionId);
      if (!collection) return null;
      const item = view.targetId ? findItem(collection.items, view.targetId) : null;
      return (
        <ResiliencePanel
          key={`${view.collectionId}${view.targetId}`}
          title={item?.name ?? collection.name}
          collectionId={view.collectionId}
          targetId={view.targetId}
          environmentId={environmentId}
          environmentName={environment?.name ?? 'no environment'}
          onClose={() => setView(view.back)}
        />
      );
    }
    if (view.kind === 'environment') {
      const selected = environments.find((item) => item.id === view.id);
      if (!selected) return null;
      return (
        <EnvironmentPanel
          environment={selected}
          secretKeys={data.secretKeys[selected.id] ?? []}
          onSaved={() => void refresh()}
          onClose={() => setView({ kind: 'welcome' })}
          onDelete={async () => {
            if (!window.confirm(`Delete the environment “${selected.name}”?`)) return;
            await api.deleteEnvironment(selected.id);
            if (environmentId === selected.id) setEnvironmentId(null);
            await refresh();
            setView({ kind: 'welcome' });
          }}
        />
      );
    }
    return <Welcome onNew={() => openDraft(newRequest('Untitled request'), null, false)} onImport={() => setImporting(true)} hasEnvironment={environments.length > 0} onNewEnvironment={() => void actions.newEnvironment()} />;
  };

  if (loadError) return <div className="fatal">Cannot reach the Studio server: {loadError}</div>;
  if (!data) return <div className="fatal muted">Loading…</div>;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">◎</span> ApiLens <b>Studio</b>
        </div>
        <button
          className="new-button"
          onClick={() => {
            if (confirmLeave()) openDraft(newRequest('Untitled request'), null, false);
          }}
        >
          + New request
        </button>
        <span className="tabs-spacer" />
        <span className="muted small" title="Sent as x-qa-session-id so the ApiLens SDK and relay record what the backend does">
          QA session <span className="mono">{data.sessionId}</span>
        </span>
        <select className="env-select" value={environmentId ?? ''} onChange={(event) => setEnvironmentId(event.target.value || null)} aria-label="Environment">
          <option value="">No environment</option>
          {environments.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </header>
      <FaultsBar faults={faults} busy={faultsBusy} onRemove={(id) => void applyFaults(faults.filter((fault) => fault.id !== id))} onClear={() => void applyFaults([])} />
      <div className="body">
        <Sidebar collections={collections} history={data.history} environments={environments} activeId={activeId} actions={actions} />
        <main className="main">{renderMain()}</main>
      </div>
      {importing && (
        <ImportDialog
          onClose={() => setImporting(false)}
          onImported={async (result) => {
            setImporting(false);
            await refresh();
            if (result.request) openDraft(result.request, null, false);
            if (result.environment) setEnvironmentId(result.environment.id);
            setToast(result.collection ? `Imported ${result.collection.name}` : result.environment ? `Imported ${result.environment.name}` : 'Imported');
          }}
        />
      )}
      {saveAs && draft && (
        <Modal title="Save to collection" onClose={() => setSaveAs(false)}>
          <div className="choices">
            {collections.map((collection) => (
              <button
                key={collection.id}
                onClick={() => {
                  setSaveAs(false);
                  void saveDraft(collection.id);
                }}
              >
                {collection.name}
              </button>
            ))}
          </div>
        </Modal>
      )}
      {breaking && (
        <FaultDialog
          label={breaking.label}
          call={breaking.call}
          onClose={() => setBreaking(null)}
          onAdd={(fault) => {
            setBreaking(null);
            void applyFaults([...faults.filter((item) => !(item.urlPattern === fault.urlPattern && item.method === fault.method)), fault]);
          }}
        />
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function Welcome(props: { onNew: () => void; onImport: () => void; hasEnvironment: boolean; onNewEnvironment: () => void }) {
  return (
    <div className="welcome">
      <h1>ApiLens Studio</h1>
      <p className="muted">A free, local API client. Your collections are JSON files in your repository, nothing goes to a cloud.</p>
      <div className="welcome-cards">
        <button onClick={props.onNew}>
          <b>New request</b>
          <span>Method, URL, headers, body, auth, checks.</span>
        </button>
        <button onClick={props.onImport}>
          <b>Import</b>
          <span>A Postman collection or environment, or a cURL command.</span>
        </button>
        {!props.hasEnvironment && (
          <button onClick={props.onNewEnvironment}>
            <b>Add an environment</b>
            <span>{'{{baseUrl}}'}, tokens, and the app's ApiLens control plane for the layer view.</span>
          </button>
        )}
      </div>
      <ul className="features">
        <li>
          <b>⚡ Load test anything:</b> a request, a flow (folder) or a whole collection, with live p95 / p99, req/s, errors and pass/fail thresholds. The same test runs in CI.
        </li>
        <li>
          <b>JCS → TMF → OSB:</b> every response shows the calls the backend made for it, with their bodies and timings, recorded by the ApiLens SDK and relay.
        </li>
        <li>
          <b>🔬 Layer checks:</b> one request, three layers. Assert that OSB was called once, that TMF got the right amount, that no layer failed. ✨ Generate checks writes them from a real response.
        </li>
        <li>
          <b>💥 Break this call:</b> make any TMF or OSB call slow, fail, time out or return a corrupt field, for your QA session only, and watch what the endpoint does.
        </li>
        <li>
          <b>🛡 Resilience report:</b> one click breaks every layer behind a flow in turn and grades the endpoint. <b>⇄ Baselines</b> catch any change in any layer between two builds.
        </li>
        <li>
          <b>Flows:</b> folders run in order; extract a token or an id from one response and use it as {'{{variable}}'} in the next request.
        </li>
      </ul>
    </div>
  );
}

function ImportDialog(props: { onClose: () => void; onImported: (result: { collection?: Collection; environment?: Environment; request?: StudioRequest }) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const detect = (value: string): 'curl' | 'postman' | 'postman-environment' => {
    const trimmed = value.trim();
    if (/^curl\s/i.test(trimmed)) return 'curl';
    try {
      const parsed = JSON.parse(trimmed) as { values?: unknown };
      return Array.isArray(parsed.values) ? 'postman-environment' : 'postman';
    } catch {
      return 'postman';
    }
  };
  const kind = text.trim() ? detect(text) : null;
  const run = async () => {
    try {
      props.onImported(await api.importText(detect(text), text));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };
  return (
    <Modal
      title="Import"
      onClose={props.onClose}
      footer={
        <>
          <span className="muted small">{kind === 'curl' ? 'cURL command' : kind === 'postman-environment' ? 'Postman environment' : kind ? 'Postman collection (v2.0 / v2.1)' : ''}</span>
          <span className="tabs-spacer" />
          <button onClick={props.onClose}>Cancel</button>
          <button className="primary" disabled={!text.trim()} onClick={() => void run()}>
            Import
          </button>
        </>
      }
    >
      <p className="hint">Paste a cURL command (from Chrome DevTools or the ApiLens extension), or a Postman export. Or choose a file.</p>
      <input
        type="file"
        accept=".json,.txt,.sh"
        onChange={async (event) => {
          const file = event.target.files?.[0];
          if (file) setText(await file.text());
        }}
      />
      <textarea className="code-input mono" rows={14} value={text} onChange={(event) => setText(event.target.value)} placeholder="curl 'https://…' -H 'authorization: Bearer …'" />
      {error && <div className="banner err">{error}</div>}
    </Modal>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
