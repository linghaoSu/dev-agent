import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { bindSessionPty, resizeSessionPty, inspectSessionPty } from '/opt/ci-agent/ax-session-pty.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const modulePath = '/opt/ci-agent/ax-session-pty.mjs';
const manifest = JSON.parse(fs.readFileSync('/opt/ci-agent/codex-controlled-image-pins.json', 'utf8'));
const expected = { productionModuleSha256: manifest.sessionPty?.moduleHash };
if (process.platform !== 'linux' || process.arch !== 'x64' || manifest.version !== 1 || manifest.backend !== 'ax'
    || !/^[a-f0-9]{64}$/.test(expected.productionModuleSha256) || hash(fs.readFileSync(modulePath)) !== expected.productionModuleSha256
    || manifest.executables?.node?.path !== '/usr/local/bin/node' || hash(fs.readFileSync(process.execPath)) !== manifest.executables.node.sha256
    || hash(fs.readFileSync('/usr/bin/stty')) !== manifest.sessionPty.sttyHash
    || !/^sha256:[a-f0-9]{64}$/.test(process.env.AX_NATIVE_SMOKE_BASE_IMAGE_ID)) throw Error('fixture_platform_or_image_pins_mismatch');
// This gate has its own read-only, networkless container and no capabilities.
if (fs.readdirSync('/sys/class/net').join(',') !== 'lo'
    || BigInt('0x' + fs.readFileSync('/proc/self/status', 'utf8').match(/^CapEff:\s+(\w+)$/m)?.[1]) !== 0n) throw Error('fixture_isolation_mismatch');
const cwd = '/workspace/fixture', directory = '/workspace/private/execution', requestPath = '/workspace/private/input/request.json';
const nativePath = '/pnpm/global/5/pty-fixture/vendor/x86_64-unknown-linux-musl/bin/codex';
fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.dirname(requestPath), { recursive: true, mode: 0o700 });
fs.mkdirSync(path.dirname(nativePath), { recursive: true, mode: 0o700 });
fs.copyFileSync(process.execPath, nativePath); fs.chmodSync(nativePath, 0o700);
const nativeScript = `${cwd}/native.mjs`;
fs.writeFileSync(nativeScript, "import fs from 'node:fs';fs.writeFileSync(process.argv[2]??'/workspace/native.ready',String(process.pid),{mode:0o600});process.stdin.resume();setInterval(()=>{},1000);", { mode: 0o600 });
const request = { version: 1, executionId: 'synthetic-pty', command: ['bash', '-c', `exec script -q -f -e -c '${nativePath} ${nativeScript}' /dev/null`],
  cwd, stdinMode: 'interactive', env: { HOME: '/workspace/private/home' } };
const bytes = JSON.stringify(request), requestHash = hash(bytes);
fs.writeFileSync(requestPath, bytes, { mode: 0o600 });
const command = ['node', '/opt/ci-agent/ax-execute.mjs', requestPath, directory, requestHash];
const child = spawn(command[0], command.slice(1), { cwd: path.dirname(requestPath), stdio: ['pipe', 'ignore', 'pipe'],
  env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/workspace/private/home' } });
let stderrBytes = 0; child.stderr.on('data', b => { stderrBytes += b.length; });
const pins = { moduleHash: expected.productionModuleSha256, sttyHash: hash(fs.readFileSync('/usr/bin/stty')),
  nodeHash: hash(fs.readFileSync(process.execPath)), nativeHash: hash(fs.readFileSync(nativePath)), nativePath };
async function waitForNative(fixture, readyPath) {
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(readyPath)) {
    if (Date.now() > deadline || fixture.exitCode !== null) throw Error('synthetic_native_not_ready');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return Number(fs.readFileSync(readyPath, 'utf8'));
}

async function checkDetachedNative() {
  const readyPath = '/workspace/detached.ready';
  const launchPath = `${cwd}/detach.mjs`;
  // Detaching creates a new session, but inherited descriptors can still hold
  // the original PTY slave. This case requires both the session and stdio to be detached.
  fs.writeFileSync(launchPath, `import { spawn } from 'node:child_process';spawn(${JSON.stringify(nativePath)}, ${JSON.stringify([nativeScript, readyPath])}, { detached: true, stdio: 'ignore' });`, { mode: 0o600 });
  const detachedRequest = `${path.dirname(requestPath)}/detached.json`;
  const detachedDirectory = `${directory}-detached`;
  const payload = JSON.stringify({ ...request, executionId: 'synthetic-pty-detached',
    command: ['bash', '-c', `exec script -q -f -e -c '/usr/local/bin/node ${launchPath}' /dev/null`] });
  fs.writeFileSync(detachedRequest, payload, { mode: 0o600 });
  const args = [command[0], command[1], detachedRequest, detachedDirectory, hash(payload)];
  const fixture = spawn(args[0], args.slice(1), { cwd: path.dirname(detachedRequest), stdio: ['pipe', 'ignore', 'ignore'],
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/workspace/private/home' } });
  let nativePid;
  try {
    nativePid = await waitForNative(fixture, readyPath);
    const proof = spawnSync('/usr/local/bin/node', [modulePath, 'bind',
      JSON.stringify({ scope: { wrapperPid: fixture.pid, command: args, cwd }, pins })],
    { timeout: 8000, encoding: 'utf8', maxBuffer: 32768 });
    const expectedReceipt = { version: 1, operation: 'bind', result: { unavailable: 'no-controlling-tty' } };
    if (proof.status !== 0 || proof.stderr || !isDeepStrictEqual(JSON.parse(proof.stdout), expectedReceipt)) {
      throw Error('synthetic_detached_native_receipt_mismatch');
    }
  } finally {
    if (Number.isSafeInteger(nativePid) && nativePid > 1) {
      try { process.kill(nativePid, 'SIGTERM'); } catch {}
    }
    fixture.stdin.end(); try { fixture.kill('SIGTERM'); } catch {}
  }
}

async function checkAmbiguousChain(candidates, kind = "node") {
  const fixtureId = `chain-${kind}-${candidates}`;
  const readyPath = `/workspace/${fixtureId}.ready`;
  const launchPath = `${cwd}/${fixtureId}.mjs`;
  fs.writeFileSync(launchPath, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    `const children = Array.from({ length: ${candidates} }, () => spawn(${JSON.stringify(kind === "native" ? nativePath : process.execPath)}, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" }));`,
    "process.on('SIGTERM', () => { for (const child of children) child.kill(); process.exit(0); });",
    "await Promise.all(children.map(child => new Promise((resolve, reject) => { child.on('spawn', resolve); child.on('error', reject); })));",
    `fs.writeFileSync(${JSON.stringify(readyPath)}, String(process.pid), { mode: 0o600 });`,
    "setInterval(()=>{},1000);",
  ].join("\n"), { mode: 0o600 });
  const fixtureRequest = `${path.dirname(requestPath)}/${fixtureId}.json`;
  const payload = JSON.stringify({ ...request, executionId: `synthetic-${fixtureId}`,
    command: ['/usr/local/bin/node', launchPath] });
  fs.writeFileSync(fixtureRequest, payload, { mode: 0o600 });
  const args = [command[0], command[1], fixtureRequest, `${directory}-${fixtureId}`, hash(payload)];
  const fixture = spawn(args[0], args.slice(1), { cwd: path.dirname(fixtureRequest), stdio: ['pipe', 'ignore', 'ignore'],
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/workspace/private/home' } });
  try {
    await waitForNative(fixture, readyPath);
    const proof = spawnSync('/usr/local/bin/node', [modulePath, 'bind',
      JSON.stringify({ scope: { wrapperPid: fixture.pid, command: args, cwd }, pins })],
    { timeout: 8000, encoding: 'utf8', maxBuffer: 32768 });
    const counts = (type, count) => ({ shell: 0, script: 0, node: 0, native: 0, other: 0, [type]: count });
    // These native siblings have ignored stdio and sit outside a script
    // branch. They count as non-candidates, so the bind still fails closed.
    const candidateKind = kind === "native" ? "other" : kind;
    const chain = [{ parent: "node", counts: counts("node", 1) }, { parent: "node", counts: counts(candidateKind, candidates) }];
    const stderr = `ax_session_pty_unconfirmed pty_native_chain_ambiguous\nax_session_pty_chain ${JSON.stringify(chain)}\n`;
    if (proof.status !== 75 || proof.stdout || proof.stderr !== stderr) throw Error('synthetic_chain_diagnostic_mismatch');
  } finally {
    fixture.stdin.end();
    try { fixture.kill('SIGTERM'); } catch {}
  }
}

const tests = []; let binding;
try {
  const nativePid = await waitForNative(child, '/workspace/native.ready');
  const argv = fs.readFileSync(`/proc/${child.pid}/cmdline`).toString().split('\0');
  if (argv.pop() !== '' || !isDeepStrictEqual(argv, command)) throw Error('exact_public_wrapper_argv_mismatch');
  binding = bindSessionPty({ wrapperPid: child.pid, command, cwd }, pins);
  if (binding.native.pid !== nativePid) throw Error('synthetic_native_binding_mismatch');
  tests.push({ case: 'exact_wrapper_native_birth_and_script_lineage', pass: true, chainLength: binding.chain.length });
  // On a Linux CI host, project actual thread IDs into the parent's children
  // file as gVisor does. Keep real /proc status, birth, executable and TTY reads.
  const parent = binding.chain.at(-2).pid;
  const threads = fs.readdirSync(`/proc/${nativePid}/task`).filter(id => id !== String(nativePid));
  if (!threads.length) throw Error('synthetic_child_threads_missing');
  const childrenFile = `/proc/${parent}/task/${parent}/children`;
  const projectedFile = '/workspace/projected-children';
  const open = fs.openSync;
  let snapshots = 0;
  let vanishOn = 0;
  const transientStatus = `/proc/${threads[0]}/status`;
  fs.openSync = (filename, ...args) => {
    if (filename === childrenFile) {
      snapshots++;
      return open(projectedFile, ...args);
    }
    if (filename === transientStatus && vanishOn > 0 && snapshots >= vanishOn) {
      vanishOn = 0;
      fs.writeFileSync(projectedFile, String(nativePid));
      throw Object.assign(new Error('fixture_thread_exited'), { code: 'ENOENT' });
    }
    return open(filename, ...args);
  };
  try {
    fs.writeFileSync(projectedFile, [nativePid, ...threads].join(' '));
    const grouped = bindSessionPty({ wrapperPid: child.pid, command, cwd }, pins);
    if (!isDeepStrictEqual(grouped, binding)) throw Error('synthetic_thread_group_binding_changed');
    fs.writeFileSync(projectedFile, threads.join(' '));
    let rejected = false;
    try { bindSessionPty({ wrapperPid: child.pid, command, cwd }, pins); }
    catch (error) { rejected = error?.message === 'pty_invalid_child_group'; }
    if (!rejected) throw Error('synthetic_unlisted_group_leader_accepted');
    // First final-hop snapshot is preflight. The fourth follows the ioctl and
    // size readback. Simulate only the observed thread disappearing in each.
    for (const [snapshot, cols, rows] of [[1, 177, 57], [4, 181, 59]]) {
      fs.writeFileSync(projectedFile, `${nativePid} ${threads[0]}`);
      snapshots = 0;
      vanishOn = snapshot;
      const resized = await resizeSessionPty(binding, pins, cols, rows);
      if (vanishOn || snapshots !== 5 || resized.cols !== cols || resized.rows !== rows)
        throw Error('synthetic_thread_exit_resize_unconfirmed');
    }
    tests.push({ case: 'proven_thread_exit_before_and_after_resize_preserves_exact_readback', pass: true });

    // This ID was not observed under the native process before enumeration.
    // An ENOENT here could be a competing process and cannot be ignored.
    fs.writeFileSync(projectedFile, `${nativePid} 99999999`);
    snapshots = 0;
    rejected = false;
    try { await inspectSessionPty(binding, pins); }
    catch (error) { rejected = error?.code === 'ENOENT'; }
    if (!rejected || snapshots !== 1) throw Error('synthetic_unclassified_child_exit_was_ignored');
    tests.push({ case: 'unclassified_child_disappearance_does_not_rebind', pass: true });
  } finally {
    fs.openSync = open;
    fs.unlinkSync(projectedFile);
  }
  tests.push({ case: 'thread_ids_grouped_only_under_observed_leader', pass: true });
  const result = await resizeSessionPty(binding, pins, 189, 64);
  if (result.cols !== 189 || result.rows !== 64) throw Error('exact_readback_mismatch');
  tests.push({ case: 'production_held_fd_exact_readback_and_unchanged_termios', pass: true, ...result });
  const inspection = await inspectSessionPty(binding, pins);
  if (inspection.cols !== 189 || inspection.rows !== 64) throw Error('read_only_inspect_dimensions_mismatch');
  tests.push({ case: 'read_only_frozen_binding_inspect_exact_current_dimensions', pass: true });
  for (const [name, mutate] of [
    ['wrong_birth', value => { value.native.startTicks = '0'; }],
    ['wrong_namespace', value => { value.native.namespaces.pid = 'pid:[0]'; }],
    ['wrong_wrapper_argv', value => { value.scope.command[4] = 'f'.repeat(64); }],
    ['wrong_tty', value => { value.tty.ino = '0'; }],
  ]) {
    const changed = structuredClone(binding); mutate(changed); let rejected = false;
    try { await resizeSessionPty(changed, pins, 80, 20); } catch { rejected = true; }
    if (!rejected) throw Error(`${name}_accepted`);
    tests.push({ case: name, pass: true, rejected: true });
  }
  for (const [name, override, cols, rows] of [
    ['wrong_stty_hash', { ...pins, sttyHash: '0'.repeat(64) }, 80, 20],
    ['out_of_bounds', pins, 501, 64],
  ]) {
    let rejected = false; try { await resizeSessionPty(binding, override, cols, rows); } catch { rejected = true; }
    if (!rejected) throw Error(`${name}_accepted`); tests.push({ case: name, pass: true, rejected: true });
  }
  const final = await resizeSessionPty(binding, pins, 189, 64);
  if (final.cols !== 189 || final.rows !== 64) throw Error('original_binding_changed');
  tests.push({ case: 'original_binding_survives_negative_cases', pass: true });
  await checkDetachedNative();
  tests.push({ case: 'verified_script_descendant_without_controlling_tty_returns_unavailable', pass: true });
  for (const candidates of [0, 2]) {
    await checkAmbiguousChain(candidates);
    tests.push({ case: `ambiguous_chain_${candidates}_bounded_classes_and_counts`, pass: true });
  }
  await checkAmbiguousChain(2, 'native');
  tests.push({ case: 'distinct_native_process_groups_remain_ambiguous', pass: true });
  process.stdout.write(JSON.stringify({ kind: 'ax-session-pty-smoke', baseImageId: process.env.AX_NATIVE_SMOKE_BASE_IMAGE_ID,
    scope: 'Own synthetic wrapper/script/pinned copied Node native; no auth/model/Guest/real Session', platform: process.platform,
    arch: process.arch, node: process.versions.node, network: 'none', capabilities: [], tests, productionModuleSha256: pins.moduleHash, stderrBytes }) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ kind: 'ax-session-pty-smoke', scope: 'Own synthetic fixture only', tests, errorCode: /^[a-z0-9_]+$/.test(error.message) ? error.message : 'synthetic_fixture_unconfirmed',
    productionModuleSha256: pins.moduleHash, stderrBytes }) + '\n'); process.exitCode = 1;
} finally {
  // Only this isolated container's own synthetic processes are touched.
  if (binding) { try { process.kill(binding.native.pid, 'SIGTERM'); } catch {} }
  child.stdin.end(); try { child.kill('SIGTERM'); } catch {}
  await new Promise(resolve => {
    if (child.exitCode !== null) return resolve();
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
    child.once('close', () => { clearTimeout(timer); resolve(); });
  });
}
