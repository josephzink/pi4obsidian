import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function hasNode(path: string | undefined): Promise<boolean> {
  for (const directory of (path ?? '').split(delimiter).filter(isAbsolute)) {
    const node = join(directory, 'node');
    try {
      await access(node, constants.X_OK);
      if ((await stat(node)).isFile()) return true;
    } catch { /* Keep looking; a GUI PATH often contains no version-manager bin. */ }
  }
  return false;
}

/** Only repair the child's PATH. Never import shell credentials or mutate Electron's env. */
export async function resolveLaunchEnvironment(base: NodeJS.ProcessEnv, signal: AbortSignal): Promise<NodeJS.ProcessEnv> {
  const env = { ...base };
  signal.throwIfAborted();
  if (process.platform !== 'darwin' || await hasNode(env.PATH)) return env;
  try {
    const shell = env.SHELL || userInfo().shell || '/bin/zsh';
    if (!isAbsolute(shell)) throw new Error('Invalid login shell');
    // Delimit the one value we need; login banners and rc-file output are not diagnostics.
    const token = `pi4obsidian-${randomUUID()}`;
    const frame = `\0${token}\0`;
    const command = `printf '\\000${token}\\000'; /usr/bin/printenv PATH; printf '\\000${token}\\000'`;
    const { stdout } = await run(shell, ['-ilc', command], {
      cwd: env.HOME || homedir(), env: { ...env, TERM: env.TERM || 'dumb' },
      signal, timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'utf8',
    });
    const path = stdout.split(frame)[1]?.replace(/\r?\n$/, '');
    if (!path || /[\r\n\0]/.test(path)) throw new Error('Invalid shell PATH');
    env.PATH = [...new Set([...path.split(delimiter), ...(env.PATH ?? '').split(delimiter)].filter(Boolean))].join(delimiter);
    signal.throwIfAborted();
    return env;
  } catch {
    // Shell startup may print secrets. Never include captured stdout/stderr in errors.
    if (signal.aborted) throw new Error('连接已取消。');
    // A managed or custom Pi launcher may provide its own Node. Do not block it
    // just because shell discovery failed; classify an actual startup failure instead.
    return { ...base };
  }
}
