// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { WorkspaceLeaf } from 'obsidian';
import type PiPlugin from '../src/main';
import { ChatView } from '../src/chat-view';
import { ChatSession } from '../src/chat-session';
import { installDomHelpers } from './fixtures/obsidian-ui';
import { checkVaultDirectory, readVaultNote, type NoteSelection } from '../src/note-context';
import { PluginPreferences } from '../src/plugin-preferences';

let vault: string;
let chat: ChatSession;
let view: ChatView;
let root: HTMLElement;
let active: NoteSelection | undefined;
beforeEach(async () => {
  installDomHelpers();
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi4obsidian-history-ui-')));
  const fixture = resolve('tests/fixtures/fake-pi.mjs');
  active = undefined;
  chat = new ChatSession({ vaultPath: vault, bridgePath: fixture, executablePath: fixture, env: { PATH: process.env.PATH, HOME: vault }, contextSource: {
    listNotes: () => ['资料/PI 测试文章.md'], listDirectories: () => ['资料'], activeNote: () => active,
    readNote: (path, kind) => readVaultNote(vault, path, kind),
    checkDirectory: (path) => checkVaultDirectory(vault, path),
  } });
  const plugin = { acquire: () => chat, release: () => chat.close(), preferences: new PluginPreferences(undefined, async () => {}) } as unknown as PiPlugin;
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

it('文件、目录和选区发送后断开恢复，仍显示任务正文与附加上下文，不把 JSON 协议串渲染为正文', async () => {
  await mkdir(join(vault, '资料'));
  await writeFile(join(vault, '资料/PI 测试文章.md'), 'Hellllllo 🌱\n第二行原文');
  button('连接 Pi（默认权限）').click();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  const input = root.querySelector<HTMLTextAreaElement>('.pi-chat-composer textarea')!;
  for (const path of ['资料/PI 测试文章.md', '资料/']) {
    input.value = `@${path}`;
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    Array.from(root.querySelectorAll<HTMLButtonElement>('[role=option]')).find((option) => option.textContent === path)!.click();
  }
  active = { path: '资料/PI 测试文章.md', selections: [{ lines: '2', text: '第二行原文' }] };
  chat.syncEditorSelection();
  input.value = '读一下';
  root.querySelector('form.pi-chat-composer')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  await vi.waitFor(() => expect(root.querySelector('.pi-chat-user')).not.toBeNull());
  const live = root.querySelector('.pi-chat-user')!;
  const body = live.lastElementChild!.textContent;
  const contextMarkup = live.querySelector('details.pi-chat-sent-context')!.innerHTML;
  expect(body?.trim()).toBe('读一下');
  const file = chat.state.sessionFile!;
  const before = await readFile(file, 'utf8');
  button('会话列表').click();
  await vi.waitFor(() => expect(chat.state.sessions).toHaveLength(1));
  button('断开').click();
  await vi.waitFor(() => expect(chat.state.phase).toBe('disconnected'));
  root.querySelector<HTMLButtonElement>('.pi-chat-history-open')!.click();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  await vi.waitFor(() => expect(root.querySelector('.pi-chat-user > strong')?.textContent).toContain('历史'));
  const restored = root.querySelector('.pi-chat-user')!;
  expect(restored.lastElementChild!.textContent).toBe(body);
  expect(restored.querySelector('details.pi-chat-sent-context')?.innerHTML).toBe(contextMarkup);
  expect(restored.textContent).not.toContain('用户附加的上下文');
  expect(restored.textContent).not.toContain('"kind"');
  expect(restored.textContent).not.toContain('Hellllllo');
  expect(await readFile(file, 'utf8')).toBe(before);
  expect(chat.state.contexts).toEqual([]);
  await chat.send('继续');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  const users = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((row) => row.message?.role === 'user');
  expect(users.at(-1).message.content).toBe('继续');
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

it('权限下拉框仅显示已确认的生效模式，忙碌时禁用，恢复会话回到默认', async () => {
  const select = root.querySelector<HTMLSelectElement>('.pi-chat-permissions select')!;
  const status = root.querySelector('.pi-chat-permissions [role=status]')!;
  expect(Array.from(select.options).map((option) => option.textContent)).toEqual(['Pi 默认', '只读', '逐次确认']);
  expect(select.disabled).toBe(true);
  expect(status.textContent).toContain('未生效');
  const file = await historyFile();
  button('连接 Pi（默认权限）').click();
  await vi.waitFor(() => expect(select.disabled).toBe(false));
  select.value = 'read-only';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  expect(select.value).toBe('pi-default');
  expect(select.disabled).toBe(true);
  expect(status.textContent).toContain('等待 Pi 确认');
  expect(button('发送').disabled).toBe(true);
  await vi.waitFor(() => expect(select.value).toBe('read-only'));
  expect(status.textContent).toBe('已生效：只读');
  await chat.send('hold');
  expect(select.disabled).toBe(true);
  await chat.stop();
  expect(select.disabled).toBe(false);
  await chat.restoreSession(file);
  expect(select.value).toBe('pi-default');
  expect(status.textContent).toBe('已生效：Pi 默认');
  expect(root.textContent).toContain('不是文件、进程或网络沙箱');
});

it('审批界面将完整参数当文本展示，聚焦取消按钮，Esc 发出拒绝而非允许', async () => {
  await chat.connect();
  await chat.setPermissionMode('confirm');
  const sending = chat.send('permission-dialog');
  void sending.catch(() => {});
  await vi.waitFor(() => expect(chat.state.dialogs[0]?.source).toBe('permission'));
  const form = root.querySelector<HTMLElement>('.pi-chat-dialog')!;
  expect(form.textContent).toContain('批准工具调用：write');
  expect(form.textContent).toContain('父调用：ui-parent');
  expect(form.textContent).toContain('<script>not executable</script>');
  expect(form.querySelector('script')).toBeNull();
  expect(document.activeElement?.textContent).toBe('取消');
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sending;
  expect(chat.state.dialogs).toEqual([]);
  expect(root.querySelector('.pi-chat-dialog')).toBeNull();
  expect(chat.state.entries).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'permission:false' })]));
});
