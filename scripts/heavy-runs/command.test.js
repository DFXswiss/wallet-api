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
  const kill = t.mock.method(process, 'kill');
  const { group } = await stopOnceStarted(t, `(${child}) > /dev/null 2>&1 & wait`, 200);
  // What runCommand sent to the group until its promise settled.
  const sent = kill.mock.calls.filter((call) => call.arguments[0] === -group).map((call) => call.arguments[1]);
  kill.mock.restore();
  const killed = sent.indexOf('SIGKILL');
  assert.equal(sent[0], 'SIGTERM');
  assert.ok(killed > 0, 'the group is killed after the TERM');
  assert.ok(sent.slice(killed + 1).includes(0), 'the promise waits for the killed group to end before it settles');
  // How long the system takes to end a killed group is no part of this test (A38: a test never judges a time).
  while (isAlive(group)) await sleep(10);
});
