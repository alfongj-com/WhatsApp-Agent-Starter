import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDeployTargets, waitForWorkerStatus } from '../src/claude-managed/deploy.ts';

test('parseDeployTargets returns empty targets for blank or non-deploy output', () => {
  assert.deepEqual(parseDeployTargets(''), {
    targets: [],
    customDomain: undefined,
    workersDomain: undefined,
    hostname: undefined,
  });
  assert.deepEqual(parseDeployTargets('{"type":"wrangler-session"}\nnot-json\n{"type":"deploy","targets":"invalid"}\n'), {
    targets: [],
    customDomain: undefined,
    workersDomain: undefined,
    hostname: undefined,
  });
});

test('parseDeployTargets extracts workers.dev hostnames with or without scheme', () => {
  const ndjson = [
    JSON.stringify({ type: 'wrangler-session', version: '4.0.0' }),
    JSON.stringify({ type: 'deploy', targets: ['https://agent.example.workers.dev/'] }),
  ].join('\n');
  const parsed = parseDeployTargets(ndjson);
  assert.equal(parsed.workersDomain, 'agent.example.workers.dev');
  assert.equal(parsed.customDomain, undefined);
  assert.equal(parsed.hostname, 'agent.example.workers.dev');

  const bare = parseDeployTargets(JSON.stringify({ type: 'deploy', targets: ['agent.example.workers.dev'] }));
  assert.equal(bare.hostname, 'agent.example.workers.dev');
});

test('parseDeployTargets prefers custom domains and uses the last deploy record', () => {
  const ndjson = [
    JSON.stringify({ type: 'deploy', targets: ['https://old.example.workers.dev'] }),
    'malformed line',
    JSON.stringify({
      type: 'deploy',
      targets: [
        'https://new.example.workers.dev',
        'bot.example.com (custom domain - zone id: abc)',
      ],
    }),
  ].join('\r\n');
  const parsed = parseDeployTargets(ndjson);
  assert.equal(parsed.workersDomain, 'new.example.workers.dev');
  assert.equal(parsed.customDomain, 'bot.example.com');
  assert.equal(parsed.hostname, 'bot.example.com');
  assert.equal(parsed.targets.length, 2);
});

test('waitForWorkerStatus polls /status until ready and fails after max attempts', async () => {
  let calls = 0;
  const delays: number[] = [];
  const ready = await waitForWorkerStatus('bot.example.com', {
    sleep: async ms => { delays.push(ms); },
    fetcher: async (input, init) => {
      calls++;
      assert.equal(String(input), 'https://bot.example.com/status');
      assert.equal(init?.redirect, 'error');
      if (calls === 1) return new Response('starting', { status: 503 });
      if (calls === 2) return Response.json({ ok: true });
      return Response.json({ offset: 0, sessionId: null });
    },
  });
  assert.equal(ready, true);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [2000, 2000]);

  let failedCalls = 0;
  const timedOut = await waitForWorkerStatus('bot.example.com', {
    attempts: 2,
    sleep: async () => {},
    fetcher: async () => {
      failedCalls++;
      throw new Error('network error');
    },
  });
  assert.equal(timedOut, false);
  assert.equal(failedCalls, 2);
});
