# Xingchi 自动压缩

> GitHub: https://github.com/taptaq/dsh-xingchi-auto-compact
> npm: https://www.npmjs.com/package/dsh-xingchi-auto-compact
>
> ```sh
> npm install dsh-xingchi-auto-compact@0.3.3
> dsh plugin --profile <profile> add --save-exact dsh-xingchi-auto-compact@0.3.3
> ```

适用于 DSH `0.3.0-rc.1` 和内置 Basic。无需填写密钥或更改 Token 阈值。在插件管理器停用本插件即可停止按轮数触发，不影响 Basic；已经提交的摘要不会自动还原。

## 安装

0.3.1 修复了切换 OpenMinds 时的默认压缩预算冲突。摘要遇到 `upstream_error` 会原路重试一次。轮数压缩失败后，每新增 5 次有效回复再试，触顶时可紧急压缩。

0.3.2 切换摘要遇到 `403 client_not_allowed` 时，改用本次选定的目标模型重试一次；不伪装客户端标识、不改变全局 Basic 配置。
0.3.3 摘要模型被服务方明确标记为暂停，并给出替代模型时，按建议在原摘要渠道重试一次；适用于自动摘要和手动 `/compact`。

在 DSH 桌面端的 **插件 → 添加插件** 中输入 `dsh-xingchi-auto-compact@0.3.3` 安装。命令行 profile 可运行以下命令。

```sh
dsh plugin --profile <profile> add --save-exact dsh-xingchi-auto-compact@0.3.3
```

桌面端请从应用内插件管理页安装，以确保装入桌面正在使用的 profile。开发或离线测试时，也可以从本地包目录安装。

本地修复同时覆盖 DSH 0.3.0-rc.1 的五个内置预设：它们在隔离的 `compaction` 组里各有一个 Basic 实例，仅在 Host 启用插件不够。补丁保留该版本预设的完整配置，仅给各自的压缩组加上本插件。升级 DSH 后须重新对照内置预设，避免旧的完整覆盖遮住新版功能；自定义预设需自行在相同隔离组加载本插件。修改 bundle patch 后重启 DSH；已在运行的预设 revision 不会被热替换。

开发验证除 `npm test` 外，需用 `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" wiring.mjs` 检查真实 Loader 的预设组合，再运行同一环境下的 `offline.mjs` 验证隔离实例的 strict 模型切换。仅 YAML 解析成功或 Host 单元测试通过不代表预设接线正确。

## 配置适用渠道

默认匹配 `xingchiapi`、`xingchiapi-vision` 和 `openminds`。如果已有自定义 `providerIds`，请保留原有渠道并加上 `openminds`。

```yaml
providerIds:
  - xingchiapi
  - xingchiapi-vision
  - openminds
  - my-xingchi-alias
```

填写的是 provider ID，不是模型名或界面显示名称；大小写敏感，不做包含、前缀或模糊匹配。设为空数组 `providerIds: []` 可关闭本插件的自动轮数触发。自定义 ID 只决定本插件在哪些请求上检查历史，不能证明其他服务也有 Xingchi 的服务端轮数限制。

## 切换模型时的压缩预算

Basic 先扣除模型输出额度，再从消息预算中预留 65,536 个 token。若默认预留导致压缩阈值低于或等于默认保留量，插件仅为这次检查改用消息预算的 20% 作为预留量，再交给 Basic 检查。以 72,000 的消息预算为例，压缩阈值从 6,464 调整到 57,600，保留量仍为 11,520。历史过长时，Basic 仍须将历史压到阈值以下才能切换。

仅处理所选渠道的默认预算冲突。插件不修改全局配置、模型窗口或输出额度。自定义预算、没有剩余消息空间、找不到安全压缩范围等情况仍由 Basic 处理。

## 断线重试和备用模型

在选定渠道的步骤开始前或紧急压缩时，Basic 生成摘要遇到 `ECONNRESET`、`ETIMEDOUT` 或 `upstream_error` 等临时故障，插件等待 500 毫秒，再用原模型重试一次。即使不足 85 次回复也能重试。取消操作会停止等待。

备用模型默认关闭。要启用，请同时填写 `fallbackProvider` 和 `fallbackModel`，分别使用已接入的渠道 ID 和模型 ID。原路重试仍遇到临时连接错误时，插件会向不同的备用模型发送一次待摘要历史，可能包含工具内容并产生费用。只选择你信任的渠道。备用模型不会取代聊天模型。若切换前仍无法压缩，DSH 可能继续报告 `MODEL_SWITCH_COMPACTION_FAILED`。

## 触发和保留

插件在每个模型步骤前检查本次选定的渠道。只处理 `providerIds` 中完整匹配的 ID。Basic 关闭自动压缩时，本插件也不触发。

当前有效历史中的每条 `assistant` 消息算一次，包含只有工具调用的回复。工具返回、用户消息、摘要和已被摘要替换的原文不计数。到 85 次后，在下一步请求前交给 Basic 生成摘要。普通对话会压缩前 65 次，保留最近 20 次回复及相关输入；为避免拆开工具调用和返回，可能多保留几次。初始系统消息留在原位。

长历史每次摘要最多包含 85 次模型回复，每个步骤开始前最多启动 3 次轮数压缩。只有 Basic 成功替换历史且回复数下降，才继续处理仍然达到阈值的历史。摘要请求可能计费。日志中的 `[Xingchi] 有效模型回复 85 → 20` 表示本插件已确认替换成功。

## 渠道与故障

- Basic 默认用最近回答的模型生成摘要，切换时可能由上一渠道计费。若 Basic 显式指定了摘要渠道，插件仅在该渠道与本次选定渠道一致时触发轮数压缩。计数包含跨渠道历史。Basic 自己决定何时按 Token 压力压缩。
- 如果摘要调用的模型被服务方明确标记为暂停，且错误消息给出可用替代模型，插件对这次摘要在原摘要渠道按建议改用该模型重试一次；自动摘要和手动 `/compact` 都适用。只识别“已暂停并明确建议替代模型”的错误，不会改全局 Basic 配置；替代请求仍可能计费，且服务方未给建议或替代模型也失败时，压缩仍会报错。
- 模型切换的摘要请求若被上一渠道以 `403 client_not_allowed` 拒绝，插件仅对这次摘要改用本步已选模型重试一次；不伪装客户端标识、不改变全局 Basic 配置。此操作会把待摘要历史发送给目标渠道并可能产生费用；若目标渠道也拒绝，请按服务方支持的接入方式处理。
- 轮数压缩失败或无进展后，每新增 5 次有效回复再试一次。例如第 85 次失败后，在第 90、95 次继续尝试，直到压缩成功。历史被替换后重新计算。
- 收到 `session_turn_limit_exceeded` 错误码时，插件可跳过等待，在同一步额外尝试一次紧急压缩。仍需保留至少 20 次回复和当前输入。只有历史已替换且有效回复数下降，插件才请 DSH 重试当前模型请求一次。插件不会重新执行工具。取消、压缩失败或同一步再次触顶时，交回 DSH 处理。
- 失败时先在空闲会话检查摘要渠道，再按需运行 `/compact`。本插件不写会话日志、不伪造溢出、不新建会话。它减少的是请求历史，不能保证重置 Xingchi 独立维护的服务端轮数。如果缩短后仍报 `session_turn_limit_exceeded`，可自行保留摘要并新建会话。

## 离线复验（源码目录）

```sh
node --check index.js
node --test
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" offline.mjs
```

最后一条在 DSH Desktop 的工具终端运行，需要 `DSH_INSTALL_DIR` 指向对应 CLI 包。它新建隔离的 Cordis 实例，使用内置会话、投影、Token Meter 和 Basic，只有 LLM 服务和输入数据是模拟的。没有加载用户的 profile、真实对话或网络适配器。测试不随运行包分发。

版本锁定是因为当前实现读取 Basic 的 `compactionAnsweredRoute` 状态和已解析的策略。升级 DSH 后，应先核对引擎、投影及路由策略并重跑测试，再调整版本范围。
