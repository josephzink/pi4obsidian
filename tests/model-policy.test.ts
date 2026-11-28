import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { ChatSession, type ChatOptions } from '../src/chat-session';
import { PluginPreferences } from '../src/plugin-preferences';

let vault: string;
let chat: ChatSession;
let preferences: PluginPreferences;
const key = (provider: string, id: string) => JSON.stringify([provider, id]);
const reasoning = key('fixture', 'reasoning');
const offline = key('fixture', 'offline');
const other = key('other', 'offline');
function create(scenario?: string, options: Partial<ChatOptions> = {}): ChatSession {
  const fixture = resolve('tests/fixtures/fake-pi.mjs');
  return new ChatSession({ vaultPath: vault, executablePath: fixture, bridgePath: fixture, timeoutMs: 1_000,
    env: { PATH: process.env.PATH, HOME: vault, FAKE_PI_MODELS: scenario },
    modelPolicy: () => ({ visibleModels: preferences.visibleModels, defaultModel: preferences.defaultModel, defaultEffort: preferences.defaultEffort }), ...options });
}
beforeEach(async () => {
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi-model-policy-')));
  preferences = new PluginPreferences(undefined, async () => {});
  chat = create();
});
afterEach(async () => { await chat.close(); await rm(vault, { recursive: true, force: true }); });

it('连接时默认模型只能来自勾选范围，不曾短暂发布范围外的 idle 状态', async () => {
  await preferences.setVisibleModels([reasoning]);
  const idleModels: string[] = [];
  const dispose = chat.subscribe((state) => { if (state.phase === 'idle') idleModels.push(key(state.models.current!.provider, state.models.current!.id)); });
  await chat.connect();
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.thinkingLevel).toBe('low');
  expect(chat.state.models.levels).toContain('pi-custom-level');
  expect(chat.state.models.scopeError).toBeUndefined();
  expect(idleModels).toEqual([reasoning]);
  expect(chat.state.entries).toEqual([]);
  dispose();
});

it('明确默认优先于范围内的 Pi 全局默认，默认变更仅影响下次连接/新建', async () => {
  await preferences.setVisibleModels([offline, reasoning, other]);
  await preferences.setDefaultModel(reasoning);
  await chat.connect();
  expect(chat.state.models.current?.id).toBe('reasoning');
  await preferences.setDefaultModel(other);
  expect(chat.state.models.current?.id).toBe('reasoning');
  await chat.newSession();
  expect(chat.state.models.current).toMatchObject({ provider: 'other', id: 'offline' });
  await chat.close();
  await chat.connect();
  expect(chat.state.models.current?.provider).toBe('other');
});

it.each(['no-levels', 'clamp', 'reject-level'])('配置的默认 effort 无法确认或未采用 (%s) 时不进入 idle', async (scenario) => {
  chat = create(scenario);
  await preferences.setDefaultModel(reasoning);
  await preferences.setDefaultEffort('high');
  const phases: string[] = [];
  const dispose = chat.subscribe((state) => phases.push(state.phase));
  await expect(chat.connect()).rejects.toThrow();
  expect(phases).not.toContain('idle');
  expect(chat.state.phase).toBe('error');
  await expect(chat.send('不应发送')).rejects.toThrow('尚未空闲');
  dispose();
  await preferences.setDefaultEffort(null);
  await chat.connect();
  expect(chat.state.models.thinkingLevel).toBe('low');
});

it('自动模式保留范围内的 Pi 当前模型；未限制旧设置保持兼容', async () => {
  await preferences.setVisibleModels([reasoning, offline]);
  await chat.connect();
  expect(chat.state.models.current?.id).toBe('offline');
  await chat.close();
  await preferences.setVisibleModels(null);
  await chat.connect();
  expect(chat.state.models.current?.id).toBe('offline');
});

it.each([{ selected: [] }, { selected: [key('missing', 'model')] }])('范围 $selected 内无可用模型时断开，不能回退到全局或发送任务', async ({ selected }) => {
  await preferences.setVisibleModels(selected);
  await expect(chat.connect()).rejects.toThrow('范围内没有可用模型');
  expect(chat.state.phase).toBe('error');
  expect(chat.state.models.available).toHaveLength(3);
  await expect(chat.send('不应发送')).rejects.toThrow('尚未空闲');
  expect(chat.state.entries).toEqual([]);
});

it('指定默认暂不可用，即使其他范围内模型可用也明确失败、不静默回退', async () => {
  const missing = key('later', 'unavailable');
  await preferences.setVisibleModels([offline, missing]);
  await preferences.setDefaultModel(missing);
  await expect(chat.connect()).rejects.toThrow('默认模型暂不可用');
  expect(chat.state.phase).toBe('error');
  expect(chat.state.models.current?.id).toBe('offline');
  expect(chat.state.entries).toEqual([]);
});

it.each(['reject', 'unsupported-set', 'partial-failure', 'state-failure', 'silent'])('初始化默认模型失败 %s 必须断开，不把请求值当作已确认连接', async (scenario) => {
  chat = create(scenario);
  await preferences.setVisibleModels([reasoning]);
  await preferences.setDefaultModel(reasoning);
  await expect(chat.connect()).rejects.toThrow();
  expect(chat.state.phase).toBe('error');
  expect(chat.state.entries).toEqual([]);
  if (scenario === 'partial-failure') expect(chat.state.models.current?.id).toBe('reasoning');
});

it('关闭默认模型初始化中的连接不复活 idle 或遗留可发送状态', async () => {
  chat = create('silent');
  await preferences.setVisibleModels([reasoning]);
  const connecting = chat.connect();
  void connecting.catch(() => {});
  await vi.waitFor(() => expect(chat.state.models.available).toHaveLength(3));
  await chat.close();
  await expect(connecting).rejects.toThrow();
  expect(chat.state.phase).toBe('disconnected');
  expect(chat.state.entries).toEqual([]);
});

it.each(['unsupported', 'empty', 'invalid-list'])('无法确认范围内模型 %s 不凭缓存回退到 Pi 全局', async (scenario) => {
  chat = create(scenario);
  await preferences.setVisibleModels([reasoning]);
  await expect(chat.connect()).rejects.toThrow('范围内没有可用模型');
  expect(chat.state.phase).toBe('error');
});

it('仅 effort 能力 RPC 不支持时，仍可确认并使用范围内的默认模型', async () => {
  chat = create('no-levels');
  await preferences.setVisibleModels([reasoning]);
  await chat.connect();
  expect(chat.state.phase).toBe('idle');
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.error).toContain('get_available_thinking_levels');
  expect(chat.state.models.uncertain).toBe(false);
});

it('默认已确认但 effort 能力不支持时仍采用最新忙碌状态，不能错发 idle', async () => {
  chat = create('busy-without-levels');
  await preferences.setVisibleModels([reasoning]);
  await chat.connect();
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.phase).toBe('running');
  await expect(chat.send('不应发送')).rejects.toThrow('尚未空闲');
});

it('启动后远端忙碌时不能悄悄应用默认模型', async () => {
  chat = create('remote-busy');
  await preferences.setVisibleModels([reasoning]);
  await expect(chat.connect()).rejects.toThrow('仍在运行');
  expect(chat.state.models.current?.id).toBe('offline');
  expect(chat.state.phase).toBe('error');
});

it('修改范围不打断活动任务；下一条禁发，显式范围内切换后可用，权限不重置', async () => {
  await chat.connect();
  await chat.setPermissionMode('read-only');
  await chat.send('hold');
  const file = chat.state.sessionFile;
  await preferences.setVisibleModels([reasoning]);
  expect(chat.state.phase).toBe('running');
  expect(chat.state.models.current?.id).toBe('offline');
  await chat.stop();
  const before = await readFile(file!, 'utf8');
  await expect(chat.send('范围外不应发送')).rejects.toThrow('不在插件设置的范围');
  await expect(chat.setModel('other', 'offline')).rejects.toThrow('不在插件设置的范围');
  expect(await readFile(file!, 'utf8')).toBe(before);
  await chat.setModel('fixture', 'reasoning');
  expect(chat.state.models.scopeError).toBeUndefined();
  expect(chat.state.permissionMode).toBe('read-only');
  expect(chat.state.sessionFile).toBe(file);
  await chat.send('范围内任务');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
});

it('恢复保留历史模型/effort、不套默认；范围外仅禁发，不自动改写历史', async () => {
  await preferences.setVisibleModels([reasoning, other]);
  await preferences.setDefaultModel(reasoning);
  await chat.connect();
  await chat.setThinkingLevel('pi-custom-level');
  await chat.send('保存会话');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  const file = chat.state.sessionFile!;
  const before = await readFile(file, 'utf8');
  await preferences.setDefaultEffort('high');
  await chat.newSession();
  expect(chat.state.models.thinkingLevel).toBe('high');
  await chat.restoreSession(file);
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.thinkingLevel).toBe('pi-custom-level');
  expect(await readFile(file, 'utf8')).toBe(before);
  await preferences.setVisibleModels([other]);
  await chat.restoreSession(file);
  expect(chat.state.phase).toBe('idle');
  expect(chat.state.models.scopeError).toContain('不在插件设置的范围');
  await expect(chat.send('不应发送')).rejects.toThrow('范围');
  expect(await readFile(file, 'utf8')).toBe(before);
});

it('读取上下文期间范围改变，最终发送前再次检查，不丢草稿材料或发送半条任务', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  chat = create(undefined, { contextSource: {
    listNotes: () => ['草稿.md'], listDirectories: () => [], activeNote: () => undefined,
    readNote: async () => { await gate; return '临时笔记'; }, checkDirectory: async () => {},
  } });
  await chat.connect();
  chat.addNote('草稿.md');
  const phases: string[] = [];
  const dispose = chat.subscribe((state) => phases.push(state.phase));
  const sending = chat.send('任务');
  expect(chat.state.phase).toBe('preparing');
  await preferences.setVisibleModels([reasoning]);
  release();
  await expect(sending).rejects.toThrow('不在插件设置的范围');
  expect(chat.state.phase).toBe('idle');
  expect(chat.state.entries).toEqual([]);
  expect(chat.state.contexts).toHaveLength(1);
  expect(phases).toContain('preparing');
  expect(phases.at(-1)).toBe('idle');
  dispose();
});
