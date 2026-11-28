import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ChatSession } from '../src/chat-session';
import { isBuiltinReader, type PermissionMode } from '../src/permission-policy';

let vault: string;
let chat: ChatSession;
function createChat(policy?: string) {
  const fixture = resolve('tests/fixtures/fake-pi.mjs');
  return new ChatSession({ vaultPath: vault, executablePath: fixture, bridgePath: fixture, timeoutMs: 500,
    env: { PATH: process.env.PATH, HOME: vault, FAKE_PI_POLICY: policy } });
}
beforeEach(async () => {
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi4obsidian-policy-')));
  chat = createChat();
});
afterEach(async () => { await chat.close(); await rm(vault, { recursive: true, force: true }); });

it('在空闲边界切换，仅在桥接确认后显示新权限，切换期间不能发送或切换会话', async () => {
  await chat.connect();
  const changing = chat.setPermissionMode('read-only');
  expect(chat.state.phase).toBe('configuring');
  expect(chat.state.permissionMode).toBe('pi-default');
  await expect(chat.send('不应发送')).rejects.toThrow('尚未空闲');
  await expect(chat.newSession()).rejects.toThrow('先停止');
  await expect(chat.setPermissionMode('confirm')).rejects.toThrow('先停止');
  await changing;
  expect(chat.state.permissionMode).toBe('read-only');
  expect(chat.state.phase).toBe('idle');
  await chat.send('hold');
  await expect(chat.setPermissionMode('confirm')).rejects.toThrow('先停止');
  expect(chat.state.permissionMode).toBe('read-only');
  await chat.stop();
  await chat.setPermissionMode('confirm');
  expect(chat.state.permissionMode).toBe('confirm');
  await chat.setPermissionMode('pi-default');
  expect(chat.state.permissionMode).toBe('pi-default');
});

it.each(['reject', 'wrong', 'silent', 'closed'])('权限切换失败 %s 不显示成功，也不以更宽松权限发送新任务', async (policy) => {
  chat = createChat(policy);
  await chat.connect();
  await expect(chat.setPermissionMode('read-only')).rejects.toThrow();
  expect(chat.state.permissionMode).toBe('pi-default');
  expect(chat.state.phase).toBe('error');
  await expect(chat.send('不应执行')).rejects.toThrow('尚未空闲');
});

it('从受限模式切回默认失败时保留最后确认状态并断开，不静默放宽', async () => {
  chat = createChat('reject-default');
  await chat.connect();
  await chat.setPermissionMode('read-only');
  await expect(chat.setPermissionMode('pi-default')).rejects.toThrow();
  expect(chat.state.permissionMode).toBe('read-only');
  expect(chat.state.phase).toBe('error');
  await expect(chat.send('不能继续')).rejects.toThrow();
});

it('旧版桥接不能被当成具有权限保护的连接', async () => {
  chat = createChat('old');
  await expect(chat.connect()).rejects.toThrow('权限桥接不兼容');
  expect(chat.state.phase).toBe('error');
});

it('受限策略运行时失效时断开，不静默重置默认后继续', async () => {
  await chat.connect();
  await chat.setPermissionMode('read-only');
  await expect(chat.send('policy-lost')).rejects.toThrow();
  await vi.waitFor(() => expect(chat.state.phase).toBe('error'));
  expect(chat.state.permissionMode).toBe('read-only');
  await expect(chat.send('不能继续')).rejects.toThrow();
  await chat.close();
  await chat.connect();
  expect(chat.state.permissionMode).toBe('pi-default');
});

it('关闭正在切换权限的连接不会复活连接或误报新策略', async () => {
  chat = createChat('silent');
  await chat.connect();
  const changing = chat.setPermissionMode('confirm');
  void changing.catch(() => {});
  await chat.close();
  await expect(changing).rejects.toThrow();
  expect(chat.state.phase).toBe('disconnected');
});

it('权限枚举拒绝不支持的值', async () => {
  await chat.connect();
  await expect(chat.setPermissionMode('unsafe' as PermissionMode)).rejects.toThrow('未知权限模式');
  expect(chat.state.permissionMode).toBe('pi-default');
});

it('可信读工具同时要求精确内置来源、内置名称且不代理其他工具', () => {
  for (const name of ['read', 'ls', 'grep', 'find']) {
    const tool = { name, sourceInfo: { source: 'builtin', path: `builtin:${name}` } };
    expect(isBuiltinReader(tool)).toBe(true);
    expect(isBuiltinReader({ ...tool, sourceInfo: { source: 'project', path: 'override.ts' } })).toBe(false);
    expect(isBuiltinReader({ ...tool, reachesTools: () => 'all' })).toBe(false);
  }
  expect(isBuiltinReader({ name: 'codemode', sourceInfo: { source: 'builtin', path: 'builtin:codemode' } })).toBe(false);
  expect(isBuiltinReader({ name: 'read', sourceInfo: { source: 'builtin', path: 'builtin:mcp' } })).toBe(false);
  expect(isBuiltinReader(undefined)).toBe(false);
});
