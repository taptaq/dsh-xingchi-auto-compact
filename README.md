# Xingchi 自动压缩

> GitHub: https://github.com/taptaq/dsh-xingchi-auto-compact
> npm: https://www.npmjs.com/package/dsh-xingchi-auto-compact
>
> ```sh
> npm install dsh-xingchi-auto-compact@0.2.0
> dsh plugin --profile <profile> add --save-exact dsh-xingchi-auto-compact@0.2.0
> ```

适用于 DSH `0.3.0-rc.1` 和内置 Basic。无需填写密钥或更改 Token 阈值。在插件管理器停用本插件即可停止按轮数触发，不影响 Basic；已经提交的摘要不会自动还原。

## 安装

公开发布后，可在 DSH 桌面端的 **插件 → 添加插件** 中输入 `dsh-xingchi-auto-compact@0.2.0` 安装。命令行 profile 可运行：

```sh
dsh plugin --profile <profile> add --save-exact dsh-xingchi-auto-compact@0.2.0
```

桌面端请从应用内插件管理页安装，以确保装入桌面正在使用的 profile。开发或离线测试时，也可以从本地包目录安装。

## 配置适用渠道

默认精确识别 `xingchiapi` 与 `xingchiapi-vision`。如果你使用的适配器给 Xingchi 配置了其他 provider ID，可以在插件配置的 `providerIds` 中填写这些完整 ID：

```yaml
providerIds:
  - xingchiapi
  - xingchiapi-vision
  - my-xingchi-alias
```

填写的是 provider ID，不是模型名或界面显示名称；大小写敏感，不做包含、前缀或模糊匹配。设为空数组 `providerIds: []` 可关闭本插件的自动轮数触发。自定义 ID 只决定本插件在哪些请求上检查历史，不能证明其他服务也有 Xingchi 的服务端轮数限制。

## 触发和保留

插件在每个模型步骤前检查本次选定的渠道。只处理 `providerIds` 中完整匹配的 ID。Basic 关闭自动压缩时，本插件也不触发。

当前有效历史中的每条 `assistant` 消息算一次，包含只有工具调用的回复。工具返回、用户消息、摘要和已被摘要替换的原文不计数。到 85 次后，在下一步请求前交给 Basic 生成摘要。普通对话会压缩前 65 次，保留最近 20 次回复及相关输入；为避免拆开工具调用和返回，可能多保留几次。初始系统消息留在原位。

长历史每次摘要最多包含 85 次模型回复，每个步骤最多启动 3 次压缩事务。只有 Basic 成功替换历史且回复数下降，才继续处理仍然达到阈值的历史。摘要请求可能计费。日志中的 `[Xingchi] 有效模型回复 85 → 20` 表示本插件已确认替换成功。

## 渠道与故障

- 本插件仅在 Basic 的预计摘要渠道与本次选中的渠道完全相同时调用 `compactRegion`。切换后如果 Basic 仍指向旧渠道，就跳过，等新渠道回复后再判断。计数包含当前请求会携带的跨渠道历史。本插件不修改 Basic 自身的手动、Token 压力或溢出策略，也不能控制其他插件或上游代理的二次路由。
- 失败或无进展时，继续原流程并暂停本插件对该会话的重试。仅追加消息不会解除暂停。成功替换历史后重新检查；重启或重载插件也会清空内存中的失败记录。取消信号交给 Basic，不另行重试。Basic 及其已有的恢复机制仍适用。
- 失败时先在空闲会话检查摘要渠道，再按需运行 `/compact`。本插件不写会话日志、不伪造溢出、不新建会话。它减少的是请求历史，不能保证重置 Xingchi 独立维护的服务端轮数。如果缩短后仍报 `session_turn_limit_exceeded`，可自行保留摘要并新建会话。

## 离线复验（源码目录）

```sh
node --check index.js
node --test
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" offline.mjs
```

最后一条在 DSH Desktop 的工具终端运行，需要 `DSH_INSTALL_DIR` 指向对应 CLI 包。它新建隔离的 Cordis 实例，使用内置会话、投影、Token Meter 和 Basic，只有 LLM 服务和输入数据是模拟的。没有加载用户的 profile、真实对话或网络适配器。测试不随运行包分发。

版本锁定是因为当前实现读取 Basic 的 `compactionAnsweredRoute` 状态和已解析的策略。升级 DSH 后，应先核对引擎、投影及路由策略并重跑测试，再调整版本范围。
