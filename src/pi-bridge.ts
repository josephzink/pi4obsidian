// Loaded by the user's Pi, not by Obsidian. These imports are provided by that host.
import { getAgentDir, ProjectTrustStore, SettingsManager, VERSION, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { APPROVAL_TIMEOUT_MS, isBuiltinReader, isPermissionMode, POLICY_VERSION, type PermissionMode } from './permission-policy';

type RecordData = Record<string, unknown>;
interface Pending { type: string; finish: (answer: RecordData) => void }
interface ControlChannel {
  socket: Socket;
  pending: Map<string, Pending>;
  mode: PermissionMode | 'unavailable';
  setPolicy?: (record: RecordData) => void;
}
const shared = globalThis as typeof globalThis & { __pi4obsidianChannel?: ControlChannel };
const send = (socket: Socket, record: RecordData) => {
  if (!socket.destroyed) socket.write(`${JSON.stringify(record)}\n`);
};

// Startup trust precedes RPC stdin/UI in Pi 1.7. Policy control uses the same
// separate inherited descriptor; neither trust nor policy can be invoked by a prompt.
function channel(): ControlChannel {
  if (shared.__pi4obsidianChannel) return shared.__pi4obsidianChannel;
  const socket = new Socket({ fd: 3, readable: true, writable: true });
  const state: ControlChannel = { socket, pending: new Map(), mode: 'pi-default' };
  shared.__pi4obsidianChannel = state;
  const decoder = new StringDecoder('utf8');
  let tail = '';
  const cancel = () => {
    state.mode = 'unavailable';
    for (const pending of [...state.pending.values()]) pending.finish({});
    state.pending.clear();
  };
  socket.on('data', (data: Buffer) => {
    tail += decoder.write(data);
    let end: number;
    while ((end = tail.indexOf('\n')) !== -1) {
      const line = tail.slice(0, end);
      tail = tail.slice(end + 1);
      try {
        const record = JSON.parse(line) as RecordData;
        if (record.type === 'set_permission') state.setPolicy?.(record);
        else if (typeof record.id === 'string') {
          const pending = state.pending.get(record.id);
          if (pending && pending.type === record.type) pending.finish(record);
        }
      } catch { cancel(); socket.destroy(); return; }
    }
    if (tail.length > 64 * 1024) { cancel(); socket.destroy(); }
  });
  socket.on('error', cancel);
  socket.on('end', () => { cancel(); socket.destroy(); });
  socket.on('close', cancel);
  return state;
}

function ask(state: ControlChannel, request: RecordData, responseType: string, signal?: AbortSignal, timeout?: number): Promise<RecordData> {
  if (state.socket.destroyed || state.mode === 'unavailable' || signal?.aborted) return Promise.resolve({});
  const id = randomUUID();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => finish({});
    const finish = (answer: RecordData) => {
      if (!state.pending.delete(id)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (request.type === 'permission_request') send(state.socket, { type: 'permission_dismissed', id });
      resolve(answer);
    };
    state.pending.set(id, { type: responseType, finish });
    signal?.addEventListener('abort', abort, { once: true });
    if (timeout) timer = setTimeout(abort, timeout);
    send(state.socket, { ...request, id });
  });
}

// Once shown for approval, arguments must not change under a later tool_call hook.
// Pi's hooks share the same input object; attempts to mutate it now fail closed.
function freezeArguments(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const item of Object.values(value)) freezeArguments(item);
}

export default function (pi: ExtensionAPI): void {
  let context: ExtensionContext | undefined;
  let approvalTimeout = APPROVAL_TIMEOUT_MS;
  pi.on('project_trust', async (event) => {
    const agentDir = getAgentDir();
    // Preserve Pi's own saved decision and global default policy.
    if (new ProjectTrustStore(agentDir).get(event.cwd) !== null) return { trusted: 'undecided' };
    if (SettingsManager.create(event.cwd, agentDir, { projectTrusted: false }).getDefaultProjectTrust() !== 'ask') return { trusted: 'undecided' };
    const answer = await ask(channel(), { type: 'trust_request', cwd: event.cwd }, 'trust_response');
    return { trusted: answer.trusted === true ? 'yes' : 'no', remember: answer.remember === true };
  });

  pi.on('session_start', (_event, ctx) => {
    context = ctx;
    const state = channel();
    state.setPolicy = (record) => {
      const { id, mode, timeoutMs } = record;
      if (typeof id !== 'string') return;
      if (!isPermissionMode(mode) || typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > APPROVAL_TIMEOUT_MS
        || state.mode === 'unavailable' || !context?.isIdle() || context.hasPendingMessages() || state.pending.size) {
        send(state.socket, { type: 'permission_response', id, success: false, mode: state.mode });
        return;
      }
      state.mode = mode;
      approvalTimeout = timeoutMs;
      send(state.socket, { type: 'permission_response', id, success: true, mode });
    };
    send(state.socket, {
      type: 'ready', version: VERSION, policyVersion: POLICY_VERSION, permissionMode: state.mode, cwd: ctx.cwd,
      sessionDir: ctx.sessionManager.getSessionDir(), sessionFile: ctx.sessionManager.getSessionFile(),
    });
  });

  pi.on('tool_call', async (event, ctx) => {
    const state = channel();
    const blocked = (reason: string) => ({ block: true as const, reason: `pi4obsidian: ${reason}` });
    if (state.socket.destroyed || state.mode === 'unavailable') return blocked('权限策略连接不可用，调用未执行。请重新连接。');
    if (state.mode === 'pi-default') return;
    // Consult provenance on every call, including late registrations and nested calls.
    if (isBuiltinReader(pi.getAllTools().find((tool) => tool.name === event.toolName))) return;
    if (state.mode === 'read-only') return blocked(`只读模式阻止 ${event.toolName}。`);
    const args = JSON.stringify(event.input, null, 2);
    // Never approve a truncated operation whose real arguments cannot be inspected.
    if (Buffer.byteLength(args, 'utf8') > 1024 * 1024) return blocked('审批参数超过 1 MiB；请拆分任务。');
    freezeArguments(event.input);
    const answer = await ask(state, {
      type: 'permission_request', toolName: event.toolName, toolCallId: event.toolCallId,
      parentToolCallId: event.parentToolCallId, args, timeoutMs: approvalTimeout,
    }, 'permission_answer', ctx.signal, approvalTimeout);
    if (answer.approved !== true || ctx.signal?.aborted || state.mode !== 'confirm' || state.socket.destroyed) return blocked(`${event.toolName} 未获批准（拒绝、取消、超时或连接中断）。`);
  });

  pi.on('session_shutdown', (event) => {
    const state = shared.__pi4obsidianChannel;
    context = undefined;
    if (!state) return;
    state.setPolicy = undefined;
    state.mode = 'unavailable';
    for (const pending of [...state.pending.values()]) pending.finish({});
    if (event.reason === 'quit') state.socket.destroy();
    else send(state.socket, { type: 'permission_lost' });
  });
}
