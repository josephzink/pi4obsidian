import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ChatSession } from '../src/chat-session';

let vault: string;
let chat: ChatSession;
function createChat(scenario?: string): ChatSession {
  const fixture = resolve('tests/fixtures/fake-pi.mjs');
  return new ChatSession({ vaultPath: vault, executablePath: fixture, bridgePath: fixture, timeoutMs: 1_000,
    env: { PATH: process.env.PATH, HOME: vault, FAKE_PI_MODELS: scenario },
    contextSource: {
      listNotes: () => ['草稿.md'], listDirectories: () => [], activeNote: () => undefined,
      readNote: async () => '临时上下文夹具', checkDirectory: async () => {},
    },
  });
}
beforeEach(async () => {
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi4obsidian-models-')));
  chat = createChat();
});
afterEach(async () => { await chat.close(); await rm(vault, { recursive: true, force: true }); });

it('从 Pi 读取当前模型、可用模型与等级，剥离模型元数据中的 headers 等私有配置', async () => {
  await chat.connect();
  expect(chat.state.models).toMatchObject({
    current: { provider: 'fixture', id: 'offline', name: '同名模型' }, thinkingLevel: 'off', levels: ['off'],
    available: [
      { provider: 'fixture', id: 'offline', name: '同名模型' },
      { provider: 'fixture', id: 'reasoning', name: '思考模型' },
      { provider: 'other', id: 'offline', name: '同名模型' },
    ],
  });
  expect(JSON.stringify(chat.state)).not.toContain('MODEL_METADATA_MUST_NOT_LEAK');
  expect(JSON.stringify(chat.state)).not.toContain('Authorization');
});

it('同一会话切换模型和 Pi 返回的等级，不改变权限、上下文或历史；恢复使用 Pi 实际模型，新建使用 Pi 默认', async () => {
  await chat.connect();
  const file = chat.state.sessionFile;
  chat.addNote('草稿.md');
  const draft = chat.state.contexts;
  await chat.setPermissionMode('read-only');
  await chat.setModel('fixture', 'reasoning');
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.levels).toEqual(['off', 'low', 'high', 'pi-custom-level']);
  await chat.setThinkingLevel('pi-custom-level');
  expect(chat.state.models.thinkingLevel).toBe('pi-custom-level');
  expect(chat.state.permissionMode).toBe('read-only');
  expect(chat.state.contexts).toEqual(draft);
  expect(chat.state.sessionFile).toBe(file);
  expect(chat.state.entries).toEqual([]);
  await chat.send('使用所选模型');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  const before = await readFile(file!, 'utf8');
  await chat.newSession();
  expect(chat.state.models.current?.id).toBe('offline');
  await chat.restoreSession(file!);
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.thinkingLevel).toBe('pi-custom-level');
  expect(chat.state.models.levels).toEqual(['off', 'low', 'high', 'pi-custom-level']);
  expect(chat.state.permissionMode).toBe('pi-default');
  expect(await readFile(file!, 'utf8')).toBe(before);
  await chat.setModel('other', 'offline');
  expect(chat.state.models.current).toMatchObject({ provider: 'other', id: 'offline' });
  expect(chat.state.models.levels).toEqual(['off']);
  expect(chat.state.models.thinkingLevel).toBe('off');
});

it('不猜测等级，拒绝 Pi 未报告的选择；Pi 调整等级后显示实际结果', async () => {
  chat = createChat('clamp');
  await chat.connect();
  await expect(chat.setThinkingLevel('high')).rejects.toThrow('不在 Pi 当前支持');
  await chat.setModel('fixture', 'reasoning');
  await expect(chat.setThinkingLevel('not-supported')).rejects.toThrow('不在 Pi 当前支持');
  await chat.setThinkingLevel('high');
  expect(chat.state.models.thinkingLevel).toBe('low');
  expect(chat.state.models.notice).toContain('调整为 low');
});

it('调整期间锁定发送、权限和会话操作；忙碌时需要先停止，不能改变活动任务模型', async () => {
  await chat.connect();
  const changing = chat.setModel('fixture', 'reasoning');
  expect(chat.state.phase).toBe('configuring');
  expect(chat.state.configuration).toBe('models');
  expect(chat.state.models.current?.id).toBe('offline');
  await expect(chat.send('不应发送')).rejects.toThrow('尚未空闲');
  await expect(chat.setPermissionMode('read-only')).rejects.toThrow('先停止');
  await expect(chat.refreshModels()).rejects.toThrow('先停止');
  await expect(chat.newSession()).rejects.toThrow('先停止');
  await changing;
  await chat.send('hold');
  await expect(chat.setModel('fixture', 'offline')).rejects.toThrow('先停止');
  await expect(chat.setThinkingLevel('high')).rejects.toThrow('先停止');
  expect(chat.state.models.current?.id).toBe('reasoning');
  await chat.stop();
  await chat.setModel('fixture', 'offline');
});

it.each(['reject', 'unsupported-set'])('切换失败 %s 重新查询真实状态，不展示请求值、不自动发送任务或重启会话', async (scenario) => {
  chat = createChat(scenario);
  await chat.connect();
  const file = chat.state.sessionFile;
  await chat.setPermissionMode('confirm');
  await expect(chat.setModel('fixture', 'reasoning')).rejects.toThrow(/Model unavailable|Unknown command/);
  expect(chat.state.models.current?.id).toBe('offline');
  expect(chat.state.models.levels).toEqual(['off']);
  expect(chat.state.phase).toBe('idle');
  expect(chat.state.permissionMode).toBe('confirm');
  expect(chat.state.sessionFile).toBe(file);
  expect(chat.state.entries).toEqual([]);
});

it('命令报错但 Pi 已改变模型时，不用旧缓存回滚界面', async () => {
  chat = createChat('partial-failure');
  await chat.connect();
  await expect(chat.setModel('fixture', 'reasoning')).rejects.toThrow('extension failed');
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.thinkingLevel).toBe('low');
  expect(chat.state.models.levels).toContain('high');
});

it('扩展命令报错也重新读取模型，不让失败前的缓存覆盖 Pi 已改变的状态', async () => {
  await chat.connect();
  await expect(chat.send('reject-model-change')).rejects.toThrow('command failed');
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.thinkingLevel).toBe('low');
  expect(chat.state.models.levels).toContain('high');
  expect(chat.state.error).toContain('command failed');
});

it('设置等级失败保留 Pi 实际等级', async () => {
  chat = createChat('reject-level');
  await chat.connect();
  await chat.setModel('fixture', 'reasoning');
  await expect(chat.setThinkingLevel('high')).rejects.toThrow('level rejected');
  expect(chat.state.models.thinkingLevel).toBe('low');
  expect(chat.state.models.levels).toContain('high');
});

it.each(['unsupported', 'no-levels', 'invalid-list', 'invalid-levels', 'empty'])('能力查询 %s 不影响既有连接，不凭缓存或推测伪造可选项', async (scenario) => {
  chat = createChat(scenario);
  await chat.connect();
  expect(chat.state.phase).toBe('idle');
  expect(chat.state.models.current?.id).toBe('offline');
  expect(chat.state.models.error).toBeTruthy();
  expect(chat.state.models.uncertain).toBe(false);
  await expect(chat.refreshModels()).rejects.toThrow();
  await chat.send('原对话仍可使用');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  expect(chat.state.entries).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'assistant' })]));
});

it('无当前模型时明确拒绝连接，不伪造一个前端默认模型', async () => {
  chat = createChat('none');
  await expect(chat.connect()).rejects.toThrow('没有可用模型');
  expect(chat.state.models.current).toBeUndefined();
});

it('模型在提交前变为不可用时拒绝切换并保留实际模型', async () => {
  chat = createChat('removed');
  await chat.connect();
  expect(chat.state.models.available.some((model) => model.id === 'reasoning')).toBe(true);
  await expect(chat.setModel('fixture', 'reasoning')).rejects.toThrow('已不可用');
  expect(chat.state.models.current?.id).toBe('offline');
  expect(chat.state.models.available.map((model) => model.id)).toEqual(['offline']);
});

it('Pi 远端仍忙碌时，复查状态会阻止切换而不是仅依赖本地 idle 标签', async () => {
  chat = createChat('remote-busy');
  await chat.connect();
  await expect(chat.setModel('fixture', 'reasoning')).rejects.toThrow('仍在运行');
  expect(chat.state.models.current?.id).toBe('offline');
  expect(chat.state.phase).toBe('running');
  await chat.stop();
});

it('模型已切换但等级查询失败时清空旧能力，显示实际新模型和错误', async () => {
  chat = createChat('query-failure');
  await chat.connect();
  await expect(chat.setModel('fixture', 'reasoning')).rejects.toThrow('cannot query levels');
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.thinkingLevel).toBe('low');
  expect(chat.state.models.levels).toEqual([]);
  expect(chat.state.models.error).toBeTruthy();
});

it('切换后的实际状态无法确认时禁止发送，用户显式刷新后读取真实状态而非自动重试设置', async () => {
  chat = createChat('state-failure');
  await chat.connect();
  await expect(chat.setModel('fixture', 'reasoning')).rejects.toThrow('cannot confirm');
  expect(chat.state.models.uncertain).toBe(true);
  await expect(chat.send('不应发送')).rejects.toThrow('尚未确认');
  expect(chat.state.entries).toEqual([]);
  await chat.refreshModels();
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.uncertain).not.toBe(true);
});

it('查询期间模型变化会重新获取绑定该模型的等级，不显示旧能力', async () => {
  chat = createChat('race');
  await chat.connect();
  expect(chat.state.models.current?.id).toBe('reasoning');
  expect(chat.state.models.levels).toEqual(['off', 'low', 'high', 'pi-custom-level']);
  expect(chat.state.models.error).toBeUndefined();
});

it('查询期间模型持续变化时有界失败，不能将另一模型的等级冒充已确认能力', async () => {
  chat = createChat('race-repeat');
  await chat.connect();
  expect(chat.state.models.levels).toEqual([]);
  expect(chat.state.models.uncertain).toBe(true);
  expect(chat.state.models.error).toContain('查询期间更换了模型');
  await expect(chat.send('不应发送')).rejects.toThrow('尚未确认');
});

it.each(['timeout', 'close'])('切换时 %s 不留下可用的乐观状态，不复活连接', async (action) => {
  chat = createChat('silent');
  await chat.connect();
  const changing = chat.setModel('fixture', 'reasoning');
  void changing.catch(() => {});
  if (action === 'close') await chat.close();
  await expect(changing).rejects.toThrow();
  expect(chat.state.phase).toBe(action === 'close' ? 'disconnected' : 'error');
  expect(chat.state.models.current?.id).toBe('offline');
});
