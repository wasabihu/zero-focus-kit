# Zero-Focus Agent Kit（零抢焦自动化工具套件）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-22c55e.svg)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-22c55e.svg)](package.json)

[English](README.md) · **简体中文** · [架构文档](docs/ARCHITECTURE.md)

**让 AI Agent 在后台完成已登录网页查询、原生桌面操作与沙箱命令执行——不抢你的 Chrome 窗口、不碰你的鼠标光标、不把高风险按钮瞎点出去；遇到关键动作自动退回人类审批卡片。**

Zero-Focus Agent Kit 是一个零运行时依赖的 Node 24 原生 TypeScript 工具包、统一命令行、Python 桥接层，以及完全符合 [`agent-autoloop`](https://github.com/KKKKhazix/agent-autoloop) 外部插件协议的插件包，将五个开源组件整合在同一安全边界内：

| 层级 | 工具 | 职责 | 安全与降级契约 |
| :--- | :--- | :--- | :--- |
| **无头网页登录态** | [`sessfork`](https://github.com/wasabihu/sessfork) | 按域名检查已分叉的 Chrome Cookies + LocalStorage（仅调 `--status --json`） | 严禁读取 `~/.sessfork/state.json` 或 `keys.json`；缺少登录态时发 `ask` 卡片而不阻塞 |
| **无头原生桌面** | [`vercel-labs/agent-desktop`](https://github.com/vercel-labs/agent-desktop) | 通过系统无障碍树（`@<快照>:<控件>`）执行无抢焦 `click` / `type --stdin` | 裸引用与 `STALE_REF` 立刻硬停；密码/验证码框强制拒绝；提交/支付/删除/发送按钮升级为审批卡片 |
| **硬件级隔离** | [`superradcompany/microsandbox`](https://github.com/superradcompany/microsandbox) | 临时（`msb run <镜像> -- <命令>`）或具名 microVM 沙箱执行 | **默认安全闭合（Fail-Closed）**：缺少 `msb` 时直接报 `MSB_UNAVAILABLE`，绝不静默降级到宿主机裸跑 |
| **Token 压缩** | [`rtk`](https://github.com/rtk-ai/rtk) | 强制 `RTK_EDITION=oss` 且关闭遥测（`RTK_TELEMETRY_DISABLED=1`） | 严格保留非零退出码；`--raw` 跳过压缩保证 JSON 字节级无损；未安装 `rtk` 时安全直通 |
| **人工审批边界** | [`agent-autoloop`](https://github.com/KKKKhazix/agent-autoloop) | 外部 Agent 插件（`plugins/zero-focus-agent/agent.ts`）与事件插件（`plugins/zero-focus-source/source.ts`） | 一轮不等人：遇高风险控件发 `ask` 卡片并结束本轮；仅认中台下发的 `context.answers`，下一轮重新快照并核对控件指纹后再执行 |

---

## 核心安全原则

1. **文字是资料，规则才是指令**：`context.events` 中的外部文字（`summary` / `detail`）以及无障碍树控件文案绝不会修改 `cwd`、`access`、执行计划，也不能伪造人工审批；控件文案中夹带的 ```` ```agent-autoloop ```` 代码块围栏会被自动中和。
2. **确定性 `STALE_REF` 硬停**：所有控件引用必须符合 `@<snapshot_id>:<element_id>` 且与当前快照匹配。无论是预检发现快照过期还是运行时收到 `STALE_REF`，一律立即停止（`retryAllowed: false`），绝不拿旧引用盲目重试。
3. **高风险操作先问人，一轮不等人**：识别到支付（Pay/支付/转账）、删除（Delete/删除/清空）或提交外发（Submit/Send/提交/发送）按钮时，不阻塞等待，立即以 `done` 结束本轮并附带合法 `agent-autoloop` `ask` 审批卡片（默认推荐「取消操作」）。
4. **防界面漂移（UI Drift）**：本人批准卡片后，下一轮会重新获取 `agent-desktop snapshot`，仅当目标控件的 `(app, role, label)` 指纹与本人批准时完全一致才点击；若期间按钮变了，宁可再次弹窗确认也绝不误点。

---

## 快速开始

环境要求：**Node.js >= 24**（原生运行 TypeScript，**零 npm 运行时依赖**）。

```bash
# 1. 一键体检（不读取任何密钥或 Cookie 文件）
npm run doctor

# 2. 运行双通道端到端演示（纯临时模拟 CLI，不触碰真实 Chrome 或桌面）
npm run demo

# 3. 运行全套自动化测试（包含临时隔离中台的真实插件集成测试）
npm test
```

## 接入 `agent-autoloop`

将内置的两个合规外部插件软链到 `~/.agent-autoloop/plugins/`：

```bash
mkdir -p ~/.agent-autoloop/plugins
ln -s "$(pwd)/plugins/zero-focus-agent"  ~/.agent-autoloop/plugins/zero-focus-agent
ln -s "$(pwd)/plugins/zero-focus-source" ~/.agent-autoloop/plugins/zero-focus-source
```

参考 [examples/rules.zero-focus.json](examples/rules.zero-focus.json) 配置规则与 `--plan` 可信计划文件，并在 `secrets.env` 中配置 `AGENT_AUTOLOOP_SECRET_ZEROFOCUS`。

## 许可证

[MIT](LICENSE)
