import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Collection, Environment } from '@apilens/studio-core';
import { startStudio } from '../server';
import { Workspace } from '../workspace';
import { startDemoStack } from './stack';

/**
 * `pnpm --filter @apilens/studio demo`: a payment backend with real ApiLens
 * relay and control plane, and the Studio pointed at it with a ready
 * collection. Nothing leaves this computer.
 */
const folder = resolve(process.env.INIT_CWD ?? process.cwd(), process.argv[2] ?? 'apilens-studio-demo');
const stack = await startDemoStack({ quiet: true });
const workspace = new Workspace(folder);

const collection: Collection = {
  id: 'payment-js',
  name: 'Payment JS',
  description: 'The JCS payment-js service, which calls TMF678 for the bill and TMF676 to pay, which asks the OSB to authorise.',
  variables: [{ key: 'amount', value: '450' }],
  items: [
    {
      kind: 'folder',
      id: 'pay-bill',
      name: 'Pay my bill',
      items: [
        {
          kind: 'request',
          id: 'get-bills',
          name: 'Get bills',
          method: 'GET',
          url: '{{baseUrl}}/api/v1/bills',
          assertions: [{ kind: 'status', operator: 'equals', expected: '200' }],
          extract: [{ variable: 'billId', from: 'jsonPath', path: '$.bills[0].id' }],
        },
        {
          kind: 'request',
          id: 'pay',
          name: 'Pay the bill',
          method: 'POST',
          url: '{{baseUrl}}/api/v1/payments',
          body: { mode: 'json', raw: '{\n  "billId": "{{billId}}",\n  "amount": {{amount}}\n}' },
          assertions: [
            { kind: 'status', operator: 'equals', expected: '201' },
            { kind: 'jsonPath', target: '$.payment.status', operator: 'equals', expected: 'succeeded' },
            { kind: 'responseTime', operator: 'lessThan', expected: '800' },
          ],
          // One request, three layers: what JCS sent the TMF, and that the OSB was asked exactly once.
          layerChecks: [
            { layer: 'TMF676', property: 'requestJson', path: '$.amount', operator: 'equals', expected: '{{amount}}' },
            { layer: 'TMF676', property: 'requestJson', path: '$.currency', operator: 'equals', expected: 'EGP' },
            { layer: 'OSB', endpoint: '/payments/authorise', property: 'count', operator: 'equals', expected: '1' },
            { layer: 'OSB', property: 'responseJson', path: '$.authorised', operator: 'equals', expected: 'true' },
            { layer: '*', property: 'noErrors' },
          ],
        },
      ],
    },
    {
      kind: 'request',
      id: 'pay-over-limit',
      name: 'Pay over the card limit (OSB refuses)',
      method: 'POST',
      url: '{{baseUrl}}/api/v1/payments',
      body: { mode: 'json', raw: '{\n  "billId": "CB-2024-11",\n  "amount": 25000\n}' },
    },
  ],
};

const environment: Environment = {
  id: 'demo',
  name: 'Local demo',
  variables: [{ key: 'baseUrl', value: stack.jcs, enabled: true }],
  controlUrl: stack.control,
  controlTokenVariable: 'apilensControlToken',
};

if (!existsSync(resolve(folder, 'collections', `${collection.id}.json`))) workspace.saveCollection(collection);
workspace.saveEnvironment(environment);
workspace.saveSecrets(environment.id, [{ key: 'apilensControlToken', value: stack.token }]);

const studio = await startStudio({ workspace: folder, port: Number(process.env.PORT ?? 7070), sessionId: 'qa-demo' });
console.log(`\nDemo payment backend (JCS payment-js) on ${stack.jcs}. Open ${studio.url}, pick "Local demo", and send "Pay the bill".`);

const stop = () =>
  void Promise.all([studio.close(), stack.close()]).then(() => process.exit(0));
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
