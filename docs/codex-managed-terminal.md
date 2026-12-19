# Codex 终端、Web 与 iOS 共享控制

Pocketctl 可以让新启动的 Codex 终端会话与 Web/iOS 共享同一个长期运行的 Codex app-server。终端继续使用官方 Codex TUI；审批、问题、标准 MCP elicitation 和会话进度会投影到 Pocketctl 客户端。任一端先完成交互后，其他端会收敛为“已处理”。

该能力使用 Codex 官方 `--remote` 接口，不自行复刻 TUI。最低支持版本为 Codex CLI `0.144.1`，并且启用时还会生成本机 schema 检查必需的 app-server 能力。

> 本文只描述 **Codex CLI** 的受管控制。OpenAI Codex Desktop 创建的 rollout 会由 daemon 自动监听并以独立的 `codex-desktop` Agent 类型同步，但属于只读 Observer：Web/iOS 可查看历史和后续增量，不可输入、审批、中断、终止、恢复或创建 Desktop 会话。PocketCtl 的新建会话入口始终创建 `codex` CLI 会话。

已有原生 CLI 会话可从 Web/iOS 选择「托管此会话」。原端占用时可等待或取消，就绪后按原 ID 续聊。[已有会话托管步骤与 CLI 命令](getting-started.zh-CN.md#继续已有的-codex-cli-会话)

## daemon 启动与启用

需要 Codex 完全访问（`danger-full-access`）或无需审批（`never`）时，参见
[托管会话控制与完全访问权限](getting-started.zh-CN.md#托管会话控制与完全访问权限)，
按说明开启 daemon 本地高权限开关，并在 Web/iOS 新建会话时选择权限。
共享控制本身不要求跳过审批；开启该开关不会自动提升已有会话权限。

正常执行：

```bash
pocketctl daemon start
```

daemon 首次启动会检测 OpenCode 和 Codex。满足版本与能力要求且用户尚未明确选择时，会自动安装对应 Pocketctl launcher；Agent 未安装、版本过低或能力探测失败时只输出一行提示，**不影响 daemon 或其他 Agent 启动**。如需跳过本次检测与自动启用：

```bash
pocketctl daemon start --no-agent-auto-enable
```

也可以随时单独操作：

```bash
pocketctl agent codex enable
pocketctl agent codex status
pocketctl agent codex disable
```

`enable` 和 `disable` 都不要求重启 daemon。启用后若当前 shell 尚未加载新的 PATH，请开启新 shell 或重新加载登录 shell；daemon 会在第一次受管启动时按需创建 app-server。

`enable` 只安装 Pocketctl 的透明 launcher，不重新安装 Codex。Pocketctl 仅支持 macOS/Linux，默认在 `~/.pocketctl/bin/codex` 创建 shim；Windows 不再提供 launcher、二进制或验证支持。`disable` 只移除 Pocketctl 创建的 launcher/PATH 配置，不卸载 Codex，也不删除 `$CODEX_HOME` 中的 thread 数据。

## 终端命令是否变化

日常操作不变：

```bash
codex
codex "检查这个项目"
codex resume <thread-id>
```

launcher 从 daemon 取得本机 app-server 地址后，实际调用官方命令形态为：

```bash
codex --remote unix:///private/path/pocketctl-codex.sock
codex resume <thread-id> --remote unix:///private/path/pocketctl-codex.sock
```

这部分参数由 launcher 自动追加，用户不需要先执行“连接 App Server”命令，也不需要手工维护 socket。

### 复制退出提示中的重连命令

Codex 退出终端时打印的 `--remote unix:///...` 可能指向某次启动的 launcher socket，也可能指向 `app-<home-hash>-<generation>.sock`。这些地址都依赖当时的本地进程。实例重建后，旧地址可能不存在；`No such file or directory` 本身不能证明会话数据丢失。

当 `codex` 经过 Pocketctl launcher 时，以下两种复制命令会按当前 `CODEX_HOME` 重新 Acquire daemon 管理的 runtime，再调用官方 Codex：

```bash
codex --remote unix:///private/tmp/pocketctl-<uid>/codex/app-<home-hash>-2.sock resume <thread-id>
codex --remote unix:///private/tmp/pocketctl-<uid>/codex/app-<home-hash>-2.sock agents
```

同时支持 `--remote=<uri>` 和 `resume <thread-id> --remote <uri>`。重连保留原始 thread ID 和其他参数，并绑定终端进程租约，退出后按现有逻辑释放租约。`agents` 获取 runtime，不创建新会话，也不替用户选择或停止任务。

自动接管仅适用于当前 OS 用户的 Pocketctl runtime 目录（或同一环境配置的绝对路径 `POCKETCTL_CODEX_RUNTIME_DIR`），且 socket 文件名中的 home hash 必须与当前 `CODEX_HOME` 一致。未知或外部地址、其他用户目录及其他命令继续原样传给 Codex。若 shell 与 daemon 的自定义 runtime 目录不同，需先恢复相同配置。

账户不匹配、旧式无 home hash 地址、缺少明确 thread ID 会给出错误提示；daemon 不可用、集成未启用或缺少匹配的重连客户端时，不静默回退到 native，也不强制停止现有 runtime。先检查 `pocketctl daemon status` 和 `pocketctl agent codex status`，恢复原账户环境后重试。

该行为需要运行包含此修复的 Pocketctl launcher；直接执行官方 Codex 二进制或使用 `codex --native --remote ...` 会绕过修复。也可以在原账户环境下使用不带旧 socket 的 `codex resume <thread-id>`；普通启动仍遵循原有的 daemon 不可用时 native fallback 规则。

此修复覆盖过期地址的重连入口，不证明特定用户的 runtime 为何退出，也不把“ctl 列表未展示最新会话”的独立问题视为已修复。

### 多 Codex 账号

每个 Codex 账号应使用独立的 `CODEX_HOME`，并把额外目录加入 daemon 的 allowlist。前台 daemon 可这样启动：

```bash
pocketctl daemon start --codex-home ~/.codex-a --codex-home ~/.codex-proxy
```

使用系统托管服务时，在安装服务时固化相同参数：

```bash
pocketctl daemon service install --codex-home ~/.codex-a --codex-home ~/.codex-proxy
```

也可用 PATH 风格的 `POCKETCTL_CODEX_HOMES` 配置额外目录。每个 shell 别名或脚本仍需设置它自己的 `CODEX_HOME`，例如 `CODEX_HOME="$HOME/.codex-a" codex`；只有命令名不同、环境相同的别名无法区分账号。

Pocketctl 为每个 allowlist home 分配不暴露本机绝对路径的 ID，并启动独立 app-server、socket、generation、lease 与恢复状态。未配置的 home 不会静默接入默认账号。Dashboard 仍只显示一台真实主机；Web/iOS 的新建会话在选择 Codex CLI 后显示账号选择器（单账号时自动选择并隐藏），会话列表显示账号标签并支持筛选。

`exec`、`review`、`login`、`logout`、`mcp`、`plugin`、`app-server`、`completion`、`update`、`doctor`、`sandbox` 等非交互或管理命令保持 Codex 原生执行；外部 `--remote` 地址保持原生执行。唯一例外是上述 Pocketctl 自有 socket 重连命令。

单次绕过 Pocketctl：

```bash
codex --native
codex --native resume <thread-id>
```

## 实现原理

```text
Official Codex TUI ── launcher socket ──┐
                                        ├── one app-server per configured CODEX_HOME
Pocketctl daemon client ────────────────┘                │
                                                  └── Codex thread / turn / item authority

Pocketctl daemon ── authenticated Relay ── Web / iOS
```

Pocketctl 0.144.1 实机 spike 验证了同一 app-server 上的两个已初始化连接可以观察同一 thread 的待处理请求；Web/iOS 通过 daemon 回答后，app-server 向官方 TUI 发送 `serverRequest/resolved`，原生审批界面随即关闭。daemon 重连并恢复 thread 后，app-server 会重新投递仍待处理的请求。受管 TUI 与 daemon 各有一条连接通往同一个 app-server。在启用终端输入见证的主机上，launcher 转发 TUI 连接，并将经过身份校验的原生请求与回执关联起来。

app-server 是交互结果的最终权威来源。Pocketctl 在本地也做 first-writer-wins 原子收敛，避免同一 daemon 上的多个远端客户端重复写入；跨连接最终以 app-server 接受的第一个响应为准。

daemon 为每条连接发送 `initialize`，随后发送 `initialized`，并按运行时生成的 schema 做版本/能力协商。当前只 opt in `experimentalApi`；在 Web 与 iOS 完整支持 OpenAI 扩展表单前，不声明 `mcpServerOpenaiFormElicitation`。

### 服务 PATH 与 Codex 升级收敛

LaunchAgent（macOS）和 systemd user service（Linux）不会自动获得交互 shell 的 Node 路径。执行 `pocketctl daemon service install` 时，Pocketctl 只把当时有效的 `PATH` 写入服务定义；不会写入 token、代理、API key 或其他环境变量。该修复发布前已安装的受管 daemon 需要重新生成一次服务定义：

```bash
pocketctl daemon service install
```

不支持手工编辑 plist 或 systemd unit 作为修复方式。若 Node/Codex 被移动到了另一个安装前缀，先执行 `pocketctl agent codex enable` 更新 launcher 的真实 binary 记录，再重新安装 daemon service。

通过 PocketCtl launcher 启动 `codex` 或 `codex "prompt"` 时，daemon 会从当前安装读取版本和协议能力。`codex --version` 可查询终端已安装的版本，`pocketctl agent codex status` 可查看各个 Codex Home 正在服务的版本、generation 和终端租约数。

- 每次新建终端都使用当前安装的 Codex。连续升级时，每个仍有终端或工作的旧版本保留自己的 app-server。daemon 重启后按进程身份和端点接回它们。
- 原终端的端点重连继续使用原代。关闭终端后，`codex resume <thread-id>`、`codex resume` 选择器和 `codex resume --last` 都用当前安装的版本打开所选历史。同代的其他会话可以保持打开。
- Web 或 iOS 创建的个人 Codex 线程可在同一个 `CODEX_HOME` 下用原 ID 恢复。项目运行时有远程端点且版本、程序和协议兼容时，TUI 接入原运行时，可以查看正在执行的回合。已有终端时，先退出旧终端。私有 stdio 或不兼容运行时需要等当前工作结束，再核验并迁移空闲线程。归属冲突或其他进程占用写锁时，先核对原终端和账户，勿删除锁文件或强制结束共享进程。
- PocketCtl 按发行包内容保存 TUI 和配套资源，各代引用可共享同一份文件。已运行的旧代缺少客户端时，可以在原 `CODEX_HOME` 下运行 `pocketctl agent codex repair 0.174.0` 修复该版本。显式加 `--registry` 可从配置的 npm 源下载并校验。新建最新版终端可以独立进行。
- 对 npm 安装，在 TUI 中选择 **Update now** 后等 npm 完成，再运行原来的托管命令（例如已配置的 `codexd`）。新终端从更新后的安装入口选择版本。

## 支持的交互

- command execution、file change 和 permissions 审批。
- `requestUserInput` 单选、多选、自定义答案和 secret 输入；secret 只进入即时 app-server 响应，不进入 resolved 事件或日志。
- MCP 标准 `form` 和 `url` elicitation；支持字符串、枚举/带标题枚举、布尔、整数/数值、多选以及长度/范围/格式约束。
- MCP `accept`、`decline`、`cancel`。接受表单时，填写内容只用于即时响应，不持久化到 resolved 投影。
- 当前不远程展示 provider-specific `openai/form`；该请求保留给官方 TUI 处理。

终端、Web 和 iOS 同时看到同一个请求时，先被接受的回答获胜。其他端收到 `resolved_elsewhere` 后卡片禁用，不能再次提交。

### 停止当前回合

Web 和 iOS 会先请求暂停待执行消息，等待 Codex 确认当前回合的结果。重复点击不会关闭共享运行时。10 秒后仍未确认时，核对最新回合后可重试。已暂停的队列需手动继续。关闭会话、删除历史与停止回合是独立操作。

## 生命周期、恢复与降级

app-server 按需启动，不会因为 daemon 运行就常驻一个未使用的 Codex 进程。终端启动后会绑定 generation/lease。daemon 重启时，私有 handoff 状态保存 app-server PID、endpoint、generation、活跃 lease 和 managed thread ID；新 daemon 采用原 app-server、恢复 thread 并重新订阅事件。连接意外断开时使用有界指数退避重连。

### Lifecycle ownership and mapping

Codex app-server 的 native event 是 lifecycle 的唯一输入；Pocketctl 只做下列 projection，不以单个 item 或 turn 推断 managed thread 是否可继续使用。`item/completed` 只对该 item 的 snapshot 权威，不能改变 thread availability。`turn/completed` 永不终止 managed thread：`completed` 与 `interrupted` 都收敛到 `idle`，`failed` 先发出 normalized error event，再收敛到 `idle`。只有 `thread/status` 决定 managed thread 的 availability。

| Native event | Pocketctl projection | Composer |
|---|---|---|
| `turn/started` | `running` | stop/interrupt control |
| `turn/completed: completed` | `idle` | enabled |
| `turn/completed: interrupted` | `idle` | enabled |
| `turn/completed: failed` | normalized error event + `idle` | enabled |
| `thread/status: active` | `running` | stop/steer control |
| `thread/status: idle` | `idle` | enabled |
| `thread/status: systemError` | `error` | enabled only when managed runtime remains reachable |
| `thread/status: notLoaded` | `disconnected` | disabled |
| explicit kill/close | `killed/exited` | governed by managed runtime reachability |

`control_mode=managed` 表示 Web/iOS composer 在 managed runtime 与 daemon 均可达时保持可恢复，即使一个 turn 已结束。reconnect 的 hydration 必须恢复 thread snapshot 和当前 `thread/status`；不论先收到 `turn/completed` 后收到 `thread/status: idle`，还是顺序相反，最终都必须稳定为 `idle`。Relay 保持 protocol-neutral，只转发既有的规范化 projection；此生命周期调整不重写 production Relay，也不引入 DB migration。

旧的 `codex exec --json` backend 仍保留为功能和版本回退。受管能力不可用时：

- 首次启用前和普通 daemon 离线场景保留原生启动路径。已经进入托管升级流程的错误会提示重试。
- Web/iOS 仍可使用原有 subprocess backend 发起非受管 Codex 工作，但不伪造受管 TUI 的跨端审批能力。

| 情况 | 行为 |
|---|---|
| Codex 未安装 | daemon 提示并继续；Codex launcher 不会自动启用 |
| Codex `< 0.144.1` | daemon 提示并继续；保持原生 TUI/旧 backend |
| 版本满足但 schema 缺少核心或 `--remote` 能力 | 不启用受管模式，输出 capability 原因 |
| daemon/local IPC 不可达 | 普通启动沿用原生回退。检测到本 Home 正在托管升级时提示重试，显式重连也会提示重试 |
| Relay/网络中断 | 本机 TUI 与 app-server 继续运行，远端重连后收敛 |
| daemon 重启且 TUI 活跃 | 通过 handoff/lease 采用原 app-server，不创建第二份 thread |
| daemon client 掉线 | 有界重连、恢复 managed thread 和待处理交互 |
| idle runtime 的 binary/version/schema 已变化 | 下次 managed Acquire 滚动到下一 generation，保留 managed thread registry |
| 安装版本变化，旧终端仍在使用 | 保留原 generation 并启动新版。新终端登记到新版，旧终端退出并完成闲置回收后恢复为单代 |

如果 Codex 在启用后被降级到不支持托管的版本，配置可保持“已启用”。在托管版本切换期间，launcher 会说明失败原因。恢复兼容版本后可以再次从托管命令启动。升级 PocketCtl 时请同时更新提供 launcher 和运行 daemon 的 PocketCtl 二进制。

通过 `pocketctl daemon update`（含 `--no-restart`）或远端更新事务更换 daemon 时，如果活终端依赖编号交接文件、共享发行包引用、跨代线程写入权记录，更新器会检查官方候选二进制声明的读取能力。不兼容时保留当前安装，待对应代正常退役后可以重试。支持会话交接的远端更新可以保留共享 app-server 和已连接的受管终端。待处理的审批、提问和私有 stdio 项目中运行的任务会让升级暂时等待。详见[会话打开时的行为](daemon-update-authorization.md#会话打开时的行为)。

## 安全与可观测性

- Unix app-server socket 位于当前用户私有 `0700` 目录，socket/handoff/config 文件为当前用户私有权限；endpoint 不经 Relay 暴露。
- Windows 不在支持或发布验证范围内。
- Relay 只接收规范化后的 thread/turn/item 与交互投影；不会接收 app-server endpoint、认证材料或 MCP 表单提交内容。
- JSON-RPC request ID 保留 number/string 类型并绑定 generation、thread 和 request；旧 generation 或已解决请求会被拒绝。
- 日志不记录 prompt、answer、secret、token、认证头或私有路径。
- `~/.pocketctl/codex-telemetry.json` 只保存固定枚举 fallback 次数、重连次数和最后 generation，不保存错误原文或内容。

### 查看连续升级的本机影响

运行 `pocketctl agent codex status` 可以查看最近 30 天内本机托管新建的申请次数、第三个版本重叠的次数、重叠时取得目标版的次数、取得其他版本的次数、旧客户端不可用和托管申请失败次数。设备口径限于当前本机 PocketCtl 配置目录，在活跃、有重叠、受影响三个集合内各计一次。任何正常新建申请都计入活跃。申请时同一 Home 至少有两个不同版本被活终端、回合、交互或订阅等工作占用，目标版本又不同于这些版本时，计为重叠。重叠中取得其他版本或因旧客户端不可用失败，计为受影响。结果覆盖到 daemon 分配租约。TUI 随后的交互成功需要独立验证。

本机数据库 `~/.pocketctl/codex-launch-observations.sqlite` 保存操作摘要用于去重，并按请求记录阶段、意图、可识别的版本、占用代数、结果及时间。新记录写入时清除 30 天前的记录，查询始终只计算最近 30 天。状态输出按 daemon 版本列出覆盖到的申请次数，`?` 表示版本未知。协调器正在执行其他操作或某代交接记录无法恢复时，占用无法完整核对，列入重叠未知。未连到 daemon 的申请和已尝试 IPC 但缺少 daemon 版本选择证据的申请单列。无记录的旧版、版本不明以及无法访问观察文件的设备无法补算。状态命令的缓存用量是私有发行包目录中去重后的常规文件逻辑大小，内存是经过进程出生身份核验的 app-server RSS。

当前 Codex 观察记录仅在本机读取。Relay 的 OpenCode 心跳统计有独立的数据定义。全量设备覆盖、按账户去重的用户数、B/A 及全量受影响率均未知。

排查命令：

```bash
pocketctl agent codex status
pocketctl daemon status
pocketctl daemon logs
pocketctl daemon doctor
codex doctor
```

遇到上游兼容问题时先用 `codex --native`；长期关闭则执行 `pocketctl agent codex disable`。

## 发布前验证

日常受管回归：

```bash
make test-codex-managed
```

完整发布门禁（含 Web build、六平台 Go build 与可用时的 iOS simulator build）：

```bash
make test-codex-managed-release
```

官方 CLI smoke 使用 `npm install --global @openai/codex` 安装当前版本，检查最低版本、schema、Unix app-server initialize/second-client 和 runtime acquire。该 smoke 不发起模型 turn，不需要消耗模型调用。

逐项需求、自动化映射与真实环境步骤见 [Codex Managed Terminal Control 测试用例](codex-managed-terminal-test-cases.md)。

## 终端输入如何进入 Memory

在支持的 macOS 和 Linux 主机上，受管 launcher 为新启动或重新连接的 Codex TUI 建立本地 Unix socket。用户仍在原生终端中输入。launcher 将请求发送给同一个 app-server，并将可核验的提交和接收回执传给 daemon。运行中的旧终端可继续使用原连接，下次受管重连后使用新的入口。

对受支持的普通文本输入，可以沿同一会话核对原生消息 ID、Codex 确认的回合 ID，以及 Relay 用户事件中的 `memory_source.accepted_input_event_id`。发布端保留原有的原生消息事件。异常断连时仅凭发送动作无法确认结果，转发层不会代用户再次提交。原生客户端直接连接 app-server 或 daemon 无法验证提交时，对话仍可按观察事件上报。

前台终端的 Ctrl-C 由 Codex 处理。自动化程序只向 launcher PID 发送 SIGINT 时，子进程收不到这个信号。如需结束该受管启动，可向 launcher 发送 SIGTERM。

用户输入与最终回答分别验收。回答还需要已完成回合的完整原生记录、唯一的输入关联和符合 Memory 策略的操作历史。追加指令、混合输入、Skill 与证据不全的操作，均按原有来源规则判断。知识提取可能正常得出零候选，后续 Context 检索与交付有各自的回执。

可在安装了 Codex 的 macOS 或 Linux 开发机上复测原生回车。测试使用临时账户目录、隔离的 app-server 与本机模拟模型服务，在真实终端里连续提交两轮普通文本，逐轮检查一次前台模型调用、一条已确认的用户事件和最终回答凭据。

```sh
POCKETCTL_CODEX_TUI_SMOKE_BINARY=/absolute/path/to/real/codex \
  go test -v ./internal/session -run '^TestInstalledCodexTUIEnterMemoryProof$' -count=1
```

路径填写原生 Codex 安装入口。macOS 与 Linux 均已验证 Codex 0.173.0。遇到无法识别的客户端设置或内置工具声明时，该输入仅作观察记录。

### 复核已有的来源缺口

同一回合可能包含多条输入。按安装、原始会话、回合、编译代次及来源身份固定核查范围，保留原始回执、正文哈希和现有保留期。匹配到终端历史只能说明观察到该输入。只有对应的权威原生凭据已进入正式来源链，复查才可能得到可信成员。

在 Memory 工作目录、已配置该实例的数据库和归档读取环境下，先运行只读检查：

```sh
npm run dialogue:review -- plan "$INSTALLATION" "$SESSION" "$TURN" "$GENERATION"
```

- `excluded` 表示现有证据或策略仍不满足准入条件。保留当前结果。
- `no_current_gap` 表示该代次已不符合复查条件，例如来源已删除、策略已关闭或已有更新代次。先核对当前状态。
- `verified` 返回成员摘要和准入、排除数量。核实原始来源、授权范围和本次修复权限后，可对该代次执行下一条命令，将只读检查返回的 `members` 原样传入。

```sh
npm run dialogue:review -- apply "$INSTALLATION" "$SESSION" "$TURN" "$GENERATION" "$MEMBERS"
```

若返回 `source_changed`，须重新从只读检查开始。返回 `queued` 后，按新代次核对编译及后续处理回执；原有缺口回执保留。用户重新确认某项历史事实时，以本次陈述的身份建立来源。
