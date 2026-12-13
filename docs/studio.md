# ApiLens Studio

A free, local API client, in the spirit of Postman, with two things Postman does not have:

1. **Load testing built in.** Any request, any flow (folder) or a whole collection, at any time,
   with live req/s, p95/p99 and errors, pass/fail thresholds, and the same test in CI.
2. **Every layer behind a call.** Send one request to a JCS service and see the TMF and OSB calls it
   caused, with their request and response bodies and timings, recorded by the ApiLens relay. Under
   load, see which layer the time goes to.

Nothing goes to a cloud. Collections are JSON files you commit next to the code; secrets and history
stay on your computer.

![A request and the TMF676 → OSB calls behind it](images/studio-layers.png)

## Start

```bash
pnpm install
pnpm studio                        # http://127.0.0.1:7070, workspace ./apilens-studio
pnpm studio:demo                   # the same, with a demo Payment JS backend (see below)
```

Or from the built CLI, in any repository:

```bash
node apps/studio/dist/cli.js --workspace ./api-tests --open
```

### Try it in two minutes: the demo

`pnpm studio:demo` starts a small payment backend on your machine, wired exactly like CLEAR dev:

```
Studio → JCS payment-js ─relay→ TMF678 customerBill
                        ─relay→ TMF676 payment ─relay→ OSB authorise
```

The relay and the control plane are the real ApiLens ones. Pick the **Local demo** environment,
open **Payment JS → Pay my bill → Pay the bill**, press **Send**, then the **JCS → TMF → OSB** tab.
Hover the **Pay my bill** folder and press ⚡ to load test the flow.

## Requests, flows and checks

| Feature | Where |
|---|---|
| Method, URL, params, headers, body (JSON, text, XML, form), auth (bearer, basic, API key, inherit) | Request editor |
| `{{variables}}` from the environment, the collection, and earlier steps; `{{$uuid}}`, `{{$timestamp}}`, `{{$randomInt}}`, `{{$randomEmail}}` | Anywhere in a request |
| **Checks**: status, JSON field (`$.payment.status`), header, response time, body text | Checks tab |
| **Extract**: save `$.access_token` (or a header) as `{{token}}` for the next requests | Extract tab |
| **Flows**: a folder runs its requests in order; extracted values flow to the next step | ▶ on a folder |
| Import a Postman collection (v2.0/v2.1) or environment, or a cURL command (DevTools, ApiLens extension) | Import |
| Export a request as cURL | cURL |
| History of the last 200 sends | History |

Keyboard: <kbd>Ctrl/⌘ + Enter</kbd> sends, <kbd>Ctrl/⌘ + S</kbd> saves.

## Load testing

Press ⚡ on a request, a folder or a collection.

- **Virtual users** each run the steps in order, again and again, with their own variables: a VU
  logs in, takes the token, and pays with it, like a real user.
- **Duration** or a fixed number of **iterations**, **ramp-up**, **think time**.
- **Max requests / s** caps the total, whatever the VUs: use it on shared environments.
- **Thresholds**, one per line: `p95 < 800`, `p99 <= 2s`, `errorRate < 1%`, `rps >= 50`. A request
  fails when it gets no answer, an HTTP status of 400 or more, or a failed check.
- Presets: Smoke, Load, Stress, Spike.

Results update every second: requests, req/s, p95, p99, failures, active VUs, and a chart of
throughput and p95 over time. At the end: PASSED or FAILED, the thresholds, a per-step table
(avg, p50, p90, p95, p99, max, statuses) and the most frequent errors. **Export JSON** saves it all.

![Load test of a flow with the per-layer breakdown](images/studio-load.png)

### Where the time goes: JCS → TMF → OSB under load

**Trace layers on % of iterations** (default 5%) marks that share of iterations with the QA
session. The relay records their TMF and OSB calls; the others pass through it unrecorded, so a
load test never floods the relay or the app's buffer. After the run, the Studio reads those calls
and shows, per layer and endpoint: calls, errors, p50/p95/p99, and the share of the end-to-end
time. It names the slowest layer.

## Seeing the layers behind a call

The Studio tags each request (unless **Trace layers** is off) with:

- `x-qa-session-id: <studio session>` and a W3C `baggage` entry with the same value,
- a fresh W3C `traceparent`.

It then reads the app's ApiLens control plane for calls of that trace. Set it on the environment:

| Field | Example |
|---|---|
| Control plane URL | `https://clear-dev.example.com/api/__apilens` |
| Variable holding the control token | `apilensControlToken`, set under **Local secrets** |

**Save and test connection** shows the app, its SDK version and the relays that report to it.

What you see depends on where you send the request:

| You call | You see |
|---|---|
| The BFF (CLEAR app with the Next SDK) | BFF → JCS → TMF → OSB |
| A JCS service directly (e.g. payment-js) whose TMF calls go through the relay | JCS's TMF calls → OSB |

For a direct JCS call, the relay recognises the Studio's calls the same two ways it recognises a
tester's ([backend relay](backend-relay.md)): JCS passes on `x-qa-session-id` / `baggage`, or JCS
continues the trace. For the second, the Studio also tells the app whose trace it is (the
control plane's `traces` operation), so the relay finds the owner. Apps on an SDK without it
answer 404 and the header alone is used.

Bodies are redacted by the relay before they leave the service (card numbers, tokens, MSISDN…), and
capped by `APILENS_RELAY_MAX_BODY_BYTES`.

## In CI

```bash
apilens-studio run "Payment JS" --workspace api-tests --env DEV --folder "Pay my bill" \
  --var apilensControlToken=$APILENS_CONTROL_TOKEN --junit results.xml

apilens-studio run "Payment JS" --workspace api-tests --env DEV --folder "Pay my bill" \
  --vus 20 --duration 2m --ramp-up 30s --max-rps 50 \
  --threshold "p95<800" --threshold "errorRate<1%" \
  --trace-sample 0.05 --layers --report load.json --junit load.xml
```

Exit code 0 when every check and threshold passed, 1 otherwise. `--var key=value` passes secrets
from the CI's own store. `apilens-studio --help` lists every option. The load-test screen shows the
exact command for what you configured.

## Workspace layout

```
api-tests/
  collections/payment-js.json     commit
  environments/dev.json           commit (no secrets in it)
  .gitignore                      ignores .local/
  .local/secrets.json             this computer only: tokens, passwords
  .local/history.json
```

## Security

- The server listens on `127.0.0.1` only (refuses other addresses unless
  `APILENS_STUDIO_ALLOW_REMOTE=1`), refuses requests whose `Host` is not loopback (DNS rebinding),
  and every API call needs a token generated at start and embedded in the page. A web page open in
  the same browser cannot use the Studio to reach your internal hosts.
- Secrets are written to `.local/` and never sent back to the page; leave a value empty to keep it.
- Requests are sent by the local server, not the browser, so target cookies never enter the page.

## Limits (MVP)

- One request open at a time (no tabs yet), no pre-request scripts or JavaScript tests: checks and
  extractions cover the common cases without running code.
- Load generation is one Node process: comfortably hundreds of VUs and a few thousand req/s on a
  laptop. For more, run the CLI on several machines.
- Form-data file uploads, GraphQL and WebSocket requests are not supported yet.
