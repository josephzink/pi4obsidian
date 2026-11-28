import { expect, it } from 'vitest';
import { PluginPreferences, groupModels, visibleModels } from '../src/plugin-preferences';
import { modelKey } from '../src/model-settings';

const models = [
  { provider: 'a', id: 'one', name: '模型 One' },
  { provider: 'b', id: 'one', name: '模型 One' },
  { provider: 'a', id: 'two', name: '思考模型' },
];

it('旧设置迁移为默认展示全部，空选择显式持久化，不清空 Pi 路径或未知设置', async () => {
  let saved: Record<string, unknown> = {};
  const preferences = new PluginPreferences({ piPath: '/my/pi', untouched: { keep: true } }, async (data) => { saved = data; });
  expect(preferences.visibleModels).toBeNull();
  expect(visibleModels(models, preferences.visibleModels)).toEqual(models);
  await preferences.setVisibleModels([]);
  expect(saved).toEqual({ piPath: '/my/pi', untouched: { keep: true }, visibleModels: [], defaultModel: null });
  const reloaded = new PluginPreferences(saved, async () => {});
  expect(visibleModels(models, reloaded.visibleModels)).toEqual([]);
  await preferences.setPiPath('/new/pi');
  expect(saved).toEqual({ piPath: '/new/pi', untouched: { keep: true }, visibleModels: [], defaultModel: null });
});

it('按 provider/ID 元组保存选择，不保存模型对象或思考等级，过滤不会混淆同名模型', async () => {
  let saved: Record<string, unknown> = {};
  const preferences = new PluginPreferences(undefined, async (data) => { saved = data; });
  await preferences.setVisibleModels([modelKey(models[1]), modelKey(models[1])]);
  expect(visibleModels(models, preferences.visibleModels)).toEqual([models[1]]);
  expect(saved).toEqual({ piPath: '', visibleModels: [JSON.stringify(['b', 'one'])], defaultModel: null });
  await preferences.setVisibleModels(null);
  expect(visibleModels([...models, { provider: 'new', id: 'later', name: 'Later' }], preferences.visibleModels)).toHaveLength(4);
});

it('畸形偏好项被忽略，规范化有效键并保留合法但暂不可用的键', () => {
  const preferences = new PluginPreferences({ visibleModels: ['not json', '{}', 3, '[]', '["a",""]', '[ "missing", "later" ]'] }, async () => {});
  expect(preferences.visibleModels).toEqual(['["missing","later"]']);
  const copy = preferences.visibleModels!;
  copy.push('external mutation');
  expect(preferences.visibleModels).toEqual(['["missing","later"]']);
});

it('快速路径/多选改动串行保存，旧快照不能覆盖较新设置；保存失败仍可显式重试', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const writes: Record<string, unknown>[] = [];
  const preferences = new PluginPreferences(undefined, async (data) => { writes.push(data); if (writes.length === 1) await gate; });
  const first = preferences.setPiPath('/first/pi');
  const second = preferences.setVisibleModels([modelKey(models[0])]);
  const third = preferences.setPiPath('/last/pi');
  await Promise.resolve();
  release();
  await Promise.all([first, second, third]);
  expect(writes).toEqual([
    { piPath: '/first/pi', visibleModels: null, defaultModel: null },
    { piPath: '/first/pi', visibleModels: [modelKey(models[0])], defaultModel: null },
    { piPath: '/last/pi', visibleModels: [modelKey(models[0])], defaultModel: null },
  ]);
  let fail = true;
  const recoverable = new PluginPreferences(writes[2], async (data) => { if (fail) throw new Error('disk full'); writes.push(data); });
  await expect(recoverable.setVisibleModels([])).rejects.toThrow('disk full');
  fail = false;
  await recoverable.setPiPath('/retry/pi');
  expect(writes.at(-1)).toEqual({ piPath: '/retry/pi', visibleModels: [], defaultModel: null });
});

it('偏好订阅可清理；分组和名称/ID/provider 搜索只筛选，不丢失未匹配模型', async () => {
  const preferences = new PluginPreferences(undefined, async () => {});
  let updates = 0;
  const unsubscribe = preferences.subscribe(() => updates++);
  await preferences.setVisibleModels([]);
  unsubscribe();
  await preferences.setVisibleModels(null);
  expect(updates).toBe(1);
  expect(groupModels(models).map(([provider]) => provider)).toEqual(['a', 'b']);
  expect(groupModels(models, '  ONE B ')).toEqual([['b', [models[1]]]]);
  expect(groupModels(models, '思考')).toEqual([['a', [models[2]]]]);
  expect(models).toHaveLength(3);
});

it('默认模型只保存 provider/ID，必须在范围内；路径编辑与重载保留默认', async () => {
  let saved: Record<string, unknown> = {};
  const preferences = new PluginPreferences({ piPath: '/pi', untouched: true }, async (data) => { saved = data; });
  await preferences.setVisibleModels([modelKey(models[1]), modelKey(models[2])]);
  await preferences.setDefaultModel(modelKey(models[1]));
  await expect(preferences.setDefaultModel(modelKey(models[0]))).rejects.toThrow('必须在勾选范围');
  await expect(preferences.setDefaultModel('invalid')).rejects.toThrow('标识无效');
  await preferences.setPiPath('/edited/pi');
  expect(saved).toEqual({ piPath: '/edited/pi', untouched: true, visibleModels: [modelKey(models[1]), modelKey(models[2])], defaultModel: modelKey(models[1]) });
  expect(new PluginPreferences(saved, async () => {}).defaultModel).toBe(modelKey(models[1]));
  await preferences.setVisibleModels([modelKey(models[2])]);
  expect(preferences.defaultModel).toBeNull();
  expect(saved.defaultModel).toBeNull();
});

it('默认 effort 随默认模型串行保存，移出范围时在同次写入清除', async () => {
  let saved: Record<string, unknown> = {};
  const preferences = new PluginPreferences(undefined, async (data) => { saved = data; });
  await expect(preferences.setDefaultEffort('high')).rejects.toThrow('先选择默认模型');
  const key = modelKey(models[0]);
  await preferences.setDefaultModel(key);
  await preferences.setDefaultEffort('high');
  await preferences.setPiPath('/edited/pi');
  expect(new PluginPreferences(saved, async () => {}).defaultEffort).toBe('high');
  await preferences.setVisibleModels([modelKey(models[1])]);
  expect(saved).toMatchObject({ defaultModel: null, piPath: '/edited/pi' });
  expect(saved).not.toHaveProperty('defaultEffort');
});

it('默认无效或不在范围内时规范化为空；暂不可用但仍在范围内的默认保留', () => {
  const missing = modelKey({ provider: 'missing', id: 'later' });
  expect(new PluginPreferences({ defaultModel: 'bad' }, async () => {}).defaultModel).toBeNull();
  expect(new PluginPreferences({ defaultModel: missing, visibleModels: [] }, async () => {}).defaultModel).toBeNull();
  expect(new PluginPreferences({ defaultModel: missing, visibleModels: [missing] }, async () => {}).defaultModel).toBe(missing);
});

it('默认/范围/路径快速改动串行合并；取消勾选默认原子清除，恢复全部不恢复旧默认', async () => {
  const writes: Record<string, unknown>[] = [];
  const preferences = new PluginPreferences(undefined, async (data) => { writes.push(data); });
  const first = preferences.setDefaultModel(modelKey(models[0]));
  const second = preferences.setVisibleModels([modelKey(models[1])]);
  const third = preferences.setPiPath('/new/pi');
  await Promise.all([first, second, third]);
  expect(writes[0]?.defaultModel).toBe(modelKey(models[0]));
  expect(writes[1]?.defaultModel).toBeNull();
  expect(writes[2]).toMatchObject({ defaultModel: null, visibleModels: [modelKey(models[1])], piPath: '/new/pi' });
  await preferences.setVisibleModels(null);
  expect(preferences.defaultModel).toBeNull();
});
