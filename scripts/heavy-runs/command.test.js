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
  const group = path.join(dir, 'group');
  const stop = new AbortController();
  const env = { ...process.env, DIR: dir };
  const ended = runCommand(text, [], { env, quiet: true, shell: true, stop: stop.signal, grace });
  while (!fs.existsSync(group) || !fs.readFileSync(group, 'utf8').endsWith('\n')) await sleep(10);
  stop.abort();
  await ended;
  return { dir, group: Number(fs.readFileSync(group, 'utf8')) };
}

test('a stop waits for what the command started, not only for the command', async (t) => {
  const child = `trap 'sleep 0.5; echo > "$DIR/ended"; exit' TERM; echo $$ > "$DIR/group"; while :; do sleep 0.1; done`;
  // Ten minutes: the child ends by itself and is never killed for being slow (A38: a test never judges a time).
  const { dir, group } = await stopOnceStarted(t, `(${child}) > /dev/null 2>&1 & wait`, 600_000);
  assert.ok(fs.existsSync(path.join(dir, 'ended')));
  assert.throws(() => process.kill(-group, 0), { code: 'ESRCH' });
});

test('a stop kills what does not end in time', async (t) => {
  // The sleep ignores the TERM too. A child that is not killed says so when its sleep ends.
  const child = `trap '' TERM; echo $$ > "$DIR/group"; sleep 600; echo > "$DIR/ended"`;
  const { dir, group } = await stopOnceStarted(t, `(${child}) > /dev/null 2>&1 & wait`, 200);
  // How long the system takes to end a killed group is no part of this test (A38: a test never judges a time).
  while (isAlive(group)) await sleep(10);
  assert.ok(!fs.existsSync(path.join(dir, 'ended')));
});
