# DSH 输入框全局历史

在 DSH 输入框按 **↑ / ↓** 召回自己发过的消息，**跨会话**也能找回上一条指令。

## 功能

| 能力 | 说明 |
| --- | --- |
| **↑ 逐条召回** | 空输入框按 ↑ 回填最近一条已发送消息，继续按逐条往前翻，到最旧一条停住 |
| **↓ 恢复草稿** | 按 ↓ 往回收，越过最新一条时恢复召回前正在输入的草稿 |
| **跨会话召回** | 最近 5 个其他会话、30 天内的消息并入同一列表，换了话题也找得回来 |
| **不抢输入** | 输入字符、切换会话、打开 `/` 菜单、输入法组合时，方向键自动让位 |
| **不改变原有行为** | 全局历史不可用、为空或被关闭时，自动退回仅当前会话，输入框逻辑不变 |

## 使用

1. 光标在空输入框，按 **↑**：回填上一条已发送消息，同时暂存当前草稿。
2. 继续按 **↑**：逐条往前翻；按 **↓**：往回收，越过最新一条即恢复草稿。
3. 装好即生效，无需任何配置。

![方向键召回历史消息](docs/preview.svg)

## 安装

**插件市场**：DSH Desktop →「插件 → 发现 → 添加索引源」，填入收录本包的目录源（如 `https://cdn.dsh.so/market/index.json`），搜索 `dsh-global-composer-history` 安装。

**命令行**：

```bash
dsh plugin --profile desktop add dsh-global-composer-history
```

插件在启动时组合，安装后需**完整退出 DSH 再启动**，刷新页面不生效。

## 召回列表怎么来的

两层按时间顺序合并：

| 层 | 来源 | 说明 |
| --- | --- | --- |
| 会话内历史 | 当前会话的事件窗口（`user/message` 且 `source.kind === 'user'`） | 实时派生，最新的部分，优先被召回 |
| 全局历史 | 最近若干个**其他**会话 | 会话绑定时经 `remote.session` 加载：`session.list` 枚举候选、`session.events` 向前翻页读取用户消息；其他会话产生新用户消息时自动刷新缓存 |

两层记录按消息时间合并成一条时间线，而不是简单把全局层排在会话层前面；同一文本重复出现时保留最新一次。全局历史是补充而非替代，缺任何一环都只是少一段历史。

## 上限

上限写在 `client.js` 的 `GLOBAL_DEFAULTS` 里（Client 启动图只带 `id`/`inject`/`immediately`，`cordis.patch.yml` 的 `config` 到不了 Client 半）：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 改为 `false` 即完全回退为仅会话内历史 |
| `maxSessions` | `5` | 候选会话数（按最近活动排序，排除当前会话、子代理会话与空白会话） |
| `maxMessagesPerSession` | `40` | 每个候选会话保留的用户消息条数（读取时向前翻页直到凑够或到达安全上限） |
| `maxTotal` | `50` | 去重后保留的全局历史总条数 |
| `windowDays` | `30` | 只取最近若干天内有活动的会话 |

改上限直接编辑 `GLOBAL_DEFAULTS`。`normalizeGlobalOptions` 仍会读取传入的 `config.global`，将来若有宿主侧通道把配置送到 Client，无需改代码即可生效。

## 兼容性

- DSH Desktop / DSH CLI，DSH 0.2.x；Node.js ≥ 20
- Client 依赖 `@deepseek-ai/dsh-client-ui-conversation` 的 `conversation.input.overlay` slot 与 `@deepseek-ai/dsh-client-ui-input-trigger` 的菜单状态，缺任一模块时自动降级，输入框原有行为不受影响

## 开发

```bash
npm test          # 在桩化模块系统里跑真实的 client.js
node --check client.js
```

本地调试：在 profile 的 `dsh.profile.bundles` 加入本包名，依赖指向本地目录（`link:D:/path/to/composer-history`）。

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
