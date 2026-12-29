'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { addHost, cleanUp, hold, prepare } = require('./prepare');

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

// Prepares `need` with a stand-in for every program; `fail` names a word of the command that fails.
async function make(need, { fail, failures = Infinity } = {}) {
  const calls = [];
  const undo = [];
  const exec = (command, args, { env } = {}) => {
    const line = [command, ...args].join(' ');
    calls.push({ line, env });
    if (fail && line.includes(fail) && failures-- > 0) throw new Error(`${fail} failed`);
    return line.includes(' port ') ? '127.0.0.1:40123\n' : '';
  };
  const made = await prepare(need, undo, { root: '/repo', exec, log: () => undefined, wait: 0 }).catch(
    (error) => error,
  );
  return { calls, lines: () => calls.map((call) => call.line), made, undo };
}

test('gives a run a database of its own on a free port and removes it with its volume', async () => {
  const need = { postgres: 'postgres:16', env: { URL: 'at:{port}', PATH: null } };
  const { lines, made, undo } = await make(need, { fail: 'pg_isready', failures: 2 });
  const [run, ...rest] = lines();
  const [, name] = /^docker run -d --name (\S+) .* -p 127\.0\.0\.1::5432 postgres:16$/.exec(run);

  assert.equal(rest.filter((line) => line.startsWith(`docker exec ${name} pg_isready`)).length, 3);
  assert.equal(made.env.URL, 'at:40123');
  assert.ok(!('PATH' in made.env));
  await cleanUp(undo);
  assert.equal(lines().at(-1), `docker rm -f -v ${name}`);
});

test('no two runs share a name, a folder or a compose project', async () => {
  const need = { compose: { profile: 'p', up: ['one', 'two'] }, env: { DIR: '{dir}' } };
  const [one, two] = [await make(need), await make(need)];

  assert.deepEqual(one.lines(), ['docker compose --profile p up -d one two']);
  assert.notEqual(one.made.env.DIR, two.made.env.DIR);
  assert.notEqual(one.made.env.COMPOSE_PROJECT_NAME, two.made.env.COMPOSE_PROJECT_NAME);
  assert.ok(fs.existsSync(one.made.env.DIR));
  assert.equal(one.made.env.TMPDIR, one.made.env.DIR);
  await cleanUp(one.undo);
  await cleanUp(two.undo);
  assert.equal(one.lines().at(-1), 'docker compose --profile p down -v');
  assert.equal(one.calls.at(-1).env.COMPOSE_PROJECT_NAME, one.made.env.COMPOSE_PROJECT_NAME);
  assert.ok(!fs.existsSync(one.made.env.DIR));
});

test('removes what was made when a later step fails', async () => {
  const need = { postgres: 'postgres:16', compose: { profile: 'p', up: [] }, prepare: 'build {dir}' };
  const { lines, made, undo } = await make(need, { fail: 'build' });

  assert.match(made.message, /build failed/);
  await cleanUp(undo);
  assert.deepEqual(
    lines()
      .slice(-2)
      .map((line) => line.split(' ').slice(0, 3).join(' ')),
    ['docker compose --profile', 'docker rm -f'],
  );
});

test('a stop lets docker make the container, which is then removed', async () => {
  const stop = new AbortController();
  const undo = [];
  const calls = [];
  const exec = async (command, args, options) => {
    calls.push([args[0], options.stop]);
    if (args[0] === 'run') stop.abort();
    options.stop?.throwIfAborted();
    return '';
  };
  const options = { root: '/', exec, wait: 0, stop: stop.signal };
  await assert.rejects(prepare({ postgres: 'postgres:16' }, undo, options), /aborted/);
  await cleanUp(undo, assert.fail);
  assert.deepEqual(calls[0], ['run', undefined]);
  assert.deepEqual(calls[1], ['exec', stop.signal]);
  assert.deepEqual(calls.at(-1), ['rm', undefined]);
});

test('a stop ends the step it meets, with everything that step started', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-runs-'));
  const [group, ...marks] = ['group', 'one', 'two'].map((name) => path.join(dir, name));
  const stop = new AbortController();
  const readPid = (file) => (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0);
  // Settles with the step and never rejects, so a test that fails early leaves no unhandled rejection behind.
  let settled = Promise.resolve(true);
  // Also when the test fails or a child ended early: stops the step and waits until its command has settled, then, as
  // the last resort, ends every process the test has seen and the whole group of the step directly, which the stop no
  // longer reaches once the shell has ended. A passing run has removed the pid files before, so nothing is signalled.
  // (a) A pid is only reused after its process ended and was reaped, and this signals only pids of this test seen
  // moments before, so the risk of hitting another process is accepted as negligible.
  // (b) In a broken environment where a child never starts or is never reaped the test hangs until the runner's or the
  // CI job's own timeout; that is no failure through slowness and no time bound of the test, so it is accepted.
  t.after(async () => {
    stop.abort();
    await settled;
    for (const pid of [-readPid(group), ...marks.map(readPid)].filter(Boolean)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const isAlive = (pid) => {
    try {
      return process.kill(pid, 0);
    } catch (error) {
      return error.code === 'EPERM';
    }
  };
  const undo = [];
  // Each child writes its pid once it runs and then waits without end, so only the stop can end the step; how long
  // anything takes is no part of this test (A38: a test never judges a time), so the stop comes once both have started.
  // The shell, the leader of the step's group, writes its pid first and gives up the output of the test runner, so no
  // process of the step can keep the runner waiting. It succeeds only when both children ended by themselves, which
  // fails the test; which signal of the stop ends it (SIGTERM, or SIGKILL after the grace) is no part of the test.
  const child = (mark) => `sh -c 'echo $$ > "$0.new" && mv "$0.new" "$0" && exec tail -f /dev/null' '${mark}'`;
  const script = ['exec > /dev/null 2>&1', `echo $$ > '${group}'`, `${child(marks[0])} & ${child(marks[1])} & wait`];
  const need = { prepare: script.join('; ') };
  const step = prepare(need, undo, { root: '/', stop: stop.signal });
  // A step that ends before both children started ends the wait too; reading their pids then fails the test.
  settled = step.then(
    () => true,
    () => true,
  );
  while (!marks.every((mark) => fs.existsSync(mark))) {
    let timer;
    const isEnded = await Promise.race([settled, new Promise((resolve) => (timer = setTimeout(resolve, 10, false)))]);
    clearTimeout(timer);
    if (isEnded) break;
  }
  const pids = marks.map((mark) => Number(fs.readFileSync(mark, 'utf8')));
  // Both children still run when the stop comes, so it is the stop that ends them.
  assert.deepEqual(pids.map(isAlive), [true, true]);
  stop.abort();
  await assert.rejects(step, /failed/);
  // Both children are gone; a child the stop missed keeps this wait, and so the test, from ending.
  for (const pid of pids) while (isAlive(pid)) await sleep(10);
  // Nothing of the step is left, so the end of the test signals no pid that may by now belong to another process.
  for (const file of [group, ...marks]) fs.rmSync(file);
  await assert.rejects(prepare({ prepare: 'true' }, undo, { root: '/', stop: stop.signal }), /aborted/);
  await cleanUp(undo, assert.fail);
});

test('a removal that fails is named and does not keep the others from running', async () => {
  const done = [];
  const lines = [];
  const broken = () => {
    throw new Error('broken');
  };
  await cleanUp([() => done.push(1), broken, () => done.push(3)], (line) => lines.push(line));
  assert.deepEqual([done, lines], [[3, 1], ['not removed: broken']]);
});

// node:test has no timeout of its own and jest cannot end the spawnSync that runs this file, so the 60 s only end a hang:
// the test waits for the line of the second start, however long it takes (A38: a test never judges a time).
// Both holds are released after the test also when it fails or the 60 s end it: a listening port would keep this
// process alive, and the spawnSync that runs this file would never return.
test('a second start waits until the first one frees what exists once', { timeout: 60_000 }, async (t) => {
  const port = await freePort();
  const lines = [];
  let free = await hold(port, assert.fail, 1);
  const ending = new AbortController();
  let isHeld = false;
  const second = hold(port, (line) => lines.push(line), 1, ending.signal).then((release) => {
    isHeld = true;
    return release;
  });
  t.after(async () => {
    ending.abort();
    await free?.();
    const release = await second.catch(() => undefined);
    await release?.();
  });
  while (lines.length === 0) {
    if (t.signal.aborted) {
      throw new Error('the test ended while it still waited');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(isHeld, false);
  assert.equal(lines.length, 1);
  const stop = new AbortController();
  // Released after the test if it wrongly got the port, which is the failure this checks: its server would keep this
  // process alive.
  const third = hold(port, () => undefined, 60_000, stop.signal);
  t.after(async () => {
    stop.abort();
    const release = await third.catch(() => undefined);
    await release?.();
  });
  const stopped = assert.rejects(third, /aborted/);
  setTimeout(() => stop.abort(), 20);
  await stopped;
  const first = free;
  free = undefined;
  await first();
  await second;
});

test('adds a host line once, removes only its own and says when it may not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-runs-'));
  const file = path.join(dir, 'hosts');
  try {
    for (const before of ['127.0.0.1 localhost\n', '127.0.0.1 localhost']) {
      fs.writeFileSync(file, before);
      const remove = addHost('a.example', file);
      assert.match(fs.readFileSync(file, 'utf8'), /^127\.0\.0\.1 localhost\n127\.0\.0\.1 a\.example #/);
      addHost('a.example', file)();
      assert.match(fs.readFileSync(file, 'utf8'), /a\.example/);
      remove();
      assert.equal(fs.readFileSync(file, 'utf8'), '127.0.0.1 localhost\n');
    }
    fs.writeFileSync(file, '10.0.0.1 b.example a.example\n');
    assert.throws(() => addHost('a.example', file), /leads a\.example to 10\.0\.0\.1/);
    assert.throws(() => addHost('a.example', dir), /EISDIR/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
