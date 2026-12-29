'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { runCommand } = require('./command');

// Whether anything of the process group is left.
function isAlive(group) {
  try {
    return process.kill(-group, 0);
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

// Runs `text` until it wrote its process group to $DIR/group, then stops it; resolves once the command has ended.
async function stopOnceStarted(t, text, grace) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-runs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'group');
  const stop = new AbortController();
  const env = { ...process.env, DIR: dir };
  const ended = runCommand(text, [], { env, quiet: true, shell: true, stop: stop.signal, grace });
  while (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').endsWith('\n')) await sleep(10);
  const group = Number(fs.readFileSync(file, 'utf8'));
  // Whatever a failed test leaves of the group is killed after it.
  t.after(() => {
    try {
      process.kill(-group, 'SIGKILL');
    } catch {
      // Nothing of the group is left.
    }
  });
  stop.abort();
  await ended;
  return { dir, group };
}

test('a stop waits for what the command started, not only for the command', async (t) => {
  const child = `trap 'sleep 0.5; echo > "$DIR/ended"; exit' TERM; echo $$ > "$DIR/group"; while :; do sleep 0.1; done`;
  // No grace limit: the child ends by itself and is never killed for being slow (A38: a test never judges a time).
  const { dir, group } = await stopOnceStarted(t, `(${child}) > /dev/null 2>&1 & wait`, Infinity);
  assert.ok(fs.existsSync(path.join(dir, 'ended')));
  assert.throws(() => process.kill(-group, 0), { code: 'ESRCH' });
});

test('a stop kills what does not end in time', async (t) => {
  // The child ignores the TERM and never ends by itself: only the kill ends it.
  const child = `trap '' TERM; echo $$ > "$DIR/group"; while :; do sleep 0.1; done`;
  const realKill = process.kill.bind(process);
  // What each probe of a group (signal 0) after the kill answered runCommand: alive (true) or gone (false).
  const probes = [];
  let killed = false;
  const kill = t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0 && signal === 'SIGKILL' && !killed) {
      killed = true;
      // From the kill on no time passes for runCommand, so its wait after the kill can end only with the group, never
      // by its own bound (A38: a test never judges a time).
      const now = Date.now();
      t.mock.method(Date, 'now', () => now);
    }
    if (pid < 0 && signal === 0 && killed) {
      // The first two probes answer alive whatever the system says: a wait that is not awaited, or that does not poll
      // again, settles the promise before the third probe.
      if (probes.length < 2) {
        probes.push(true);
        return true;
      }
      try {
        const alive = realKill(pid, 0);
        probes.push(alive);
        return alive;
      } catch (error) {
        probes.push(false);
        throw error;
      }
    }
    return realKill(pid, signal);
  });
  const { group } = await stopOnceStarted(t, `(${child}) > /dev/null 2>&1 & wait`, 200);
  // What runCommand sent to the group, and what the probes answered, until its promise settled.
  const sent = kill.mock.calls.filter((call) => call.arguments[0] === -group).map((call) => call.arguments[1]);
  const answered = [...probes];
  t.mock.restoreAll();
  const killedAt = sent.indexOf('SIGKILL');
  assert.equal(sent[0], 'SIGTERM');
  assert.ok(killedAt > 0, 'the group is killed after the TERM');
  assert.deepEqual(answered.slice(0, 2), [true, true]);
  assert.ok(answered.length > 2, 'the promise waits through the probes that answer alive');
  assert.equal(answered.at(-1), false, 'the promise settles only once a probe found the killed group gone');
  // How long the system takes to end a killed group is no part of this test (A38: a test never judges a time).
  while (isAlive(group)) await sleep(10);
});
