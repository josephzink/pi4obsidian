import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { object, type WireRecord } from './rpc-process';
import type { ChatEntry, ToolActivity } from './chat-session';
import { displayContextPrompt } from './context-prompt';

export interface SessionSummary {
  file: string;
  title: string;
  id?: string;
  updatedAt?: string;
  messageCount?: number;
  error?: string;
}
const entryTypes = new Set(['message', 'thinking_level_change', 'model_change', 'usage', 'compaction', 'branch_summary', 'custom', 'label', 'session_info', 'custom_message', 'context_edit']);
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

export async function historyPaths(vault: string, create = false): Promise<{ cwd: string; directory: string; exists: boolean }> {
  const cwd = await realpath(vault);
  const directory = join(cwd, '.pi4obsidian', 'sessions');
  let path = cwd;
  for (const part of ['.pi4obsidian', 'sessions']) {
    path = join(path, part);
    if (create) await mkdir(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Vault 会话目录不能是符号链接或普通文件。');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !create) return { cwd, directory, exists: false };
      throw error;
    }
  }
  return { cwd, directory, exists: true };
}

export async function sessionLocation(vault: string, file: unknown, allowMissing = false): Promise<string> {
  const { directory } = await historyPaths(vault);
  if (typeof file !== 'string' || !isAbsolute(file) || dirname(resolve(file)) !== directory || file !== join(directory, basename(file)) || !file.endsWith('.jsonl')) throw new Error('Pi 会话不在当前 Vault 的历史目录内。');
  try {
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) throw new Error('会话文件不能是符号链接。');
    if (!stat.isFile()) throw new Error('会话历史不是普通 JSONL 文件。');
    // Each history must have one pathname for the panel's writer reservation.
    if (stat.nlink !== 1) throw new Error('会话文件不能是硬链接。');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (allowMissing) return file;
      throw new Error('会话文件不存在，请刷新列表后重试。');
    }
    throw error;
  }
  return file;
}

function validContent(content: unknown): boolean {
  return typeof content === 'string' || (Array.isArray(content) && content.every((block) => typeof object(block).type === 'string'));
}

function validateRecords(rows: unknown[], cwd: string): WireRecord[] {
  const header = object(rows[0]);
  if (header.type !== 'session' || typeof header.id !== 'string' || !header.id || typeof header.timestamp !== 'string' || !Number.isFinite(Date.parse(header.timestamp))) throw new Error('会话头损坏或不是 Pi 原生历史。');
  if (header.version !== 3) throw new Error('仅支持 Pi 原生 JSONL 版本 3；不会自动迁移或改写此文件。');
  if (header.cwd !== cwd) throw new Error('会话工作目录与当前 Vault 不符；仅支持同机、同一路径恢复，不会改写历史。');
  const ids = new Set<string>();
  const entries: WireRecord[] = [];
  for (const value of rows.slice(1)) {
    const row = object(value);
    if (!entryTypes.has(String(row.type))) throw new Error('历史含不支持的记录类型，请检查 Pi 版本。');
    if (typeof row.id !== 'string' || !row.id || ids.has(row.id) || (row.parentId !== null && (typeof row.parentId !== 'string' || !ids.has(row.parentId))) || typeof row.timestamp !== 'string' || !Number.isFinite(Date.parse(row.timestamp))) throw new Error('会话记录或分支关系损坏，不会修复或覆盖此文件。');
    if (row.type === 'message') {
      const message = object(row.message);
      if (typeof message.role !== 'string') throw new Error('会话消息损坏，不会忽略缺失内容继续恢复。');
      const role = message.role;
      if (!['user', 'assistant', 'toolResult', 'system', 'custom', 'bashExecution', 'compactionSummary', 'branchSummary'].includes(role)) throw new Error('历史含不支持的消息角色。');
      if (['user', 'assistant', 'toolResult', 'system', 'custom'].includes(role) && !validContent(message.content)) throw new Error('会话消息内容损坏。');
      if (role === 'toolResult' && (typeof message.toolCallId !== 'string' || typeof message.toolName !== 'string' || typeof message.isError !== 'boolean')) throw new Error('历史工具结果损坏。');
      if (role === 'bashExecution' && (typeof message.command !== 'string' || typeof message.output !== 'string')) throw new Error('历史命令记录损坏。');
    }
    if (row.type === 'model_change' && (typeof row.provider !== 'string' || typeof row.modelId !== 'string')) throw new Error('历史模型记录损坏。');
    if (row.type === 'thinking_level_change' && typeof row.thinkingLevel !== 'string') throw new Error('历史思考等级记录损坏。');
    if (row.type === 'session_info' && row.name !== undefined && typeof row.name !== 'string') throw new Error('历史名称记录损坏。');
    if (row.type === 'branch_summary' && (typeof row.summary !== 'string' || typeof row.fromId !== 'string')) throw new Error('历史分支摘要损坏。');
    if (row.type === 'custom' && typeof row.customType !== 'string') throw new Error('历史扩展记录损坏。');
    if (row.type === 'custom_message' && (typeof row.customType !== 'string' || typeof row.display !== 'boolean' || !validContent(row.content))) throw new Error('历史扩展消息损坏。');
    if (row.type === 'label' && (typeof row.targetId !== 'string' || !ids.has(row.targetId) || (row.label !== undefined && typeof row.label !== 'string'))) throw new Error('历史标签损坏。');
    if (row.type === 'compaction' && (typeof row.summary !== 'string' || typeof row.firstKeptEntryId !== 'string' || !ids.has(row.firstKeptEntryId) || typeof row.tokensBefore !== 'number' || !Number.isFinite(row.tokensBefore))) throw new Error('会话压缩记录损坏。');
    if (row.type === 'context_edit' && (typeof row.targetId !== 'string' || !ids.has(row.targetId) || (row.replacement !== null && !validContent(object(row.replacement).content)))) throw new Error('会话上下文编辑记录损坏。');
    ids.add(row.id);
    entries.push(row);
  }
  return entries;
}

export async function readSession(vault: string, file: string): Promise<{ summary: SessionSummary; entries: WireRecord[] }> {
  await sessionLocation(vault, file);
  const { cwd } = await historyPaths(vault);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EACCES') throw new Error('会话不可读，请检查文件权限。');
    if (error.code === 'ENOENT') throw new Error('会话文件不存在，请刷新列表后重试。');
    throw error;
  });
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error('会话历史不是普通文件。');
    if (before.nlink !== 1) throw new Error('会话文件不能是硬链接。');
    if (before.size > MAX_HISTORY_BYTES) throw new Error('会话超过 64 MiB，暂不支持在插件中恢复。');
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (bytes.length > MAX_HISTORY_BYTES || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('会话仍在写入，请待空闲后刷新重试。');
    let rows: unknown[];
    try { rows = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes).split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line)); }
    catch { throw new Error('会话 JSONL 损坏或记录不完整，不会忽略错误行继续恢复。'); }
    const entries = validateRecords(rows, cwd);
    const firstUser = entries.find((row) => row.type === 'message' && object(row.message).role === 'user');
    const name = [...entries].reverse().find((row) => row.type === 'session_info' && typeof row.name === 'string' && row.name.trim())?.name;
    const title = (typeof name === 'string' ? name : displayContextPrompt(textContent(object(firstUser?.message).content)).text).replace(/\s+/gu, ' ').trim().slice(0, 100) || '未命名会话';
    return { entries, summary: { file, id: String(object(rows[0]).id), title, updatedAt: after.mtime.toISOString(), messageCount: entries.filter((row) => row.type === 'message').length, error: undefined } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EACCES') throw new Error('会话不可读，请检查文件权限。');
    throw error;
  } finally { await handle.close(); }
}

export async function listSessions(vault: string): Promise<SessionSummary[]> {
  const { directory, exists } = await historyPaths(vault);
  if (!exists) return [];
  const sessions: SessionSummary[] = [];
  for (const name of await readdir(directory)) {
    if (!name.endsWith('.jsonl')) continue;
    const file = join(directory, name);
    try { sessions.push((await readSession(vault, file)).summary); }
    catch (error) { sessions.push({ file, title: basename(file), error: error instanceof Error && !('code' in error) ? error.message : '会话不可读，请检查文件权限或刷新列表。' }); }
  }
  return sessions.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.file.localeCompare(b.file));
}

/** Render only Pi's selected branch. This is display, never a prompt/tool replay or a second history store. */
export function restoredEntries(records: unknown, leafId: unknown): ChatEntry[] {
  if (!Array.isArray(records) || (leafId !== null && typeof leafId !== 'string')) throw new Error('Pi 返回的历史分支无效。');
  const byId = new Map(records.map((row) => [object(row).id, object(row)]));
  const branch: WireRecord[] = [];
  const seen = new Set<unknown>();
  let id: unknown = leafId;
  while (id !== null) {
    const row = byId.get(id);
    if (!row || seen.has(id)) throw new Error('Pi 返回的历史分支损坏。');
    seen.add(id); branch.push(row); id = row.parentId;
  }
  const result: ChatEntry[] = [];
  const tools = new Map<string, ToolActivity>();
  for (const row of branch.reverse()) {
    const key = `history-${String(row.id)}`;
    const message = object(row.message);
    if (row.type === 'message' && ['user', 'assistant'].includes(String(message.role))) {
      const text = textContent(message.content);
      const display = message.role === 'user' ? displayContextPrompt(text) : { text };
      if (text || message.role === 'user') result.push({ id: key, role: message.role as 'user' | 'assistant', ...display, historical: true });
      if (message.role === 'assistant' && Array.isArray(message.content)) for (const value of message.content) {
        const block = object(value);
        if (block.type !== 'toolCall' || typeof block.id !== 'string') continue;
        const tool: ToolActivity = { id: `${key}-${block.id}`, role: 'tool', name: String(block.name), args: block.arguments, output: '历史调用结果未记录；未重新执行。', status: 'error', historical: true };
        result.push(tool); tools.set(block.id, tool);
      }
    } else if (row.type === 'message' && message.role === 'toolResult') {
      let tool = tools.get(String(message.toolCallId));
      if (!tool) { tool = { id: key, role: 'tool', name: String(message.toolName ?? 'tool'), args: {}, output: '', status: 'error', historical: true }; result.push(tool); }
      tool.output = textContent(message.content);
      tool.status = message.isError === true ? 'error' : 'success';
    } else if (row.type === 'compaction' || row.type === 'branch_summary') {
      result.push({ id: key, role: 'notice', text: `历史${row.type === 'compaction' ? '压缩' : '分支'}摘要\n${String(row.summary ?? '')}`, historical: true });
    } else if (row.type === 'context_edit') {
      result.push({ id: key, role: 'notice', text: 'Pi 已调整历史上下文；这里展示原始对话，实际续聊上下文由 Pi 恢复。', historical: true });
    } else if (row.type === 'custom_message' && row.display !== false) {
      result.push({ id: key, role: 'notice', text: textContent(row.content), historical: true });
    } else if (row.type === 'message' && message.role === 'bashExecution') {
      result.push({ id: key, role: 'notice', text: `历史命令（未重新执行）\n${String(message.command ?? '')}\n${String(message.output ?? '')}`, historical: true });
    }
  }
  return result;
}
function textContent(content: unknown): string {
  return typeof content === 'string' ? content : Array.isArray(content) ? content.filter((block) => object(block).type === 'text').map((block) => String(object(block).text ?? '')).join('\n') : '';
}
