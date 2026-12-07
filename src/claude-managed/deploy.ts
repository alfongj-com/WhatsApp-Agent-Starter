import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const wrangler = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'whatsapp-agent-deploy-'));
try {
  const resultFile = join(dir, 'wrangler.ndjson');
  const result = spawnSync(process.execPath, [wrangler, 'deploy', ...args], {
    env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: resultFile },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  if (process.exitCode === 0 && !args.includes('--dry-run') && !args.includes('--help') && !args.includes('-h')) {
    const ndjson = await readFile(resultFile, 'utf8').catch(() => '');
    const records = ndjson.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const targets: string[] = records.findLast(record => record.type === 'deploy')?.targets ?? [];
    const customDomain = targets.map(target => /^([a-z0-9.-]+) \(custom domain[^)]*\)/i.exec(target)?.[1]).find(Boolean);
    const workersDomain = targets
      .map(target => /^(?:https:\/\/)?([a-z0-9.-]+\.workers\.dev)\/?$/i.exec(target)?.[1]).find(Boolean);
    const hostname = customDomain ?? workersDomain;
    let ready = false;
    for (let attempt = 0; hostname && attempt < 6; attempt++) {
      if (attempt) await delay(2000);
      const status = await fetch('https://' + hostname + '/status', { redirect: 'error', signal: AbortSignal.timeout(5000) })
        .then(response => response.ok ? response.json() : null).catch(() => null);
      if (status && typeof status.offset === 'number' && 'sessionId' in status) {
        ready = true;
        break;
      }
    }
    if (ready) {
      console.log('The WhatsApp poller is armed. Ask your agent to shop to get a Menta sign-in link.');
    } else {
      console.warn('Open /status on the deployed Worker once to enable links from WhatsApp.');
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
