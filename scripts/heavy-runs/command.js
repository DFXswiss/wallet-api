'use strict';

const { spawn } = require('node:child_process');

/**
 * Runs a command in a process group of its own and resolves with its exit code, and with its output when it is `quiet`.
 * `stop` (an AbortSignal) ends the whole group; without it a signal to the start does not reach the command.
 */
function runCommand(command, args, { cwd, env, quiet, shell, stop } = {}) {
  return new Promise((resolve, reject) => {
    stop?.throwIfAborted();
    const output = quiet ? 'pipe' : 'inherit';
    const child = spawn(command, args, { cwd, detached: true, env, shell, stdio: ['ignore', output, output] });
    const texts = { stdout: '', stderr: '' };
    for (const name of Object.keys(texts)) child[name]?.setEncoding('utf8').on('data', (text) => (texts[name] += text));
    const end = () => {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // The group has ended by itself.
      }
    };
    stop?.addEventListener('abort', end);
    const settle = (act, value) => {
      stop?.removeEventListener('abort', end);
      act(value);
    };
    child.on('error', (error) => settle(reject, error));
    child.on('close', (code) => settle(resolve, { code: code ?? 1, ...texts }));
  });
}

module.exports = { runCommand };
