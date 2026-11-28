// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { App, PluginManifest } from 'obsidian';
import PiPlugin, { PiSettingsTab } from '../src/main';
import type { ChatView } from '../src/chat-view';
import { FileSystemAdapter, installDomHelpers } from './fixtures/obsidian-ui';

let vault: string;
let plugin: PiPlugin;
let tab: PiSettingsTab;
beforeEach(async () => {
  installDomHelpers();
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi-plugin-settings-')));
  const app = {
    workspace: { onLayoutReady: () => {}, on: () => ({}), getLeavesOfType: () => [], getActiveViewOfType: () => undefined, getMostRecentLeaf: () => undefined },
    vault: { adapter: new FileSystemAdapter(vault), configDir: '.obsidian', on: () => ({}), getMarkdownFiles: () => [], getAllLoadedFiles: () => [] },
  } as unknown as App;
  plugin = new PiPlugin(app, { id: 'pi4obsidian', name: 'Pi for Obsidian', version: '0.1.0', minAppVersion: '1.5.0', description: '', author: '' } as PluginManifest);
  vi.spyOn(plugin, 'loadData').mockResolvedValue({ piPath: '/original/pi', otherUserData: { keep: true } });
  const register = vi.spyOn(plugin, 'addSettingTab');
  await plugin.onload();
  tab = register.mock.calls[0]![0] as PiSettingsTab;
});
afterEach(async () => {
  tab.hide();
  plugin.onunload();
  await plugin.sessionTabs?.dispose();
  await rm(vault, { recursive: true, force: true });
  document.body.replaceChildren();
});

it('真实设置页接入多选模型配置，编辑 Pi 路径不覆盖展示选择或其他 data.json 字段', async () => {
  const save = vi.spyOn(plugin, 'saveData').mockResolvedValue();
  const selected = ['["fixture","offline"]'];
  await plugin.preferences.setVisibleModels(selected);
  tab.display();
  expect(tab.containerEl.textContent).toContain('模型配置');
  expect(tab.containerEl.querySelector('input[type=search]')).not.toBeNull();
  expect(tab.containerEl.querySelector('select.pi-model-default')).not.toBeNull();
  expect(tab.containerEl.textContent).not.toContain('未提供只读');
  const input = tab.containerEl.querySelector<HTMLInputElement>('input[type=text]')!;
  expect(input.value).toBe('/original/pi');
  input.value = '/edited/pi';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith({ piPath: '/edited/pi', visibleModels: selected, defaultModel: null, otherUserData: { keep: true } }));
  expect(plugin.piPath).toBe('/edited/pi');
  expect(plugin.chatSession).toBeUndefined();
  await expect(access(join(vault, '.pi4obsidian'))).rejects.toThrow();
});

it('设置页重复显示/隐藏与插件卸载清理面板，工作区就绪前共享会话只创建一次且不连接', async () => {
  tab.display();
  tab.display();
  expect(tab.containerEl.querySelectorAll('.pi-model-preferences')).toHaveLength(1);
  const first = {} as ChatView;
  const second = {} as ChatView;
  const tabs = plugin.acquire(first);
  const chat = tabs.active!.session;
  expect(plugin.acquire(second)).toBe(tabs);
  expect(plugin.chatSession).toBe(chat);
  expect(chat.state.phase).toBe('disconnected');
  await plugin.preferences.setVisibleModels([]);
  expect(chat.state.models.scopeError).toContain('尚未选择');
  expect(tab.containerEl.textContent).toContain('设置页不会另启 Pi 会话');
  plugin.onunload();
  expect(tab.containerEl.querySelector('.pi-model-preferences')).toBeNull();
  await plugin.release(first);
  await plugin.release(second);
  await expect(access(join(vault, '.pi4obsidian'))).rejects.toThrow();
});

it('快速修改路径时，较早一次保存的失败不会覆盖较新设置的结果或错误提示', async () => {
  let reject!: (error: Error) => void;
  const gate = new Promise<void>((_resolve, rejectSave) => { reject = rejectSave; });
  const save = vi.spyOn(plugin, 'saveData').mockImplementationOnce(() => gate).mockResolvedValue();
  tab.display();
  const input = tab.containerEl.querySelector<HTMLInputElement>('input[type=text]')!;
  input.value = '/first/pi'; input.dispatchEvent(new Event('input', { bubbles: true }));
  input.value = '/last/pi'; input.dispatchEvent(new Event('input', { bubbles: true }));
  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  reject(new Error('old failure'));
  await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith({ piPath: '/last/pi', visibleModels: null, defaultModel: null, otherUserData: { keep: true } }));
  expect(tab.containerEl.querySelector('[role=alert]')?.textContent).toBe('');
  expect(plugin.piPath).toBe('/last/pi');
});

it('Pi 路径保存失败不冒充成功，不启动或覆盖用户 Pi 配置', async () => {
  vi.spyOn(plugin, 'saveData').mockRejectedValue(new Error('write rejected'));
  tab.display();
  const input = tab.containerEl.querySelector<HTMLInputElement>('input[type=text]')!;
  input.value = '/unsaved/pi';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await vi.waitFor(() => expect(tab.containerEl.querySelector('[role=alert]')?.textContent).toContain('未能保存 Pi 路径'));
  expect(plugin.chatSession).toBeUndefined();
});
