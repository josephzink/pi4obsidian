import { realpath, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RpcProcess, object, type WireRecord } from './rpc-process';
import { resolveLaunchEnvironment } from './launch-environment';
import { contextLabel, type ContextLabel, type ContextSnapshot, type ContextSource, type DraftContext } from './note-context';
import { historyPaths, listSessions, readSession, restoredEntries, sessionLocation, type SessionSummary } from './session-history';
import { formatContextPrompt } from './context-prompt';
import { APPROVAL_TIMEOUT_MS, isPermissionMode, POLICY_VERSION, type PermissionMode } from './permission-policy';
import { modelKey, parseModel, parseModels, parseLevels, validText, type ModelSettings } from './model-settings';
import { initialModel, modelScopeError, type ModelPolicy } from './model-policy';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  pending?: boolean;
  historical?: boolean;
  contexts?: ContextLabel[];
}
export interface ToolActivity {
  id: string;
  role: 'tool';
  name: string;
  args: unknown;
  output: string;
  status: 'running' | 'success' | 'error';
  historical?: boolean;
}
export type ChatEntry = ChatMessage | ToolActivity;
export interface ChatDialog {
  id: string;
  source: 'rpc' | 'trust' | 'permission';
  method: 'select' | 'confirm' | 'input' | 'editor';
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}
export interface DialogAnswer { cancelled?: boolean; confirmed?: boolean; value?: string; remember?: boolean }
export interface ChatState {
  phase: 'disconnected' | 'connecting' | 'idle' | 'preparing' | 'running' | 'waiting' | 'stopping' | 'error' | 'closing' | 'switching' | 'configuring';
  permissionMode: PermissionMode;
  configuration?: 'permission' | 'models';
  models: ModelSettings;
  entries: ChatEntry[];
  dialogs: ChatDialog[];
  contexts: DraftContext[];
  sessions: SessionSummary[];
  historyLoading?: boolean;
  historyError?: string;
  sessionFile?: string;
  error?: string;
}
export interface ChatOptions {
  vaultPath: string;
  executablePath?: string;
  bridgePath: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  contextSource?: ContextSource;
  permissionTimeoutMs?: number;
  modelPolicy?: () => ModelPolicy;
}

export class ChatSession {
  private current: ChatState = { phase: 'disconnected', permissionMode: 'pi-default', models: { available: [], levels: [] }, entries: [], dialogs: [], contexts: [], sessions: [] };
  private preparation?: AbortController;
  private selectionKey = '';
  private autoSelectionIds = new Set<string>();
  private dialogTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private listeners = new Set<(state: ChatState) => void>();
  private rpc?: RpcProcess;
  private readyResolve?: (record: WireRecord) => void;
  private readyReject?: (error: Error) => void;
  private assistant?: ChatMessage;
  private blocks = new Map<number, string>();
  private sessionDir = '';
  private startupTimer?: ReturnType<typeof setTimeout>;
  private epoch = 0;
  private closing?: Promise<void>;
  private connected = false;
  private activityVersion = 0;
  private stopping = false;
  private launchAbort?: AbortController;
  private opening?: symbol;
  private historyGeneration = 0;
  private historyRequest?: Promise<void>;
  private changingPermission = false;
  private changingModels = false;
  private observedLevels = new Map<string, string[]>();

  /** Capabilities previously confirmed for this exact model, not a catalog guess. */
  modelLevels(key: string): string[] { return [...(this.observedLevels.get(key) ?? [])]; }

  constructor(private readonly options: ChatOptions) {}

  /** Keep ownership through error/closing, while the child may still be exiting. */
  get ownedSessionFile(): string | undefined {
    return this.rpc?.hasLiveChild ? this.current.sessionFile : undefined;
  }

  get state(): ChatState {
    const state = structuredClone(this.current);
    state.models.scopeError = modelScopeError(state.models.current, this.modelPolicy());
    state.configuration = this.changingPermission ? 'permission' : this.changingModels ? 'models' : undefined;
    if (!['error', 'closing', 'disconnected'].includes(state.phase)) {
      if (this.stopping) state.phase = 'stopping';
      else if (this.changingPermission || this.changingModels) state.phase = 'configuring';
      else if (this.opening && state.phase === 'idle') state.phase = 'switching';
      else if (this.preparation) state.phase = 'preparing';
      else if (state.dialogs.length) state.phase = 'waiting';
    }
    return state;
  }
  subscribe(listener: (state: ChatState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  async connect(executablePath = this.options.executablePath): Promise<void> {
    if (!['disconnected', 'error'].includes(this.current.phase) || this.opening) throw new Error('请先关闭已有 Pi 连接。');
    await this.launch(executablePath);
  }

  refreshSessions(): Promise<void> {
    if (this.historyRequest) return this.historyRequest;
    const generation = ++this.historyGeneration;
    this.current.historyLoading = true;
    this.current.historyError = undefined;
    this.emit();
    return this.historyRequest = (async () => {
      try {
        const sessions = await listSessions(this.options.vaultPath);
        if (generation === this.historyGeneration) this.current.sessions = sessions;
      } catch (error) {
        if (generation === this.historyGeneration) this.current.historyError = this.safeError(error).message;
        throw this.safeError(error);
      } finally {
        if (generation === this.historyGeneration) {
          this.historyRequest = undefined;
          this.current.historyLoading = false;
          this.emit();
        }
      }
    })();
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (!isPermissionMode(mode)) throw new Error('未知权限模式。');
    if (this.state.phase !== 'idle' || !this.connected || !this.rpc) throw new Error('请先停止当前任务并等待空闲，再切换权限模式。');
    if (this.current.permissionMode === mode) return;
    const epoch = this.epoch;
    const rpc = this.rpc;
    this.changingPermission = true;
    this.current.error = undefined;
    this.emit();
    try {
      const state = await rpc.request('get_state');
      if (epoch !== this.epoch) throw new Error('权限切换已取消。');
      if (state.isStreaming || state.isCompacting || Number(state.pendingMessageCount) > 0) throw new Error('Pi 仍在运行，请先停止当前任务。');
      const result = await rpc.request('set_permission', { mode, timeoutMs: this.options.permissionTimeoutMs ?? APPROVAL_TIMEOUT_MS });
      if (epoch !== this.epoch) throw new Error('权限切换已取消。');
      if (result.mode !== mode) throw new Error('Pi 未确认所选权限策略。');
      this.current.permissionMode = mode;
    } catch (error) {
      // An absent/malformed acknowledgement leaves the actual policy uncertain.
      // Disconnect rather than present a potentially more permissive connection as safe.
      if (epoch === this.epoch) { this.fail(new Error(`权限切换失败，已断开：${this.safeError(error).message}`)); await rpc.close(); }
      throw this.safeError(error);
    } finally {
      this.changingPermission = false;
      this.emit();
    }
  }

  private modelPolicy(): ModelPolicy { return this.options.modelPolicy?.() ?? { visibleModels: null, defaultModel: null }; }

  refreshModels(): Promise<void> { return this.configureModels(); }
  setModel(provider: string, id: string): Promise<void> { return this.configureModels({ provider, id }); }
  setThinkingLevel(level: string): Promise<void> { return this.configureModels({ level }); }

  private async configureModels(change?: { provider: string; id: string } | { level: string }, background = false): Promise<void> {
    if (this.state.phase !== 'idle' || !this.connected || !this.rpc) throw new Error('请先停止当前任务并等待空闲，再调整模型或思考等级。');
    const rpc = this.rpc;
    const epoch = this.epoch;
    this.changingModels = true;
    if (!background) this.current.error = undefined;
    this.emit();
    try {
      const state = await this.queryModelSettings(rpc, epoch);
      if (state.isStreaming || state.isCompacting || Number(state.pendingMessageCount) > 0 || this.current.phase !== 'idle' || this.current.dialogs.length) {
        if (state.isStreaming || state.isCompacting || Number(state.pendingMessageCount) > 0) this.current.phase = 'running';
        throw new Error('Pi 仍在运行，请先停止当前任务。');
      }
      if (!change) return;
      let command: string;
      let fields: WireRecord;
      if ('level' in change) {
        if (!this.current.models.levels.includes(change.level)) throw new Error('该思考等级不在 Pi 当前支持的选项中，请刷新后重试。');
        if (change.level === this.current.models.thinkingLevel) return;
        command = 'set_thinking_level'; fields = { level: change.level };
      } else {
        const scopeError = modelScopeError(change, this.modelPolicy());
        if (scopeError) throw new Error(scopeError);
        if (!this.current.models.available.some((model) => modelKey(model) === modelKey(change))) throw new Error('该模型已不可用，请在终端 Pi 检查登录和配置，再刷新列表。');
        if (modelKey(change) === modelKey(this.current.models.current)) return;
        command = 'set_model'; fields = { provider: change.provider, modelId: change.id };
      }
      let failure: unknown;
      try { await rpc.request(command, fields); }
      catch (error) { failure = error; }
      // A failed command may still have changed Pi state through an extension.
      // Never restore an old frontend cache or trust the requested value as effective.
      try { await this.queryModelSettings(rpc, epoch); }
      catch (error) { throw failure ?? error; }
      if (failure) throw failure;
      if ('level' in change && change.level !== this.current.models.thinkingLevel) this.current.models.notice = `Pi 将思考等级调整为 ${this.current.models.thinkingLevel}。`;
      if ('provider' in change && modelKey(change) !== modelKey(this.current.models.current)) this.current.models.notice = 'Pi 最终采用了其他模型，界面已显示实际结果。';
    } catch (error) {
      if (epoch === this.epoch && !['error', 'closing', 'disconnected'].includes(this.current.phase) && !background) this.current.error = `模型设置未完成：${this.safeError(error).message}`;
      throw this.safeError(error);
    } finally {
      this.changingModels = false;
      this.emit();
    }
  }

  private async queryModelSettings(rpc: RpcProcess, epoch: number, initial?: WireRecord): Promise<WireRecord> {
    let confirmed = false;
    const applyState = (state: WireRecord) => {
      if (epoch !== this.epoch) throw new Error('模型查询已取消。');
      this.current.models = {
        current: parseModel(state.model), thinkingLevel: validText(state.thinkingLevel) ? state.thinkingLevel : undefined,
        available: [], levels: [],
      };
    };
    try {
      let state = initial ?? await rpc.request('get_state');
      // Bind the capability snapshot to a stable model, without guessing levels
      // from its name, provider or reasoning flag. Retry once if an extension changed it.
      for (let attempt = 0; attempt < 2; attempt++) {
        applyState(state);
        const key = modelKey(this.current.models.current);
        const [models, levels] = await Promise.allSettled([rpc.request('get_available_models'), rpc.request('get_available_thinking_levels')]);
        state = await rpc.request('get_state');
        applyState(state);
        if (key !== modelKey(this.current.models.current)) continue;
        confirmed = true;
        const errors: string[] = [];
        if (!this.current.models.current) errors.push('Pi 当前未选择模型，请在终端检查配置后刷新。');
        try {
          if (models.status === 'rejected') throw models.reason;
          this.current.models.available = parseModels(models.value.models);
          if (!this.current.models.available.length) errors.push('Pi 没有报告可用模型，请在终端登录或配置后刷新。');
        } catch (error) { errors.push(`无法查询 Pi 可用模型：${this.safeError(error).message}`); }
        try {
          if (levels.status === 'rejected') throw levels.reason;
          this.current.models.levels = parseLevels(levels.value.levels);
          if (!this.current.models.thinkingLevel || !this.current.models.levels.includes(this.current.models.thinkingLevel)) throw new Error('Pi 的当前思考等级与能力列表不一致，请刷新或检查版本。');
        } catch (error) { this.current.models.levels = []; errors.push(`无法查询 Pi 思考等级：${this.safeError(error).message}`); }
        if (key) {
          if (this.current.models.levels.length) this.observedLevels.set(key, this.current.models.levels);
          else this.observedLevels.delete(key);
        }
        if (errors.length) throw new Error(errors.join('\n'));
        return state;
      }
      throw new Error('Pi 在查询期间更换了模型，无法确认支持等级，请等待空闲后刷新。');
    } catch (error) {
      if (epoch === this.epoch) {
        this.current.models.uncertain = !confirmed;
        const message = this.safeError(error).message;
        this.current.models.error = confirmed ? message : `无法确认 Pi 当前模型状态，请刷新模型或重新连接；当前显示最后一次报告值。\n${message}`;
      }
      throw this.safeError(error);
    }
  }

  newSession(executablePath = this.options.executablePath): Promise<void> { return this.openSession(undefined, executablePath); }
  restoreSession(file: string, executablePath = this.options.executablePath): Promise<void> { return this.openSession(file, executablePath); }

  private async openSession(file: string | undefined, executablePath: string | undefined): Promise<void> {
    const previous = this.state.phase;
    const previousFile = this.current.sessionFile;
    if (!['idle', 'disconnected', 'error'].includes(previous) || this.opening) throw new Error('请先停止当前任务并等待空闲，再新建或恢复会话。');
    const opening = this.opening = Symbol('open-session');
    this.current.phase = 'switching';
    this.current.error = undefined;
    this.emit();
    let closedOld = false;
    try {
      if (file !== undefined) await readSession(this.options.vaultPath, file);
      if (this.opening !== opening) throw new Error('会话切换已取消。');
      if (this.connected && this.rpc) {
        const state = await this.rpc.request('get_state');
        if (state.isStreaming || state.isCompacting || Number(state.pendingMessageCount) > 0) {
          this.current.phase = 'running';
          throw new Error('Pi 仍在运行，请先停止当前任务。');
        }
      }
      if (this.opening !== opening || this.current.phase !== 'switching') throw new Error('会话切换已取消，Pi 不再空闲。');
      ++this.epoch;
      await this.rpc?.close();
      this.connected = false;
      closedOld = true;
      if (this.opening !== opening) throw new Error('会话切换已取消。');
      this.current.contexts = [];
      this.autoSelectionIds.clear();
      await this.launch(executablePath, file);
      if (file === undefined && this.current.sessionFile === previousFile) {
        const error = new Error('Pi 未创建独立会话，已断开；请检查 Pi 版本后重试。');
        this.fail(error);
        await this.rpc?.close();
        throw error;
      }
    } catch (error) {
      if (this.opening === opening && this.current.phase === 'switching') {
        this.current.phase = closedOld || previous === 'disconnected' ? 'error' : previous;
        this.current.error = this.safeError(error).message;
      }
      throw this.safeError(error);
    } finally {
      if (this.opening === opening) { this.opening = undefined; this.emit(); }
    }
  }

  private async launch(executablePath: string | undefined, resumeFile?: string): Promise<void> {
    const epoch = ++this.epoch;
    const launchAbort = this.launchAbort = new AbortController();
    const policy = this.modelPolicy();
    this.current = { ...this.current, phase: 'connecting', permissionMode: 'pi-default', models: { available: [], levels: [] }, entries: [], dialogs: [], error: undefined };
    this.assistant = undefined;
    this.blocks.clear();
    this.emit();
    let ownedRpc: RpcProcess | undefined;
    try {
      await this.rpc?.close();
      if (epoch !== this.epoch) throw new Error('连接已取消。');
      // Only stop advertising the old path after its writer has exited.
      this.current.sessionFile = undefined;
      const { cwd, directory } = await historyPaths(this.options.vaultPath, true);
      this.sessionDir = directory;
      const env = await resolveLaunchEnvironment(this.options.env ?? process.env, launchAbort.signal);
      const executable = await findPi(executablePath, env);
      try { await access(this.options.bridgePath, constants.R_OK); }
      catch { throw new Error('缺少 Pi 桥接文件。请将构建产物的全部文件复制到插件目录。'); }
      if (resumeFile !== undefined) await readSession(this.options.vaultPath, resumeFile);
      if (epoch !== this.epoch) throw new Error('连接已取消。');
      const ready = new Promise<WireRecord>((resolveReady, rejectReady) => {
        this.readyResolve = resolveReady;
        this.readyReject = rejectReady;
        this.startupTimer = setTimeout(() => this.fail(new Error('Pi 启动超时。请确认使用兼容的 Pi 1.7.x 和插件桥接文件。')), this.options.timeoutMs ?? 45_000);
      });
      // Keep an early spawn exception from leaving a separate unhandled readiness rejection.
      void ready.catch(() => {});
      const rpc = this.rpc = ownedRpc = new RpcProcess({
        executable, args: ['--mode', 'rpc', '--session-dir', this.sessionDir, '--extension', this.options.bridgePath, ...(resumeFile ? ['--session', resumeFile] : [])], cwd, env,
        timeoutMs: this.options.timeoutMs ?? 45_000,
        onEvent: (record) => { if (epoch === this.epoch) this.handleEvent(record); },
        onControl: (record) => {
          if (epoch !== this.epoch) return;
          if (record.type === 'ready') {
            if (this.readyResolve) this.readyResolve(record);
            else this.fail(new Error('Pi 运行时已更换，权限策略不再确认；请重新连接或从列表恢复。'));
          }
          if (record.type === 'permission_lost') this.fail(new Error('Pi 权限策略已失效，已断开；请重新连接。'));
          if (record.type === 'permission_request' && typeof record.id === 'string') {
            if (this.current.permissionMode !== 'confirm' || !this.connected || this.stopping || this.changingPermission || this.current.phase === 'closing' || typeof record.args !== 'string' || typeof record.toolName !== 'string') {
              void this.rpc?.respond({ type: 'permission_answer', id: record.id, approved: false }, true).catch((error: unknown) => this.fail(asError(error)));
            } else this.addDialog({
              id: record.id, source: 'permission', method: 'confirm', title: `批准工具调用：${record.toolName}`,
              message: `调用：${String(record.toolCallId)}${record.parentToolCallId ? `\n父调用：${String(record.parentToolCallId)}` : ''}\n仅批准本次调用；超时自动拒绝。\n${record.args}`,
            }, this.options.permissionTimeoutMs ?? APPROVAL_TIMEOUT_MS);
          }
          if (record.type === 'permission_dismissed' && typeof record.id === 'string') this.removeDialog(record.id, 'permission');
          if (record.type === 'trust_request' && typeof record.id === 'string') this.addDialog({
            id: record.id, source: 'trust', method: 'confirm', title: '是否信任此 Vault 的 Pi 资源？',
            message: `${String(record.cwd)}\n允许加载本地配置、Skills 与可执行扩展。拒绝只跳过受信任控制的项目资源，不限制 Pi 工具的系统权限。`,
          });
        },
        onError: (error) => { if (epoch === this.epoch) this.fail(error); },
      });
      rpc.start();
      const bridge = await ready;
      if (epoch !== this.epoch) throw new Error('连接已取消。');
      this.readyResolve = undefined;
      this.readyReject = undefined;
      clearTimeout(this.startupTimer);
      if (typeof bridge.version !== 'string' || !/^1\.7\./.test(bridge.version)) throw new Error('当前仅验证 Pi 1.7.x RPC 协议，请使用兼容版本。');
      if (bridge.policyVersion !== POLICY_VERSION || bridge.permissionMode !== 'pi-default') throw new Error('Pi 权限桥接不兼容。请一并更新插件与 pi-bridge.mjs 后重试。');
      if (await realpath(String(bridge.cwd)) !== cwd || await realpath(String(bridge.sessionDir)) !== this.sessionDir) throw new Error('Pi 工作目录或历史目录与当前 Vault 不符。');
      const activityVersion = this.activityVersion;
      let state = await rpc.request('get_state');
      const sessionFile = await sessionLocation(this.options.vaultPath, state.sessionFile, resumeFile === undefined);
      if (resumeFile !== undefined) {
        if (sessionFile !== resumeFile) throw new Error('Pi 未打开所选会话；已断开，未转向其他历史。');
        await readSession(this.options.vaultPath, resumeFile);
        const records = await rpc.request('get_entries');
        if (epoch !== this.epoch) throw new Error('连接已取消。');
        this.current.entries = [...restoredEntries(records.entries, records.leafId), ...this.current.entries];
      }
      if (!state.model && !policy.defaultModel && policy.visibleModels === null) throw new Error('Pi 没有可用模型。请先在终端登录并配置模型，再重新连接。');
      if (epoch !== this.epoch) throw new Error('连接已取消。');
      try { state = await this.queryModelSettings(rpc, epoch, state); }
      catch (error) {
        // Missing optional model RPC capabilities must not break the existing chat.
        // Transport/protocol failures, however, already invalidated the connection.
        if (epoch !== this.epoch || this.current.phase === 'error') throw error;
      }
      if (resumeFile === undefined) {
        state = await this.initializeModel(rpc, epoch, state, policy);
        if (policy.defaultModel && policy.defaultEffort) state = await this.initializeEffort(rpc, epoch, policy.defaultModel, policy.defaultEffort);
      }
      if (!this.current.models.current) throw new Error('Pi 没有可用模型。请先在终端登录并配置模型，再重新连接。');
      if (epoch !== this.epoch) throw new Error('连接已取消。');
      if (this.current.phase === 'error') throw new Error(this.current.error ?? 'Pi 连接已失效。');
      this.current.sessionFile = sessionFile;
      this.connected = true;
      if (activityVersion === this.activityVersion) this.current.phase = state.isStreaming || state.isCompacting ? 'running' : 'idle';
      this.emit();
    } catch (error) {
      if (epoch === this.epoch) this.fail(asError(error));
      await ownedRpc?.close();
      throw this.safeError(error);
    } finally {
      if (this.launchAbort === launchAbort) this.launchAbort = undefined;
    }
  }

  private async initializeModel(rpc: RpcProcess, epoch: number, state: WireRecord, policy: ModelPolicy): Promise<WireRecord> {
    if (!policy.defaultModel && policy.visibleModels === null) return state;
    const target = initialModel(this.current.models, policy);
    if (this.current.models.uncertain) throw new Error('无法确认 Pi 模型状态，未应用插件默认模型，请重新连接。');
    if (modelKey(target) === modelKey(this.current.models.current)) return state;
    state = await rpc.request('get_state');
    if (epoch !== this.epoch) throw new Error('连接已取消。');
    if (state.isStreaming || state.isCompacting || Number(state.pendingMessageCount) > 0 || this.current.phase === 'running' || this.current.dialogs.length) throw new Error('Pi 仍在运行，不能应用插件默认模型，请停止后重新连接。');
    let failure: unknown;
    try { await rpc.request('set_model', { provider: target.provider, modelId: target.id }); }
    catch (error) { failure = error; }
    try { state = await this.queryModelSettings(rpc, epoch); }
    catch (error) {
      // Optional effort RPC failure is tolerable only if the model is confirmed.
      if (failure || this.current.models.uncertain || !this.current.models.current) throw failure ?? error;
      state = await rpc.request('get_state');
      if (modelKey(parseModel(state.model)) !== modelKey(this.current.models.current)) throw new Error('默认模型确认期间 Pi 状态已变化，请重新连接。');
    }
    if (failure) throw failure;
    if (epoch !== this.epoch) throw new Error('连接已取消。');
    if (modelKey(target) !== modelKey(this.current.models.current)) throw new Error('Pi 未采用插件选择的默认模型，已断开；请检查设置后重新连接。');
    return state;
  }

  private async initializeEffort(rpc: RpcProcess, epoch: number, target: string, level: string): Promise<WireRecord> {
    const state = await rpc.request('get_state');
    if (epoch !== this.epoch) throw new Error('连接已取消。');
    if (this.current.models.uncertain || modelKey(this.current.models.current) !== target || modelKey(parseModel(state.model)) !== target) {
      throw new Error('无法确认插件默认模型，未应用默认 effort。');
    }
    if (!this.current.models.levels.includes(level)) {
      throw new Error('Pi 未确认默认模型支持此 effort，请在插件设置中重新选择或清除默认档位。');
    }
    if (state.thinkingLevel === level) {
      this.current.models.thinkingLevel = level;
      return state;
    }
    if (state.isStreaming || state.isCompacting || Number(state.pendingMessageCount) > 0 || this.current.phase === 'running' || this.current.dialogs.length) {
      throw new Error('Pi 仍在运行，不能应用默认 effort，请停止后重新连接。');
    }
    try { await rpc.request('set_thinking_level', { level }); }
    catch (error) {
      // Pi or an extension may have changed state even when the command failed.
      if (epoch !== this.epoch) throw error;
      await this.queryModelSettings(rpc, epoch).catch(() => {});
      throw new Error(`应用默认 effort 失败：${this.safeError(error).message}`);
    }
    const confirmed = await this.queryModelSettings(rpc, epoch);
    if (modelKey(this.current.models.current) !== target || this.current.models.thinkingLevel !== level) {
      throw new Error('Pi 未应用插件默认 effort，已断开；请在插件设置中检查或清除默认档位。');
    }
    return confirmed;
  }

  searchContextPaths(query: string): string[] {
    const terms = query.trim().toLowerCase().split(/\s+/);
    const source = this.options.contextSource;
    const paths = source ? [...source.listNotes(), ...source.listDirectories().map((path) => `${path}/`)] : [];
    return paths.filter((path) => terms.every((term) => path.toLowerCase().includes(term))).sort();
  }

  addContextPath(path: string): void {
    if (!path.endsWith('/')) { this.addNote(path); return; }
    this.checkContextEditable();
    path = path.slice(0, -1);
    this.requireDirectory(path);
    if (!this.current.contexts.some((item) => item.kind === 'directory' && item.path === path)) {
      this.current.contexts.push({ id: randomUUID(), kind: 'directory', path });
      this.emit();
    }
  }

  /** The latest non-empty editor selection is a sendable snapshot, not a confirmation preview. */
  syncEditorSelection(): void {
    if (this.preparation || this.opening || this.changingModels || this.current.phase === 'closing') return;
    const source = this.options.contextSource;
    const note = source?.activeNote();
    const selections = note?.selections.filter(({ text }) => text.trim()) ?? [];
    const selected = note && selections.length && source?.listNotes().includes(note.path) ? { path: note.path, selections } : undefined;
    const key = selected ? JSON.stringify(selected) : '';
    if (key === this.selectionKey) return;
    this.selectionKey = key;
    // Keep the snapshot on blur/caret collapse. A new non-empty selection replaces the old group.
    if (!selected) return;
    this.current.contexts = this.current.contexts.filter(({ id }) => !this.autoSelectionIds.has(id));
    this.autoSelectionIds.clear();
    for (const { lines, text } of selected.selections) {
      const id = randomUUID();
      this.current.contexts.push({ id, kind: 'selection', path: selected.path, lines, text });
      this.autoSelectionIds.add(id);
    }
    this.emit();
  }

  addNote(path: string): void {
    this.checkContextEditable();
    this.requireNote(path);
    if (!this.current.contexts.some((item) => item.kind === 'note' && item.path === path)) {
      this.current.contexts.push({ id: randomUUID(), kind: 'note', path });
      this.emit();
    }
  }

  removeContext(id: string): void {
    this.checkContextEditable();
    this.current.contexts = this.current.contexts.filter((item) => item.id !== id);
    this.autoSelectionIds.delete(id);
    this.emit();
  }

  clearContexts(): void {
    this.checkContextEditable();
    this.current.contexts = [];
    this.autoSelectionIds.clear();
    this.selectionKey = '';
    this.emit();
  }

  private checkContextEditable(): void {
    if (this.preparation) throw new Error('正在准备上下文；请先停止再修改。');
    if (this.opening || this.changingPermission || this.changingModels) throw new Error('正在调整会话设置，请等待完成。');
  }

  async send(text: string): Promise<void> {
    const rpc = this.rpc;
    if (this.state.phase !== 'idle' || !rpc) throw new Error('Pi 尚未空闲，请先连接或停止当前任务。');
    if (this.current.models.uncertain) throw new Error('Pi 模型状态尚未确认，请先刷新模型设置或重新连接；任务未发送。');
    if (!this.current.models.current) throw new Error('Pi 当前未选择模型，请刷新模型设置或在终端检查配置；任务未发送。');
    const scopeError = modelScopeError(this.current.models.current, this.modelPolicy());
    if (scopeError) throw new Error(`${scopeError}任务未发送。`);
    if (!text.trim()) return;
    this.syncEditorSelection();
    const epoch = this.epoch;
    const contexts = [...this.current.contexts];
    if (contexts.length && text.trimStart().startsWith('/')) {
      throw new Error('带笔记上下文时请使用普通任务文本。要执行 Pi 的 / 命令，请先移除上下文。');
    }
    const labels = contexts.map((item): ContextLabel => item.kind === 'selection'
      ? { kind: item.kind, path: item.path, lines: item.lines }
      : { kind: item.kind, path: item.path });
    let message = text;
    if (contexts.length) {
      const preparation = this.preparation = new AbortController();
      this.current.error = undefined;
      this.emit();
      let materials: ContextSnapshot[];
      try {
        materials = await this.prepareContexts(contexts, preparation.signal);
        if (preparation.signal.aborted || epoch !== this.epoch) throw new Error('已取消准备上下文，任务未发送。');
        this.preparation = undefined;
        if (this.state.phase !== 'idle') throw new Error('未发送任务：Pi 已不再空闲。');
      } catch (error) {
        if (!preparation.signal.aborted && epoch === this.epoch) {
          this.preparation = undefined;
          this.current.error = asError(error).message;
          this.emit();
        }
        throw error;
      }
      message = formatContextPrompt(text, materials);
    }
    // Settings may have changed while attached notes were being read.
    const finalScopeError = modelScopeError(this.current.models.current, this.modelPolicy());
    if (finalScopeError) {
      this.current.error = `${finalScopeError}任务未发送。`;
      this.emit();
      throw new Error(this.current.error);
    }
    this.current.entries.push({ id: randomUUID(), role: 'user', text, ...(labels.length ? { contexts: labels } : {}) });
    this.current.phase = 'running';
    this.current.error = undefined;
    this.emit();
    try {
      const response = await rpc.request('prompt', { message });
      if (epoch !== this.epoch) return;
      if (contexts.length) {
        const sent = new Set(contexts.map(({ id }) => id));
        this.current.contexts = this.current.contexts.filter(({ id }) => !sent.has(id));
        for (const id of sent) this.autoSelectionIds.delete(id);
        this.emit();
      }
      if (response.disposition === 'handled') {
        const state = await rpc.request('get_state');
        if (epoch !== this.epoch) return;
        this.current.phase = state.isStreaming || state.isCompacting ? 'running' : 'idle';
        if (this.state.phase === 'idle') await this.configureModels(undefined, true).catch(() => {});
        this.emit();
      }
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (!['error', 'closing', 'disconnected'].includes(this.current.phase)) this.current.phase = 'idle';
      const safe = this.safeError(error);
      this.current.error = safe.message;
      if (this.connected && this.state.phase === 'idle') await this.configureModels(undefined, true).catch(() => {});
      this.emit();
      throw safe;
    }
  }

  private requireNote(path: string): ContextSource {
    const source = this.options.contextSource;
    if (!source?.listNotes().includes(path)) throw new Error(`不是当前 Vault 中可用的笔记：${path}`);
    return source;
  }

  private requireDirectory(path: string): ContextSource {
    const source = this.options.contextSource;
    if (!source?.listDirectories().includes(path)) throw new Error(`不是当前 Vault 中可用的目录：${path}/`);
    return source;
  }

  private prepareContexts(items: DraftContext[], signal: AbortSignal): Promise<ContextSnapshot[]> {
    const cancelledError = () => new Error('已取消准备上下文，任务未发送。');
    if (signal.aborted) return Promise.reject(cancelledError());
    const cancelled = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(cancelledError()), { once: true }));
    const snapshots = Promise.all(items.map(async (item): Promise<ContextSnapshot> => {
      const { kind, path } = item;
      try {
        if (kind === 'directory') {
          await this.requireDirectory(path).checkDirectory(path);
          return { kind, path };
        }
        const note = await this.requireNote(path).readNote(path, kind);
        return item.kind === 'note' ? { kind: item.kind, path, text: note } : { kind: item.kind, path, lines: item.lines, text: item.text };
      } catch {
        throw new Error(`未发送任务：无法读取 ${contextLabel(item)}。请检查文件，或移除该上下文后重试。`);
      }
    }));
    return Promise.race([snapshots, cancelled]);
  }

  private cancelPreparation(): void {
    this.preparation?.abort();
    this.preparation = undefined;
  }

  async stop(): Promise<void> {
    if (this.preparation) {
      this.cancelPreparation();
      this.emit();
      return;
    }
    if (!this.rpc || !this.connected || !['running', 'waiting'].includes(this.state.phase)) return;
    const epoch = this.epoch;
    const rpc = this.rpc;
    this.stopping = true;
    this.current.phase = 'stopping'; this.emit();
    try {
      await this.cancelDialogs();
      await rpc.request('clear_queue');
      await rpc.request('abort');
    } catch (error) {
      if (epoch === this.epoch) { this.fail(this.safeError(error)); await rpc.close(); throw this.safeError(error); }
    } finally {
      this.stopping = false;
      if (epoch === this.epoch && !['error', 'closing', 'disconnected'].includes(this.current.phase)) this.current.phase = 'idle';
      if (epoch === this.epoch && this.connected && this.state.phase === 'idle') await this.configureModels(undefined, true).catch(() => {});
      this.emit();
    }
  }

  async respond(id: string, answer: DialogAnswer): Promise<void> {
    const dialog = this.current.dialogs.find((item) => item.id === id);
    if (!dialog || !this.rpc) return;
    if (!answer.cancelled) {
      if (dialog.method === 'confirm' && typeof answer.confirmed !== 'boolean') throw new Error('需要明确确认或拒绝。');
      if (dialog.method !== 'confirm' && typeof answer.value !== 'string') throw new Error('需要输入或取消。');
      if (dialog.method === 'select' && !dialog.options?.includes(answer.value!)) throw new Error('选项无效。');
    }
    if (dialog.source === 'trust') {
      await this.rpc.respond({ type: 'trust_response', id, trusted: answer.cancelled ? false : answer.confirmed === true, remember: !answer.cancelled && answer.remember === true }, true);
    } else if (dialog.source === 'permission') {
      await this.rpc.respond({ type: 'permission_answer', id, approved: !answer.cancelled && answer.confirmed === true }, true);
    } else {
      const response = answer.cancelled ? { cancelled: true } : dialog.method === 'confirm' ? { confirmed: answer.confirmed } : { value: answer.value };
      await this.rpc.respond({ type: 'extension_ui_response', id, ...response });
    }
    this.removeDialog(id, dialog.source);
    if (!this.current.dialogs.length && this.current.phase === 'connecting' && this.readyResolve) {
      this.startupTimer = setTimeout(() => this.fail(new Error('Pi 启动超时。')), this.options.timeoutMs ?? 45_000);
    }
    this.emit();
  }

  async drainFailedConnection(): Promise<void> {
    if (this.current.phase === 'error') await this.rpc?.close();
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    ++this.epoch;
    this.opening = undefined;
    ++this.historyGeneration;
    this.historyRequest = undefined;
    this.current.historyLoading = false;
    this.cancelPreparation();
    this.launchAbort?.abort();
    this.launchAbort = undefined;
    this.current.phase = 'closing'; this.emit();
    clearTimeout(this.startupTimer);
    this.readyReject?.(new Error('Pi 连接已关闭。'));
    return this.closing = this.shutdown().finally(() => { this.closing = undefined; });
  }

  private async shutdown(): Promise<void> {
    const rpc = this.rpc;
    const deadline = setTimeout(() => { void rpc?.close(); }, 1_500);
    try {
      await this.cancelDialogs();
      if (this.connected && rpc) {
        await rpc.request('clear_queue');
        await rpc.request('abort');
      }
    } catch { /* Closing is bounded; the process is terminated if it cannot cooperate. */ }
    finally { clearTimeout(deadline); }
    await rpc?.close();
    this.connected = false;
    for (const timer of this.dialogTimers.values()) clearTimeout(timer);
    this.dialogTimers.clear();
    this.current.dialogs = [];
    this.interruptActivity('连接已关闭，工具结果未确认，请检查实际文件。');
    this.current.phase = 'disconnected'; this.emit();
  }

  private removeDialog(id: string, source: ChatDialog['source']): void {
    if (!this.current.dialogs.some((dialog) => dialog.id === id && dialog.source === source)) return;
    clearTimeout(this.dialogTimers.get(id));
    this.dialogTimers.delete(id);
    this.current.dialogs = this.current.dialogs.filter((dialog) => dialog.id !== id);
    this.rpc?.pauseDeadlines(this.current.dialogs.length > 0);
    this.emit();
  }

  private addDialog(dialog: ChatDialog, timeout?: number): void {
    if (this.current.dialogs.some((item) => item.id === dialog.id)) return;
    clearTimeout(this.startupTimer);
    this.current.dialogs.push(dialog);
    this.rpc?.pauseDeadlines(true);
    if (timeout && Number.isFinite(timeout) && timeout > 0) this.dialogTimers.set(dialog.id, setTimeout(() => {
      void this.respond(dialog.id, { cancelled: true }).catch((error: unknown) => this.fail(asError(error)));
    }, timeout));
    this.emit();
  }

  private async cancelDialogs(): Promise<void> {
    await Promise.all(this.current.dialogs.map((dialog) => this.respond(dialog.id, { cancelled: true }).catch(() => {})));
  }

  private handleEvent(record: WireRecord): void {
    if (record.type === 'extension_ui_request') {
      if (record.method === 'notify' && typeof record.message === 'string') {
        this.current.entries.push({ id: randomUUID(), role: 'notice', text: record.message });
      } else if (['select', 'confirm', 'input', 'editor'].includes(String(record.method)) && typeof record.id === 'string') {
        this.addDialog({
          id: record.id, source: 'rpc', method: record.method as ChatDialog['method'], title: String(record.title ?? 'Pi'),
          message: typeof record.message === 'string' ? record.message : undefined,
          options: Array.isArray(record.options) ? record.options.filter((item): item is string => typeof item === 'string') : undefined,
          placeholder: typeof record.placeholder === 'string' ? record.placeholder : undefined,
          prefill: typeof record.prefill === 'string' ? record.prefill : undefined,
        }, typeof record.timeout === 'number' ? record.timeout : undefined);
      }
      this.emit(); return;
    }
    if (record.type === 'thinking_level_changed' && this.connected && this.state.phase === 'idle') void this.configureModels(undefined, true).catch(() => {});
    const message = object(record.message);
    if (record.type === 'agent_start') {
      this.activityVersion++;
      this.current.phase = 'running';
      this.current.error = undefined;
    }
    if (record.type === 'message_start' && message.role === 'assistant') {
      this.assistant = { id: randomUUID(), role: 'assistant', text: '', pending: true };
      this.blocks.clear();
      this.current.entries.push(this.assistant);
    }
    if (record.type === 'message_update' && this.assistant) {
      const update = object(record.assistantMessageEvent);
      const index = typeof update.contentIndex === 'number' ? update.contentIndex : 0;
      if (update.type === 'text_delta' && typeof update.delta === 'string') this.blocks.set(index, (this.blocks.get(index) ?? '') + update.delta);
      if (update.type === 'text_end' && typeof update.content === 'string') this.blocks.set(index, update.content);
      this.assistant.text = [...this.blocks].sort(([a], [b]) => a - b).map(([, text]) => text).join('\n');
    }
    if (record.type === 'message_end' && message.role === 'assistant' && this.assistant) {
      this.assistant.text = textContent(message.content);
      this.assistant.pending = false;
      if (typeof message.errorMessage === 'string') this.current.error = this.safeError(new Error(message.errorMessage)).message;
      this.assistant = undefined;
    }
    if (record.type === 'tool_execution_start' && typeof record.toolCallId === 'string') {
      this.current.entries.push({ id: record.toolCallId, role: 'tool', name: String(record.toolName ?? 'tool'), args: record.args, output: '', status: 'running' });
    }
    if (record.type === 'tool_execution_update' || record.type === 'tool_execution_end') {
      const tool = this.current.entries.find((entry): entry is ToolActivity => entry.role === 'tool' && entry.id === record.toolCallId);
      if (tool) {
        const result = object(record.type === 'tool_execution_end' ? record.result : record.partialResult);
        tool.output = textContent(result.content);
        if (record.type === 'tool_execution_end') tool.status = record.isError ? 'error' : 'success';
      }
    }
    if (record.type === 'agent_settled') {
      this.activityVersion++;
      this.current.phase = 'idle';
      if (this.connected && this.state.phase === 'idle') void this.configureModels(undefined, true).catch(() => {});
    }
    this.emit();
  }

  private fail(error: Error): void {
    this.cancelPreparation();
    this.connected = false;
    clearTimeout(this.startupTimer);
    for (const timer of this.dialogTimers.values()) clearTimeout(timer);
    this.dialogTimers.clear();
    this.current.dialogs = [];
    this.readyReject?.(this.safeError(error));
    this.readyReject = undefined;
    this.readyResolve = undefined;
    this.current.error = this.safeError(error).message;
    this.interruptActivity('Pi 连接中断，工具结果未确认。');
    this.current.phase = 'error';
    const rpc = this.rpc;
    const owned = this.ownedSessionFile;
    this.emit();
    void rpc?.close().then(() => { if (owned && rpc === this.rpc) this.emit(); });
  }
  private interruptActivity(reason: string): void {
    for (const entry of this.current.entries) {
      if (entry.role === 'tool' && entry.status === 'running') {
        entry.status = 'error';
        entry.output = [entry.output, reason].filter(Boolean).join('\n');
      } else if (entry.role === 'assistant') entry.pending = false;
    }
    this.assistant = undefined;
  }
  private safeError(error: unknown): Error {
    let text = asError(error).message;
    for (const [key, value] of Object.entries(this.options.env ?? process.env)) {
      if (/(key|token|secret|password|credential)/i.test(key) && value && value.length >= 6) text = text.replaceAll(value, '[已隐藏]');
    }
    text = text.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [已隐藏]').replace(/\bsk-[\w-]{10,}/g, '[已隐藏]');
    return new Error(text.slice(0, 4_000));
  }
  private emit(): void { for (const listener of this.listeners) listener(this.state); }
}

function asError(error: unknown): Error { return error instanceof Error ? error : new Error('Pi 操作失败。'); }
function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter((part) => object(part).type === 'text').map((part) => String(object(part).text ?? '')).join('\n') : '';
}
async function findPi(configured: string | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  const home = env.HOME ?? homedir();
  const path = configured?.trim().replace(/^~(?=\/)/, home);
  if (path && !isAbsolute(path)) throw new Error('请在设置中填写 Pi 可执行文件的绝对路径，不要填写 shell 命令。');
  const candidates = path ? [path] : [
    ...(env.PATH ?? '').split(delimiter).filter(isAbsolute).map((dir) => join(dir, 'pi')),
    join(home, '.pi', 'agent', 'bin', 'pi'), '/opt/homebrew/bin/pi', '/usr/local/bin/pi',
  ];
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* Try next executable, never invoke a shell. */ }
  }
  throw new Error('找不到 Pi。请自行安装并登录 Pi，然后在插件设置中指定可执行文件的绝对路径。');
}
