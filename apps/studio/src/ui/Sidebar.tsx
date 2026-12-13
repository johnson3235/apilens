import { useState } from 'react';
import type { Collection, CollectionItem, Environment } from '@apilens/studio-core';
import type { HistoryItem } from './api';
import { Tabs, ms, statusClass } from './components';
import { countRequests } from './tree';

export interface SidebarActions {
  openRequest: (collectionId: string, requestId: string) => void;
  runFlow: (collectionId: string, targetId: string | null) => void;
  loadTest: (collectionId: string, targetId: string | null) => void;
  resilience: (collectionId: string, targetId: string | null) => void;
  addRequest: (collectionId: string, parentId: string | null) => void;
  addFolder: (collectionId: string, parentId: string | null) => void;
  rename: (collectionId: string, itemId: string | null, name: string) => void;
  remove: (collectionId: string, itemId: string | null) => void;
  move: (collectionId: string, itemId: string, delta: -1 | 1) => void;
  newCollection: () => void;
  importData: () => void;
  openHistory: (id: string) => void;
  clearHistory: () => void;
  openEnvironment: (id: string) => void;
  newEnvironment: () => void;
}

type Pane = 'collections' | 'history' | 'environments';

export function Sidebar(props: { collections: Collection[]; history: HistoryItem[]; environments: Environment[]; activeId: string | null; actions: SidebarActions }) {
  const [pane, setPane] = useState<Pane>('collections');
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => JSON.parse(localStorage.getItem('studio.collapsed') ?? '{}'));
  const toggle = (id: string) => {
    const next = { ...collapsed, [id]: !collapsed[id] };
    setCollapsed(next);
    localStorage.setItem('studio.collapsed', JSON.stringify(next));
  };
  const { actions } = props;
  const needle = filter.trim().toLowerCase();

  const matches = (item: CollectionItem): boolean =>
    !needle || item.name.toLowerCase().includes(needle) || (item.kind === 'request' ? item.url.toLowerCase().includes(needle) : item.items.some(matches));

  const rename = (collectionId: string, itemId: string | null, current: string) => {
    const name = window.prompt('Name', current);
    if (name && name.trim()) actions.rename(collectionId, itemId, name.trim());
  };

  const renderItems = (collectionId: string, items: CollectionItem[], depth: number) =>
    items.filter(matches).map((item) =>
      item.kind === 'request' ? (
        <div key={item.id} className={props.activeId === item.id ? 'tree-row active' : 'tree-row'} style={{ paddingLeft: 10 + depth * 14 }}>
          <button className="tree-main" onClick={() => actions.openRequest(collectionId, item.id)} title={item.url}>
            <span className={`verb m-${item.method}`}>{item.method === 'DELETE' ? 'DEL' : item.method}</span>
            <span className="tree-name">{item.name}</span>
          </button>
          <span className="tree-actions">
            <button className="icon" title="Move up" onClick={() => actions.move(collectionId, item.id, -1)}>
              ↑
            </button>
            <button className="icon" title="Move down" onClick={() => actions.move(collectionId, item.id, 1)}>
              ↓
            </button>
            <button className="icon" title="Load test" onClick={() => actions.loadTest(collectionId, item.id)}>
              ⚡
            </button>
            <button className="icon" title="Delete" onClick={() => window.confirm(`Delete “${item.name}”?`) && actions.remove(collectionId, item.id)}>
              ×
            </button>
          </span>
        </div>
      ) : (
        <div key={item.id}>
          <div className="tree-row folder" style={{ paddingLeft: 10 + depth * 14 }}>
            <button className="tree-main" onClick={() => toggle(item.id)}>
              <span className="caret">{collapsed[item.id] && !needle ? '▸' : '▾'}</span>
              <span className="tree-name">{item.name}</span>
              <span className="muted small">{countRequests(item.items)}</span>
            </button>
            <span className="tree-actions">
              <button className="icon" title="Run flow" onClick={() => actions.runFlow(collectionId, item.id)}>
                ▶
              </button>
              <button className="icon" title="Load test this flow" onClick={() => actions.loadTest(collectionId, item.id)}>
                ⚡
              </button>
              <button className="icon" title="Resilience report: break each TMF / OSB call of this flow in turn" onClick={() => actions.resilience(collectionId, item.id)}>
                🛡
              </button>
              <button className="icon" title="Add request" onClick={() => actions.addRequest(collectionId, item.id)}>
                +
              </button>
              <button className="icon" title="Rename" onClick={() => rename(collectionId, item.id, item.name)}>
                ✎
              </button>
              <button className="icon" title="Delete folder" onClick={() => window.confirm(`Delete “${item.name}” and its ${countRequests(item.items)} requests?`) && actions.remove(collectionId, item.id)}>
                ×
              </button>
            </span>
          </div>
          {(!collapsed[item.id] || needle) && renderItems(collectionId, item.items, depth + 1)}
        </div>
      ),
    );

  return (
    <aside className="sidebar">
      <Tabs<Pane>
        active={pane}
        onChange={setPane}
        tabs={[
          { id: 'collections', label: 'Collections' },
          { id: 'history', label: 'History' },
          { id: 'environments', label: 'Environments' },
        ]}
      />
      {pane === 'collections' && (
        <>
          <div className="sidebar-tools">
            <input placeholder="Search requests…" value={filter} onChange={(event) => setFilter(event.target.value)} />
            <button title="New collection" onClick={actions.newCollection}>
              New
            </button>
            <button title="Import Postman collection, environment or cURL" onClick={actions.importData}>
              Import
            </button>
          </div>
          <div className="tree">
            {props.collections.length === 0 && <div className="empty">No collections yet. Create one, or import from Postman or a cURL command.</div>}
            {props.collections.map((collection) => (
              <div key={collection.id} className="tree-collection">
                <div className="tree-row collection">
                  <button className="tree-main" onClick={() => toggle(collection.id)}>
                    <span className="caret">{collapsed[collection.id] && !needle ? '▸' : '▾'}</span>
                    <span className="tree-name">{collection.name}</span>
                  </button>
                  <span className="tree-actions">
                    <button className="icon" title="Run all" onClick={() => actions.runFlow(collection.id, null)}>
                      ▶
                    </button>
                    <button className="icon" title="Load test the whole collection" onClick={() => actions.loadTest(collection.id, null)}>
                      ⚡
                    </button>
                    <button className="icon" title="Add request" onClick={() => actions.addRequest(collection.id, null)}>
                      +
                    </button>
                    <button className="icon" title="Add a folder (a flow: its requests run in order)" onClick={() => actions.addFolder(collection.id, null)}>
                      ⊞
                    </button>
                    <button className="icon" title="Rename" onClick={() => rename(collection.id, null, collection.name)}>
                      ✎
                    </button>
                    <button className="icon" title="Delete collection" onClick={() => window.confirm(`Delete the collection “${collection.name}”?`) && actions.remove(collection.id, null)}>
                      ×
                    </button>
                  </span>
                </div>
                {(!collapsed[collection.id] || needle) && renderItems(collection.id, collection.items, 1)}
              </div>
            ))}
          </div>
        </>
      )}
      {pane === 'history' && (
        <div className="tree">
          {props.history.length > 0 && (
            <div className="sidebar-tools">
              <span className="muted small">Last {props.history.length} sends, on this computer only</span>
              <span className="tabs-spacer" />
              <button onClick={actions.clearHistory}>Clear</button>
            </div>
          )}
          {props.history.length === 0 && <div className="empty">Requests you send appear here.</div>}
          {props.history.map((entry) => (
            <div key={entry.id} className="tree-row">
              <button className="tree-main history" onClick={() => actions.openHistory(entry.id)} title={entry.url}>
                <span className={`verb m-${entry.method}`}>{entry.method === 'DELETE' ? 'DEL' : entry.method}</span>
                <span className="tree-name">
                  {entry.name}
                  <span className="muted small block">{new Date(entry.at).toLocaleTimeString()}</span>
                </span>
                <span className={statusClass(entry.status)}>{entry.status ?? 'ERR'}</span>
                <span className="muted small">{ms(entry.durationMs)}</span>
              </button>
            </div>
          ))}
        </div>
      )}
      {pane === 'environments' && (
        <div className="tree">
          <div className="sidebar-tools">
            <span className="tabs-spacer" />
            <button onClick={actions.newEnvironment}>New environment</button>
          </div>
          {props.environments.length === 0 && <div className="empty">An environment holds the variables of one target (dev, SIT, UAT…), and where its ApiLens control plane is.</div>}
          {props.environments.map((environment) => (
            <div key={environment.id} className="tree-row">
              <button className="tree-main" onClick={() => actions.openEnvironment(environment.id)}>
                <span className="tree-name">{environment.name}</span>
                {environment.controlUrl && (
                  <span className="pill" title="JCS → TMF → OSB visibility is configured">
                    layers
                  </span>
                )}
              </button>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}
