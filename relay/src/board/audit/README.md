# Board 离线对账 v1

在仓库根目录用 Node 22 运行。无需网络、数据库、依赖或凭据。OUT 指向新建的隔离输出目录。

```sh
node relay/src/board/audit/example.mjs > "$OUT/example.json"
node relay/src/board/audit.mjs "$OUT/example.json" > "$OUT/report.json"
```

输入为 E v1 的 normal.audit 单对象。不得传整份预览、业务正文、供应方原号、认证材料或原始日志。仅在已授权导出中用稳定代号代替真实身份。程序校验各层身份一致性，不能代替服务端鉴权。撤权后不再导出。整数使用非负安全整数或十进制字符串，不知道时填 null。输出大整数用十进制字符串。

- 顶层 version 为 1，source 建议为 synthetic、history 或 glm，candidate 为候选完整 SHA，window.start/end 为带时区时间，userId 为正整数，grant 为授权代次。一次文件只含同一窗口及同一授权。使用独立、起始为空的会话，或导出与 timing 同范围的全量记录。切勿拿短窗口去比较会话累计。
- sessions 每项给出 role(main/review)、daemon_id、session_id、正十进制字符串 row、端点 revision、运行时 generation、requests、timing 和 board。运行时代次切换请分开导出。脱敏标识只用字母、数字及 _ . : @ + -，最长 256 字符。
- requests 每项保留 request_id、kind(task/review/probe/retry)、native_turn、turn_id。缺映射填 null，独立汇总只能放在对应 Session 一条无轮次记录，禁止均摊。按实际映射分组，重试保留每次预扣的 provider.id 和 status(ok/error)，usage 缺失填 null。native 每项含 id、last、cumulative；相同原生 id 的相同记录只记一次。累计游标不参与相加或做差。原生和供应方的 input 含 cacheRead、cacheCreate，output 含 reasoning，total 为输入输出之和。
- projection 每项含 logical_usage_id、accounting_version、quality、tokens。仅导出同授权根行最终事实，排除撤权，按主键保留最新修订。只计 normalized-v1、normalized 的正增量。投影、timing、board 的 input 已扣缓存，total 已含缓存，缺分量不得自行补零。timing 取实际 API 同行读回，board 为实际页面分量，沿用 tokens、tokens_exact、tools。tools 是根工具开始数，不能用 Git 回执数补齐。
- 可选 session.turns、waits 为独立原始边界配对，结构同 timing.turns、waits，分别按 turn_id、id 去重。tool_events 每项需 id、runtime、invocation_id、phase(start/result)、actor(root/child)、outcome(success/failure/unknown)。board.finishedMs、spanMs、resolvedMs 为实际显示换算的毫秒。等待按已解决区间并集。没有等待证据时保留 null。
- links 只取本链路有权查看的复核关联，双端四字段必须一致，revision 对应 grant，request_id 必须命中复核行请求。已读、当前文件版本均不能推出采纳。无独立平台证据仍为 missing，禁止用工具结果替代。

输出 sessions 按会话分开，requests 下为各轮证据。providerToNative、nativeToProjection、projectionToTiming、timingToBoard 均为后层减前层，缺项为 null。activity 分别列出证据、API 及页面。issues 为矛盾，gaps 为关键缺口，notes 为未能核实的分量。费用与业务采纳不推断。

退出码 0 只表示可比值相符，仍需读 notes 和 partial。1 为矛盾，2 为格式、身份、撤权或冲突输入，且不输出明细，3 为关键证据不全。不能凭 0 宣称真实模型验收。保留候选 SHA、输入来源和输出并复核每次实际预扣。

独立回归运行 node --test relay/src/board/audit/check.mjs。身份或代次冲突会拒绝整份导出。缺输入、输出或缓存读不按零计，界面无来源却显示零等待会报矛盾。

工具结果可在 timing 和 board 分别提供 tool_outcomes，字段为 success、failure、unknown，未展示的项填 null。activity.factsToTiming 和 timingToBoard 逐项列出累计毫秒、跨度、等待并集、调用及结果次数的差额，缺少任一侧为 null。不得把未知结果记成失败。原生或供应方事件若附 request_id，须与所属请求一致，子 Agent 消耗不能作为根行输入。

## R5 · 按根轮次核对

从仓库根目录执行以下命令。合成示例应退出 3，只有主行缺少业务请求号，不能据此签收真实模型调用。

```sh
node relay/src/board/audit/example.mjs --r5 > "$OUT/r5.json"
node relay/src/board/audit.mjs "$OUT/r5.json" > "$OUT/report.json"
```

实际导出使用新文件和独立受权来源。source 取 loopback（回环）或 managed（受管实测，模型与业务验收另记）。requests.kind 可为 task、self_test、review、probe 或 retry。仅有工具自测时用 tool_events 保留活动，不构造模型请求。request_id 缺失填 null，保留独立的 turn_id 和 native_turn。新增 anchor 仅含根 turn_status 对应的 event_id（Relay 行，十进制字符串）和 native_event_id（原生事件键）。不要用最终文本、工具事件、创建号或投递号替代该事件。

分别从授权事件、timing API 和 Web 轮次明细提取 sessions[].turns、timing.turns、board.turns。每行按同一份脱敏映射提供 turn_id、source_turn_id（对应 native_turn）、event_id、native_event_id。根事件和 API 另提供起止时间和状态，保留准确单位。只在四个字段跨三层均相符时输出 turn_verified。缺层为 unverified，冲突报差异。缺业务号单列 request_id_unknown。已定位不证明请求号或单轮消耗，不要将 Session 总量分摊。累计投影显式标 mode=cumulative，排除后再对增量去重。保留旧版 v1 输入兼容性。

核对工具自测时，在 tool_events 的根 start 上提供 event_id（Relay 行号字符串），id 仍是去重用原始标识。按界面顺序分别导出 timing.tool_refs 和 board.tool_refs，均为最多八项的数组，每项只含 event_id 与 outcome（success、failure 或 unknown）。结果行不得代替开始行。核对仅证明此调用的观测结果，不证明具体测试范围、平台通过或人工采纳。

## R5.1 · 双端运行时代次

在授权有效时将来源与复核目标各自的受管运行时记录独立脱敏，勿将浏览器、daemon 连接代次或授权版本当作运行时代次。用相同映射表替换账号、主机、行号和标识，保留各自身份的差异。只处理本轮授权材料，不含文件、消息、命令、令牌或连接串。

```sh
# 仅检查导出结构，使用新建私有目录 OUT
node relay/src/board/audit/example.mjs --r51 > "$OUT/example.json"
node relay/src/board/audit.mjs "$OUT/example.json" > "$OUT/example-report.json"
# 真实采集的脱敏导出单独运行
node relay/src/board/audit.mjs "$OUT/input.json" > "$OUT/report.json"
```

本轮在原 v1 顶层添加 runtime_bindings 数组。每条从独立运行时证据导出 kind=runtime、userId、grant、daemon_id、session_id、row、revision 和 generation，与同一端的 Session 对照。缺少独立证据时省略该条，保留数组，工具报告 runtime_binding_missing。连 Session 身份本身的必需代次也没有时不要造值，缺身份拒绝输出。runtimeVerified 只表示两份导出相符，无法证明采集器身份或在线授权状态。旧版无数组时为 null。

示例预期退出 3，源和目标的 runtimeVerified 均为 true，均可定位根轮次，工具开始行是 21，22 是结果，主请求号缺失。换端、改代次或改成连接记录会退出 2。回环演练标 source=loopback，输出 metering=simulated、actualModelTokens=null。即使有实际受管进程和工具活动，也不能用其记录宣称已发生真实模型开销。只有声明为 glm 的独立供应方记录才计算供应方报告总量，缺失仍为 null，不估算费用。实际核验同时查看 code、issues、gaps、notes 及 partial。

## R5.2 · GLM 双端离线核对

E 在有效授权窗口内导出上述脱敏 v1 双端结构，每个根轮次只给一个 requests 条目。真实供应方记录使用 source=glm，回环另存为 loopback。只给本地文件，不需要环境凭据。仓库根运行一次即可。

```sh
node relay/src/board/audit.mjs "$OUT/input.json" > "$OUT/report.json"
```

- 同轮失败、重试和多次调用全部放在该条目的 provider 数组，每次预扣使用独立稳定代号。保留 status 和 usage，缺用量填 null。整条重复导出按内容去重。请求号、逻辑轮次、原生轮次或任一锚点键重合而内容不同会拒绝，避免给同一轮再次记账。两端独立核对。
- 逐端检查 runtimeVerified、requests[].location、providerCalls、activity.evidence.tools 和缓存分量。原始 input 已含 cacheRead 和 cacheCreate，原生 last、供应方及投影是独立核对层，不能相加。缺运行时绑定、定位锚点或 GLM 输入、输出、缓存读时退出 3（若另有矛盾，退出 1）。
- providerCalls 只含可见尝试。某轮缺供应方记录时 provider 是已导出部分，actualModelTokens 保留 null。即使所有导出行相符，仍需 E 独立核对预扣清单和导出覆盖范围。cost 保留 null。检查用例中的 GLM 形状数据全部为合成数据。

## R5.3 · 从看板独立记录逐轮增量

新导出在顶层加 `"turn_usage": true`。历史导出保持原样。按授权账号、主机、Session 和行分别打开主会话与复核会话，展开各自的个人工作。先独立记录可见页面，再核对 API。勿复制 timing 或会话汇总填充页面记录。记录不足时不要构造轮次或补零。

- 每个可见轮次在 `board.turns[]` 下记录逻辑轮次 turn_id、原生轮次 source_turn_id、Relay 状态事件行 event_id（十进制字符串）、原生事件键 native_event_id。仅页面显示本轮增量时添加 usage，含 samples 及 tokens 的 input、output、cacheRead、cacheCreate、total，输入不含缓存。未知用 null。另在 `timing.turns[]` 保留 API 自身记录。
- `sessions[].turns[]` 仍从原生与 Relay 根状态事件取证。实际原生自启缺业务请求号时保留 null，创建号、投递号、用量事件键均不能补作业务号。复核关联按独立投递号校验。相同主机的不同目标分别取证。回环单独导出为 loopback，不归入真实模型开销。
- 运行原一步命令。查看 `sessions[].requests[].turnUsage` 两列，以及 issues 和 gaps。四项锚点齐全一致才核对分量与增量条数，缺少页面证据时不凭汇总签收。报告仅能比对输入，无法证明记录是由人独立读取的。
