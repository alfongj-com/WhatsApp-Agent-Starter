import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export type DeployTargets = {
  targets: string[];
  customDomain?: string;
  workersDomain?: string;
  hostname?: string;
};

export function parseDeployTargets(ndjson: string): DeployTargets {
  const records: Array<{ type?: unknown; targets?: unknown }> = [];
  for (const line of ndjson.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object') {
        records.push(parsed as { type?: unknown; targets?: unknown });
      }
    } catch {
      // Ignore malformed NDJSON lines from Wrangler output.
    }
  }
  const deployRecord = records.findLast(record => record.type === 'deploy');
  const targets = Array.isArray(deployRecord?.targets)
    ? deployRecord.targets.filter((target): target is string => typeof target === 'string')
    : [];
  const customDomain = targets
    .map(target => /^([a-z0-9.-]+) \(custom domain[^)]*\)/i.exec(target)?.[1])
    .find(Boolean);
  const workersDomain = targets
    .map(target => /^(?:https:\/\/)?([a-z0-9.-]+\.workers\.dev)\/?$/i.exec(target)?.[1])
    .find(Boolean);
  const hostname = customDomain ?? workersDomain;
  return { targets, customDomain, workersDomain, hostname };
}

export async function waitForWorkerStatus(
  hostname: string,
  options: { fetcher?: typeof fetch; sleep?: (ms: number) => Promise<void>; attempts?: number } = {},
) {
  const fetcher = options.fetcher ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const attempts = options.attempts ?? 6;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await sleep(2000);
    const status = await fetcher('https://' + hostname + '/status', {
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
      .then(response => (response.ok ? response.json() : null))
      .catch(() => null) as Record<string, unknown> | null;
    if (status && typeof status.offset === 'number' && 'sessionId' in status) {
      return true;
    }
  }
  return false;
}

export async function runDeploy(args = process.argv.slice(2)) {
  const wrangler = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'whatsapp-agent-deploy-'));
  try {
    const resultFile = join(dir, 'wrangler.ndjson');
    const result = spawnSync(process.execPath, [wrangler, 'deploy', ...args], {
      env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: resultFile },
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    const exitCode = result.status ?? 1;
    if (exitCode === 0 && !args.includes('--dry-run') && !args.includes('--help') && !args.includes('-h')) {
      const ndjson = await readFile(resultFile, 'utf8').catch(() => '');
      const { hostname } = parseDeployTargets(ndjson);
      const ready = hostname ? await waitForWorkerStatus(hostname) : false;
      if (ready) {
        console.log('The WhatsApp poller is armed. Ask your agent to shop to get a Menta sign-in link.');
      } else {
        console.warn('Open /status on the deployed Worker once to enable links from WhatsApp.');
      }
    }
    return exitCode;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = await runDeploy();
}
