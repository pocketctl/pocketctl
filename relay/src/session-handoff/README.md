# 个人交接接线说明 · D1

E 在已鉴权的个人会话边界提供 HandoffService，鉴权 userId 只取自服务端。目录与运行时由 Ports.read 重新授权，源和目标使用原始行、daemon_id、session_id、revision。禁止共享、子会话、观察源及已归档或撤权会话。旧协议不返回 handoff 能力。关闭时 read 仍须允许核对本人原请求，handoff=false 且 Worker 阻止新派发。未接入时不注入 handoffKey。

建议 E 迁移如下，应用不自动建表。账号删除与会话退役按现有隐私策略同步处置。记录不存正文，history 按最新在前展示。

```sql
CREATE TABLE session_handoffs (
  seq bigserial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_row text NOT NULL,
  request_id text NOT NULL,
  record jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,request_id)
);
CREATE UNIQUE INDEX session_handoffs_pending ON session_handoffs(user_id,source_row)
  WHERE record->>'phase' IN ('waiting','result_unknown');
CREATE INDEX session_handoffs_history ON session_handoffs(user_id,source_row,seq DESC);
```

- Web handoffKey 的 scope 绑定 Relay、账号和权限代次。available 只对已授权来源或仍可核对的原请求返回 true。catalog / submit / check 分别映射服务同名方法，未知响应只查原号。open 在重新授权后按现有 /session/:sid 和 host 查询参数 push，保留来源历史栈；显式返回按钮由 E 导航层使用 source，回跳重新核权。独立浏览器入口 browser-tests/session-handoff.html 使用合成目标，禁止在正式入口导入。
- Relay 用 handoffJournal(pool) 提供四个持久化和回查方法。其余 Ports 由个人会话适配器提供。read 返回服务端允许人工选择的候选事件和目录授权项，按模式限定目录与权限。create 仅传服务端验证的主机、Agent、目录、独立最小权限和全新 request_id，沿用 session_create，禁止 prompt、auto_create_dir、force、继承审批。send 复用 user_message，保留目标授权和 new_turn，不透传原请求。两者实际派发前再检查权限、revision、目录、忙闲与开关。回执查询复用 readSessionCreateResult 和 readMessageReceipts。
- B 仅消费 catalog.history 的 RecordView，按 request_id 去重，create_request_id 关联创建。展示源、目标、模式、阶段与原因，不计作新任务。accepted 仅指目标已接收，不代表执行或验收。撤权不展示原链路。
- D 只接 mode=review 且 readOnlySandbox 已证实的目标。只传用户选定并删改后的纯文本，不自动传附件、源上下文或权限。意见用原交接 request_id、目标行和目标 event_id、turn_id、意见引用与版本关联。由人预览后回源，重新核权。未确认前不向源发消息、不触发执行或审批。意见回传 UI 与 D 接口尚未集成。

Web 与 Relay 独立 Docker 构建上下文不共享文件。两个 types 文件保持逐字节一致，合入前从根目录执行 `cmp web/src/types/sessionHandoff.ts relay/src/session-handoff/types.ts`。浏览器测试入口仅供完整仓库本地使用。

## 独立接口

E 可调用 registerHandoffRoutes(app, service, authenticate)。authenticate 应复用 verifyAccessTokenWithRevocation 并返回当前 userId，未通过返回 null。Web 通过 provide(handoffKey, handoffTransport(options)) 接入，options.scope 使用响应式 getter，账号、Relay 或权限代次变化即更新。三个 POST 入口均在 /api/session-handoffs 下，catalog 接收 {source}，submit 接收 Action，check 接收 {source,request_id}。20 秒超时后无自动重发，不自动跟随重定向。查无原号或无法可靠识别回执时不自动重试。当前未注册公共路由，未配置能力。

## D2 选材契约

review.example.json 是脱敏的只读复核记录。源事件的 event_id 是 Relay 正十进制 int64 字符串，turn_id、request_id 为对应事件原始身份。外层 request_id 是独立动作号。执行型手填项使用 origin=manual 与服务端生成的 material_id，无 event_id。用户确认发送时提交 confirmed=true，服务端按鉴权账号记 confirmed_at、preview_sha256。复核不接受手填项，允许删改预览。引用只定位来源，不作为恢复正文的授权。confirmedReviewText 只接收当前授权目标原生 user_text 及已核权记录，核对目标身份、消息号、轮次和摘要，缺证据不返回正文，禁止改用原文。复核结果只回人工备注。Board 在本次鉴权 catalog 上调用 handoffEvidence，按来源 session_id 挂入 personalEvidence。不要将未授权的其他行传给 Board。

## D2 个人服务

E 可在鉴权边界直接构造 `personalHandoff({pool,router,grant,inspect})`。grant 对接 pilot/policy 的 grant，inspect 只从受信任的主机侧取得当前用户、源行和允许主机对应的 RuntimeProof[]。没有证明时返回空数组，禁止从客户端字段、标题、cwd 字符串或仅凭 online 构造证明。普通创建和发送都经过现有 Router。关闭 handoff 时保留仍授权的 hosts、sources 和 revision 以便核对。正式入口需按本模块路由签名注入服务，DDL 由 E 注册。

- 现有目标须绑定行号、主机、Session、Agent 和目录。无 session 的证明只表示独立的新建授权，不能借用已存在目标的权限。generation 在策略或运行时权限变化时换代。同机可用 verifyLocalDirectories(host, grants) 校验规范路径和 host:设备号:inode，远端目录只能由对应 Daemon 实测。isolated 需有独立工作区证明，不可从路径差异推断。
- 复核目标须不可写、不可提权且只读。新建 Codex 完成后重新取得实际沙箱证明，不能以创建参数代替。对正在写入的源只允许工作区已隔离的执行目标。检查与实际写入之间仍需 Daemon 维持同代授权或拒绝，未具备该保证前不开放。
- 仅核对持久化的 v2 native_echo / native_ack 后显示接收。提交成功仅等待，原始正文不进入日志。真实 Router 专库测试使用回环假 Daemon 和合成回执，需 RUN_POSTGRES_INTEGRATION=1 且通过专库保护。

## 第三轮联调

- 已有目标由 inspect 返回的个人行与实时主机证明匹配。受管 terminal 可作来源，仍要求授权来源、管理身份、实时目录及运行实例。执行目标必须有可信停写或隔离证明，复核目标必须只读且不可提权。当前本地试点由 E 负责最终签票和常驻端执行前复验。无证明时不对外开放写入。普通创建使用 on-request + workspace-write，never + read-only 仅适用于明确支持它的可信复核创建路径。
- dispatch(user, command, context) 的 context 来自服务端，revision 取策略代次。pins.origin 和 pins.destination 各自绑定 generation 与 workspace。创建时还须校验 grantId 以及授权的独立运行目录。返回 true 表示已提交 Router，明确未派发才返回 false，未知抛错。仅测试允许使用未注入 dispatch 的 Router 适配。
- 浏览器在 submit 时回传本页 catalog.cursor，每次创建或核对后重新读取目录。另一个标签提交旧版本，即使生成新号也不能再次认领。HTTP 断开可能导致相同 POST 抵达两次。重新核权且相同账号、来源行、请求号和提交摘要完全匹配时，只读回原记录。重试不得重建、重复发消息或自动增加权限。
- 按原号 check 检查独立 v2 原生回执的目标行、消息号、请求号和逻辑轮次。缺独立回执时，仅接受可核实的 Codex 根输入回显。使用 native-input 事件键、原生轮次、按 internal/turn.LogicalTurnID 重算的逻辑轮次、目标正文和预览摘要，不从源事件拼接正文。native.ts 的 verifiesThread 用于独立原端取证，无客户端上传证明入口。
- D 服务在重新鉴权后读取 session_handoffs.record，runtime 对应 target.revision，不能代替对当前运行实例和授权的实测。投递的 request_id 与 msg_id 相同。received_turn_id 是逻辑轮次，原生轮次来自目标 user_text.source_turn_id。浏览器不接收服务端 runtime、binding、submission 或 pins。
