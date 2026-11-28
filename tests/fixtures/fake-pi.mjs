#!/usr/bin/env node
// A separate, controllable RPC executable: never loads Pi credentials or a model.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const sessionDir = args[args.indexOf('--session-dir') + 1];
const sessionFile = args.includes('--session') ? args[args.indexOf('--session') + 1] : join(sessionDir, `${randomUUID()}.jsonl`);
const savedRecords = existsSync(sessionFile) ? readFileSync(sessionFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
const sessionId = savedRecords[0]?.id ?? randomUUID();
let leafId = savedRecords.at(-1)?.type === 'session' ? null : savedRecords.at(-1)?.id ?? null;
const persist = (entry) => {
  const row = { ...entry, id: randomUUID(), parentId: leafId, timestamp: new Date().toISOString() };
  appendFileSync(sessionFile, JSON.stringify(row) + '\n');
  leafId = row.id;
  savedRecords.push(row);
};
const control = new Socket({ fd: 3, readable: true, writable: true });
const text = '你好 🌱\u2028第二行\u2029[[日常笔记]]';
let saved = savedRecords.length > 0;
let busy = false;
let cleared = false;
const dialogs = new Map();
const permissionPrompts = new Map();
const record = (message) => JSON.stringify(message) + '\r\n';
const emit = (message) => process.stdout.write(record(message));
const reply = (command, data = {}) => emit({ type: 'response', id: command.id, command: command.type, success: true, data });
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => {
  if (busy) appendFileSync(join(process.cwd(), 'ORPHANED_TASK'), 'task was not aborted');
  control.destroy(); process.exit(0);
});

function handle(command) {
  if (command.type === 'get_state') {
    reply(command, { sessionFile: process.env.FAKE_PI_SESSION === 'outside' ? join(process.cwd(), 'other-session.jsonl') : sessionFile, sessionId, model: { provider: 'fixture', id: 'offline' }, isStreaming: busy });
  } else if (command.type === 'get_entries') {
    reply(command, { entries: savedRecords.filter((row) => row.type !== 'session'), leafId });
  } else if (command.type === 'prompt') {
    if (command.message === 'invalid-json') { process.stdout.write('not json\n'); return; }
    if (command.message === 'policy-lost') { control.write(JSON.stringify({ type: 'permission_lost' }) + '\n'); return; }
    if (command.message === 'exit') { process.exit(17); }
    if (command.message === 'reject') {
      emit({ type: 'response', id: command.id, command: 'prompt', success: false, error: `认证失败：${process.env.FIXTURE_API_KEY}` });
      return;
    }
    if (command.message === 'permission-dialog') {
      const id = randomUUID();
      permissionPrompts.set(id, command);
      control.write(JSON.stringify({ type: 'permission_request', id, toolName: 'write', toolCallId: 'ui-tool', parentToolCallId: 'ui-parent', args: JSON.stringify({ path: '测试.md', content: '<script>not executable</script>' }) }) + '\n');
      return;
    }
    if (command.message.startsWith('dialog-')) {
      const method = command.message.slice(7);
      const id = `dialog-${randomUUID()}`;
      dialogs.set(id, command);
      emit({ type: 'extension_ui_request', id, method: method === 'timeout' ? 'confirm' : method, timeout: method === 'timeout' ? 60 : undefined, title: '测试交互', options: ['甲', '乙'], prefill: '原文\n第二行' });
      return;
    }
    if (!saved) {
      const header = { type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() };
      appendFileSync(sessionFile, JSON.stringify(header) + '\n');
      savedRecords.push(header);
      saved = true;
    }
    persist({ type: 'message', message: { role: 'user', content: command.message } });
    reply(command, { disposition: 'started' });
    emit({ type: 'agent_start' });
    if (command.message === 'hold' || command.message === 'hold-exit') {
      busy = true;
      emit({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: '笔记.md' } });
      emit({ type: 'tool_execution_update', toolCallId: 'read-1', toolName: 'read', partialResult: { content: [{ type: 'text', text: '读取中' }] } });
      emit({ type: 'agent_end', willRetry: true });
      if (command.message === 'hold-exit') setTimeout(() => process.exit(17), 20);
      return;
    }
    emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    // Split inside multi-byte UTF-8, and include Unicode separators inside JSON.
    const bytes = Buffer.from(record({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } }));
    const split = bytes.indexOf(Buffer.from('你')) + 1;
    process.stdout.write(bytes.subarray(0, split));
    setTimeout(() => {
      process.stdout.write(bytes.subarray(split));
      persist({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
      emit({ type: 'agent_end', messages: [], willRetry: false });
      emit({ type: 'agent_settled', aborted: false });
    }, 15);
  } else if (command.type === 'extension_ui_response') {
    const prompt = dialogs.get(command.id);
    dialogs.delete(command.id);
    if (!prompt) return;
    const answer = command.cancelled ? 'cancelled' : command.confirmed ?? command.value;
    emit({ type: 'extension_ui_request', id: 'dialog-result', method: 'notify', message: `answer:${answer}` });
    reply(prompt, { disposition: 'handled' });
  } else if (command.type === 'clear_queue') {
    cleared = true;
    reply(command, { steering: [], followUp: [] });
  } else if (command.type === 'abort') {
    if (!cleared) { emit({ type: 'response', id: command.id, command: 'abort', success: false, error: '队列未清理' }); return; }
    const wasBusy = busy;
    busy = false;
    emit({ type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'read', result: { content: [{ type: 'text', text: '已停止' }] }, isError: true });
    emit({ type: 'agent_settled', aborted: true });
    if (wasBusy) setTimeout(() => reply(command), 120);
    else reply(command);
  } else {
    reply(command);
  }
}
function ready() {
  if (process.env.FAKE_PI_SILENT) return;
  if (process.env.FAKE_PI_EXIT === 'startup') { process.exit(23); }
  control.write(JSON.stringify({ type: 'ready', version: process.env.FAKE_PI_VERSION ?? '1.7.0', policyVersion: process.env.FAKE_PI_POLICY === 'old' ? undefined : 1, permissionMode: 'pi-default', cwd: process.cwd(), sessionDir, sessionFile }) + '\n');
}
let controlBuffer = '';
control.on('data', (data) => {
  controlBuffer += data.toString();
  let end;
  while ((end = controlBuffer.indexOf('\n')) !== -1) {
    const response = JSON.parse(controlBuffer.slice(0, end));
    controlBuffer = controlBuffer.slice(end + 1);
    if (response.type === 'trust_response') {
      emit({ type: 'extension_ui_request', id: 'trust-result', method: 'notify', message: `trust:${response.trusted === true}` });
      ready();
    } else if (response.type === 'permission_answer') {
      const prompt = permissionPrompts.get(response.id);
      if (!prompt) continue;
      permissionPrompts.delete(response.id);
      control.write(JSON.stringify({ type: 'permission_dismissed', id: response.id }) + '\n');
      emit({ type: 'extension_ui_request', id: randomUUID(), method: 'notify', message: `permission:${response.approved === true}` });
      reply(prompt, { disposition: 'handled' });
    } else if (response.type === 'set_permission') {
      if (process.env.FAKE_PI_POLICY === 'silent') continue;
      if (process.env.FAKE_PI_POLICY === 'closed') { control.destroy(); continue; }
      const mode = process.env.FAKE_PI_POLICY === 'wrong' ? 'pi-default' : response.mode;
      control.write(JSON.stringify({ type: 'permission_response', id: response.id, mode, success: process.env.FAKE_PI_POLICY !== 'reject' && !(process.env.FAKE_PI_POLICY === 'reject-default' && response.mode === 'pi-default') }) + '\n');
    }
  }
});
if (process.env.FAKE_PI_TRUST === 'ask') control.write(JSON.stringify({ type: 'trust_request', id: 'trust-1', cwd: process.cwd() }) + '\n');
else ready();
