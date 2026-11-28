import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatSession, type ChatOptions } from '../src/chat-session';
import { readVaultNote, type ContextSource } from '../src/note-context';

let vault: string;
let chat: ChatSession;

beforeEach(async () => {
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi4obsidian-test-')));
  chat = createChat();
});
function createChat(extra: Partial<ChatOptions> = {}): ChatSession {
  return new ChatSession({
    vaultPath: vault,
    executablePath: fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url)),
    bridgePath: fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url)),
    ...extra,
    env: { PATH: process.env.PATH, HOME: vault, ...extra.env },
  });
}
afterEach(async () => {
  await chat?.close();
  await rm(vault, { recursive: true, force: true });
});

describe('显式笔记上下文', () => {
  let paths: string[];
  let active: ReturnType<ContextSource['activeNote']>;
  let buffers: Map<string, string>;
  let source: ContextSource;

  beforeEach(async () => {
    paths = ['甲/同名.md', '乙/同名.md', '不发送.md'];
    for (const path of paths) {
      const fullPath = join(vault, path);
      await mkdir(join(fullPath, '..'), { recursive: true });
      await writeFile(fullPath, `磁盘原文：${path}`);
    }
    active = undefined;
    buffers = new Map();
    source = {
      listNotes: () => paths,
      activeNote: () => active,
      readNote: (path, kind) => readVaultNote(vault, path, kind, buffers.get(path)),
    };
    chat = createChat({ contextSource: source });
  });

  async function receivedPrompts(): Promise<string[]> {
    const history = await readFile(chat.state.sessionFile!, 'utf8');
    return history.trimEnd().split('\n').map((line) => JSON.parse(line)).filter((row) => row.type === 'message').map((row) => row.message.content);
  }

  it('用完整路径区分搜索结果；提交最新正文、明确选中的原文，不携带移除或未添加的笔记', async () => {
    await chat.connect();
    expect(chat.searchNotes('同名')).toEqual(['乙/同名.md', '甲/同名.md']);
    expect(chat.searchNotes('乙 同名')).toEqual(['乙/同名.md']);
    active = { path: paths[0]!, selections: [{ lines: '2–3', text: '原选区 🌱\n```' }] };
    chat.addCurrentNote();
    chat.addSelection();
    chat.addNote(paths[1]!);
    chat.addNote(paths[2]!);
    chat.removeContext(chat.state.contexts.find((item) => item.path === paths[2])!.id);
    expect(chat.state.contexts.map(({ kind, path }) => [kind, path])).toEqual([
      ['note', paths[0]], ['selection', paths[0]], ['note', paths[1]],
    ]);
    active = { path: paths[2]!, selections: [] };
    buffers.set(paths[0]!, '未保存的新正文');
    await writeFile(join(vault, paths[1]!), '发送前已修改');
    await chat.send('请比较两篇笔记');
    buffers.set(paths[0]!, '发送后再次修改');
    await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
    expect(chat.state.contexts).toEqual([]);
    await chat.send('这次不带上下文');
    const [withContext, plain] = await receivedPrompts();
    expect(withContext).toContain('请比较两篇笔记');
    expect(JSON.parse(withContext!.slice(withContext!.indexOf('\n[')))).toEqual([
      { kind: 'note', path: paths[0], text: '未保存的新正文' },
      { kind: 'selection', path: paths[0], lines: '2–3', text: '原选区 🌱\n```' },
      { kind: 'note', path: paths[1], text: '发送前已修改' },
    ]);
    expect(plain).toBe('这次不带上下文');
    expect(await readFile(join(vault, paths[0]!), 'utf8')).toBe(`磁盘原文：${paths[0]}`);
  });

  it('编辑器选区自动预览但不隐式发送；切换后可确认预览中的原文', async () => {
    await chat.connect();
    active = { path: paths[0]!, selections: [{ lines: '2–3', text: '自动预览原文' }] };
    chat.refreshSelectionPreview();
    expect(chat.state.selectionPreview).toEqual(active);
    expect(chat.state.contexts).toEqual([]);
    await chat.send('没有确认附加');
    await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
    expect(await receivedPrompts()).toEqual(['没有确认附加']);
    // Focus moves into chat: confirmation must capture the displayed snapshot, not re-read another editor.
    active = { path: paths[1]!, selections: [{ lines: '4', text: '其他内容' }] };
    chat.addPreviewSelection();
    expect(chat.state.contexts).toEqual([expect.objectContaining({ path: paths[0], text: '自动预览原文' })]);
    expect(chat.state.selectionPreview).toBeUndefined();
    await chat.send('这次附加');
    expect((await receivedPrompts())[1]).toContain('自动预览原文');
    expect((await receivedPrompts())[1]).not.toContain('其他内容');
  });

  it('预览跟随选区替换、不积累；忽略相同选区、空白和重复确认', () => {
    active = { path: paths[0]!, selections: [{ lines: '1', text: '第一段' }] };
    chat.refreshSelectionPreview();
    chat.dismissSelectionPreview();
    chat.refreshSelectionPreview();
    expect(chat.state.selectionPreview).toBeUndefined();
    active.selections = [{ lines: '2', text: '第二段' }];
    chat.refreshSelectionPreview();
    expect(chat.state.selectionPreview?.selections).toEqual(active.selections);
    chat.addPreviewSelection();
    chat.addPreviewSelection();
    chat.refreshSelectionPreview();
    expect(chat.state.selectionPreview).toBeUndefined();
    expect(chat.state.contexts).toHaveLength(1);
    active.selections = [{ lines: '3', text: '  ' }];
    chat.refreshSelectionPreview();
    expect(chat.state.selectionPreview).toBeUndefined();
    active = undefined;
    chat.refreshSelectionPreview();
    expect(chat.state.selectionPreview).toBeUndefined();
  });

  it('报告无当前笔记、空选区和不在当前 Vault 清单中的路径', () => {
    expect(() => chat.addCurrentNote()).toThrow('当前笔记');
    active = { path: paths[0]!, selections: [{ lines: '1', text: '  ' }] };
    expect(() => chat.addSelection()).toThrow('选区');
    expect(() => chat.addNote('../other.md')).toThrow('当前 Vault');
    expect(chat.state.contexts).toEqual([]);
  });

  it.each(['missing', 'linked', 'directory'])('材料不可读（%s）时不发送残缺任务，保留上下文供移除', async (mode) => {
    await chat.connect();
    for (const path of paths.slice(0, 2)) chat.addNote(path);
    const changed = join(vault, paths[1]!);
    await rm(changed);
    if (mode === 'linked') await symlink(join(vault, paths[2]!), changed);
    if (mode === 'directory') await mkdir(changed);
    await expect(chat.send('不得发送')).rejects.toThrow('乙/同名.md');
    await expect(access(chat.state.sessionFile!)).rejects.toThrow();
    expect(chat.state.phase).toBe('idle');
    expect(chat.state.contexts).toHaveLength(2);
    chat.removeContext(chat.state.contexts[1]!.id);
    await chat.send('移除后重试');
    expect(await receivedPrompts()).toEqual([expect.stringContaining('移除后重试')]);
  });

  it('即使有内存选区，越界的目录链接也不能作为来源', async () => {
    const other = await mkdtemp(join(tmpdir(), 'pi4obsidian-other-vault-'));
    try {
      await writeFile(join(other, '外部.md'), '不能发送');
      await symlink(other, join(vault, '链接'));
      const path = '链接/外部.md';
      paths.push(path);
      active = { path, selections: [{ lines: '1', text: '不能发送' }] };
      chat.addSelection();
      await chat.connect();
      await expect(chat.send('不能提交')).rejects.toThrow(path);
      await expect(access(chat.state.sessionFile!)).rejects.toThrow();
    } finally { await rm(other, { recursive: true, force: true }); }
  });

  it('不把上下文当成 Pi 扩展命令的参数', async () => {
    await chat.connect();
    chat.addNote(paths[0]!);
    await expect(chat.send('/fixture-command 参数')).rejects.toThrow('请先移除上下文');
    expect(chat.state.contexts).toHaveLength(1);
    await expect(access(chat.state.sessionFile!)).rejects.toThrow();
  });

  it('准备期间禁止重复提交，停止后不会补发旧任务', async () => {
    let finish!: (text: string) => void;
    source.readNote = () => new Promise((resolve) => { finish = resolve; });
    await chat.connect();
    chat.addNote(paths[0]!);
    const sending = chat.send('尚未提交');
    expect(chat.state.phase).toBe('preparing');
    await expect(chat.send('重复提交')).rejects.toThrow('空闲');
    expect(() => chat.removeContext(chat.state.contexts[0]!.id)).toThrow('先停止');
    await chat.stop();
    await expect(sending).rejects.toThrow('未发送');
    finish('迟来的读取');
    await expect(access(chat.state.sessionFile!)).rejects.toThrow();
    expect(chat.state.contexts).toHaveLength(1);
  });
});

describe('Pi Agent 首轮会话', () => {
  it.each([
    [{ FAKE_PI_VERSION: '1.6.0' }, '1.7'],
    [{ FAKE_PI_SESSION: 'outside' }, '历史目录'],
    [{ FAKE_PI_EXIT: 'startup' }, 'Pi 已退出'],
    [{ FAKE_PI_SILENT: '1' }, '超时'],
  ])('启动失败不伪装为可输入：%j', async (env, message) => {
    chat = createChat({ env, timeoutMs: 500 });
    await expect(chat.connect()).rejects.toThrow(message);
    expect(chat.state.phase).toBe('error');
  });

  it('找不到用户指定的 Pi 时给出设置提示，不回退到另一份 Pi', async () => {
    chat = createChat({ executablePath: join(vault, 'missing-pi') });
    await expect(chat.connect()).rejects.toThrow('找不到 Pi');
    expect(chat.state.phase).toBe('error');
  });

  it('漏装桥接文件时立即说明安装问题，而不是等到启动超时', async () => {
    chat = createChat({ bridgePath: join(vault, 'missing-bridge.mjs') });
    await expect(chat.connect()).rejects.toThrow('桥接文件');
    expect(chat.state.phase).toBe('error');
  });

  it('拒绝符号链接历史目录，不在目标目录创建文件', async () => {
    const target = join(vault, 'other-data');
    await mkdir(target);
    await symlink(target, join(vault, '.pi4obsidian'));
    await expect(chat.connect()).rejects.toThrow('符号链接');
    await expect(access(join(target, 'sessions'))).rejects.toThrow();
  });

  it.each(['invalid-json', 'exit'])('运行期 %s 故障进入可重新连接的错误状态，不自动重发任务', async (scenario) => {
    await chat.connect();
    await expect(chat.send(scenario)).rejects.toThrow();
    expect(chat.state.phase).toBe('error');
    await chat.connect();
    expect(chat.state.phase).toBe('idle');
    expect(chat.state.entries).toHaveLength(0);
  });

  it('连接立即占用活动会话，关闭启动中的会话不会稍后重新连接', async () => {
    const connecting = chat.connect();
    const immediatePhase = chat.state.phase;
    const result = connecting.catch(() => {});
    await expect(chat.connect()).rejects.toThrow('已有');
    await chat.close();
    await result;
    expect(immediatePhase).toBe('connecting');
    expect(chat.state.phase).toBe('disconnected');
  });
  it('用户能完成流式对话，第一条历史即保存在当前 Vault', async () => {
    await chat.connect();
    expect(chat.state.phase).toBe('idle');
    await chat.send('请阅读笔记');
    await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
    expect(chat.state.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', text: '请阅读笔记' }),
      expect.objectContaining({ role: 'assistant', text: '你好 🌱\u2028第二行\u2029[[日常笔记]]' }),
    ]));
    expect(chat.state.sessionFile).toMatch(/\.pi4obsidian\/sessions\/[^/]+\.jsonl$/);
    const history = await readFile(chat.state.sessionFile!, 'utf8');
    expect(history).toContain('请阅读笔记');
    expect(JSON.parse(history.split('\n')[0]!).cwd).toBe(vault);
    expect(chat.state.permissionMode).toBe('pi-default');
  });

  it('低层 Agent 结束后仍保持运行，用户停止时清理队列并终结工具活动', async () => {
    await chat.connect();
    await chat.send('hold');
    await vi.waitFor(() => expect(chat.state.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', name: 'read', status: 'running', output: '读取中' }),
    ])));
    expect(chat.state.phase).toBe('running');
    await expect(chat.send('重复任务')).rejects.toThrow('空闲');
    await chat.stop();
    expect(chat.state.phase).toBe('idle');
    expect(chat.state.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', name: 'read', status: 'error', output: '已停止' }),
    ]));
  });

  it('工具执行中异常退出会终结运行展示，并说明结果未确认', async () => {
    await chat.connect();
    await chat.send('hold-exit');
    await vi.waitFor(() => expect(chat.state.phase).toBe('error'));
    expect(chat.state.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', status: 'error', output: expect.stringContaining('结果未确认') }),
    ]));
  });

  it('停止尚未确认完成前，settled 事件不会提前开放下一条任务', async () => {
    await chat.connect();
    await chat.send('hold');
    const stopping = chat.stop();
    void stopping.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(chat.state.phase).toBe('stopping');
    await expect(chat.send('不要误取消我')).rejects.toThrow('空闲');
    await stopping;
    expect(chat.state.phase).toBe('idle');
  });

  it('关闭活动聊天先停止任务，不让工作留在后台', async () => {
    await chat.connect();
    await chat.send('hold');
    await chat.close();
    expect(chat.state.phase).toBe('disconnected');
    await expect(readFile(join(vault, 'ORPHANED_TASK'), 'utf8')).rejects.toThrow();
  });

  it('Pi 拒绝任务时保留可恢复状态，诊断不泄漏环境中的凭据', async () => {
    chat = createChat({ env: { FIXTURE_API_KEY: 'sk-fixture-sensitive-12345' } });
    await chat.connect();
    await expect(chat.send('reject')).rejects.toThrow(/认证失败.*\[已隐藏\]/);
    expect(chat.state.phase).toBe('idle');
    expect(chat.state.error).not.toContain('sk-fixture-sensitive-12345');
    expect(chat.state.error).toContain('[已隐藏]');
  });

  it('首次 Vault 信任在启动前询问，拒绝不会被当作授权', async () => {
    chat = createChat({ env: { FAKE_PI_TRUST: 'ask' }, timeoutMs: 300 });
    const connecting = chat.connect();
    void connecting.catch(() => {});
    await vi.waitFor(() => expect(chat.state.phase).toBe('waiting'));
    expect(chat.state.dialogs[0]?.source).toBe('trust');
    await chat.respond(chat.state.dialogs[0]!.id, { cancelled: true });
    await connecting;
    expect(chat.state.phase).toBe('idle');
    expect(chat.state.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'notice', text: 'trust:false' }),
    ]));
  });

  it.each([
    ['confirm', { confirmed: false }, 'false'],
    ['select', { value: '乙' }, '乙'],
    ['input', { value: '' }, ''],
    ['editor', { value: '第一行\n第二行' }, '第一行\n第二行'],
  ] as const)('标准 %s 交互按实际答案返回，等待用户期间不会命令超时', async (method, answer, result) => {
    chat = createChat({ timeoutMs: 200 });
    await chat.connect();
    const sending = chat.send(`dialog-${method}`);
    void sending.catch(() => {});
    await vi.waitFor(() => expect(chat.state.phase).toBe('waiting'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(chat.state.phase).toBe('waiting');
    await chat.respond(chat.state.dialogs[0]!.id, answer);
    await sending;
    expect(chat.state.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'notice', text: `answer:${result}` }),
    ]));
    expect(chat.state.phase).toBe('idle');
    expect(chat.state.dialogs).toHaveLength(0);
  });

  it('过期的扩展对话会取消，不留下等待或批准操作', async () => {
    await chat.connect();
    const sending = chat.send('dialog-timeout');
    void sending.catch(() => {});
    await sending;
    expect(chat.state.phase).toBe('idle');
    expect(chat.state.dialogs).toHaveLength(0);
    expect(chat.state.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'notice', text: 'answer:cancelled' }),
    ]));
  });
});
