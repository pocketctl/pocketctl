# D · 会话提醒、核验及复核 · 供 E 合入

正式入口仍为 ui-design/baseline/{web,ios}/index.html。沿用当前会话菜单、待办详情和讨论状态。新增内容仅供本地试点，未更新正式入口或 CHANGELOG。

## Web 插入位置与状态

在 SessionActions 当前会话菜单打开对话框，使用 SessionPilot.vue。按实际能力传入对应区块，未授权不传。切账号、主机、Session 行或授权代次时按 scopeKey 重新挂载，清空报告和选择，忽略旧响应。busy 时冻结按钮，只有服务端确认才改变订阅状态。单列布局沿用 surface、border、accent 及前景色变量。中英文字串和状态对照见组件。

| 场景 | 中文 | English | 交互 |
|---|---|---|---|
| 未绑定 | 绑定本人飞书 | Link my Feishu | 进入本人授权，不输入接收人 |
| 已绑定 | 订阅本会话 | Subscribe to this session | 仅当前主机和会话行 |
| 已订阅 | 退订 | Unsubscribe | 保留本人绑定 |
| 全部停止 | 解绑并停止全部提醒 | Unlink and stop all alerts | 说明影响全部订阅 |
| 核对 | 结果未知，请核对原记录 | Unknown outcome. Check the original record. | 不提供重发，可退订 |
| 入口无效 | 提醒已失效或无权查看 | Alert expired or unavailable | 不显示原文，不改指向新轮次 |
| 只读检查 | 确认只读检查项 | Confirm read-only checks | 未选择时禁用，旧版本禁止回传 |
| 人工复核 | 选择材料和只读复核人 | Select materials and a read-only reviewer | 打开 A 的 review 预览，不转移权限 |

E 将 /app/im/return/:token 接回登录态，POST /api/im/open 后按返回的精确身份定位。open 只查看原问题，result_unknown 回查原记录。snoozed、submitting、resolved、expired 不生成新提醒，旧 revision 失效。completed 和 failed 只定位原事件。决定始终留在现有 Inbox。

核验卡片按来源显示单项结果、时间和完整提交。连接器显示的是回执接收时间，可信检查通过不构成人工签收。复核意见以原会话只读备注返回，返修由人发起。无投票或自动执行按钮。

## iOS 对应交互

此次链接先回手机 Web。原生待办继续使用已有登录、原事件定位和只读状态。原生若后续接入，失效时清除旧内容并提示，iPad 沿用详情面板，讨论缺席与超时显示停止。本次无原生实现或真机验证。

## CHANGELOG 候选条目

2026-12-30 · D 独立 Web 组件完成本地交互验证，见 day/D.md。尚未接入正式菜单、公共路由、真实回执、iOS 或生产，待 E 统一集成。

## Round3 · 原会话独立复核 / Independent review

供 E 合入 Web SessionDetail。按当前用户的已接受 review 交接记录在来源会话内渲染 ReviewNote.vue。与 SessionPilot 相同的 surface、border、accent 和字体变量，手机按钮换行，原生按钮支持 Tab、Enter 和 Space。只渲染纯文本。iOS 原生未接入。

- props 为 locale (zh/en)、scopeKey（账号、授权代次和来源会话组合）、row（来源行号字符串）、request（deliver 原号）和 lookup。切换权限或身份须更新 scopeKey 或卸载。页面重新打开时只读原请求。
- lookup(request,body) 用现有 Bearer 客户端 POST 到 /api/pilot/reviews/ 加 encodeURIComponent(request)，传入 body 不添加其他字段，404/401 返回 null，网络异常抛出。仅用户点击“确认已读 / Acknowledge”携带 event_id。丢失回执后刷新只查 row。
- origin 事件交给已鉴权的目标历史定位，使用 target.daemon_id、session_id、row 和 event_id（Relay 十进制行号字符串），复查 native_event_id、turn_id。定位失败保持关闭。不要发送任何用户消息。
- 状态依次覆盖等待、结果待核对、等待人工确认、已确认、停止和失效。中文和英文状态见 ReviewNote.vue 的 labels。无自动执行或批准操作。公共接线、正式基线和 CHANGELOG 由 E 汇总。
