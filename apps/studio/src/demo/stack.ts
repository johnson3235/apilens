import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApiLensNextSDK } from '../../../../sdks/next/src/index';
import { ApiLensRelay } from '../../../../sdks/next/src/relay';

/**
 * A small, real three-layer backend for trying the Studio and for its tests:
 *
 *   Studio → JCS payment-js  ─relay→  TMF676 payment  ─relay→  OSB
 *                            ─relay→  TMF678 customerBill
 *
 * The relay and the control plane are the real ApiLens ones (Next SDK source),
 * so what the Studio shows is exactly what it shows against CLEAR dev.
 */

export interface DemoStack {
  jcs: string;
  control: string;
  token: string;
  /** Milliseconds the OSB takes, so a load test has something to find. */
  setOsbDelay(ms: number): void;
  close(): Promise<void>;
}

const PASS_ON = ['traceparent', 'x-qa-session-id', 'baggage'];

function listen(server: Server, port = 0): Promise<string> {
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Headers a service passes on, as Datadog / OpenTelemetry would. */
function propagate(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  for (const name of PASS_ON) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  return headers;
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startDemoStack(options: { jcsPort?: number; quiet?: boolean } = {}): Promise<DemoStack> {
  const token = randomBytes(24).toString('hex');
  let osbDelay = 40;
  const servers: Server[] = [];
  const serve = async (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>, port?: number) => {
    const server = createServer((req, res) => {
      handler(req, res).catch((error: unknown) => json(res, 500, { error: String(error) }));
    });
    servers.push(server);
    return listen(server, port);
  };

  // The app: only its control plane matters here (where the relay delivers and the Studio reads).
  const sdk = new ApiLensNextSDK({ serviceName: 'clear-bff', enabled: true, reportToAgent: false, allowedAppOrigins: ['*'], captureBodies: { request: true, response: true }, control: { enabled: true, token } });
  (sdk as unknown as { stats: { installed: boolean } }).stats.installed = true;
  const app = await serve(async (req, res) => {
    const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await readBody(req);
    const response = await sdk.handleControlRequest(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  const control = `${app}/api/__apilens`;

  const osb = await serve(async (req, res) => {
    const body = await readBody(req);
    await sleep(osbDelay + Math.random() * osbDelay * 0.5);
    const amount = (JSON.parse(body || '{}') as { amount?: number }).amount ?? 0;
    if (amount > 10_000) return json(res, 422, { code: 'OSB-4022', message: 'Amount above the card limit' });
    return json(res, 200, { osbReference: `OSB-${randomBytes(4).toString('hex').toUpperCase()}`, authorised: true });
  });

  let relayBase = '';
  const tmf = await serve(async (req, res) => {
    const body = await readBody(req);
    if (req.url?.startsWith('/tmf-api/customerBillManagement')) {
      await sleep(15);
      return json(res, 200, [{ id: 'CB-2024-11', state: 'settled', amountDue: { unit: 'EGP', value: 450 } }]);
    }
    // TMF676 payment: asks the OSB to authorise.
    const authorisation = await fetch(`${relayBase}/osb/payments/authorise`, { method: 'POST', headers: propagate(req), body });
    const answer = (await authorisation.json()) as Record<string, unknown>;
    if (!authorisation.ok) return json(res, 400, { code: 'TMF-400', reason: 'Payment refused', osb: answer });
    return json(res, 201, { id: `PAY-${randomBytes(3).toString('hex')}`, status: 'succeeded', authorizationCode: answer.osbReference, '@type': 'Payment' });
  });

  const relay = new ApiLensRelay({
    routes: [
      { name: 'tmf676', target: tmf },
      { name: 'tmf678', target: tmf },
      { name: 'osb', target: osb, caller: 'tmf676' },
    ],
    control: { url: control, token },
    callerName: 'payment-js',
    name: 'demo-relay',
    flushIntervalMs: 100,
    rulesIntervalMs: 1_000,
    log: options.quiet ? () => undefined : (line) => console.log(`[relay] ${line}`),
  });
  const relayServer = await relay.listen(0, '127.0.0.1');
  relayBase = `http://127.0.0.1:${(relayServer.address() as AddressInfo).port}`;

  // JCS payment-js: the endpoint a tester calls. Reads the bill, then pays it.
  const jcs = await serve(async (req, res) => {
    const body = await readBody(req);
    if (req.url === '/health') return json(res, 200, { ok: true });
    if (req.url?.startsWith('/api/v1/bills')) {
      const bills = await fetch(`${relayBase}/tmf678/tmf-api/customerBillManagement/v4/customerBill?relatedParty.id=1001`, { headers: propagate(req) });
      return json(res, bills.status, { bills: await bills.json() });
    }
    if (req.url === '/api/v1/payments' && req.method === 'POST') {
      const input = JSON.parse(body || '{}') as { amount?: number; billId?: string };
      if (!input.amount) return json(res, 400, { error: 'amount is required' });
      const bills = await fetch(`${relayBase}/tmf678/tmf-api/customerBillManagement/v4/customerBill?id=${input.billId ?? 'CB-2024-11'}`, { headers: propagate(req) });
      await bills.arrayBuffer();
      const payment = await fetch(`${relayBase}/tmf676/tmf-api/payment/v4/payment`, {
        method: 'POST',
        headers: propagate(req),
        body: JSON.stringify({ amount: input.amount, currency: 'EGP', paymentMethod: { '@type': 'BankCard', cardNumber: '4111111111111111' } }),
      });
      return json(res, payment.status === 201 ? 201 : 502, { payment: await payment.json() });
    }
    return json(res, 404, { error: 'not found' });
  }, options.jcsPort);

  return {
    jcs,
    control,
    token,
    setOsbDelay: (ms) => {
      osbDelay = ms;
    },
    async close() {
      await relay.close();
      await sdk.shutdown?.();
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })));
    },
  };
}
