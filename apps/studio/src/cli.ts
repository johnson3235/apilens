#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import {
  compareWithBaseline,
  createBaseline,
  FaultController,
  findItem,
  layerBreakdown,
  parseThreshold,
  runLoadTest,
  stepPassed,
  stepsFor,
  type Collection,
  type FaultKind,
  type LoadReport,
  type FlowRunResult,
} from '@apilens/studio-core';
import { startStudio, STUDIO_VERSION } from './server';
import { Workspace } from './workspace';
import { formatLoadReport, formatFlowRun, junitForFlow, junitForLoad, formatComparison, formatResilience, junitForResilience } from './report';
import { controlFor, runLayeredFlow, runResilienceReport } from './engine';

const HELP = `ApiLens Studio ${STUDIO_VERSION}

  apilens-studio [--workspace ./api] [--port 7070] [--session qa-john] [--open]
      Start the Studio UI on http://127.0.0.1:7070

  apilens-studio run <collection> [options]
      Run a collection, or one folder of it, from the terminal or CI.
      Exit code 0 when every check and threshold passed, 1 otherwise.

      --workspace <dir>      Workspace folder (default ./apilens-studio)
      --folder <name|id>     Only this folder (a flow) or request
      --env <name|id>        Environment
      --var key=value        Override a variable (repeatable), e.g. --var token=$TOKEN
      --bail                 Stop the flow at the first failure
      --session <id>         QA session id sent to the backend (default ci-<time>)

    Load test (any of these turns it on):
      --vus <n>              Virtual users (default 10)
      --duration <30s|2m>    How long to run
      --iterations <n>       Or a fixed number of iterations
      --ramp-up <10s>        Start the VUs gradually
      --think <500ms>        Pause between iterations, per VU
      --max-rps <n>          Never exceed this many requests per second
      --threshold <expr>     e.g. "p95<800" "errorRate<1%" "rps>=50" (repeatable)
      --trace-sample <0-1>   Share of iterations recorded by the relay (default 0.05)
      --layers               After the test, read the JCS → TMF → OSB breakdown

    Across layers (needs the environment's control plane URL and token):
      --baseline save        Run the flow twice and save it as the golden run, layer calls included
      --baseline compare     Compare with the golden run; exit 1 on breaking changes
      --resilience           Break each TMF / OSB call in turn (slow, 500, 503, timeout, drop)
      --faults <kinds>       With --resilience: only these, e.g. status,network (latency,status,timeout,network)
      --slow <ms>            With --resilience: the delay of the slow fault (default 3000)
      --min-score <0-1>      With --resilience: fail below this share of graceful outcomes (default 1)

    Output:
      --report <file.json>   Full result as JSON
      --junit <file.xml>     JUnit XML for the CI's test tab
`;

/** `pnpm studio` runs inside apps/studio; default to the folder the command was typed in. */
const DEFAULT_WORKSPACE = resolve(process.env.INIT_CWD ?? process.cwd(), 'apilens-studio');

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    const boolean = ['bail', 'open', 'layers', 'help', 'version', 'resilience'].includes(name);
    const value = inline ?? (boolean ? 'true' : argv[++index] ?? '');
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  const one = (name: string) => flags.get(name)?.at(-1);
  const all = (name: string) => flags.get(name) ?? [];
  return { positional, one, all, has: (name: string) => flags.has(name) };
}

export function parseDuration(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(text.trim());
  if (!match) throw new Error(`Cannot read duration "${text}". Use e.g. 500ms, 30s, 2m.`);
  const value = Number(match[1]);
  return value * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2] ?? 's'] ?? 1000);
}

function pick<T extends { id: string; name: string }>(list: T[], wanted: string | undefined, what: string): T | null {
  if (!wanted) return null;
  const found = list.find((item) => item.id === wanted) ?? list.find((item) => item.name.toLowerCase() === wanted.toLowerCase());
  if (!found) throw new Error(`No ${what} "${wanted}". Known: ${list.map((item) => item.name).join(', ') || 'none'}.`);
  return found;
}

function findTarget(collection: Collection, wanted: string | undefined): string | undefined {
  if (!wanted) return undefined;
  const walk = (items: Collection['items']): string | undefined => {
    for (const item of items) {
      if (item.id === wanted || item.name.toLowerCase() === wanted.toLowerCase()) return item.id;
      if (item.kind === 'folder') {
        const found = walk(item.items);
        if (found) return found;
      }
    }
    return undefined;
  };
  const id = walk(collection.items);
  if (!id) throw new Error(`No folder or request "${wanted}" in ${collection.name}.`);
  return id;
}

async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const workspace = new Workspace(args.one('workspace') ?? DEFAULT_WORKSPACE);
  const collection = pick(workspace.collections(), args.positional[1], 'collection');
  if (!collection) throw new Error('Name the collection to run: apilens-studio run <collection>.');
  const environment = pick(workspace.environments(), args.one('env'), 'environment');
  const scope = workspace.scope(collection, environment);
  for (const pair of args.all('var')) {
    const [key, ...rest] = pair.split('=');
    if (key) scope[key] = rest.join('=');
  }
  const steps = stepsFor(collection, findTarget(collection, args.one('folder')));
  if (steps.length === 0) throw new Error('Nothing to run in this selection.');
  const sessionId = args.one('session') ?? `ci-${Date.now().toString(36)}`;

  const control = controlFor(environment, scope);
  const targetId = findTarget(collection, args.one('folder')) ?? null;

  const baselineMode = args.one('baseline');
  if (baselineMode) {
    if (!['save', 'compare'].includes(baselineMode)) throw new Error('--baseline takes save or compare.');
    const runOnce = () => runLayeredFlow(steps, { scope, sessionId, control, alwaysLayers: control !== null });
    if (baselineMode === 'save') {
      const first = await runOnce();
      const second = await runOnce();
      const name = (targetId ? findItem(collection.items, targetId)?.name : null) ?? collection.name;
      const baseline = createBaseline({ collectionId: collection.id, targetId, name, environment: environment?.name ?? null }, first.results, second.results);
      workspace.saveBaseline(baseline);
      console.log(`Saved the baseline of ${name}: ${baseline.steps.length} step(s), ${baseline.steps.reduce((total, step) => total + step.calls.length, 0)} layer call(s).`);
      return first.passed ? 0 : 1;
    }
    const baseline = workspace.baseline(collection.id, targetId);
    if (!baseline) throw new Error('No baseline for this selection. Save one with --baseline save.');
    const run = await runOnce();
    const comparison = compareWithBaseline(baseline, run.results);
    console.log(formatComparison(comparison));
    const report = args.one('report');
    if (report) writeFileSync(report, JSON.stringify(comparison, null, 2));
    return comparison.breaking === 0 && run.passed ? 0 : 1;
  }

  if (args.has('resilience')) {
    if (!control || !environment) throw new Error('--resilience needs an environment with the control plane URL and token.');
    const faults = new FaultController(control, sessionId);
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    const report = await runResilienceReport({
      steps,
      scope,
      sessionId,
      control,
      faults,
      kinds: args.one('faults')?.split(',').map((kind) => kind.trim()).filter(Boolean) as FaultKind[] | undefined,
      slowMs: args.one('slow') ? Number(args.one('slow')) : undefined,
      signal: controller.signal,
      onStatus: (text) => console.log(text),
      onCell: (cell, index, total) => console.log(`  [${index + 1}/${total}] ${cell.label.padEnd(36)} ${cell.outcome.toUpperCase().padEnd(11)} ${cell.summary}`),
    });
    console.log(formatResilience(report));
    const file = args.one('report');
    if (file) writeFileSync(file, JSON.stringify(report, null, 2));
    const junit = args.one('junit');
    if (junit) writeFileSync(junit, junitForResilience(collection.name, report));
    return report.score >= Number(args.one('min-score') ?? 1) ? 0 : 1;
  }

  const isLoad = ['vus', 'duration', 'iterations', 'threshold', 'ramp-up'].some((name) => args.has(name));
  if (!isLoad) {
    const result: FlowRunResult = await runLayeredFlow(steps, {
      scope,
      sessionId,
      control,
      bail: args.has('bail'),
      onStep: (step) => console.log(`${stepPassed(step) ? '✓' : '✗'} ${step.request.method} ${step.name}  ${step.response?.status ?? step.error}  ${Math.round(step.timings.totalMs)} ms`),
    });
    console.log(formatFlowRun(result));
    const report = args.one('report');
    if (report) writeFileSync(report, JSON.stringify(result, null, 2));
    const junit = args.one('junit');
    if (junit) writeFileSync(junit, junitForFlow(collection.name, result));
    return result.passed ? 0 : 1;
  }

  const durationMs = parseDuration(args.one('duration'));
  const iterations = args.one('iterations') ? Number(args.one('iterations')) : undefined;
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  console.log(`Load test: ${steps.length} step(s), ${args.one('vus') ?? 10} VUs, ${durationMs ? `${durationMs / 1000}s` : `${iterations} iterations`}`);
  const report: LoadReport = await runLoadTest(steps, {
    vus: Number(args.one('vus') ?? 10),
    durationMs: durationMs ?? (iterations ? undefined : 30_000),
    iterations,
    rampUpMs: parseDuration(args.one('ramp-up')),
    thinkTimeMs: parseDuration(args.one('think')),
    maxRps: args.one('max-rps') ? Number(args.one('max-rps')) : undefined,
    thresholds: args.all('threshold').map(parseThreshold),
    traceSampleRate: args.one('trace-sample') ? Number(args.one('trace-sample')) : 0.05,
    sessionId,
    scope,
    signal: controller.signal,
    onProgress: (progress) => {
      const seconds = Math.round(progress.elapsedMs / 1000);
      const line = `  ${seconds}s  VUs ${progress.activeVus}  ${progress.requests} req  ${progress.rps} req/s  p95 ${progress.p95} ms  failed ${progress.failures}`;
      // A terminal gets one live line; a CI log gets a line every 10 s.
      if (process.stdout.isTTY) process.stdout.write(`\r${line}   `);
      else if (seconds % 10 === 0) console.log(line);
    },
  });
  if (process.stdout.isTTY) process.stdout.write('\n');
  let breakdown = null;
  if (args.has('layers') && control) {
    if (control) {
      await control.poll(10);
      breakdown = layerBreakdown(control.callsForTraces(report.sampledTraces.map((item) => item.traceId)), report.sampledTraces);
    }
  }
  console.log(formatLoadReport(report, breakdown));
  const reportFile = args.one('report');
  if (reportFile) writeFileSync(reportFile, JSON.stringify({ ...report, layers: breakdown }, null, 2));
  const junit = args.one('junit');
  if (junit) writeFileSync(junit, junitForLoad(collection.name, report));
  return report.passed ? 0 : 1;
}

function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.has('help') || args.positional[0] === 'help') {
    console.log(HELP);
    return;
  }
  if (args.has('version')) {
    console.log(STUDIO_VERSION);
    return;
  }
  if (args.positional[0] === 'run') {
    process.exitCode = await run(args);
    return;
  }
  const handle = await startStudio({
    workspace: args.one('workspace') ?? DEFAULT_WORKSPACE,
    port: args.one('port') ? Number(args.one('port')) : 7070,
    sessionId: args.one('session'),
  });
  if (args.has('open')) openBrowser(handle.url);
  const stop = () => void handle.close().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
