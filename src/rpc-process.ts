import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export type WireRecord = Record<string, unknown>;
export function object(value: unknown): WireRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as WireRecord : {};
}

// Only LF frames records. readline also splits valid JSON string content at U+2028/2029.
function readJsonl(stream: Readable, receive: (record: WireRecord) => void, fail: (error: Error) => void): void {
  const decoder = new StringDecoder('utf8');
  let tail = '';
  stream.on('data', (chunk: Buffer) => {
    try {
      const text = decoder.write(chunk);
      let start = 0;
      for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
        const line = (tail + text.slice(start, end)).replace(/\r$/, '');
        tail = '';
        start = end + 1;
        if (!line) continue;
        const parsed: unknown = JSON.parse(line);
        if (typeof object(parsed).type !== 'string') throw new Error('Pi 返回无效协议记录。');
        receive(object(parsed));
      }
      tail += text.slice(start);
      if (tail.length > 32 * 1024 * 1024) throw new Error('Pi 协议记录过大。');
    } catch {
      fail(new Error('Pi RPC 协议无效或不兼容，请检查 Pi 版本与扩展的标准输出。'));
    }
  });
  stream.on('end', () => {
    tail += decoder.end();
    if (tail.trim()) fail(new Error('Pi RPC 记录意外中断。'));
  });
}

interface Pending {
  command: string;
  resolve: (value: WireRecord) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class RpcProcess {
  private child?: ChildProcess;
  private pending = new Map<string, Pending>();
  private closing = false;
  private failed = false;
  private closePromise?: Promise<void>;
  private control?: Writable;
  private deadlinesPaused = false;
  private stderrTail = '';
  private nodeMissing = false;

  constructor(private readonly options: {
    executable: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    onEvent: (record: WireRecord) => void;
    onControl: (record: WireRecord) => void;
    onError: (error: Error) => void;
  }) {}

  start(): void {
    const opts: SpawnOptions = { cwd: this.options.cwd, env: this.options.env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true };
    const child = spawn(this.options.executable, this.options.args, opts);
    this.child = child;
    const fail = (error: Error) => this.fail(error);
    child.once('error', () => fail(new Error('无法启动 Pi。请在设置中指定可执行文件，并在终端确认 Pi 可正常运行。')));
    // close follows stdio draining; exit can arrive before the useful Node error.
    child.once('close', (code, signal) => {
      this.stderrTail = '';
      if (!this.closing) fail(new Error(this.nodeMissing
        ? 'Pi 启动失败：Obsidian 的启动环境找不到 Node.js。请确认终端 node --version 可运行，并配置登录 shell 的 PATH；也可完全退出 Obsidian 后从终端启动。'
        : `Pi 已退出（${signal ?? code ?? '未知'}）。请检查 Node.js/PATH、Pi 登录、模型和扩展后重新连接；任务不会自动重发。`));
      this.rejectAll(new Error('Pi 连接已关闭。'));
    });
    child.stdin!.on('error', () => fail(new Error('Pi 输入连接已中断。')));
    // Keep only a bounded tail to classify known startup errors; never expose raw
    // stderr, which can contain credentials or private extension output.
    child.stderr!.on('data', (data: Buffer) => {
      const text = this.stderrTail + data.toString('utf8');
      this.nodeMissing ||= /\bnode(?:js)?['"]?\s*:\s*(?:no such file or directory|not found|command not found)/i.test(text);
      this.stderrTail = text.slice(-128);
    });
    readJsonl(child.stdout!, (record) => this.receive(record), fail);
    const control = child.stdio[3] as Readable & Writable;
    this.control = control;
    control.on('error', () => { if (!this.closing) fail(new Error('Pi 桥接连接已中断。')); });
    control.on('close', () => {
      // On startup failure fd 3 can close before stderr drains. Preserve the more
      // useful Node/exit diagnostic; a live process losing only its bridge fails closed.
      setTimeout(() => {
        if (!this.closing && child.exitCode === null && child.signalCode === null) fail(new Error('Pi 桥接连接已关闭，权限策略不可用，请重新连接。'));
      }, 50).unref();
    });
    readJsonl(control, (record) => {
      if (this.failed || this.closing) return;
      if (record.type === 'permission_response') this.receive({ ...record, type: 'response', command: 'set_permission' });
      else this.options.onControl(record);
    }, fail);
  }

  request(command: string, fields: WireRecord = {}): Promise<WireRecord> {
    if (this.failed || this.closing || !this.child?.stdin || this.child.exitCode !== null) return Promise.reject(new Error('Pi 未连接。'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const pending: Pending = { command, resolve, reject };
      this.pending.set(id, pending);
      this.arm(id, pending);
      const stream = command === 'set_permission' ? this.control! : this.child!.stdin!;
      void this.write(stream, { ...fields, type: command, id }).catch((error: Error) => this.fail(error));
    });
  }

  respond(record: WireRecord, control = false): Promise<void> {
    const stream = control ? this.control : this.child?.stdin;
    return stream ? this.write(stream, record) : Promise.reject(new Error('Pi 未连接。'));
  }

  pauseDeadlines(paused: boolean): void {
    this.deadlinesPaused = paused;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.arm(id, pending);
    }
  }

  get hasLiveChild(): boolean {
    const child = this.child;
    return !!child?.pid && child.exitCode === null && child.signalCode === null;
  }

  close(): Promise<void> {
    return this.closePromise ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    this.closing = true;
    const child = this.child;
    this.rejectAll(new Error('Pi 连接已关闭。'));
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    await new Promise<void>((resolve) => {
      const terminate = setTimeout(() => child.kill('SIGTERM'), 1_500);
      const kill = setTimeout(() => child.kill('SIGKILL'), 3_000);
      child.once('exit', () => { clearTimeout(terminate); clearTimeout(kill); resolve(); });
      child.stdin?.end();
    });
    (child.stdio[3] as Readable | null)?.destroy();
  }

  private write(stream: Writable, record: WireRecord): Promise<void> {
    return new Promise((resolve, reject) => {
      if (stream.destroyed || stream.writableEnded) return reject(new Error('Pi 连接已关闭。'));
      stream.write(`${JSON.stringify(record)}\n`, (error) => error ? reject(new Error('无法向 Pi 发送数据。')) : resolve());
    });
  }

  private arm(id: string, pending: Pending): void {
    if (this.deadlinesPaused && pending.command !== 'set_permission') return;
    pending.timer = setTimeout(() => {
      if (this.pending.has(id)) this.fail(new Error('Pi 响应超时。请重新连接；任务不会自动重发。'));
    }, this.options.timeoutMs);
  }

  private receive(record: WireRecord): void {
    if (this.failed || this.closing) return;
    if (record.type !== 'response') { this.options.onEvent(record); return; }
    if (typeof record.id !== 'string') return;
    const pending = this.pending.get(record.id);
    if (!pending) return;
    if (record.command !== pending.command || typeof record.success !== 'boolean') {
      this.fail(new Error('Pi RPC 响应与请求不匹配。')); return;
    }
    this.pending.delete(record.id);
    clearTimeout(pending.timer);
    if (record.success) pending.resolve(pending.command === 'set_permission' ? record : object(record.data));
    else pending.reject(new Error(typeof record.error === 'string' ? record.error : 'Pi 拒绝了请求。'));
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }

  private fail(error: Error): void {
    if (this.closing || this.failed) return;
    this.failed = true;
    this.rejectAll(error);
    this.options.onError(error);
    void this.close();
  }
}
