import { useEffect, useState } from 'react';
import type { Environment, KeyValue } from '@apilens/studio-core';
import { api } from './api';
import { KeyValueEditor } from './components';

export function EnvironmentPanel(props: { environment: Environment; secretKeys: string[]; onSaved: () => void; onDelete: () => void; onClose: () => void }) {
  const [draft, setDraft] = useState<Environment>(props.environment);
  const [secrets, setSecrets] = useState<KeyValue[]>(props.secretKeys.map((key) => ({ key, value: '', enabled: true })));
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setDraft(props.environment);
    setSecrets(props.secretKeys.map((key) => ({ key, value: '', enabled: true })));
    setMessage(null);
  }, [props.environment.id]);

  const save = async () => {
    try {
      await api.saveEnvironment(draft);
      await api.saveSecrets(
        draft.id,
        secrets.filter((item) => item.key).map((item) => ({ key: item.key, value: item.value })),
      );
      setMessage({ kind: 'ok', text: 'Saved.' });
      props.onSaved();
    } catch (error) {
      setMessage({ kind: 'err', text: error instanceof Error ? error.message : String(error) });
    }
  };

  const test = async () => {
    try {
      await save();
      const { health } = await api.controlHealth(draft.id);
      const value = health as { sdkVersion?: string; serviceName?: string; relays?: Array<{ name?: string }> };
      const relays = value.relays?.length ? ` · relays: ${value.relays.map((relay) => relay.name).join(', ')}` : ' · no relay has reported yet';
      setMessage({ kind: 'ok', text: `Connected to ${value.serviceName ?? 'the app'}${value.sdkVersion ? ` (SDK ${value.sdkVersion})` : ''}${relays}` });
    } catch (error) {
      setMessage({ kind: 'err', text: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <div className="env-panel">
      <div className="request-title">
        <input className="name-input" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} aria-label="Environment name" />
        <span className="tabs-spacer" />
        <button className="danger-outline" onClick={props.onDelete}>
          Delete
        </button>
        <button className="primary" onClick={() => void save()}>
          Save
        </button>
        <button onClick={props.onClose}>Back</button>
      </div>
      {message && <div className={`banner ${message.kind}`}>{message.text}</div>}

      <h3>Variables</h3>
      <p className="hint">Saved in the workspace file, so they are shared through Git. Use them as {'{{name}}'} anywhere in a request.</p>
      <KeyValueEditor rows={draft.variables} onChange={(variables) => setDraft({ ...draft, variables })} />

      <h3>Local secrets</h3>
      <p className="hint">
        Kept only on this computer (<span className="mono">.local/secrets.json</span>, ignored by Git) and override variables with the same name. Values are never shown again: leave one empty to keep it.
      </p>
      <KeyValueEditor rows={secrets} onChange={setSecrets} secret valuePlaceholder="(unchanged)" />

      <h3>JCS → TMF → OSB visibility</h3>
      <p className="hint">The app's ApiLens control plane (Next SDK). The Studio reads from it what the BFF and the relay recorded for each request you send.</p>
      <div className="form">
        <label>
          Control plane URL
          <input className="mono" placeholder="https://clear-dev.example.com/api/__apilens" value={draft.controlUrl ?? ''} onChange={(event) => setDraft({ ...draft, controlUrl: event.target.value })} />
        </label>
        <label>
          Variable holding the control token
          <input className="mono" placeholder="apilensControlToken" value={draft.controlTokenVariable ?? ''} onChange={(event) => setDraft({ ...draft, controlTokenVariable: event.target.value })} />
        </label>
        <div className="row">
          <button onClick={() => void test()}>Save and test connection</button>
        </div>
      </div>
    </div>
  );
}
