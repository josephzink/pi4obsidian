// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { WorkspaceLeaf } from 'obsidian';
import type PiPlugin from '../src/main';
import { ChatView } from '../src/chat-view';
import { ChatSession } from '../src/chat-session';
import { installDomHelpers } from './fixtures/obsidian-ui';

let vault: string;
let chat: ChatSession;
let view: ChatView;
let root: HTMLElement;
beforeEach(async () => {
  installDomHelpers();
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi4obsidian-history-ui-')));
  const fixture = resolve('tests/fixtures/fake-pi.mjs');
  chat = new ChatSession({ vaultPath: vault, bridgePath: fixture, executablePath: fixture, env: { PATH: process.env.PATH, HOME: vault } });
  const plugin = { acquire: () => chat, release: () => chat.close() } as unknown as PiPlugin;
  view = new ChatView({ app: {} } as unknown as WorkspaceLeaf, plugin);
  await view.onOpen();
  root = view.contentEl;
});
afterEach(async () => { await view?.onClose(); await rm(vault, { recursive: true, force: true }); document.body.replaceChildren(); });
function button(text: string): HTMLButtonElement { return Array.from(root.querySelectorAll('button')).find((item) => item.textContent === text)!; }
async function historyFile(): Promise<string> {
  const dir = join(vault, '.pi4obsidian', 'sessions');
  await mkdir(dir, { recursive: true });
  const file = join(dir, '历史.jsonl');
  await writeFile(file, [
    { type: 'session', version: 3, id: 'ui-history', cwd: vault, timestamp: '2026-01-01T00:00:00.000Z' },
    { type: 'message', id: 'u', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: '历史任务' } },
    { type: 'message', id: 'a', parentId: 'u', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '历史回复' }] } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  return file;
}

it('会话列表有空态和坏记录提示；点击恢复显示历史，之后可新建独立对话', async () => {
  const panel = root.querySelector<HTMLElement>('.pi-chat-history')!;
  expect(panel.hidden).toBe(true);
  button('会话列表').click();
  await vi.waitFor(() => expect(chat.state.historyLoading).toBe(false));
  expect(panel.textContent).toContain('尚无已保存会话');
  await expect(access(join(vault, '.pi4obsidian'))).rejects.toThrow();
  const file = await historyFile();
  await writeFile(join(vault, '.pi4obsidian', 'sessions', '损坏.jsonl'), 'not JSON');
  button('刷新列表').click();
  await vi.waitFor(() => expect(chat.state.sessions).toHaveLength(2));
  const rows = Array.from(root.querySelectorAll<HTMLButtonElement>('.pi-chat-history-open'));
  const good = rows.find((item) => item.textContent?.includes('历史任务'))!;
  const bad = rows.find((item) => item.textContent?.includes('损坏.jsonl'))!;
  expect(good.disabled).toBe(false);
  expect(bad.disabled).toBe(true);
  expect(panel.textContent).toContain('损坏');
  good.click();
  await vi.waitFor(() => expect(chat.state.sessionFile).toBe(file));
  await vi.waitFor(() => expect(root.querySelector('.pi-chat-log')?.textContent).toContain('历史回复'));
  expect(root.querySelector('.pi-chat-log')?.textContent).toContain('历史');
  expect(chat.state.entries.every((item) => item.historical)).toBe(true);
  button('新建会话').click();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  expect(chat.state.sessionFile).not.toBe(file);
  await vi.waitFor(() => expect(root.querySelector('.pi-chat-log')?.textContent).toBe(''));
});

it('运行中禁用新建和恢复，用户点击停止后才重新开放切换', async () => {
  await historyFile();
  button('会话列表').click();
  await vi.waitFor(() => expect(chat.state.sessions).toHaveLength(1));
  button('连接 Pi（默认权限）').click();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  const input = root.querySelector<HTMLTextAreaElement>('.pi-chat-composer textarea')!;
  input.value = 'hold';
  root.querySelector('form.pi-chat-composer')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(chat.state.phase).toBe('running'));
  expect(button('新建会话').disabled).toBe(true);
  expect(root.querySelector<HTMLButtonElement>('.pi-chat-history-open')?.disabled).toBe(true);
  expect(root.querySelector('.pi-chat-history-status')?.textContent).toContain('先停止');
  button('停止').click();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  expect(button('新建会话').disabled).toBe(false);
  expect(root.querySelector<HTMLButtonElement>('.pi-chat-history-open')?.disabled).toBe(false);
});
