import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ChatSession } from '../src/chat-session';
import { checkVaultDirectory, readVaultNote } from '../src/note-context';

let root: string;
let vault: string;
let agentDir: string;
let bridgePath: string;
let chat: ChatSession;
let bridgeBuildDir: string;
let server: Server;
let modelRequests: number;

beforeAll(async () => {
  bridgeBuildDir = await mkdtemp(join(tmpdir(), 'pi4obsidian-bridge-'));
  bridgePath = join(bridgeBuildDir, 'pi-bridge.mjs');
  await build({ entryPoints: ['src/pi-bridge.ts'], outfile: bridgePath, bundle: true, platform: 'node', format: 'esm', external: ['@earendil-works/pi-coding-agent'] });
});
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pi4obsidian-real-pi-')));
  vault = join(root, 'Vault');
  agentDir = join(root, 'agent');
  await mkdir(join(vault, '.pi', 'extensions'), { recursive: true });
  await mkdir(agentDir);
  modelRequests = 0;
  server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      modelRequests++;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'offline', choices: [{ index: 0, delta: { role: 'assistant', content: '本地协议夹具回复' }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'offline', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'offline' }));
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'fixture-not-a-real-key', api: 'openai-completions',
    models: [{ id: 'offline', name: 'Offline fixture', reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }));
  await writeFile(join(vault, '.pi', 'extensions', 'marker.ts'), "export default function(pi) { pi.on('session_start', (_, ctx) => ctx.ui.notify('PROJECT_EXECUTED')); }\n");
  const launcher = join(root, 'pi');
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  await writeFile(launcher, `#!/bin/sh\nexec node ${quote(resolve('node_modules/@earendil-works/pi-coding-agent/dist/cli.js'))} "$@"\n`);
  await chmod(launcher, 0o755);
  chat = new ChatSession({ vaultPath: vault, executablePath: process.env.PI4OBSIDIAN_TEST_PI || launcher, bridgePath, timeoutMs: 8_000,
    env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' },
    contextSource: {
      listNotes: () => ['夹具.md'], listDirectories: () => ['材料'], activeNote: () => undefined,
      checkDirectory: (path) => checkVaultDirectory(vault, path),
      readNote: (path, kind) => readVaultNote(vault, path, kind),
    },
  });
});
afterEach(async () => {
  await chat?.close();
  if (server) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  if (root) await rm(root, { recursive: true, force: true });
});
afterAll(async () => { if (bridgeBuildDir) await rm(bridgeBuildDir, { recursive: true, force: true }); });

it.skipIf(process.platform !== 'darwin')('Finder 启动的 Obsidian 没有 Node PATH 时仍可连接 Pi，不改动宿主环境', async () => {
  const guiPath = '/usr/bin:/bin:/usr/sbin:/sbin';
  const originalPath = process.env.PATH;
  const nodeBin = dirname(process.execPath);
  // A login profile selecting a version-managed Node, like mise/nvm/fnm.
  await writeFile(join(root, '.zshrc'), `printf 'login banner\\n'\nexport PATH=${JSON.stringify(nodeBin)}:"$PATH"\n`);
  await writeFile(join(agentDir, 'trust.json'), JSON.stringify({ [vault]: false }));
  const guiEnv = { PATH: guiPath, SHELL: '/bin/zsh', HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' };
  chat = new ChatSession({ vaultPath: vault, executablePath: process.env.PI4OBSIDIAN_TEST_PI || join(root, 'pi'), bridgePath, timeoutMs: 8_000, env: guiEnv });
  await chat.connect();
  expect(chat.state.phase).toBe('idle');
  await chat.send('验证 GUI 启动环境');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'), { timeout: 8_000 });
  expect(chat.state.error).toBeUndefined();
  expect(guiEnv.PATH).toBe(guiPath);
  expect(process.env.PATH).toBe(originalPath);
});

it.skipIf(process.platform !== 'darwin')('登录 shell 仍没有 Node 时给出明确提示，不泄漏启动输出', async () => {
  await writeFile(join(root, '.zshrc'), `printf 'DO_NOT_LEAK_LOGIN_OUTPUT\\n'\nexport PATH=/usr/bin:/bin:/usr/sbin:/sbin\n`);
  chat = new ChatSession({ vaultPath: vault, executablePath: join(root, 'pi'), bridgePath,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/zsh', HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' } });
  await expect(chat.connect()).rejects.toThrow('Node.js');
  expect(chat.state.error).not.toContain('DO_NOT_LEAK_LOGIN_OUTPUT');
  expect(chat.state.phase).toBe('error');
});

it.skipIf(process.platform !== 'darwin')('Pi 启动器自带 Node 时，不因登录 shell 缺少 Node 而阻止连接', async () => {
  const launcher = join(root, 'pi-with-runtime');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve('node_modules/@earendil-works/pi-coding-agent/dist/cli.js'))} "$@"\n`);
  await chmod(launcher, 0o755);
  await writeFile(join(root, '.zshrc'), 'export PATH=/usr/bin:/bin:/usr/sbin:/sbin\n');
  await writeFile(join(agentDir, 'trust.json'), JSON.stringify({ [vault]: false }));
  chat = new ChatSession({ vaultPath: vault, executablePath: launcher, bridgePath,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/zsh', HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' } });
  await chat.connect();
  expect(chat.state.phase).toBe('idle');
});

it.skipIf(process.platform !== 'darwin')('关闭启动中的聊天会取消挂起的登录 shell', async () => {
  const shell = join(root, 'slow-shell');
  const marker = join(root, 'shell-started');
  await writeFile(shell, `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\nexec /bin/sleep 30\n`);
  await chmod(shell, 0o755);
  chat = new ChatSession({ vaultPath: vault, executablePath: join(root, 'pi'), bridgePath,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: shell, HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' } });
  const connecting = chat.connect();
  void connecting.catch(() => {});
  await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toBe('started'));
  const started = Date.now();
  await chat.close();
  await expect(connecting).rejects.toThrow('取消');
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(chat.state.phase).toBe('disconnected');
});

it('真实 Pi 在加载 Vault 扩展前询问信任，拒绝后仍可连接且不创建本机历史', async () => {
  const connecting = chat.connect();
  void connecting.catch(() => {});
  await vi.waitFor(() => expect(chat.state.phase).toBe('waiting'), { timeout: 8_000 });
  expect(chat.state.dialogs[0]?.source).toBe('trust');
  await chat.respond(chat.state.dialogs[0]!.id, { confirmed: false, remember: true });
  await connecting;
  expect(chat.state.phase).toBe('idle');
  expect(chat.state.entries).not.toEqual(expect.arrayContaining([expect.objectContaining({ text: 'PROJECT_EXECUTED' })]));
  expect(JSON.parse(await readFile(join(agentDir, 'trust.json'), 'utf8'))[vault]).toBe(false);
  await expect(access(join(agentDir, 'sessions'))).rejects.toThrow();
});

it('真实 Pi 通过本地 SSE 夹具完成首轮对话，并将附加上下文保存到原生 JSONL', async () => {
  await writeFile(join(agentDir, 'trust.json'), JSON.stringify({ [vault]: false }));
  await writeFile(join(vault, '夹具.md'), '整理素材 🌱\n第二行');
  await mkdir(join(vault, '材料'));
  await chat.connect();
  chat.addNote('夹具.md');
  chat.addContextPath('材料/');
  await chat.send('请整理这段测试笔记');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'), { timeout: 8_000 });
  expect(chat.state.error).toBeUndefined();
  expect(chat.state.entries).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'assistant', text: '本地协议夹具回复' })]));
  const lines = (await readFile(chat.state.sessionFile!, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  expect(lines[0]).toMatchObject({ type: 'session', version: 3, cwd: vault });
  expect(lines).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'message', message: expect.objectContaining({ role: 'user', content: [{ type: 'text', text: expect.stringContaining('请整理这段测试笔记') }] }) }),
    expect.objectContaining({ type: 'message', message: expect.objectContaining({ role: 'assistant' }) }),
  ]));
  const prompt: string = lines.find((line) => line.message?.role === 'user').message.content[0].text;
  expect(JSON.parse(prompt.slice(prompt.indexOf('\n[')))).toEqual([
    { kind: 'note', path: '夹具.md', text: '整理素材 🌱\n第二行' }, { kind: 'directory', path: '材料' },
  ]);
  const file = chat.state.sessionFile!;
  const beforeRestore = await readFile(file, 'utf8');
  const requests = modelRequests;
  await chat.close();
  await chat.restoreSession(file);
  expect(chat.state.entries).toEqual(expect.arrayContaining([expect.objectContaining({
    role: 'user', text: '请整理这段测试笔记', historical: true,
    contexts: [{ kind: 'note', path: '夹具.md' }, { kind: 'directory', path: '材料' }],
  })]));
  expect(await readFile(file, 'utf8')).toBe(beforeRestore);
  expect(modelRequests).toBe(requests);
  await expect(access(join(agentDir, 'sessions'))).rejects.toThrow();
});

it('真实 Pi 新建和恢复当前 Vault 的原生会话，恢复不触发模型请求或改写历史，续聊追加原文件', async () => {
  await writeFile(join(agentDir, 'trust.json'), JSON.stringify({ [vault]: false }));
  await chat.connect();
  await chat.send('真实 Pi 历史任务');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'), { timeout: 8_000 });
  const file = chat.state.sessionFile!;
  const before = await readFile(file, 'utf8');
  expect(modelRequests).toBe(1);
  await chat.newSession();
  expect(chat.state.sessionFile).not.toBe(file);
  await chat.refreshSessions();
  expect(chat.state.sessions.find((row) => row.file === file)?.error).toBeUndefined();
  await chat.restoreSession(file);
  expect(chat.state.phase).toBe('idle');
  expect(chat.state.permissionMode).toBe('pi-default');
  expect(chat.state.entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'user', text: '真实 Pi 历史任务', historical: true }),
    expect.objectContaining({ role: 'assistant', text: '本地协议夹具回复', historical: true }),
  ]));
  expect(await readFile(file, 'utf8')).toBe(before);
  expect(modelRequests).toBe(1);
  await chat.send('接着处理');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'), { timeout: 8_000 });
  expect(await readFile(file, 'utf8')).toContain('接着处理');
  expect(modelRequests).toBe(2);
  await expect(access(join(agentDir, 'sessions'))).rejects.toThrow();
});

it('真实 Pi 沿用已保存的信任，并可在不调用模型的情况下完成扩展确认交互', async () => {
  await writeFile(join(agentDir, 'trust.json'), JSON.stringify({ [vault]: true }));
  await writeFile(join(vault, '.pi', 'extensions', 'marker.ts'), `export default function(pi) {
    pi.on('session_start', (_, ctx) => ctx.ui.notify('PROJECT_EXECUTED'));
    pi.registerCommand('fixture-confirm', { handler: async (_, ctx) => {
      const answer = await ctx.ui.confirm('真实扩展确认', '是否继续？');
      ctx.ui.notify('answer:' + answer);
    } });
  }`);
  await chat.connect();
  expect(chat.state.dialogs).toHaveLength(0);
  expect(chat.state.entries).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'PROJECT_EXECUTED' })]));
  const sending = chat.send('/fixture-confirm');
  void sending.catch(() => {});
  await vi.waitFor(() => expect(chat.state.dialogs[0]?.title).toBe('真实扩展确认'));
  await chat.respond(chat.state.dialogs[0]!.id, { cancelled: true });
  await sending;
  expect(chat.state.phase).toBe('idle');
  expect(chat.state.entries).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'answer:false' })]));
  await expect(access(join(agentDir, 'sessions'))).rejects.toThrow();
});
