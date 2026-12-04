import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const directory = await mkdtemp(join(tmpdir(), 'verify-plannotator-'));
const path = join(directory, 'plan.md');
const selection = 'Keep the previous release until health checks pass.';
const comment = 'Name the rollback threshold.';
await writeFile(path, '# Release plan\n\n' + selection + '\n');

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function runDecision(kind) {
  const port = await freePort();
  const child = spawn('plannotator', ['annotate', path, '--gate', '--json', '--no-jina'], {
    cwd: directory,
    env: {
      ...process.env, HOME: directory, PLANNOTATOR_REMOTE: '0',
      PLANNOTATOR_SHARE: 'disabled', PLANNOTATOR_BROWSER: 'none', PLANNOTATOR_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.resume();
  const timeout = setTimeout(() => child.kill('SIGKILL'), 40_000);
  const origin = 'http://127.0.0.1:' + port;
  try {
    let page;
    for (let attempt = 0; attempt < 50 && child.exitCode === null; attempt++) {
      try {
        page = await fetch(origin, { signal: AbortSignal.timeout(500) });
        if (page.ok) break;
      } catch {
        // The verified local process may still be starting.
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(page?.ok, 'Plannotator UI did not become available');
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await page.text(), /plannotator/i);

    const plan = await fetch(origin + '/api/plan', { signal: AbortSignal.timeout(4000) });
    assert.ok(plan.ok, 'The Plannotator plan API did not become available');
    assert.ok(JSON.stringify(await plan.json()).includes(selection), 'The opened plan differs from the synthetic source');
    const decision = await fetch(origin + (kind === 'approve' ? '/api/approve' : '/api/feedback'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(kind === 'approve' ? {} : {
        feedback: selection + '\n\n' + comment,
        annotations: [{ id: 'synthetic-selection', originalText: selection, text: comment }],
      }),
      signal: AbortSignal.timeout(4000),
    });
    assert.ok(decision.ok, 'The Plannotator decision API rejected the request');
    await decision.arrayBuffer();
    const [exitCode] = await exited;
    assert.equal(exitCode, 0, 'Plannotator did not exit cleanly');
    const result = stdout.split('\n').map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).find(value => value?.decision);
    assert.equal(result?.decision, kind === 'approve' ? 'approved' : 'annotated');
    if (kind === 'revise') assert.ok(result.feedback?.includes(comment), 'Revision feedback was not retained');
    console.log('Plannotator runtime decision passed: ' + kind);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null) child.kill('SIGKILL');
    await exited.catch(() => {});
  }
}

try {
  await runDecision('approve');
  await runDecision('revise');
} finally {
  await rm(directory, { recursive: true, force: true });
}
