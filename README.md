# Pi for Obsidian

Obsidian 桌面端的轻量 Pi CLI 前端。复用本机 Pi 的登录、模型、工具、Skills 和配置，不嵌入终端，也不另做模型后端。

> 当前实现包括 [首轮对话 #2](https://github.com/josephzink/pi4obsidian/issues/2) 和 [笔记上下文 #3](https://github.com/josephzink/pi4obsidian/issues/3)。尚无会话列表/恢复、只读/逐次确认模式、模型切换；这些分别由后续任务实现。

## 当前能力

- 原生侧边栏聊天、流式 Markdown、可展开工具参数/输出、停止与断开。
- 自动查找 Pi，或在设置中指定可执行文件的绝对路径。
- 沿用 Pi 已有的项目/Vault 信任决定；需要新决定时询问，可选择记住。
- 支持 RPC 标准选择、确认、文本输入和多行编辑；取消、超时或断开不代表批准。
- 主动添加当前笔记、编辑器选区或搜索到的 `@笔记`，发送前查看来源和移除。
- 新会话的原生 JSONL 只保存在当前 Vault 根目录的 `.pi4obsidian/sessions/`，不混入终端 Pi 的默认会话历史。
- 单个 Vault 只有一个活动连接；关闭最后一个聊天视图或禁用插件会停止任务并有序关闭 Pi。

## 要求

- Obsidian 桌面端，本阶段先验证 macOS。清单最低版本是 1.5.0；**首轮功能已由用户报告实测通过**，不代表最低版本、其他平台及整个 MVP 已完整实测。
- 用户自行安装、登录并配置 Pi。当前只接受 Pi 1.7.x；自动化实测版本为 **1.7.0**，不是全版本兼容承诺。
- Pi 自身所需的 Node.js 运行时仍由用户的 Pi 安装负责。插件不在 Obsidian 的 Electron 中加载整个 Pi SDK。

先在终端确认 `pi --version`，并进入测试 Vault 运行 Pi 完成登录与模型配置。不要把 API Key 填入插件设置。

macOS 图形界面启动的 Obsidian 可能没有 mise/nvm/fnm 的 Node 路径。找不到 Node 时，插件会在用户主目录运行登录 shell，尝试读取并补齐 **Pi 子进程的 PATH**（最多 5 秒，可取消）；这会执行用户自己的 shell 启动配置，但不会导入其他 shell 环境变量或凭据，也不修改 Obsidian 或系统环境。获取失败不会阻止自带 Node 的 Pi 启动程序；若 Pi 实际因缺少 Node 退出，会给出明确提示。

## 构建与安装

开发环境需要 Node.js 22.19 或更新版本：

```bash
npm ci --ignore-scripts
npm run check
```

将 **`dist/` 中的全部四个文件**复制到测试 Vault 的 `.obsidian/plugins/pi4obsidian/`（使用自定义配置目录时请调整）：

```text
main.js
manifest.json
styles.css
pi-bridge.mjs
```

然后在 Obsidian 的第三方插件设置中启用 **Pi for Obsidian**，通过侧栏图标或命令面板的 **Pi for Obsidian: Open chat** 打开聊天，点击 **连接 Pi（默认权限）**。

若提示找不到 Pi，在插件设置中填写启动程序的绝对路径，例如 `~/.pi/agent/bin/pi`。路径可以含空格，但不能是 `node ...` 之类的 shell 命令。只复制前三个文件会缺少信任桥接功能，插件会明确报错。

开发时可用 `npm run dev` 监视 TypeScript；样式或清单变化后重新运行构建。

### macOS 中终端可运行 Pi，插件却连接失败

先更新插件构建并重新启用，路径可继续使用 `~/.local/bin/pi`。`~` 和符号链接都受支持，不必因此重装 Pi。

如果仍提示找不到 Node，确认 `node --version` 在登录 shell 中可运行。临时替代方法是 **完全退出 Obsidian（⌘Q）后**，从可运行 Pi 的终端直接启动：

```bash
/Applications/Obsidian.app/Contents/MacOS/Obsidian
```

已有 Obsidian 进程不会因为再次启动而更新环境；诊断提示不会打印可能包含凭据的原始 shell/Pi 标准错误。

## 添加笔记上下文

- **添加当前笔记**加入当前 Markdown 笔记。**添加选区**加入编辑模式中选中的原文，可展开查看文字和来源行号。
- 点击 **@笔记**，或在任务框的行首或空白后键入 `@`，按名称或 Vault 相对路径搜索。结果使用完整路径区分同名笔记。
- 整篇笔记在点击发送时读取，有已打开的编辑器时优先使用其中的正文（包括未保存的修改）；选区保留点击添加时的原文与行号。切换笔记不会自动添加材料。上下文不会改写笔记，发送后也不再随编辑而变化。
- 来源丢失、不可读或经过符号链接时，整条任务不发送；可移除无效项再试。Pi 接收后，本次附加项从草稿清除，可在对话中展开 **附加上下文**查看来源。带上下文时请发送普通任务文本，不与 Pi 的 `/` 命令混用。

## 权限、信任与数据

**此版本只提供 Pi 默认权限。** 连接后 Pi 沿用已有工具和审批配置，可以直接读写文件和执行命令；工作目录虽然是 Vault，但 **不是沙箱**，它可以访问当前系统用户有权访问的其他资源。不要把“Pi 默认”误认为只读或每次审批。

Vault 信任是另一件事：它控制是否加载受信任控制的项目配置与扩展，不限制工具的系统权限。现存 Pi 信任决定和全局默认策略照常生效；新决定由用户选择，只有勾选“记住”才保存到 Pi 自己的信任记录。全局 Pi 配置与受信任扩展仍可执行代码。

聊天 Markdown 禁用原始 HTML，也不会调用 Obsidian 第三方代码块处理器；代码块只展示文本。图片不会自动加载，显示为需手动点击的链接；支持普通 Markdown 和 `[[笔记|别名]]` 链接，但不支持可执行代码块或笔记嵌入。

会话原生 JSONL 可能包含笔记内容、工具参数和输出。隐藏目录不保证同步工具会包含或排除它，请检查 Obsidian Sync、云盘及 Git 的规则。内容处理走用户选择的 Pi 模型供应商，**不代表笔记永远不离开本机**；插件没有自己的模型服务。

本切片每次连接新建会话，断开不会删除历史，但尚未提供继续历史的界面。跨设备、移动或重命名 Vault 后的续聊不在首版保证范围内。

## 验证

```bash
npm run typecheck
npm test
npm run build
npm audit
```

自动化测试经过会话操作入口，使用临时 Vault、可控 RPC 可执行程序，以及开发依赖中固定版本的真实 Pi。真实 Pi 测试的 HOME、Agent 配置、模型与信任数据全部隔离，并通过本地 SSE 夹具返回固定内容；不会读取真实凭据、使用生产 Vault 或调用付费模型。

也可验证自己安装的 Pi 启动程序（仍使用隔离配置和本地夹具）：

```bash
PI4OBSIDIAN_TEST_PI="$(command -v pi)" npm test -- tests/real-pi.test.ts
```

真实 Obsidian GUI 与真实模型的手工验收见 [首轮对话验收记录](docs/validation/issue-2.md) 和 [笔记上下文演示](docs/validation/issue-3.md)。#3 尚待 GUI 实测，完整 MVP 的实机闭环属于 [#7](https://github.com/josephzink/pi4obsidian/issues/7)。

## 实现说明

主要入口为 `src/chat-session.ts`：连接、管理草稿上下文、发送、停止、响应交互、关闭，以及可观察会话状态。`src/obsidian-context.ts` 适配 Markdown 编辑器与 Vault 清单，`src/note-context.ts` 校验并读取笔记。视图只调用用户操作入口。`src/rpc-process.ts` 负责子进程、严格 JSONL、请求关联、超时与有序关闭。

`pi-bridge.mjs` 是由用户 Pi 加载的小扩展。Pi 1.7 的首次启动信任判断发生在 RPC UI 就绪之前，因此桥接使用独立继承的双向描述符交换信任请求和就绪信息，不读取 Pi 正常 stdin，不伪造默认批准；后续扩展对话仍使用标准 RPC 协议。自定义 Pi 包装程序需要保留继承的描述符，不能吞掉它或向标准输出写入非协议内容。

未使用导出的 `RpcClient`，因为当前版本会固定以 `node <CLI JS>` 启动，并没有这个启动前信任通道；本插件需要直接运行用户安装的 Pi 启动程序。Pi 包只作为开发依赖提供类型和隔离集成测试，不打进插件运行时。
