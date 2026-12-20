package i18n

// msg holds the English and Chinese templates for one message key. Templates
// use fmt.Sprintf verbs (%s, %d, %v, %w …); args are passed positionally to
// T(). Templates omit trailing newlines (the caller's Println/Fprintln adds
// them) but may carry a leading newline for visual spacing.
type msg struct {
	en, zh string
}

// template returns the template for the given language.
func (m msg) template(l Lang) string {
	if l == Chinese {
		return m.zh
	}
	return m.en
}

const zcodeQuotaHelpEn = `ZCode Desktop · Personal Coding Plan quota
  Select the BigModel individual Coding Plan in ZCode Desktop. If a key is required,
  run these commands on the host as the daemon user.
  pocketctl agent zcode quota bind     Enter the same account's personal plan API key at the hidden prompt
  pocketctl agent zcode quota status   Check the five-hour and weekly remaining quota
  pocketctl agent zcode quota unbind   Remove the saved key from this host
  Refresh the ZCode Desktop quota panel in Host management after binding.
  A bound API key provides quota reads only. Check reset cards in ZCode Desktop.
  Bind again if PocketCtl asks for a new binding after you sign in or switch accounts.`

const zcodeQuotaHelpZh = `ZCode Desktop · 个人 Coding Plan 额度
  在 ZCode Desktop 选择智谱个人 Coding Plan。提示需要绑定时，在该主机以运行 daemon 的系统用户执行以下命令。
  pocketctl agent zcode quota bind     在隐藏输入提示中输入同一智谱账号的个人套餐 API Key
  pocketctl agent zcode quota status   查看 5 小时和每周剩余额度
  pocketctl agent zcode quota unbind   移除本机保存的 Key
  绑定后在主机管理中刷新 ZCode Desktop 额度。API Key 绑定仅支持读取额度，重置卡请在 ZCode Desktop 中查看。
  重新登录或切换账号后，如提示需要绑定，请再次执行 bind。`

const updatePolicyEn = `Remote daemon updates (macOS and Linux)
  Run as the daemon user without sudo. Use the same installed binary as the service.
  pocketctl daemon update-policy status   Check whether remote updates can install unattended
  pocketctl daemon update-policy enable   Approve this user and install path once via sudo
  pocketctl daemon update-policy disable  Revoke this approval for future installations
  When enabled, updates from Web or iOS can install newer verified stable releases
  and roll back without another prompt. Writable user installations need no approval.
  pocketctl daemon update-transaction authorize <UUID>   Approve one waiting update only`

const updatePolicyZh = `远程升级 daemon（macOS 和 Linux）
  请以 daemon 原用户运行服务使用的同一份程序，命令前不要加 sudo。
  pocketctl daemon update-policy status   检查远程升级能否无人值守安装
  pocketctl daemon update-policy enable   通过 sudo 一次性授权当前用户和安装路径
  pocketctl daemon update-policy disable  撤销后续安装的预授权
  启用后，从 Web 或 iOS 发起升级即可安装经校验的更高版本（仅限官方稳定版）并在失败时回退，无需再次输入密码。
  用户可直接更新的安装无需预授权。
  pocketctl daemon update-transaction authorize <UUID>   只授权一笔等待中的升级`

// helpEn / helpZh are the full `pocketctl help` body in each language.
const helpEn = `pocketctl - Remote AI coding agent control

Usage:
  pocketctl <command> [options]

Commands:
  login          Login via browser (OAuth 2.0 Device Flow) or email code
  agent opencode enable|disable|status   Manage transparent OpenCode terminal control
  agent claude-code enable|disable|status Manage Claude terminal approval relay
  agent codex enable|disable|status      Manage Codex CLI terminal control (Desktop is read-only)
  agent zcode sync enable|disable|status Sync ZCode sessions read-only (view in Web/iOS)
  agent zcode quota bind|status|unbind   Manage a personal Coding Plan quota key
  files          Confirm a Codex file or linked worktree locally (files --help)
  memory scopes     List Memory scope names and installation UUIDs
  memory sync-repo  Sync committed source for Code Graph (see memory --help)
  task-tools status|enable|disable|reset  Configure native task tools (see task-tools --help)
  daemon start   Start the daemon (connects to relay)
  daemon stop    Stop the running daemon
  daemon status  Show daemon status and 10 recent sessions [--limit N | --all | --pager]
  daemon logs    Show daemon logs
  daemon doctor  Diagnose connection and configuration issues
  daemon diagnose <session-id>  Diagnose whether a session is remotely controlled
  daemon adopt [options] <session-id>  Manage a native Codex CLI session under its original ID
  daemon update  Update daemon to the latest version
  daemon update-policy enable|disable|status   Manage unattended remote updates
  daemon service Install/remove a native auto-restart service (launchd/systemd)
  daemon keep-awake on|off|status   Prevent system sleep while agents run (auto-disables on battery)
  uninstall      Remove pocketctl binary and all local data
  version        Print version
  help           Show this help

` + updatePolicyEn + `

Relay Connection (default: production wss://www.pocketctl.me/ws):
  By default, login/daemon connect to the public relay at wss://www.pocketctl.me/ws.
  Override with --relay <url> or POCKETCTL_RELAY_URL to target a different relay:

  # Local relay (running on this machine, default port 8080):
  pocketctl daemon start --relay ws://localhost:8080/ws
  POCKETCTL_RELAY_URL=ws://localhost:8080/ws pocketctl daemon start

  # Self-hosted relay (your own domain with TLS):
  pocketctl daemon start --relay wss://relay.example.com/ws
  POCKETCTL_RELAY_URL=wss://relay.example.com/ws pocketctl login --email

  # Production (explicit; reads prod_relay_url written by install --prod):
  pocketctl daemon start --prod

Options (daemon start unless noted):
  --relay <url>  Relay WebSocket URL (overrides default production relay)
  --prod         Use production relay from config (prod_relay_url)
  --email        login: use email verification code (headless servers)
  --foreground   Run daemon in foreground (don't daemonize)
  --debug        Verbose debug logs streamed to console (implies --foreground)
  --token <t>    JWT token (or POCKETCTL_TOKEN env)
  --id <id>      Daemon ID (auto-generated if empty)
  --trusted-action-policy <off|observe|on>  Trusted approval policy; daemon service install persists it
  --no-agent-auto-enable  Skip optional managed-agent detection and auto-enable
  --no-agent-prompt       Deprecated alias for --no-agent-auto-enable
  --allowed-cwd-root <dir>  Allow remote sessions in this existing absolute directory and its subdirectories; repeatable
  --allow-dangerous-remote-permissions  Allow remote sessions to request bypassPermissions / dontAsk / approval never / danger-full-access
  --codex-home <dir>  Watch an additional Codex home directory besides the default
                      (repeatable, e.g. ~/.codex-a); merged with POCKETCTL_CODEX_HOMES

Remote working directories:
  Without --allowed-cwd-root, the daemon user's home directory (~/) and its subdirectories are authorized.
  Explicit --allowed-cwd-root values replace this default; home is not added automatically.
  Directory authorization does not grant filesystem permissions; the daemon user's access still applies.
  Both directory and dangerous-permission options also work with daemon service install,
  which persists them in the service's startup arguments.

  # Allow multiple development directories:
  pocketctl daemon start --allowed-cwd-root "$HOME/projects" --allowed-cwd-root "/Volumes/DevDisc/shared/repos"

  # Persist the allowed directory for service-managed starts:
  pocketctl daemon service install --allowed-cwd-root "$HOME/projects"

  # Show subcommand options:
  pocketctl daemon start --help
  pocketctl daemon service install --help

OpenCode terminal control:
  pocketctl agent opencode enable     Enable once; then continue using the normal opencode command
  pocketctl agent opencode disable    Remove the Pocketctl launcher without uninstalling OpenCode
  pocketctl agent opencode status     Show detection and launcher state
  opencode --native                   Bypass Pocketctl for one invocation

Codex CLI terminal control (requires Codex CLI 0.144.1+):
  pocketctl agent codex enable        Enable once; daemon restart is not required
  pocketctl agent codex disable       Remove the Pocketctl launcher without uninstalling Codex
  pocketctl agent codex status        Show desired/effective state and capability diagnostics
  codex --native                      Bypass Pocketctl for one invocation

Claude Code and Codex: session control and full access:
  Remote control and execution permissions are separate settings. Configure access on the development host as the daemon user and keep the daemon online. Bypassing approvals is not required for remote control.
  Codex CLI: run the commands below, open a new login shell if PATH is not active, then start or resume using the normal codex command. The official TUI and Web/iOS share input, approvals, questions, steer, and interrupt. Already running native processes are not converted into managed sessions. Codex Desktop remains read-only.
  Claude Code: for full remote session operations, choose Claude Code in New session on Web/iOS to create a PocketCtl-owned PTY. Independent terminals remain authoritative and can hand off through resume when idle or exited. The terminal launcher below only enables the Channel approval relay; it does not convert an independent terminal into a fully managed session.
  pocketctl agent claude-code enable
  pocketctl agent claude-code status
  The terminal Channel approval relay requires Claude Code >= 2.1.211, an available daemon broker, and upstream account/organization capabilities. The current development Channel also requires both flags below in the shell that launches claude. If a prerequisite is missing, it falls back to native Claude; native terminal approvals are always preserved. Open a new login shell after enabling if PATH is not active.
  POCKETCTL_CLAUDE_CHANNEL_APPROVAL=1 POCKETCTL_CLAUDE_CHANNEL_DEVELOPMENT=1 claude

  For Claude Code Bypass permissions (bypassPermissions), or Codex Full access (danger-full-access) / approval never, first allow elevated requests on the daemon, then select the corresponding permissions in New session on Web/iOS. The flag only permits requests; it does not change existing sessions or select a permission mode for you.
  If adoption reports “Host permission denied”, check the sandbox and approval policy on the original host. The resumed permissions must stay within the original session’s limits. To retain never or danger-full-access, enable the host-wide flag below using the existing daemon startup method and arguments. When the host is online, retry in the original session.
  pocketctl daemon start --allow-dangerous-remote-permissions
  pocketctl daemon service install --allow-dangerous-remote-permissions
  Use the first command for direct startup, or the second to persist arguments for a system service. If a daemon is already running, wait for active work to finish, stop it, and start with the new configuration. Preserve your existing Relay, directory authorization, and account arguments. Elevated modes bypass normal approval or sandbox restrictions; use them for trusted hosts and tasks.
  pocketctl daemon diagnose <session-id>
  Use agent status to inspect the launcher, then daemon diagnose to check the actual session. claude --native / codex --native bypass it once; agent … disable disables the launcher without uninstalling the underlying agent.

Task list tools (daemon-owned runtimes):
  pocketctl task-tools status                 Show saved intent; runtime capability is not probed
  pocketctl task-tools enable codex           Enable native update_plan
  pocketctl task-tools enable claude-code     Enable native Task/Todo tools
  pocketctl task-tools disable codex          Disable future task tool exposure
  pocketctl task-tools reset claude-code      Restore native settings/defaults
  Alias: pocketctl daemon task-tools <action> [codex|claude-code]
  Default: inherit. Applies when a new native process starts; never interrupts existing work.
  Codex app-server may be reused even after daemon restart. Wait for active work to finish
  and close/restart the affected native runtime. Existing task history is retained.
  Does not affect native terminal/observer sessions, bypass approvals, or force model planning.

Multiple Codex accounts:
  The default ~/.codex account is watched automatically. Give every other account
  its own CODEX_HOME and register that directory when starting the daemon:

  pocketctl daemon start --codex-home ~/.codex-a --codex-home ~/.codex-proxy

  For an auto-start service, persist the same directories during installation:

  pocketctl daemon service install --codex-home ~/.codex-a --codex-home ~/.codex-proxy

  Alternatively, POCKETCTL_CODEX_HOMES accepts a PATH-style list of additional
  directories. Each shell command, alias, or script must still set its account's
  CODEX_HOME, for example:

  CODEX_HOME="$HOME/.codex-a" codex
  CODEX_HOME="$HOME/.codex-proxy" codex

  To keep short account-specific commands, add aliases like these to your shell config:

  alias codex-a='CODEX_HOME="$HOME/.codex-a" codex'
  alias codex-proxy='CODEX_HOME="$HOME/.codex-proxy" codex'

  Different command names alone do not select different accounts when CODEX_HOME
  is unchanged. Pocketctl runs an isolated app-server, socket, and runtime state
  for every configured home. This does not create multiple hosts in Dashboard:
  one daemon remains one host. New Codex CLI sessions use an account selector
  (automatically selected and hidden for one account); the session list displays
  account labels and supports account filtering.

Codex Desktop (read-only observer, no setup needed):
  The daemon automatically discovers Codex Desktop rollouts and syncs them to
  Web/iOS as the separate "codex-desktop" agent: history, status, model, token
  usage, tools, plans, and file changes. Read-only: no remote input, approval,
  interrupt, kill, resume, or Desktop session creation. New PocketCtl sessions
  always start a Codex CLI session.

ZCode session content sync (read-only):
  pocketctl agent zcode sync enable   Sync recent ZCode sessions to Web/iOS (read-only; restart daemon to take effect)
  pocketctl agent zcode sync enable --history all            Backfill all history
  pocketctl agent zcode sync enable --lookback-days 30       Custom lookback window (default 7, range 1..3650)
  pocketctl agent zcode sync disable  Stop syncing (uploaded sessions are NOT deleted; delete them in Web/iOS)
  pocketctl agent zcode sync status   Show sync state (never prints session content)
  Note: ZCode sessions are view-only. No remote send/approve/resume/control.

` + zcodeQuotaHelpEn + `

Codex session file uploads (off by default, requires Relay support)
  POCKETCTL_CODEX_FILE_UPLOAD=off    Set to on for Markdown and static HTML.
  POCKETCTL_CODEX_IMAGE_UPLOAD=off   Compressed images require both settings on.

  To upload documents and images, add or update these lines in
  ~/.pocketctl/daemon.env
  POCKETCTL_CODEX_FILE_UPLOAD=on
  POCKETCTL_CODEX_IMAGE_UPLOAD=on

  For documents only, set the second value to off. Set the first value to
  off to stop all new uploads. Restart the daemon when idle after saving.
  Turning uploads off does not delete existing copies.
  Automatic capture requires a verified write in Codex CLI or Desktop.
  To attach one file or approve a linked worktree on this host, see
  pocketctl files --help. A chat link alone never grants file access.
  Only you can preview them. Directory and source code links are excluded.

  Privacy notice
  Only you can open uploaded files. Public shares exclude links and files.
  The oldest remote copies are removed when session or account storage fills up.
  Local originals remain intact. Image metadata is removed, but screenshots
  may contain sensitive information. Keep your own originals.

Environment:
  POCKETCTL_RELAY_URL   Relay WebSocket URL (e.g. ws://localhost:8080/ws, wss://relay.example.com/ws)
  POCKETCTL_TOKEN       JWT token for authentication
  POCKETCTL_CODEX_HOMES  Additional Codex home directories to watch, PATH-style list
                         (e.g. ~/.codex-a:~/.codex-proxy); combined with --codex-home flags`

const helpZh = `pocketctl - 远程 AI 编程代理控制

用法:
  pocketctl <命令> [选项]

命令:
  login          通过浏览器（OAuth 2.0 Device Flow）或邮箱验证码登录
  agent opencode enable|disable|status   管理透明 OpenCode 终端控制
  agent claude-code enable|disable|status 管理 Claude 终端审批中继
  agent codex enable|disable|status      管理 Codex CLI 终端控制（Desktop 只读）
  agent zcode sync enable|disable|status 只读同步 ZCode 会话（在 Web/iOS 查看）
  agent zcode quota bind|status|unbind   管理个人 Coding Plan 额度 Key
  files          在本机确认 Codex 文件补传或额外工作树（files --help）
  memory scopes     查询 Memory 范围与安装 UUID
  memory sync-repo  同步已提交源码到代码图谱（详见 memory --help）
  task-tools status|enable|disable|reset  配置原生任务工具（详见 task-tools --help）
  daemon start   启动 daemon（连接 relay）
  daemon stop    停止运行中的 daemon
  daemon status  查看 daemon 状态及最近 10 个会话 [--limit N | --all | --pager]
  daemon logs    查看 daemon 日志
  daemon doctor  诊断连接和配置问题
  daemon diagnose <会话ID>  诊断会话是否已代理及远程控制状态
  daemon adopt [选项] <会话ID>  按原 ID 托管原生 Codex CLI 会话
  daemon update  更新到最新版本
  daemon update-policy enable|disable|status   管理远程升级预授权
  daemon service 安装/卸载原生自动重启服务（launchd/systemd）
  daemon keep-awake on|off|status   阻止系统休眠（电池供电时自动关闭）
  uninstall      卸载 pocketctl，删除二进制和所有本地数据
  version        打印版本号
  help           显示此帮助

` + updatePolicyZh + `

Relay 连接（默认: 生产环境 wss://www.pocketctl.me/ws）:
  默认情况下，login/daemon 连接到公共 relay wss://www.pocketctl.me/ws。
  使用 --relay <url> 或 POCKETCTL_RELAY_URL 覆盖，连接到其它 relay:

  # 本地 relay（运行在本机，默认端口 8080）:
  pocketctl daemon start --relay ws://localhost:8080/ws
  POCKETCTL_RELAY_URL=ws://localhost:8080/ws pocketctl daemon start

  # 自建 relay（你的域名，启用 TLS）:
  pocketctl daemon start --relay wss://relay.example.com/ws
  POCKETCTL_RELAY_URL=wss://relay.example.com/ws pocketctl login --email

  # 生产环境（显式指定；读取 install --prod 写入的 prod_relay_url）:
  pocketctl daemon start --prod

选项（未特别注明时用于 daemon start）:
  --relay <url>  Relay WebSocket URL（覆盖默认生产 relay）
  --prod         使用配置中的生产 relay（prod_relay_url）
  --email        login：通过邮箱验证码登录（无浏览器环境）
  --foreground   前台运行 daemon（不后台化）
  --debug        调试日志实时输出到控制台（隐含 --foreground）
  --token <t>    JWT 令牌（或 POCKETCTL_TOKEN 环境变量）
  --id <id>      Daemon ID（为空则自动生成）
  --trusted-action-policy <off|observe|on>  可信审批策略；daemon service install 会持久化
  --no-agent-auto-enable  daemon 启动时跳过可选的 Agent 检测与自动启用
  --no-agent-prompt       --no-agent-auto-enable 的兼容别名（已弃用）
  --allowed-cwd-root <目录>  允许在此目录及子目录远程创建会话；必须是已存在的绝对路径，可重复指定
  --allow-dangerous-remote-permissions  允许远程会话请求 bypassPermissions / dontAsk / approval never / danger-full-access 等高权限模式
  --codex-home <目录>  额外监听一个 Codex 配置目录（可重复指定，如 ~/.codex-a）；
                      与 POCKETCTL_CODEX_HOMES 合并生效

远程工作目录:
  未指定 --allowed-cwd-root 时，默认授权 daemon 运行用户的主目录（~/）及其子目录。
  显式指定 --allowed-cwd-root 时，仅授权指定目录，覆盖默认范围，不额外包含 ~/。
  目录授权不会赋予文件系统权限，仍受 daemon 运行用户的实际访问权限限制。
  目录授权和高权限开关也适用于 daemon service install，会写入服务的启动参数。

  # 允许多个开发目录:
  pocketctl daemon start --allowed-cwd-root "$HOME/projects" --allowed-cwd-root "/Volumes/DevDisc/shared/repos"

  # 为系统服务保存允许目录:
  pocketctl daemon service install --allowed-cwd-root "$HOME/projects"

  # 查看子命令参数:
  pocketctl daemon start --help
  pocketctl daemon service install --help

OpenCode 终端控制:
  pocketctl agent opencode enable     启用一次，之后仍直接使用普通 opencode 命令
  pocketctl agent opencode disable    移除 Pocketctl launcher，不卸载 OpenCode
  pocketctl agent opencode status     查看检测与 launcher 状态
  opencode --native                   单次绕过 Pocketctl

Codex CLI 终端控制（要求 Codex CLI 0.144.1+）:
  pocketctl agent codex enable        启用一次，无需重启 daemon
  pocketctl agent codex disable       移除 Pocketctl launcher，不卸载 Codex
  pocketctl agent codex status        查看期望/实际状态与能力诊断
  codex --native                      单次绕过 Pocketctl

Claude Code 与 Codex：会话控制与完全访问设置:
  远程控制与执行权限是两项独立设置。先在开发主机以 daemon 所属用户启用接入，并保持 daemon 在线；跳过审批不是远程控制的必要条件。
  Codex CLI：执行下列命令，若 PATH 未生效则重新打开登录终端，然后通过普通 codex 命令新建或恢复会话。官方 TUI 与 Web/iOS 共享输入、审批、问题、steer 和 interrupt；已经运行的原生进程不会自动转换为受管会话。Codex Desktop 仍为只读。
  Claude Code：需要完整远程会话操作时，在 Web/iOS 的“新建会话”中选择 Claude Code，创建由 PocketCtl 持有的 PTY。独立终端会话仍以原生终端为权威，空闲或退出后可通过 resume 接力。下面的终端 launcher 设置只启用 Channel 审批中继，不会把独立终端转换为完整受管会话。
  pocketctl agent claude-code enable
  pocketctl agent claude-code status
  终端 Channel 审批中继要求 Claude Code >= 2.1.211、可用的 daemon broker 及上游账号/组织能力。当前开发 Channel 还需在启动 claude 的终端同时设置以下两个开关；任一条件不满足会回退到原生 Claude，原生终端审批始终保留。启用后如 PATH 尚未生效，重新打开登录终端。
  POCKETCTL_CLAUDE_CHANNEL_APPROVAL=1 POCKETCTL_CLAUDE_CHANNEL_DEVELOPMENT=1 claude

  需要 Claude Code“跳过权限”（bypassPermissions）或 Codex“完全权限”（danger-full-access）/不审批（never）时，先为 daemon 开放高权限请求，再在 Web/iOS 新建会话的权限选项中选择对应模式。该开关只允许请求，不会自动修改已有会话或替你选择权限。
  托管已有 Codex 会话遇到「主机权限不足」时，先在原主机核对沙箱和审批策略，恢复时的权限须在原会话范围内。如果原会话使用 never 或 danger-full-access，要保留该模式，需按原启动方式开启下述主机级开关，保留已有参数。主机上线后，在原会话点「重新检查」。
  pocketctl daemon start --allow-dangerous-remote-permissions
  pocketctl daemon service install --allow-dangerous-remote-permissions
  直接启动使用第一条命令；由系统服务托管时使用第二条持久保存参数。已有 daemon 必须在活动任务结束后停止并按新配置启动；请保留原有 Relay、目录授权及账号参数。高权限模式允许越过通常的审批或沙箱限制，仅用于你信任的主机与任务。
  pocketctl daemon diagnose <session-id>
  用 agent status 检查 launcher，再用 daemon diagnose 检查实际会话是否受控。claude --native / codex --native 可单次绕过，agent … disable 可关闭 launcher；这些操作不卸载底层 Agent。

任务列表工具（daemon 创建的原生运行时）:
  pocketctl task-tools status                 查看配置意图；不探测运行时实际工具能力
  pocketctl task-tools enable codex           开启原生 update_plan
  pocketctl task-tools enable claude-code     开启原生 Task/Todo 工具
  pocketctl task-tools disable codex          关闭后续任务工具暴露
  pocketctl task-tools reset claude-code      恢复原生设置/默认值
  别名：pocketctl daemon task-tools <action> [codex|claude-code]
  默认 inherit，在新原生进程启动时应用；不会打断已有任务。
  Codex app-server 可能在 daemon 重启后继续复用。请等待任务结束后关闭并重新启动
  受影响的原生运行时；已有任务历史保留。原生终端/只读观察会话不受影响。
  开关不绕过审批，也不保证模型自动创建计划。

多 Codex 账号:
  默认账号 ~/.codex 会自动监听。其它账号必须分别使用独立的 CODEX_HOME，
  并在启动 daemon 时登记对应目录:

  pocketctl daemon start --codex-home ~/.codex-a --codex-home ~/.codex-proxy

  使用开机自启服务时，在安装服务时持久化相同目录:

  pocketctl daemon service install --codex-home ~/.codex-a --codex-home ~/.codex-proxy

  也可通过 POCKETCTL_CODEX_HOMES 以 PATH 风格列表传入额外目录。每个 shell
  命令、别名或脚本仍必须设置该账号自己的 CODEX_HOME，例如:

  CODEX_HOME="$HOME/.codex-a" codex
  CODEX_HOME="$HOME/.codex-proxy" codex

  如需固定的账号命令，可在 shell 配置中加入以下别名:

  alias codex-a='CODEX_HOME="$HOME/.codex-a" codex'
  alias codex-proxy='CODEX_HOME="$HOME/.codex-proxy" codex'

  如果 CODEX_HOME 相同，仅修改命令名称不能区分账号。Pocketctl 会为每个
  已配置目录运行相互隔离的 app-server、socket 和运行状态，但不会创建多台主机；
  Dashboard 中一个 daemon 仍只显示为一台主机。新建 Codex CLI 会话时通过
  账号选择器选择账号（只有一个账号时自动选择并隐藏）；会话列表显示账号标签，
  并支持按账号筛选。

Codex Desktop（只读观察，无需配置）:
  daemon 会自动发现 Codex Desktop 创建的 rollout，并以独立的 codex-desktop Agent
  类型同步到 Web/iOS：历史、状态、模型、token 用量、工具、计划与文件变更。只读：
  不支持远程输入、审批、中断、终止、恢复或创建 Desktop 会话。Pocketctl 的新建会话
  入口始终创建 Codex CLI 会话。

ZCode 会话内容同步（只读）:
  pocketctl agent zcode sync enable   只读同步最近 ZCode 会话到 Web/iOS（重启 daemon 后生效）
  pocketctl agent zcode sync enable --history all            回填全部历史
  pocketctl agent zcode sync enable --lookback-days 30       自定义回溯窗口（默认 7 天，范围 1..3650）
  pocketctl agent zcode sync disable  停止同步（已上传会话不会被删除，请在 Web/iOS 单独删除）
  pocketctl agent zcode sync status   查看同步状态（不显示会话内容）
  说明: ZCode 会话为只读查看，不支持远程发送/审批/恢复/控制。

` + zcodeQuotaHelpZh + `

Codex 会话文件上传（默认关闭，需 Relay 支持）
  POCKETCTL_CODEX_FILE_UPLOAD=off    主开关。设为 on 上传 Markdown 和静态 HTML
  POCKETCTL_CODEX_IMAGE_UPLOAD=off   图片开关。两个开关均为 on 时才上传压缩图片

  在 ~/.pocketctl/daemon.env 中加入或修改以下两行，即可同时开启文档和图片。
  POCKETCTL_CODEX_FILE_UPLOAD=on
  POCKETCTL_CODEX_IMAGE_UPLOAD=on

  仅上传文档时将第二行改为 off。将第一行改为 off 可关闭全部新上传。
  保存后在任务空闲时重启 daemon。关闭不会删除已有副本。
  自动上传限 Codex CLI 或 Desktop 会话中可核实的写入，只有本人可以预览。
  主机终端可确认补传单个文件或授权额外工作树，详见 pocketctl files --help。
  仅在对话中提及路径不会触发读取。
  不上传目录或代码链接指向的文件。

  隐私提示
  文件仅本人可读，公开分享移除链接与附件。按会话和账号容量清理最早上传的副本，
  主机原件保留。图片处理会移除元数据，但截图文字仍可能包含敏感信息。
  请勿依赖云端副本作为备份。

环境变量:
  POCKETCTL_RELAY_URL   Relay WebSocket URL（如 ws://localhost:8080/ws, wss://relay.example.com/ws）
  POCKETCTL_CODEX_HOMES  额外监听的 Codex 配置目录，PATH 风格列表（如 ~/.codex-a:~/.codex-proxy）；
                         与 --codex-home 参数合并生效
  POCKETCTL_TOKEN       JWT 认证令牌`

// configDirDisplay is the user-facing name of the profile directory shown in
// the uninstall warning. Kept as a literal (not computed from runtime) so the
// warning text is stable for the literal "DELETE" confirmation prompt.
const configDirDisplay = "~/.pocketctl"

// messages is the bilingual message table, keyed by "<namespace>.<name>".
// Populated incrementally as call sites are migrated; see i18n.T for the
// fallback behaviour when a key is absent.
var messages = map[string]msg{
	// ---- help.* ----------------------------------------------------------
	"help.body": {helpEn, helpZh},
	"task_tools.help": {
		"Usage: pocketctl task-tools status [codex|claude-code]\n       pocketctl task-tools enable|disable|reset <codex|claude-code>\nAlias: pocketctl daemon task-tools ...; claude is an alias for claude-code.\nDefault: inherit. reset removes the PocketCtl override. Only new daemon-owned native processes apply changes.\nExisting runtimes are not restarted; Codex app-server can survive daemon restart. Task history and approval policy are unchanged.",
		"用法: pocketctl task-tools status [codex|claude-code]\n      pocketctl task-tools enable|disable|reset <codex|claude-code>\n别名: pocketctl daemon task-tools ...；claude 等同 claude-code。\n默认 inherit；reset 移除 PocketCtl 覆盖设置。仅新启动的 daemon 原生进程应用设置。\n不自动重启已有运行时；Codex app-server 可在 daemon 重启后继续存在。任务历史与审批策略不变。",
	},
	"task_tools.status": {
		"%s: desired=%s; source=%s; runtime_effective=unknown (not probed)",
		"%s: 期望=%s；配置=%s；运行时实际状态=unknown（未探测）",
	},
	"task_tools.boundary": {
		"Saved intent applies to new daemon-owned native processes only. Existing runtimes may need restarting after active work finishes; restarting only the daemon may reuse Codex app-server. No process was restarted. Native terminal/observer sessions and task history are unchanged. Enabling tools does not force the model to use them or bypass approvals.",
		"配置意图仅在新启动的 daemon 原生进程中应用。已有运行时可能需等待任务结束后重启；仅重启 daemon 仍可能复用 Codex app-server。本命令未重启进程。原生终端/只读观察会话及任务历史不变。开启工具不保证模型主动调用，也不绕过审批。",
	},

	// ---- agent.* ---------------------------------------------------------
	"agent.help": {
		"Agent control:\n  pocketctl agent opencode enable\n  pocketctl agent opencode disable\n  pocketctl agent opencode status\n  pocketctl agent opencode help\n  pocketctl agent codex enable\n  pocketctl agent codex disable\n  pocketctl agent codex status\n  pocketctl agent codex computer-use <session-id> [--new-runtime]\n  pocketctl agent codex submit <session-id>\n  pocketctl agent codex help\n  pocketctl agent claude-code enable\n  pocketctl agent claude-code disable\n  pocketctl agent claude-code status\n  pocketctl agent claude-code help\n  pocketctl agent zcode sync enable [--history recent|all] [--lookback-days N]\n  pocketctl agent zcode sync disable\n  pocketctl agent zcode sync status\n  pocketctl agent zcode sync help\n  pocketctl agent zcode quota --help\n\nManaged agents (opencode/codex CLI): enable does not require a daemon restart. Reload your login shell if PATH is not active. Use `opencode --native` or `codex --native` to bypass Pocketctl once.\nCodex Desktop is a read-only observer discovered automatically by the daemon (agent type codex-desktop): Web/iOS can view rollout history and increments, but there is no remote input, approval, interrupt, kill, resume, or Desktop session creation. New PocketCtl sessions always start a Codex CLI session.\nClaude Code (claude-code): installs a Terminal shim that injects the Pocketctl Channel permission relay for interactive Claude sessions. The native Claude terminal approval is always preserved; use `claude --native` to bypass once. Requires Claude Code >= 2.1.211 and both POCKETCTL_CLAUDE_CHANNEL_APPROVAL=1 and POCKETCTL_CLAUDE_CHANNEL_DEVELOPMENT=1 in the launching shell. This is an approval relay, not full terminal session control; use Web/iOS-created sessions for full remote operations.\nZCode sync is read-only: it surfaces local ZCode session content in Web/iOS. Enable requires a daemon restart to take effect. No remote send/approve/resume/control.",
		"Agent 控制:\n  pocketctl agent opencode enable\n  pocketctl agent opencode disable\n  pocketctl agent opencode status\n  pocketctl agent opencode help\n  pocketctl agent codex enable\n  pocketctl agent codex disable\n  pocketctl agent codex status\n  pocketctl agent codex computer-use <session-id> [--new-runtime]\n  pocketctl agent codex submit <session-id>\n  pocketctl agent codex help\n  pocketctl agent claude-code enable\n  pocketctl agent claude-code disable\n  pocketctl agent claude-code status\n  pocketctl agent claude-code help\n  pocketctl agent zcode sync enable [--history recent|all] [--lookback-days N]\n  pocketctl agent zcode sync disable\n  pocketctl agent zcode sync status\n  pocketctl agent zcode sync help\n  pocketctl agent zcode quota --help\n\n托管型 Agent（opencode/codex CLI）：启用后无需重启 daemon；若 PATH 尚未生效，请重新载入登录 shell。可用 `opencode --native` 或 `codex --native` 单次绕过 Pocketctl。\nCodex Desktop 为 daemon 自动发现的只读观察者（Agent 类型 codex-desktop）：Web/iOS 可查看 rollout 历史与增量，不支持远程输入、审批、中断、终止、恢复或创建 Desktop 会话。新建会话入口始终创建 Codex CLI 会话。\nClaude Code（claude-code）：安装终端 shim，为交互式 Claude 会话注入 Pocketctl Channel 权限中继。Claude 原生终端审批始终保留；可用 `claude --native` 单次绕过。需要 Claude Code >= 2.1.211，且启动终端同时设置 POCKETCTL_CLAUDE_CHANNEL_APPROVAL=1 与 POCKETCTL_CLAUDE_CHANNEL_DEVELOPMENT=1。这是审批中继，不是终端会话完全控制；完整远程操作请使用 Web/iOS 创建的会话。\nZCode 同步为只读：将本地 ZCode 会话内容展示到 Web/iOS。启用后需重启 daemon 生效。不支持远程发送/审批/恢复/控制。",
	},
	"agent.opencode_help": {
		"usage: pocketctl agent opencode <enable|disable|status|help>",
		"用法: pocketctl agent opencode <enable|disable|status|help>",
	},
	"agent.codex_repair_complete":                {"Verified Codex %s client for generations %v.", "已验证 Codex %s 客户端，代号 %v。"},
	"agent.codex_client.cached":                  {"cached", "已缓存"},
	"agent.codex_client.legacy":                  {"legacy cache", "旧格式缓存"},
	"agent.codex_client.installed":               {"local version directory available", "本地同版目录可用"},
	"agent.codex_client.missing":                 {"missing", "缺失"},
	"agent.codex_client.installation-unverified": {"installation present, version unverified", "安装入口存在，版本待核对"},
	"agent.codex_client_release":                 {"  Client release: %s", "  客户端发行包：%s"},
	"agent.codex_help": {
		"usage: pocketctl agent codex <enable|disable|status|help>\n  pocketctl agent codex computer-use <session-id> [--new-runtime]\n  pocketctl agent codex submit <session-id>\n  pocketctl agent codex repair <exact-version> [--registry]\n\nSubmit reads one line from your terminal and reports the native turn that accepted it. A concurrent native input can share that turn on runtimes without atomic idle admission.\n\nManages Codex CLI terminal control (requires Codex CLI 0.144.1+). Codex Desktop sessions are auto-discovered by the daemon and read-only; no command is needed for them.",
		"用法: pocketctl agent codex <enable|disable|status|help>\n  pocketctl agent codex computer-use <session-id> [--new-runtime]\n  pocketctl agent codex submit <session-id>\n  pocketctl agent codex repair <exact-version> [--registry]\n\nsubmit 从终端读取一行输入，并显示接收它的原生回合 ID。运行时缺少原子空闲检查时，并发的原生输入可能进入同一回合。\n\n管理 Codex CLI 终端控制（要求 Codex CLI 0.144.1+）。Codex Desktop 会话由 daemon 自动发现且只读，无需任何命令。",
	},
	"agent.claude-code_help": {
		"usage: pocketctl agent claude-code <enable|disable|status|help>",
		"用法: pocketctl agent claude-code <enable|disable|status|help>",
	},
	"agent.claude-code_research_preview": {
		"Claude Code Channels is a research preview. The native terminal approval remains authoritative; Pocketctl only relays Web/iOS approval cards. Terminal, daemon, relay or channel failures fall back to native Claude within 200ms.",
		"Claude Code Channels 处于研究预览阶段。原生终端审批始终为权威；Pocketctl 仅转发 Web/iOS 审批卡。终端、daemon、Relay 或 Channel 故障都会在 200ms 内回退原生 Claude。",
	},
	"agent.unknown":          {"unknown agent command: %s", "未知的 Agent 命令: %s"},
	"agent.unknown_action":   {"unknown %s action: %s", "未知的 %s 操作: %s"},
	"agent.no_shell_profile": {"Do not modify the shell profile or PATH", "不修改 shell 配置或 PATH"},
	"agent.enabled":          {"%s terminal control enabled (real binary: %s); daemon restart is not required", "%s 终端控制已启用（真实 binary: %s）；无需重启 daemon"},
	"agent.disabled":         {"%s terminal control disabled; daemon restart is not required", "%s 终端控制已关闭；无需重启 daemon"},
	"agent.opencode_prompt": {
		"OpenCode was detected. Enable Pocketctl remote continuation for terminal OpenCode sessions? [y/N] ",
		"检测到 OpenCode，是否为终端 OpenCode 会话启用 Pocketctl 远程接续？[y/N] ",
	},
	"agent.prompt_warning":            {"OpenCode setup warning: %v", "OpenCode 设置警告: %v"},
	"agent.status_agent":              {"Agent: %s", "Agent: %s"},
	"agent.status_detected":           {"Detected: %s", "已检测: %s"},
	"agent.status_version":            {"Version: %s", "版本: %s"},
	"agent.status_state":              {"State: %s", "状态: %s"},
	"agent.status_effective":          {"Effective mode: %s", "实际模式: %s"},
	"agent.status_binary":             {"Real binary: %s", "真实 binary: %s"},
	"agent.status_launcher":           {"Launcher: %s", "Launcher: %s"},
	"agent.status_path":               {"PATH active: %s", "PATH 已生效: %s"},
	"agent.codex_cache_status":        {"Codex release cache %s, filesystem available %s", "Codex 发行包缓存 %s，文件系统可用 %s"},
	"agent.codex_launch_versions":     {"  Daemon version (requests), ? means unknown: %s", "  daemon 版本（申请次数），? 表示未知：%s"},
	"agent.codex_launch_window":       {"Local new-terminal requests over 30 days: %d, daemon unreachable %d, selection unconfirmed %d, third-version overlap %d, overlap unknown %d", "本机近 30 天新建申请 %d 次，未连到 daemon %d 次，选择结果未知 %d 次，第三版重叠 %d 次，重叠未知 %d 次"},
	"agent.codex_launch_outcomes":     {"  Overlap requests: target selected %d, other version selected %d, old client unavailable %d, managed acquisition failed %d", "  重叠申请中选择目标版 %d 次，选择其他版 %d 次，旧客户端不可用 %d 次，托管申请失败 %d 次"},
	"agent.codex_launch_device":       {"  This device: active %s, exposed %s, affected %s", "  本机属于活跃设备 %s，遇到重叠 %s，受到影响 %s"},
	"agent.codex_rss":                 {"    App-server RSS %s", "    app-server 常驻内存 %s"},
	"agent.codex_retirement_blockers": {"    Retirement blocked by %s", "    当前阻塞回收的原因 %s"},
	"agent.codex_retirement_last":     {"    Last retirement check: %s", "    上次回收检查结果 %s"},
	"agent.codex_unknown":             {"unknown", "未知"},
	"agent.status_codex_current":      {"  %s generation %d: Codex %s, accepting terminals (%d leases)", "  %s 第 %d 代：Codex %s，接收新终端（%d 个租约）"},
	"agent.status_codex_draining":     {"  %s generation %d: Codex %s, serving existing terminals (%d leases)", "  %s 第 %d 代：Codex %s，服务已有终端（%d 个租约）"},
	"agent.status_runtime":            {"Runtime reachable: %s", "Runtime 可连接: %s"},
	"agent.status_error":              {"Diagnostic: %s", "诊断: %s"},
	"agent.status_capability":         {"Capability: %s", "能力: %s"},
	"agent.yes":                       {"yes", "是"},
	"agent.no":                        {"no", "否"},

	// ---- agent.zcode.* (read-only session content sync) -----------------
	"agent.zcode_quota_help":          {zcodeQuotaHelpEn, zcodeQuotaHelpZh},
	"agent.zcode_quota_key_prompt":    {"Current ZCode account’s personal BigModel Coding Plan API key (hidden): ", "当前 ZCode 账号的智谱个人 Coding Plan API Key（输入隐藏）："},
	"agent.zcode_quota_bound":         {"Coding Plan quota key verified and bound to this ZCode login.", "已验证额度 Key，并绑定到当前 ZCode 登录。"},
	"agent.zcode_quota_unbound":       {"Coding Plan quota key removed.", "已移除本机保存的额度 Key。"},
	"agent.zcode_quota_bind_required": {"Run pocketctl agent zcode quota bind for the current ZCode account.", "请执行 pocketctl agent zcode quota bind 绑定当前 ZCode 账号的额度 Key。"},
	"agent.zcode_help": {
		"usage: pocketctl agent zcode sync <enable|disable|status|help>",
		"用法: pocketctl agent zcode sync <enable|disable|status|help>",
	},
	"agent.zcode_sync_help": {
		"ZCode session content sync (read-only):\n  pocketctl agent zcode sync enable [--history recent|all] [--lookback-days N] [--storage-dir PATH]\n  pocketctl agent zcode sync disable\n  pocketctl agent zcode sync status\n\nZCode sessions are read from the local ZCode SQLite store and uploaded for viewing only. There is no remote input, approval, resume, or control.",
		"ZCode 会话内容同步（只读）:\n  pocketctl agent zcode sync enable [--history recent|all] [--lookback-days N] [--storage-dir PATH]\n  pocketctl agent zcode sync disable\n  pocketctl agent zcode sync status\n\nZCode 会话从本地 ZCode SQLite 存储读取并上传以供查看。不支持远程输入、审批、恢复或控制。",
	},
	"agent.zcode_unknown_action": {"unknown zcode sync action: %s", "未知的 zcode sync 操作: %s"},
	"agent.zcode_enabled_restart": {
		"ZCode session content sync enabled (history=%s, lookback=%dd). In Host management, restart the daemon on this host to start syncing.",
		"ZCode 会话内容同步已启用（history=%s，lookback=%dd）。请在主机管理中重启这台主机的 daemon，以启动同步。",
	},
	"agent.zcode_enable_failed": {"ZCode sync enable failed: %s", "ZCode 同步启用失败: %s"},
	"agent.zcode_disabled": {
		"ZCode session content sync disabled. New sync stops within 5 seconds; already-uploaded sessions are NOT deleted (delete them separately in PocketCtl). A daemon restart is needed only to refresh the agent advertisement.",
		"ZCode 会话内容同步已关闭。新同步最迟 5 秒内停止；已上传的会话不会被删除（请在 PocketCtl 中单独删除）。仅在刷新 daemon agent 上报时才需要重启。",
	},
	"agent.zcode_disable_failed":         {"ZCode sync disable failed: %s", "ZCode 同步关闭失败: %s"},
	"agent.zcode_status_header":          {"ZCode session content sync (read-only)", "ZCode 会话内容同步（只读）"},
	"agent.zcode_status_enabled":         {"Enabled: %s", "已启用: %s"},
	"agent.zcode_status_history":         {"History scope: %s", "历史范围: %s"},
	"agent.zcode_status_lookback":        {"Lookback (days): %d", "回溯天数: %d"},
	"agent.zcode_status_storage":         {"Storage dir: %s", "存储目录: %s"},
	"agent.zcode_status_schema":          {"Schema state: %s", "Schema 状态: %s"},
	"agent.zcode_status_source":          {"Source id: %s", "Source id: %s"},
	"agent.zcode_status_no_session_info": {"(session contents are not shown here; they are viewable in Web/iOS after sync)", "（此处不显示会话内容；同步后可在 Web/iOS 查看）"},
	"agent.zcode_schema_ok":              {"compatible", "兼容"},
	"agent.zcode_schema_unknown":         {"not probed", "未探测"},
	"agent.zcode_schema_incompatible":    {"incompatible", "不兼容"},

	// ---- daemon.* (start banner / stop / shutdown) -----------------------
	"daemon.started": {
		"pocketctl daemon started (ID: %s, PID: %d)",
		"pocketctl 守护进程已启动 (ID: %s, PID: %d)",
	},
	"daemon.relay":           {"Relay: %s", "Relay: %s"},
	"daemon.version":         {"Version: %s", "版本: %s"},
	"daemon.starting":        {"Starting pocketctl daemon...", "正在启动 pocketctl 守护进程..."},
	"daemon.relay_connected": {"Relay: %s (connected)", "Relay: %s (已连接)"},
	"daemon.relay_connecting": {
		"Relay: %s (connecting in background)",
		"Relay: %s (后台连接中)",
	},
	"daemon.stop_incomplete": {
		"Daemon stop is in progress or was interrupted. Run pocketctl daemon stop again to finish it, then retry start.",
		"上次 daemon 停止操作尚未完成。请再次运行 pocketctl daemon stop 完成停机，然后重新启动。",
	},
	"daemon.start_failed": {
		"daemon failed to start — check logs: %s",
		"守护进程启动失败 — 请查看日志: %s",
	},
	"daemon.start_uncertain": {
		"Startup uncertainty: daemon status could not be verified.",
		"启动状态不确定：无法验证 Daemon 状态。",
	},
	"daemon.start_uncertain_permission": {
		"Startup uncertainty: permission denied while reading daemon runtime metadata.",
		"启动状态不确定：读取 Daemon 运行元数据时权限不足。",
	},
	"daemon.start_uncertain_runtime": {
		"Startup uncertainty: daemon runtime ownership metadata could not be verified.",
		"启动状态不确定：无法验证 Daemon 运行身份元数据。",
	},
	"daemon.start_uncertain_state": {
		"Startup uncertainty: initial daemon state could not be read or persisted.",
		"启动状态不确定：无法读取或持久化 Daemon 初始状态。",
	},
	"daemon.start_uncertain_identity": {
		"Startup uncertainty: daemon process identity could not be verified.",
		"启动状态不确定：无法验证 Daemon 进程身份。",
	},
	"daemon.agents":              {"Agents: %s", "Agents: %s"},
	"daemon.agent_status_header": {"Managed agent checks:", "Managed Agent 检测:"},
	"daemon.agent_status_line": {
		"  %s: detected=%s, version=%s, enable=%s",
		"  %s: 已检测=%s, 版本=%s, enable=%s",
	},
	"daemon.agent_enable_success":     {"successful", "成功"},
	"daemon.agent_enable_failed":      {"failed (%s)", "失败 (%s)"},
	"daemon.agent_enable_fallback":    {"enabled, native fallback (%s)", "已启用，降级为原生模式 (%s)"},
	"daemon.agent_enable_disabled":    {"disabled", "已禁用"},
	"daemon.agent_enable_skipped":     {"skipped", "已跳过"},
	"daemon.agent_enable_not_enabled": {"not enabled", "未启用"},
	"daemon.logs":                     {"Logs: %s", "日志: %s"},
	"daemon.debug_banner": {
		"🐛 debug mode: streaming all logs to console (level=DEBUG); full log also at %s. Press Ctrl-C to stop.",
		"🐛 调试模式：所有日志实时输出到控制台 (level=DEBUG)；完整日志同时写入 %s。按 Ctrl-C 停止。",
	},
	"daemon.shutting_down": {"\nShutting down...", "\n正在关闭..."},
	"daemon.stopped":       {"Daemon stopped", "Daemon 已停止"},
	"daemon.not_running":   {"Daemon is not running", "Daemon 未运行"},
	"daemon.status_uncertain": {
		"Daemon status cannot be confirmed: %v",
		"无法确认 Daemon 状态：%v",
	},
	"daemon.initial_state_fail": {
		"Failed to persist initial daemon state; startup aborted: %v",
		"持久化 Daemon 初始状态失败；已中止启动：%v",
	},
	"daemon.running_no_state": {
		"Daemon running (PID %d), state unavailable",
		"Daemon 运行中 (PID %d)，状态不可用",
	},
	"daemon.usage_sub": {
		"usage: pocketctl daemon <start|stop|status|logs|doctor|diagnose|adopt|update|update-policy|service|keep-awake|task-tools>",
		"用法: pocketctl daemon <start|stop|status|logs|doctor|diagnose|adopt|update|update-policy|service|keep-awake|task-tools>",
	},
	"daemon.unknown_sub":     {"unknown daemon subcommand: %s", "未知的 daemon 子命令: %s"},
	"daemon.already_running": {"daemon already running (PID %d)", "守护进程已在运行 (PID %d)"},
	"daemon.lock_held":       {"another pocketctl daemon instance holds the single-instance lock; if this is wrong, stop it first with `pocketctl daemon stop`", "另一个 pocketctl 守护进程持有单实例锁;如属异常,请先用 `pocketctl daemon stop` 停止它"},

	"update_policy.help":           {updatePolicyEn, updatePolicyZh},
	"update_policy.usage":          {"Usage: pocketctl daemon update-policy <enable|disable|status>", "用法: pocketctl daemon update-policy <enable|disable|status>"},
	"update_policy.user":           {"Run as the original daemon user without sudo and with the original HOME.", "请以 daemon 原用户和原 HOME 运行，命令前不要加 sudo。"},
	"update_policy.tty":            {"Change this setting in an interactive terminal on the host.", "请在宿主机的交互式终端中更改预授权。"},
	"update_policy.unsafe":         {"Cannot manage updates for %s. Check the installed path, owner and permissions.", "无法为 %s 管理升级授权。请检查安装路径、所有者和权限。"},
	"update_policy.unsupported":    {"Remote update policies require macOS or Linux.", "远程升级预授权仅支持 macOS 和 Linux。"},
	"update_policy.direct":         {"This user can update %s directly. No preauthorization is required.", "当前用户可以直接更新 %s，无需预授权。"},
	"update_policy.enable_notice":  {"Allow UID %d to install verified newer stable releases at %s without further prompts. Waiting updates may resume.", "允许 UID %d 将 %s 无人值守升级到经校验的更高版本（仅限官方稳定版）。等待中的升级可能会继续。"},
	"update_policy.disable_notice": {"Revoke future unattended installations by UID %d at %s. Already authorized updates can finish or roll back.", "撤销 UID %d 对 %s 的后续升级预授权。已授权任务仍可完成或回退。"},
	"update_policy.enabled":        {"Remote update preauthorization is enabled for UID %d at %s.", "已启用远程升级预授权（UID %d，%s）。"},
	"update_policy.disabled":       {"Remote update preauthorization is disabled for UID %d at %s. Use pocketctl daemon update-policy enable to enable it.", "未启用远程升级预授权（UID %d，%s）。运行 pocketctl daemon update-policy enable 可启用。"},
	"update_policy.incomplete":     {"Cannot verify unattended updates for UID %d at %s. Check the local authorization record and sudoers rules.", "无法确认 UID %d 对 %s 的无人值守升级权限，请检查本机授权记录和 sudoers 规则。"},
	"update_policy.failed":         {"Could not change the remote update policy. Check administrator access and the error above.", "无法更改远程升级预授权，请检查管理员权限和上方错误。"},
	"update_policy.sudoers":        {"A trusted /etc/sudoers.d directory included by sudoers is required. Ask your administrator to check visudo -c.", "需要 sudoers 已加载且由 root 控制的 /etc/sudoers.d 目录。请联系管理员用 visudo -c 检查。"},
	"update_policy.conflict":       {"Refusing to modify an unmanaged or unsafe policy file at %s. Ask the administrator to review it.", "检测到非本命令管理或权限不安全的配置文件 %s，已保留原文件，请联系管理员检查。"},

	// ---- keepawake.* (sleep prevention) ----------------------------------
	// 用法: pocketctl daemon keep-awake on|off|status
	// 开启后若检测到电池供电,daemon 会在下次轮询(≤60s)自动关闭以保护电量,
	// 不推送通知,需手动 status 查看。
	"keepawake.usage": {
		"usage: pocketctl daemon keep-awake <on|off|status>   (prevent system sleep; auto-disables on battery)",
		"用法: pocketctl daemon keep-awake <on|off|status>   (阻止系统休眠;电池供电时自动关闭)",
	},
	"keepawake.bad_action": {
		"unknown keep-awake action: %s (expected on|off|status)",
		"未知的 keep-awake 操作: %s (应为 on|off|status)",
	},
	"keepawake.connect_failed": {
		"could not reach daemon",
		"无法连接 daemon",
	},
	"keepawake.failed": {
		"keep-awake failed: %s",
		"keep-awake 失败: %s",
	},
	"keepawake.state_on":  {"state: ON (system sleep prevented)", "状态: 已开启 (阻止系统休眠)"},
	"keepawake.state_off": {"state: OFF", "状态: 已关闭"},
	"keepawake.reason":    {"reason: %s", "原因: %s"},

	// ---- service.* (native supervisor install/uninstall/status) ----------
	"service.usage_sub": {
		"usage: pocketctl daemon service <install|uninstall|status>",
		"用法: pocketctl daemon service <install|uninstall|status>",
	},
	"service.unknown_sub": {"unknown service subcommand: %s", "未知的 service 子命令: %s"},
	"service.no_token": {
		"No stored auth token. Run 'pocketctl login' before installing the service.",
		"未找到已保存的登录令牌。请先运行 'pocketctl login' 再安装服务。",
	},
	"service.stopping_standalone": {
		"Stopping standalone daemon (PID %d) before handing off to the supervisor...",
		"先停止独立运行的 daemon (PID %d)，再交由系统服务接管...",
	},
	"service.stop_standalone_fail": {
		"failed to stop standalone daemon; service install aborted: %v",
		"停止独立 daemon 失败；已中止服务安装：%v",
	},
	"service.installed": {
		"Service installed and started: %s",
		"服务已安装并启动: %s",
	},
	"service.install_fail":   {"install service failed: %v", "安装服务失败: %v"},
	"service.uninstalled":    {"Service uninstalled", "服务已卸载"},
	"service.uninstall_fail": {"uninstall service failed: %v", "卸载服务失败: %v"},
	"service.status_fail":    {"query service status failed: %v", "查询服务状态失败: %v"},
	"service.unit_path":      {"Unit:      %s", "服务文件:  %s"},
	"service.linger_note": {
		"Tip: lingering was enabled so the daemon survives logout. If it was denied, run: loginctl enable-linger $USER",
		"提示: 已尝试开启 linger 使 daemon 在登出后继续运行。若被拒绝，请手动运行: loginctl enable-linger $USER",
	},
	"service.status_installed": {"Installed:  %s", "已安装:    %s"},
	"service.status_loaded":    {"Loaded:     %s", "已加载:    %s"},
	"service.status_running":   {"Running:    %s", "运行中:    %s"},
	"service.status_pid":       {"PID:        %d", "PID:       %d"},
	"service.status_last_exit": {"Last exit:  %d", "上次退出码: %d"},
	"service.status_detail":    {"Detail:    %s", "详情:      %s"},
	"service.supervisor_unloaded": {
		"Supervisor is not loaded",
		"系统服务未加载",
	},
	"service.reinstall_hint": {
		"Recover with: pocketctl daemon service install",
		"恢复命令: pocketctl daemon service install",
	},
	"service.yes": {"yes", "是"},
	"service.no":  {"no", "否"},

	// ---- status.* (cmdDaemonStatus table; labels stay English to keep
	// column alignment, only values localize) ------------------------------
	"status.daemon":       {"Daemon: %s", "Daemon: %s"},
	"status.version":      {"Version: %s", "版本: %s"},
	"status.unknown":      {"unknown", "未知"},
	"status.none":         {"none", "无"},
	"status.enabled":      {"enabled", "已启用"},
	"status.disabled":     {"disabled", "未启用"},
	"status.pid":          {"PID:    %d", "PID:    %d"},
	"status.relay":        {"Relay:  %s", "Relay:  %s"},
	"status.account":      {"Account: %s", "登录邮箱: %s"},
	"status.status_line":  {"Status: %s", "Status: %s"},
	"status.started":      {"Started: %s", "Started: %s"},
	"status.connected":    {"connected", "已连接"},
	"status.disconnected": {"disconnected", "未连接"},
	"status.reconnecting": {"reconnecting", "正在重新连接"},
	"status.backpressured": {
		"relay backpressured",
		"中继服务繁忙",
	},
	"status.auth_uncertain": {
		"authentication uncertain",
		"身份验证状态不确定",
	},
	"status.auth_login_notice": {
		"WARNING: host offline; reconnect paused. Credentials are missing or rejected. Run pocketctl login on this host using the same account and Relay (use --relay for a custom Relay).",
		"警告：主机离线，已暂停重连。登录凭证缺失或被拒绝。请在本机运行 pocketctl login，使用原账号和 Relay（自定义 Relay 请指定 --relay）。",
	},
	"status.auth_storage_notice": {
		"WARNING: host offline; reconnect paused. Cannot read credential storage. Check auth.json permissions and contents before retrying.",
		"警告：主机离线，已暂停重连。无法读取凭证文件，请先检查 auth.json 的权限和内容。",
	},
	"status.auth_save_notice": {
		"WARNING: host offline; reconnect paused. Refreshed credentials could not be saved. Check disk space and auth.json permissions, then run pocketctl login using the same account and Relay.",
		"警告：主机离线，已暂停重连。新凭证保存失败。请检查磁盘空间和 auth.json 权限，再使用原账号和 Relay 运行 pocketctl login。",
	},
	"status.auth_unavailable_notice": {
		"WARNING: host offline; reconnect paused. Authentication was rejected and automatic refresh is unavailable. Check credentials and startup token overrides; run pocketctl login if needed.",
		"警告：主机离线，已暂停重连。认证被拒绝且无法自动刷新。请检查凭证及启动时指定的 token，必要时运行 pocketctl login。",
	},
	"status.auth_retry_notice": {
		"WARNING: host authentication is unconfirmed; retrying automatically. Check network/Relay availability with pocketctl daemon doctor. This does not establish that credentials have expired.",
		"警告：主机认证尚未确认，正在自动重试。可运行 pocketctl daemon doctor 检查网络和 Relay；当前不能据此认定凭证过期。",
	},
	"status.auth_recovery": {
		"After repair/login, reload the daemon: manual startup — pocketctl daemon stop, then pocketctl daemon start with the original flags; supervised startup — pocketctl daemon stop, then pocketctl daemon service install with the original service flags. Preserve Relay and permission settings; check pocketctl daemon status for connected. Login alone does not resume a paused daemon.",
		"修复或登录后需重新加载 daemon：手动启动时执行 pocketctl daemon stop，再带原参数执行 pocketctl daemon start；服务托管时执行 pocketctl daemon stop，再带原服务参数执行 pocketctl daemon service install。保留 Relay 和权限设置，并用 pocketctl daemon status 确认已连接。仅登录不会恢复已暂停的 daemon。",
	},
	"status.login_required": {"login required", "需要重新登录"},
	"status.revoked":        {"access revoked", "访问权限已撤销"},
	"status.stopped":        {"stopped", "已停止"},
	"status.connection_unknown": {
		"unknown (%s)",
		"未知 (%s)",
	},
	"status.reason":             {"Reason: %s", "原因: %s"},
	"status.updated":            {"Updated: %s", "更新时间: %s"},
	"status.sessions":           {"\nSessions (%d):", "\n会话 (%d):"},
	"status.sessions_truncated": {"  Showing %d of %d sessions; use pocketctl daemon status --pager to browse all.", "  显示 %d / %d 个会话；使用 pocketctl daemon status --pager 浏览全部。"},
	"status.session_row":        {"  %s  %-10s  %s", "  %s  %-10s  %s"},

	// ---- diagnose.* (single-session proxy/control diagnosis) ------------
	"adopt.cwd_not_authorized":      {"The original working directory is outside the host’s allowed roots.", "原工作目录不在主机允许的路径范围内。"},
	"adopt.permission_denied":       {"Check the original Codex sandbox, approval policy and host permissions before retrying. See pocketctl daemon help for the host permission settings.", "请核对原会话的 Codex 沙箱、审批策略和当前主机的权限设置后重试。运行 pocketctl daemon help 查看主机配置方法。"},
	"adopt.usage":                   {"Usage: pocketctl daemon adopt [--wait=2m] [--unarchive] [--json] <session-id> | --status [--operation=<id>] [--json] <session-id> | --cancel --operation=<id> [--json] <session-id>", "用法：pocketctl daemon adopt [--wait=2m] [--unarchive] [--json] <会话ID> | --status [--operation=<操作ID>] [--json] <会话ID> | --cancel --operation=<操作ID> [--json] <会话ID>"},
	"adopt.operation":               {"Operation: %s", "操作编号：%s"},
	"adopt.progress":                {"Operation %s: %s", "操作 %s：%s"},
	"adopt.result":                  {"Adoption: %s (%s)", "托管状态：%s（%s）"},
	"adopt.archive_changed":         {"The original Codex session has been unarchived.", "原会话已在 Codex 取消归档。"},
	"adopt.eligible":                {"Ready to try adopting this native CLI session.", "可尝试按原 ID 托管此原生 CLI 会话。"},
	"adopt.managed":                 {"Managed on this host.", "本机已托管。"},
	"adopt.active_writer":           {"The original session still has a writer. Finish the turn and release all clients using this thread.", "原会话仍被占用。请在原端完成本轮，并退出打开该会话的客户端。"},
	"adopt.archived":                {"The session is archived in Codex. Unarchiving changes the native archive even if adoption later fails.", "此会话已在 Codex 归档。取消归档后，即使托管失败，原会话仍保留在未归档列表。"},
	"adopt.source_missing":          {"Check the original host, Codex account and rollout file.", "找不到可恢复的原始记录。请核对原主机、Codex 环境及 rollout 文件。"},
	"adopt.unsupported_source":      {"This source does not support native CLI adoption.", "此来源不支持原生 CLI 托管。"},
	"adopt.subsession":              {"Open the parent session.", "子会话仅供查看，请前往所属主会话。"},
	"adopt.environment_mismatch":    {"Use the original Codex account and data directory.", "切回原会话的 Codex 账号和数据目录。"},
	"adopt.provider_mismatch":       {"Restore the original model provider configuration.", "请恢复原会话的模型提供方配置。"},
	"adopt.managed_disabled":        {"Enable Codex management with pocketctl agent codex enable.", "请先在原主机运行 pocketctl agent codex enable。"},
	"adopt.cli_missing":             {"Install Codex CLI on the original host, then retry.", "请在原主机安装 Codex CLI 后重试。"},
	"adopt.cli_unsupported":         {"Update Codex CLI and retry.", "请更新原主机的 Codex CLI 后重试。"},
	"adopt.runtime_busy":            {"Wait for existing managed work to finish, then retry.", "主机运行时正在使用中，请等待现有任务完成后重试。"},
	"adopt.probe_timeout":           {"The CLI capability check timed out. Check Codex CLI and retry.", "Codex 能力探测超时，请检查原主机的 CLI 后重试。"},
	"adopt.cancelled":               {"The wait was cancelled.", "已取消等待，原回合保持原状。"},
	"adopt.deadline_exceeded":       {"Wait expired. Check the original client and retry.", "等待已结束，请检查占用原会话的客户端后重试。"},
	"adopt.unverified":              {"Result unverified. Query the operation before retrying.", "托管结果尚未确认，请先查询本次操作。"},
	"adopt.daemon_unavailable":      {"Cannot contact the local daemon.", "无法连接本机 daemon。"},
	"adopt.invalid_request":         {"Invalid session adoption request.", "会话托管参数无效。"},
	"adopt.daemon_upgrade_required": {"Update the original host daemon to support session adoption.", "请升级原主机 daemon 以支持会话托管。"},
	"adopt.operation_not_found":     {"The requested operation was not found for this session.", "未找到此会话的指定操作。"},
	"diagnose.usage":                {"usage: pocketctl daemon diagnose <session-id>", "用法: pocketctl daemon diagnose <会话ID>"},
	"diagnose.help": {`Diagnose whether a session is proxied and remotely controllable.

Usage:
  pocketctl daemon diagnose <session-id>

Reports:
  - whether the session is owned by Pocketctl's managed control path
  - whether the daemon-to-Relay remote link is available
  - why a session is read-only or was not proxied
  - an Agent-specific recovery suggestion

Examples:
  pocketctl daemon status --all
  pocketctl daemon diagnose thr_1234567890`, `诊断会话是否已代理并可被远程控制。

用法:
  pocketctl daemon diagnose <会话ID>

诊断内容:
  - 会话是否由 Pocketctl 托管控制链路持有
  - daemon 到 Relay 的远程链路是否可用
  - 会话只读或未被代理的原因
  - 针对具体 Agent 的恢复建议

示例:
  pocketctl daemon status --all
  pocketctl daemon diagnose thr_1234567890`},
	"diagnose.title":                    {"Session diagnosis", "会话诊断"},
	"diagnose.session":                  {"Session: %s", "会话: %s"},
	"diagnose.agent":                    {"Agent: %s", "Agent: %s"},
	"diagnose.status":                   {"Status: %s", "状态: %s"},
	"diagnose.proxy":                    {"Proxied: %s", "已代理: %s"},
	"diagnose.relay":                    {"Remote link: %s", "远程链路: %s"},
	"diagnose.yes":                      {"yes", "是"},
	"diagnose.no":                       {"no", "否"},
	"diagnose.unknown":                  {"unknown", "无法确认"},
	"diagnose.relay_connected":          {"available", "可用"},
	"diagnose.relay_disconnected":       {"unavailable (daemon is not connected to Relay)", "不可用（daemon 未连接 Relay）"},
	"diagnose.reason":                   {"Reason: %s", "原因: %s"},
	"diagnose.suggestion":               {"Suggested fix:", "建议处理:"},
	"diagnose.reason_managed":           {"the session is owned by Pocketctl's managed runtime", "会话由 Pocketctl 托管运行时持有"},
	"diagnose.reason_claude":            {"the Claude session is registered with Pocketctl's terminal control path", "Claude 会话已注册到 Pocketctl 终端控制链路"},
	"diagnose.reason_unmanaged_active":  {"a native Agent process was already active, so Pocketctl did not hot-adopt it to avoid conflicting controllers", "检测到已在运行的原生 Agent 进程；为避免双重控制，Pocketctl 未热接管该会话"},
	"diagnose.reason_read_only":         {"the session was discovered as history/read-only and is not owned by a managed runtime", "该会话以历史/只读方式被发现，不属于托管运行时"},
	"diagnose.reason_codex_desktop":     {"Codex Desktop sessions are read-only observers by design", "Codex Desktop 会话按设计仅支持只读观察"},
	"diagnose.reason_zcode_observer":    {"synced ZCode sessions are read-only observers by design", "同步的 ZCode 会话按设计仅支持只读观察"},
	"diagnose.reason_metadata":          {"the running daemon did not publish enough control metadata; it may be an older daemon process", "当前 daemon 未发布足够的控制元数据，可能仍是旧版本进程"},
	"diagnose.reason_not_found":         {"the current daemon has not discovered this exact session ID", "当前 daemon 未发现这个精确的会话 ID"},
	"diagnose.reason_not_running":       {"the daemon is not running, so live proxy ownership cannot be inspected", "daemon 未运行，无法检查当前代理归属"},
	"diagnose.reason_state_unavailable": {"the daemon state is unavailable: %s", "无法读取 daemon 状态: %s"},
	"diagnose.reason_state_uncertain":   {"the daemon process identity could not be verified: %s", "无法验证 daemon 进程身份: %s"},
	"diagnose.fix_relay":                {"Restore the daemon connection first; run `pocketctl daemon doctor` and inspect `pocketctl daemon logs`.", "先恢复 daemon 连接；运行 `pocketctl daemon doctor`，并检查 `pocketctl daemon logs`。"},
	"diagnose.fix_opencode":             {"Exit the active OpenCode process, run `pocketctl agent opencode enable`, then resume with `opencode -s %s` (without `--native`).", "退出当前 OpenCode 进程，运行 `pocketctl agent opencode enable`，再用 `opencode -s %s` 恢复（不要加 `--native`）。"},
	"diagnose.fix_codex":                {"Exit the active Codex process, run `pocketctl agent codex enable`, then resume with `codex resume %s` (without `--native`).", "退出当前 Codex 进程，运行 `pocketctl agent codex enable`，再用 `codex resume %s` 恢复（不要加 `--native`）。"},
	"diagnose.fix_claude":               {"Run `pocketctl agent claude-code enable`, then start or resume through the normal `claude` command (not `claude --native`).", "运行 `pocketctl agent claude-code enable`，再通过普通 `claude` 命令启动或恢复会话（不要使用 `claude --native`）。"},
	"diagnose.fix_observer":             {"This observer session cannot accept remote input; create or resume a CLI-managed session instead.", "该观察会话不能接收远程输入；请改为创建或恢复由 CLI 托管的会话。"},
	"diagnose.fix_restart":              {"Restart the daemon with the current Pocketctl binary, then run this diagnosis again.", "使用当前 Pocketctl 二进制重启 daemon，然后再次执行诊断。"},
	"diagnose.fix_not_found":            {"Check the full session ID and host with `pocketctl daemon status --all`; then enable the matching Agent launcher and resume the session without `--native`.", "用 `pocketctl daemon status --all` 核对完整会话 ID 和所在主机；再启用对应 Agent launcher，并在不使用 `--native` 的情况下恢复会话。"},
	"diagnose.fix_start":                {"Start the daemon with `pocketctl daemon start`, then resume the session through the managed Agent launcher.", "先运行 `pocketctl daemon start`，再通过托管 Agent launcher 恢复会话。"},

	// ---- error.* (stderr) ------------------------------------------------
	"error.generic":         {"error: %v", "错误: %v"},
	"error.executable_path": {"failed to get executable path: %v", "获取可执行文件路径失败: %v"},
	"error.daemonize":       {"failed to daemonize: %v", "后台化失败: %v"},
	"error.token_required": {
		"error: token required. Run 'pocketctl login' first, or set --token / POCKETCTL_TOKEN",
		"错误: 需要令牌。请先运行 'pocketctl login'，或设置 --token / POCKETCTL_TOKEN",
	},
	"error.prod_requires_url": {
		"error: --prod requires prod_relay_url in config. Run the install script with --prod first, or set POCKETCTL_RELAY_URL.",
		"错误: --prod 需要配置中的 prod_relay_url。请先用 --prod 运行安装脚本，或设置 POCKETCTL_RELAY_URL。",
	},
	"error.unknown_command": {"unknown command: %s", "未知命令: %s"},
	"error.read_log":        {"error reading log: %v", "读取日志失败: %v"},
	"error.create_log_dir":  {"create log dir %s: %v (check if the path is occupied by a file)", "创建日志目录 %s 失败: %v（请检查该路径是否被文件占用）"},

	// ---- login.* ---------------------------------------------------------
	"login.title":           {"pocketctl login", "pocketctl 登录"},
	"login.separator":       {"---------------", "---------------"},
	"login.use_email":       {"Login via email verification code (--email)", "使用邮箱验证码登录 (--email)"},
	"login.no_browser":      {"No browser detected, falling back to email login", "检测到无浏览器环境，使用邮箱验证码登录"},
	"login.use_oauth":       {"Login via browser (OAuth 2.0 Device Flow)", "使用浏览器授权登录 (OAuth 2.0 Device Flow)"},
	"login.requesting_auth": {"Requesting device authorization...", "正在请求设备授权..."},
	"login.check_ok":        {" ✅", " ✅"},
	"login.opening_browser": {"\nOpening browser for authorization...", "\n正在打开浏览器进行授权..."},
	"login.manual_open":     {"If the browser does not open, visit:", "如果浏览器未自动打开，请手动访问:"},
	"login.waiting":         {"Waiting for authorization", "等待授权"},
	"login.waiting_auth":    {"\rWaiting for authorization... (%ds remaining)", "\r等待授权... (剩余 %ds)"},
	"login.auth_ok":         {"\n✅ Authorization successful!", "\n✅ 授权成功!"},
	"login.email_prompt":    {"Email address: ", "邮箱地址: "},
	"login.sending_code":    {"Sending verification code...", "正在发送验证码..."},
	"login.code_sent":       {" ✅ Sent", " ✅ 已发送"},
	"login.code_prompt":     {"Verification code: ", "验证码: "},
	"login.verifying":       {"Verifying...", "正在验证..."},
	"login.success":         {"\n✅ Login successful!", "\n✅ 登录成功!"},
	"login.token_saved":     {"Token saved to ~/.pocketctl/auth.json", "Token 已保存到 ~/.pocketctl/auth.json"},

	"login.not_applied":           {"Account verified. This login was not applied.\n%v", "账号已验证，本次登录未生效。\n%v"},
	"login.upgrade_relay":         {"Upgrade the Relay to a version that can check host ownership before switching accounts.", "当前 Relay 不支持主机归属检查，请先升级 Relay 后再切换账号。"},
	"login.runtime_uncertain":     {"Could not verify the running daemon. Check pocketctl daemon status and retry login.", "无法核对运行中的 daemon，请查看 pocketctl daemon status 后重试登录。"},
	"login.check_failed":          {"Could not confirm host registration eligibility", "无法确认主机注册资格"},
	"login.stop_to_switch":        {"Finish active work, run pocketctl daemon stop on host %s, then repeat pocketctl login with the target account.", "请先处理主机 %s 上的任务，执行 pocketctl daemon stop，然后用目标账号重新执行 pocketctl login。"},
	"login.host_owned":            {"Host %s is bound to another account. Finish active work and run pocketctl daemon stop. In the original account, open Web → Hosts and choose Unregister host for this host. Then repeat pocketctl login with the target account and start the daemon with its original settings.", "主机 %s 已绑定其他账号。请先处理正在运行的任务并执行 pocketctl daemon stop，再用原账号打开 Web → 主机，核对主机后选择「注销主机」。完成后用目标账号重新执行 pocketctl login，并按原方式启动 daemon。"},
	"login.host_quota":            {"The target account has reached its bound-host limit. Release a host slot there, then repeat login or restart the paused daemon.", "目标账号的主机额度已满，请在该账号释放一个主机名额，再重新登录或重启已暂停的 daemon。"},
	"login.machine_online":        {"Another daemon on this machine is online. Stop that instance and retry.", "这台设备已有在线 daemon，请先停止另一个实例后重试。"},
	"login.upgrade_required":      {"Upgrade pocketctl to a version supported by this Relay and retry.", "请将 pocketctl 升级到此 Relay 支持的版本后重试。"},
	"login.registration_rejected": {"Relay rejected host registration (%s).", "Relay 拒绝主机注册（%s）。"},
	"login.already_connected":     {"The running daemon is connected with this account.", "运行中的 daemon 已使用此账号连接。"},
	"login.reload_runtime":        {"Check the saved account and startup token overrides, stop the daemon and restart it using the original manual or service settings. Verify with pocketctl daemon status.", "请核对登录账号及启动令牌参数，停止 daemon，按原手动或服务托管方式重新启动，再用 pocketctl daemon status 确认连接。"},
	"login.start_after_switch":    {"Reuse the original options with pocketctl daemon start (manual) or pocketctl daemon service install (service). Check any --token or POCKETCTL_TOKEN override, then verify with pocketctl daemon status.", "请带回原参数，手动启动执行 pocketctl daemon start，服务托管执行 pocketctl daemon service install。若指定过 --token 或 POCKETCTL_TOKEN，请核对账号，再用 pocketctl daemon status 确认连接。"},
	"login.next_step": {
		"You can now run 'pocketctl daemon start'",
		"现在可以运行 'pocketctl daemon start' 启动守护进程",
	},
	"login.failed":      {"\nLogin failed: %v", "\n登录失败: %v"},
	"login.save_failed": {"\nSave failed: %v", "\n保存失败: %v"},
	// login errors (bubble up to the user); templates keep %w so Errorf wraps
	"login.pkce_failed":     {"generate PKCE verifier failed: %v", "生成 PKCE 验证码失败: %v"},
	"login.auth_req_failed": {"authorization request failed: %v", "请求授权失败: %v"},
	"login.auth_timeout":    {"authorization timed out, please run pocketctl login again", "授权超时，请重新运行 pocketctl login"},
	"login.auth_failed":     {"authorization failed: %s", "授权失败: %s"},
	"login.invalid_email":   {"please enter a valid email address", "请输入有效的邮箱地址"},
	"login.send_failed":     {"send failed: %v", "发送失败: %v"},
	"login.invalid_code":    {"please enter the 6-digit code", "请输入6位验证码"},

	// ---- doctor.* (cmdDoctor) --------------------------------------------
	"doctor.title":          {"pocketctl doctor", "pocketctl 诊断"},
	"doctor.rule":           {"════════════════════════════════════", "════════════════════════════════════"},
	"doctor.check_pass":     {"  ✅ %s: %s", "  ✅ %s: %s"},
	"doctor.check_fail":     {"  ❌ %s: %s", "  ❌ %s: %s"},
	"doctor.check_config":   {"Config file", "配置文件"},
	"doctor.check_token":    {"Auth token", "认证令牌"},
	"doctor.check_dns":      {"DNS resolution", "DNS 解析"},
	"doctor.check_http":     {"HTTP reachability", "HTTP 连通"},
	"doctor.check_relay":    {"Relay health", "Relay 健康"},
	"doctor.check_ws":       {"WebSocket connection", "WebSocket 连接"},
	"doctor.check_auth":     {"Authentication", "认证通过"},
	"doctor.check_limit":    {"Daemon limit", "Daemon 限制"},
	"doctor.not_logged_in":  {"not logged in, run pocketctl login", "未登录，请运行 pocketctl login"},
	"doctor.config_exists":  {"~/.pocketctl/auth.json exists", "~/.pocketctl/auth.json 存在"},
	"doctor.token_invalid":  {"invalid token format", "Token 格式无效"},
	"doctor.token_expired":  {"token expired, please log in again", "Token 已过期，请重新登录"},
	"doctor.token_valid":    {"valid, expires %s", "有效，过期时间 %s"},
	"doctor.no_token":       {"no token, run pocketctl login", "无 Token，请运行 pocketctl login"},
	"doctor.dns_fail":       {"cannot resolve host: %s", "无法解析域名: %s"},
	"doctor.dns_ok":         {"%s → %s", "%s → %s"},
	"doctor.dns_no_host":    {"cannot extract host from URL", "无法从 URL 提取域名"},
	"doctor.http_fail":      {"cannot connect to %s: %v", "无法连接 %s: %v"},
	"doctor.http_ok":        {"HTTP 200 (%dms)", "HTTP 200 (%dms)"},
	"doctor.relay_ok":       {"status: ok", "status: ok"},
	"doctor.relay_status":   {"status: %s", "status: %s"},
	"doctor.relay_no_http":  {"cannot check (HTTP connection failed)", "无法检查（HTTP 连接失败）"},
	"doctor.ws_fail":        {"WebSocket connection failed", "WebSocket 连接失败"},
	"doctor.ws_ok":          {"connected", "连接成功"},
	"doctor.ws_timeout":     {"read response timeout: %v", "读取响应超时: %v"},
	"doctor.cannot_check":   {"cannot check", "无法检查"},
	"doctor.auth_ack":       {"register_ack received", "register_ack 收到"},
	"doctor.limit_ok":       {"within limit", "未达限制"},
	"doctor.auth_ok":        {"authenticated", "认证成功"},
	"doctor.auth_fail":      {"authentication failed", "认证失败"},
	"doctor.auth_unknown":   {"unknown response: %s", "未知响应: %s"},
	"doctor.ws_missing":     {"missing relay URL or token", "缺少 relay URL 或 token"},
	"doctor.config_missing": {"missing configuration", "缺少配置"},
	"doctor.result_all_pass": {
		"  Result: all passed (%d/%d)",
		"  结果: 全部通过 (%d/%d)",
	},
	"doctor.result_partial": {
		"  Result: %d/%d passed, %d need fixing",
		"  结果: %d/%d 通过，%d 项需要修复",
	},
	"doctor.result_partial_no_relay": {
		"  Result: %d/%d passed (no relay URL configured, network not checked)",
		"  结果: %d/%d 通过（未配置 relay URL，无法检查网络）",
	},

	// ---- update.* (cmdDaemonUpdate) --------------------------------------
	"update.title":                {"  🔍 pocketctl self-update", "  🔍 pocketctl 自更新"},
	"update.current":              {"  Current version: %s", "  当前版本: %s"},
	"update.platform":             {"  Platform: %s/%s", "  运行平台: %s/%s"},
	"update.pinned":               {"  Pinned version: %s", "  指定版本: %s"},
	"update.query":                {"  Checking latest version...", "  查询最新版本..."},
	"update.query_fail":           {"\n  ❌ Version query failed: %v", "\n  ❌ 版本查询失败: %v"},
	"update.target":               {"  Target version: %s", "  目标版本: %s"},
	"update.already_latest":       {"  ✅ Already up to date!", "  ✅ 已经是最新版本!"},
	"update.resolving":            {"  📦 Resolving download URL...", "  📦 解析下载地址..."},
	"update.resolve_fail":         {"\n  ❌ Resolve failed: %v", "\n  ❌ 解析失败: %v"},
	"update.download_name":        {"  Download: %s", "  下载: %s"},
	"update.checksum":             {"  Checksum: SHA256 = %s...%s", "  校验: SHA256 = %s...%s"},
	"update.downloading":          {"  ⬇️  Downloading...", "  ⬇️  下载中..."},
	"update.source_attempt":       {"  Source %s (%d/%d), attempt %d/%d", "  下载源 %s（%d/%d），第 %d/%d 次尝试"},
	"update.source_switch":        {"  Switching download source to %s", "  切换下载源至 %s"},
	"update.source_failed":        {"  Source %s failed: %v", "  下载源 %s 失败：%v"},
	"update.source_verifying":     {"  Transfer from %s finished; verifying official size and SHA256", "  %s 传输结束，正在校验官方大小与 SHA256"},
	"update.transfer_interrupted": {"  Download interrupted after %s", "  下载已中断，实际接收 %s"},
	"update.network_hint":         {"All download sources failed; check your network or proxy and retry", "所有下载源均失败，请检查网络或代理后重试"},
	"update.sudo_misuse":          {"Run pocketctl daemon update without sudo. Installation requests administrator permission automatically; daemon operations must keep your original user identity.", "请直接运行 pocketctl daemon update，不要加 sudo。安装步骤会自动请求管理员权限；daemon 操作须保持原用户身份。"},
	"update.download_fail":        {"\n  ❌ Download failed: %v", "\n  ❌ 下载失败: %v"},
	"update.download_ok":          {"  ✅ Download complete, SHA256 verified", "  ✅ 下载完成，SHA256 校验通过"},
	"update.replacing":            {"  🔧 Replacing binary...", "  🔧 替换二进制..."},
	"update.replace_fail":         {"\n  ❌ Replace failed: %v", "\n  ❌ 替换失败: %v"},
	"update.available":            {"New daemon version available: %s → %s", "发现 daemon 新版本：%s → %s"},
	"update.confirm":              {"Updating restarts your daemon and may interrupt sessions. Administrator permission may be required to install. Update now? [y/N]: ", "更新将重启当前用户的 daemon，可能中断会话；安装时可能需要 sudo 权限。立即更新？[y/N]: "},
	"update.failed":               {"Update did not complete: %v", "更新未完成：%v"},
	"update.sudo_required":        {"Installing to %s requires administrator permission. Only installation uses sudo; daemon restart keeps your current user identity.", "安装到 %s 需要管理员权限。仅安装步骤使用 sudo，daemon 仍以当前用户身份重启。"},
	"update.sudo_failed":          {"Administrator authorization failed or was cancelled; no binary was replaced and no daemon was stopped", "管理员授权失败或已取消；未替换二进制，未停止 daemon"},
	"update.running_verified":     {"Verified running daemon version: %s", "已确认 daemon 实际运行版本：%s"},
	"update.replaced":             {"  ✅ Binary updated", "  ✅ 二进制已更新"},
	"update.permission_hint": {
		"  💡 Tip: if permission denied, run with sudo:",
		"  💡 提示: 如果权限不足，请使用 sudo 运行:",
	},
	"update.check_daemon":   {"  🔄 Checking daemon status...", "  🔄 检查 Daemon 运行状态..."},
	"update.restart_fail":   {"  ⚠️  Restart failed: %v (please restart manually)", "  ⚠️  重启失败: %v (请手动重启)"},
	"update.done":           {"  🎉 Update complete!", "  🎉 更新完成!"},
	"update.version_change": {"  Version: %s → %s", "  版本: %s → %s"},
	"update.daemon_restarting": {
		"  🔄 Detected running Daemon (PID %d), restarting...",
		"  🔄 检测到运行中的 Daemon (PID %d)，正在重启...",
	},
	"update.daemon_restarted": {"  ✅ Daemon restarted (new PID %d)", "  ✅ Daemon 已重启 (新 PID %d)"},
	"update.daemon_idle": {
		"  ℹ️   Daemon not running, new version ready. Run 'pocketctl daemon start'.",
		"  ℹ️   Daemon 未在运行，新版本已就绪。运行 'pocketctl daemon start' 启动。",
	},

	// ---- uninstall.* (cmdUninstall) --------------------------------------
	"uninstall.title":        {"pocketctl uninstall", "pocketctl 卸载"},
	"uninstall.will_remove":  {"The following will be removed:", "以下内容将被删除:"},
	"uninstall.desc_config":  {"config & auth", "配置与登录凭证"},
	"uninstall.desc_runtime": {"runtime (pid/log)", "运行时文件 (pid/log)"},
	"uninstall.desc_binary":  {"binary", "二进制程序"},
	"uninstall.stop_daemon_note": {
		"The running daemon (if any) will be stopped first.",
		"运行中的 daemon（如有）将先被停止。",
	},
	"uninstall.confirm":         {"\nProceed? [y/N] ", "\n确认卸载? [y/N] "},
	"uninstall.aborted":         {"Aborted, nothing was removed.", "已取消，未删除任何内容。"},
	"uninstall.stopping_daemon": {"Stopping daemon (PID %d)...", "正在停止 daemon (PID %d)..."},
	"uninstall.stop_fail":       {"warning: stop daemon failed: %v", "警告: 停止 daemon 失败: %v"},
	"uninstall.removing":        {"Removing %s", "删除 %s"},
	"uninstall.remove_fail":     {"warning: remove %s failed: %v", "警告: 删除 %s 失败: %v"},
	"uninstall.binary_fail": {
		"warning: remove binary %s failed: %v",
		"警告: 删除二进制 %s 失败: %v",
	},
	"uninstall.binary_hint": {
		"  💡 Tip: if permission denied, run with sudo: sudo rm -f %s",
		"  💡 提示: 如果权限不足，请使用 sudo: sudo rm -f %s",
	},
	"uninstall.done": {"✅ pocketctl has been uninstalled.", "✅ pocketctl 已卸载完成。"},
	"uninstall.config_warning_title": {
		"⚠️  About to delete your pocketctl profile",
		"⚠️  即将删除 pocketctl 用户数据",
	},
	"uninstall.config_warning_body": {
		"This will permanently erase " + configDirDisplay + ", including:\n" +
			"  • auth.json — login tokens (you MUST re-run 'pocketctl login' afterwards)\n" +
			"  • machine.id — host identity (relay will show this as a NEW device next time)\n" +
			"  • logs/ & spool/ — all daemon history\n" +
			"This CANNOT be undone.",
		"将永久删除 " + configDirDisplay + "，包括:\n" +
			"  • auth.json — 登录凭证（删除后必须重新执行 'pocketctl login'）\n" +
			"  • machine.id — 机器标识（relay 下次会将其视为新设备）\n" +
			"  • logs/ 与 spool/ — 全部 daemon 历史记录\n" +
			"此操作不可恢复。",
	},
	"uninstall.config_confirm": {
		"\nDelete ~/.pocketctl? [y/N] ",
		"\n确认删除 ~/.pocketctl? [y/N] ",
	},
	"uninstall.config_skipped": {
		"~/.pocketctl kept (login tokens preserved).",
		"已保留 ~/.pocketctl（登录凭证未删除）。",
	},
}
