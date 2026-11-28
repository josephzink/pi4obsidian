// Loaded by the user's Pi, not by Obsidian. These imports are provided by that host.
import { getAgentDir, ProjectTrustStore, SettingsManager, VERSION, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

interface TrustAnswer { trusted: boolean; remember?: boolean }
interface ControlChannel { socket: Socket; pending: Map<string, (answer: TrustAnswer) => void> }
const shared = globalThis as typeof globalThis & { __pi4obsidianChannel?: ControlChannel };

// A separate inherited descriptor is necessary: startup trust runs before RPC stdin/UI
// is initialized in Pi 1.7. Never consume commands from Pi's normal stdin here.
function channel(): ControlChannel {
  if (shared.__pi4obsidianChannel && !shared.__pi4obsidianChannel.socket.destroyed) return shared.__pi4obsidianChannel;
  const socket = new Socket({ fd: 3, readable: true, writable: true });
  const pending = new Map<string, (answer: TrustAnswer) => void>();
  const decoder = new StringDecoder('utf8');
  let tail = '';
  const cancel = () => {
    for (const finish of pending.values()) finish({ trusted: false });
    pending.clear();
  };
  socket.on('data', (data: Buffer) => {
    tail += decoder.write(data);
    let end: number;
    while ((end = tail.indexOf('\n')) !== -1) {
      const line = tail.slice(0, end);
      tail = tail.slice(end + 1);
      try {
        const record = JSON.parse(line) as { type?: string; id?: string; trusted?: boolean; remember?: boolean };
        if (record.type !== 'trust_response' || typeof record.id !== 'string') continue;
        const finish = pending.get(record.id);
        pending.delete(record.id);
        finish?.({ trusted: record.trusted === true, remember: record.remember === true });
      } catch { cancel(); }
    }
    if (tail.length > 64 * 1024) { tail = ''; cancel(); }
  });
  socket.on('error', cancel);
  socket.on('close', cancel);
  return shared.__pi4obsidianChannel = { socket, pending };
}

export default function (pi: ExtensionAPI): void {
  pi.on('project_trust', async (event) => {
    const agentDir = getAgentDir();
    // Return undecided to preserve Pi's own saved decision and global default policy.
    if (new ProjectTrustStore(agentDir).get(event.cwd) !== null) return { trusted: 'undecided' };
    if (SettingsManager.create(event.cwd, agentDir, { projectTrusted: false }).getDefaultProjectTrust() !== 'ask') return { trusted: 'undecided' };
    const { socket, pending } = channel();
    if (socket.destroyed) return { trusted: 'no' };
    const id = randomUUID();
    const answer = await new Promise<TrustAnswer>((finish) => {
      pending.set(id, finish);
      socket.write(`${JSON.stringify({ type: 'trust_request', id, cwd: event.cwd })}\n`, (error) => {
        if (error) { pending.delete(id); finish({ trusted: false }); }
      });
    });
    return { trusted: answer.trusted ? 'yes' : 'no', remember: answer.remember === true };
  });

  pi.on('session_start', (_event, ctx) => {
    const { socket } = channel();
    socket.write(`${JSON.stringify({
      type: 'ready', version: VERSION, cwd: ctx.cwd,
      sessionDir: ctx.sessionManager.getSessionDir(), sessionFile: ctx.sessionManager.getSessionFile(),
    })}\n`);
  });
  pi.on('session_shutdown', (event) => {
    if (event.reason === 'quit') shared.__pi4obsidianChannel?.socket.destroy();
  });
}
