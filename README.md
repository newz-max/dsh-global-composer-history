# DSH 输入框全局历史

![方向键召回历史消息](docs/preview.svg)

在 DSH 的消息输入框里，用 **↑ / ↓** 召回自己此前发过的消息。除了当前会话，还会把**最近其他会话**里发过的消息一起并入召回列表——换会话、隔着几个话题，也能把上一条指令找回来。

> 这是一个 DSH 插件（bundle）。它只扩展输入框的方向键召回，不改变输入、提交与命令菜单的原有逻辑。

## 效果

- 空输入框按 **↑**：取回最近一条已发送消息，并把当时的草稿暂存
- 继续 **↑**：逐条往前翻；翻到最旧一条后停住
- **↓**：往回收；越过最新一条时恢复原来的草稿
- 输入其他字符、切换会话、打开 `/` 命令菜单、或输入法正在组合时，召回自动让位

## 安装

**插件市场**：DSH Desktop →「插件 → 发现 → 添加索引源」，填一个收录了本包的目录源（如 `https://cdn.dsh.so/market/index.json`），搜索 `dsh-global-composer-history` 安装。

**命令行**：

```bash
dsh plugin --profile desktop add dsh-global-composer-history
```

插件在启动时组合，安装后需要**完整退出 DSH 再启动**，刷新页面不会生效。

**本地开发**：在 profile 的 `dsh.profile.bundles` 中加入本包名，并把依赖指向本地目录（`link:D:/path/to/composer-history`）。

## 召回列表怎么来的

列表由两层叠加，合并后保持时间顺序：

| 层 | 来源 | 说明 |
| --- | --- | --- |
| 会话内历史 | 当前会话的事件窗口（`user/message` 且 `source.kind === 'user'`） | 实时派生，是最新的部分，优先被召回 |
| 全局历史 | 最近若干个**其他**会话 | 会话绑定时通过 `remote.session` 的 `session.list` 枚举候选、`session.events` 读取历史，每个会话只加载一次 |

全局历史按会话最近活动时间从旧到新拼接，排在当前会话历史之前；同一文本重复出现时以会话内副本为准。它是补充而非替代：不可用、为空或被关闭时，自动回退为仅会话内历史。

## 上限

上限写死在 `client.js` 的 `GLOBAL_DEFAULTS`，因为 Client 启动图只带 `id`/`inject`/`immediately`，`cordis.patch.yml` 里的 `config` 到不了 Client 半：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉即完全回退为仅会话内历史 |
| `maxSessions` | `5` | 参与的候选会话数（按最近活动排序，排除当前会话与子代理会话） |
| `maxMessagesPerSession` | `40` | 每个候选会话读取的消息条数上限 |
| `maxTotal` | `50` | 去重后保留的全局历史总条数 |
| `windowDays` | `30` | 只取最近若干天内有活动的会话 |

要改上限，直接编辑 `client.js` 里的 `GLOBAL_DEFAULTS`。`normalizeGlobalOptions` 仍会读取传入的 `config.global`，将来若有宿主侧通道把配置送到 Client，无需改代码即可生效。

## 兼容性

- DSH Desktop / DSH CLI，DSH 0.2.x
- Node.js ≥ 20
- Client 依赖 `@deepseek-ai/dsh-client-ui-conversation` 的 `conversation.input.overlay` slot，以及 `@deepseek-ai/dsh-client-ui-input-trigger` 的菜单状态；缺少其中任一模块时自动降级，不影响输入框原有行为

## 开发

```bash
npm test          # 在桩化模块系统里跑真实的 client.js
node --check client.js
```

目录结构：

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 半，空实现（行为全在 Client） |
| `client.js` | Client 半，slot 注册、方向键处理、全局历史加载 |
| `cordis.patch.yml` | bundle 插入行 |
| `locale/*.json` | 插件页标题与描述 |
| `docs/DETAIL.md` | 实现细节 |
| `test/global-history.test.mjs` | 全局历史合并与降级的测试 |

## 许可证

MIT
