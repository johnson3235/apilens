# ApiLens — QA Network Lab

ApiLens is a local-first QA platform combining browser API inspection, controlled failure simulation, distributed trace correlation, replay, contract checks, deterministic insights and evidence export.

## Visibility boundary

| Traffic | Mechanism |
|---|---|
| Page Fetch/XHR/WebSocket/SSE | Captured directly by extension hooks |
| Browser navigation/assets | Metadata captured with `webRequest` |
| SSR/BFF/Node outgoing calls | Reported by explicit SDK/trace instrumentation |
| SSR/BFF **payloads and responses** | Captured by `@apilens/next-sdk` when `captureBodies` is enabled |
| Remote dev server internals | Read through the SDK's authenticated in-app control plane |
| Next.js Edge middleware calls | Reported by `@apilens/next-sdk/edge` (`withApiLens`) to the control plane |
| Responses Next served from its fetch cache | Recorded by `@apilens/next-sdk` 0.5+ as `cache: 'hit'` (no backend call happened) |
| Several app replicas behind a load balancer | Each pod read with its own cursor; the extension merges them |
| "Connected, but no server calls" | The SDK's `/health` → `capture` counters, shown in the extension as a diagnosis with the fix |
| One tester's calls on a shared server | Extension tags the recording tab's requests with `x-qa-session-id`; **Server calls → My session** |
| Controlled server-to-server calls | Routed through the local QA proxy, or short-circuited by server mock rules |
| Uninstrumented remote backend calls | **Not visible** |

ApiLens never claims that a browser extension can observe arbitrary calls inside remote infrastructure. Server-side visibility exists only where the SDK is installed and explicitly enabled.

## Quick start

```powershell
pnpm install
pnpm --filter @apilens/browser-extension check
pnpm brave
```

Open a normal HTTP(S) page, open DevTools → **ApiLens**, follow **Start here**, and run **Mocks → Repair & test** before enabling a rule.

New to the tool? Press **How it works** in the header for a fifteen-slide walkthrough explaining every section, how to use it, and its limitations. Any section's **Explain this section** button opens the walkthrough at the relevant slide.

### Finding a call

The **Network** view defaults to API calls only. Search with plain words, or narrow precisely:

```
billing                      match anywhere
"order summary"              exact phrase
-image                       exclude
status:5xx                   status bucket (also 404, >=400)
method:POST,PUT              comma means OR
host:api.vodafone            hostname contains
body:contactId               search payloads
page:/myaccount              only calls from a matching page
mock:yes   error:yes   slow:>1000
```

Press <kbd>/</kbd> to focus the box, <kbd>?</kbd> for the full syntax list. Scope to one page with the **Page** control, then use **Extract** to copy or save the calls you are looking at as cURL, `fetch()`, JSON, CSV, HAR, a URL list or a Markdown table.

Optional local agent:

```powershell
pnpm --filter @apilens/agent build
pnpm agent
```

The agent binds to loopback and requires its generated token.

## ApiLens Studio: an API client with load testing and the layers behind every call

A free, local Postman-style client. Send a request, and see the JCS → TMF → OSB calls it caused, with
their bodies. Load test any request or flow at any time, with thresholds, and per-layer timings.
Assert on every layer (OSB called once, TMF got the right amount), break any TMF / OSB call for your
QA session only, get a one-click resilience report, and compare builds with a baseline across layers.

```powershell
pnpm studio:demo    # a demo Payment JS backend with the real relay, and the Studio on http://127.0.0.1:7070
pnpm studio         # your own workspace (./apilens-studio)
```

See [ApiLens Studio](docs/studio.md).

## Workspace

- `apps/studio` — ApiLens Studio: local API client UI and server, load testing, `apilens-studio run` for CI.
- `apps/browser-extension` — MV3 popup, DevTools, capture, browser mocking and the Server calls workspace.
- `apps/agent` — localhost WebSocket/HTTP agent, replay, evidence and controlled proxy.
- `sdks/next` — App Router and Edge-middleware capture, payload capture, server mocking and the in-app control plane.
- `sdks/node` — Express middleware and outgoing Node HTTP tracing.
- `packages/studio-core` — Studio requests, flows, checks, load engine, layer breakdown, Postman/cURL import.
- `packages/*` — tracing, mocking, replay, security, evidence, insights, contracts and diff engines.
- `examples/*` — local demonstration applications.

## Documentation

- [CLEAR-APP frontend SDK setup guide](docs/frontend-sdk-setup.md)
- [Claude implementation prompt for CLEAR-APP](docs/claude-clear-app-sdk-prompt.md)
- [Next.js server SDK API and coverage](sdks/next/README.md)
- [Technical assessment](docs/technical-assessment.md)
- [Architecture](docs/architecture.md)
- [Extension](docs/extension.md)
- [ApiLens Studio: API client, load testing, layers](docs/studio.md)
- [Backend relay: JCS → TMF → OSB calls](docs/backend-relay.md)
- [Local agent](docs/local-agent.md)
- [Tracing](docs/tracing.md)
- [Mocking](docs/mocking.md)
- [Security](docs/security.md)
- [Playwright integration](docs/playwright-integration.md)
- [Troubleshooting](docs/troubleshooting.md)

## Validation

```powershell
pnpm -r --if-present run typecheck
pnpm -r --if-present run test
pnpm --filter @apilens/agent test:integration
pnpm --filter @apilens/browser-extension check
pnpm build
```

An optional [end-to-end test](apps/browser-extension/e2e/README.md) drives the built
extension in a real Chromium browser, covering capture, redaction, filtering, mocking
and evidence export against the shipped artefact.

## Knowledge transfer

[ApiLens-Testing-Guild-KT.pptx](docs/ApiLens-Testing-Guild-KT.pptx) is a 20-slide deck
with full speaker notes, covering the problem, the capabilities, the visibility
boundary, safety guardrails, a live-demo script and a rollout plan.
