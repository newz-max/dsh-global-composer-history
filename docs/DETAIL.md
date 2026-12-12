![Arrow keys recalling earlier composer messages](preview.svg)

## 输入框历史记录回填

在消息输入框中通过上、下方向键快速调取此前发送过的历史消息。

召回列表由两层叠加而成，合并后保持时间顺序：

- **会话内历史**：当前会话中由用户直接发送的消息，从当前会话的事件窗口实时派生，始终是召回列表中最新的部分，优先被调取。
- **全局历史**：最近若干个**其他**会话中由用户直接发送的消息。会话绑定时通过会话控制器的 Remote 接口（`session.list` 枚举候选会话、`session.events` 读取每个候选的历史）加载一次，按时间窗口与条数上限裁剪，按会话最近活动时间从旧到新拼接，并按文本去重后排在当前会话历史之前。

全局历史是补充而非替代：当它不可用、为空或被关闭时，回退为仅会话内历史的原有行为。方向键的判定、菜单与输入法（IME）的避让、草稿还原等逻辑均保持不变。

### 内置上限

范围上限定义在 `client.js` 的 `GLOBAL_DEFAULTS`：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用全局历史；`false` 时完全回退为仅会话内历史 |
| `maxSessions` | `5` | 参与全局历史的候选会话数量（按最近活动排序，排除当前会话与子代理会话） |
| `maxMessagesPerSession` | `40` | 每个候选会话读取的历史消息条数上限 |
| `maxTotal` | `50` | 合并去重后保留的全局历史总条数上限 |
| `windowDays` | `30` | 只保留最近若干天内有活动的会话 |

Client 模块的启动图只携带 `id`、`inject`、`immediately`，不含插件 `config`，所以 `cordis.patch.yml` 中的 `config` 到不了 Client 半；调整上限请直接改 `GLOBAL_DEFAULTS`。`normalizeGlobalOptions` 仍会读取传入的 `config.global`，将来若有宿主侧通道把该配置送到 Client，无需改代码即可生效。

### 验证

```bash
cd dsh-plugins/composer-history && npm test
```

测试在桩化的模块系统里运行真实的 `client.js`，覆盖：排除当前会话与子代理会话、跨会话的时间顺序、与会话内历史合并时重复项的保留位置、`enabled` 关闭、`session.list` / `session.events` 失败降级、缺少 Remote 服务降级，以及同一会话只加载一次。
