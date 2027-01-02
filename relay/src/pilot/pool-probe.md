# 本地 PG16 连接池对照

在独立构建目录的 relay 下使用 Node 22、锁文件依赖和已缓存的 postgres:16-alpine。脚本只用 127.0.0.1:59333，发现占用即退出。每次创建全新随机测试库、临时密码和 tmpfs 容器。仅在该容器中执行 SQL，退出时停止并删除本次容器。不要在运行中改动脚本和源码。

```sh
bash src/pilot/pool-probe.sh plain fault
bash src/pilot/pool-probe.sh pilot fault
bash src/pilot/pool-probe.sh reserve recovery
bash src/pilot/pool-probe.sh reserve 80
```

分别运行并保存每条命令的标准输出、错误与退出码。核对原版时在固定版本的独立副本内只叠加两个 probe 脚本。plain 使用空配置，pilot 对应本地模式，reserve 仅设置 POCKETCTL_PILOT_POOL_RESERVE=1，不开通任何业务权限。脚本直接创建四个池并调用一次预热。真实 Relay 由 server.ts 在启动阶段调用。若另需在独立 Relay 观察连接获取，可显式设置 POCKETCTL_PILOT_TRACE=1；脚本自行观测，无需重复开启。

每轮控制探活、写入唯一主键的事务、1 或 4 条查询。间隔 2.4 秒，每 4 轮后 11.5 秒。数字参数为轮数，最长 2000 轮。fault 第 5 轮仅暂停新建连接的握手读取，已建立的连接仍可用。第 6 轮恢复新建连接。未确认写入留到下一轮按原键写入，应用本身没有自动重发。recovery 仅在试点模式执行，断开本库空闲 ingest 后端，确认下一次借用得到新后端，再验证控制池满时拒绝并恢复、仅测试表锁等待与释放。recovery 中预设的队列超时有单独断言，和正常负载的失败数分开。

退出 3 表示存在未预期的轮次操作失败，即使最终行数完整也保留。其他非零包括目标占用、初始化、断言及清理失败。以 failed、peak、pending、row、peakTotal 核实操作失败数、写入积压峰值与终值、唯一行和连接峰值。报告时间为毫秒。locks 只表示成功采样看到的同时等待数，空采样为 null。事件循环 lag 是相邻采样间隔的最大值，可能跨上一轮睡眠；队列超时结合初始空闲、总数、上限、等待人数判断。不能把单个超时直接归因于慢 SQL、锁或池耗尽。仅为隔离负载，不验证真实业务送达。

## R5.2 · 解释借用阶段的调度延迟

开启试点 trace 时，loopDelayMs 是最近采样和当前未结束采样的较大延迟。连接获取事件另给 acquisitionLoopPeakMs，只统计获取期间落入的定时器逾期部分，包括回调尚未运行的窗口。采样周期 100ms，每池仅保留最近 32 段，覆盖不全返回 null。两个值都是本进程可观察到的调度延迟，不能定位数据库握手或推断 SQL 阻塞。连接失败需结合 phase、totalAtStart、limit、idleAtStart 和 backlogAtStart。借用失败时该次查询还没交给客户端执行。

## R5.2 · 并发读取与故障分账

在 relay 目录运行，单次独占本机回环 59333。每次使用独立库。环境如已有同端口观察，请等它结束。

```sh
bash src/pilot/pool-probe.sh reserve burst
bash src/pilot/pool-probe.sh reserve recovery
bash src/pilot/pool-probe.sh reserve 1180
```

仅 POCKETCTL_PILOT_POOL_RESERVE=1 将 query 保留数从 5 改为 6，按上限夹紧。POCKETCTL_PILOT_LOCAL 单独开启仍为 5，空配置为 0。预热和实际峰值都受原预算约束。并发探针可在 F 的独立副本仅叠加 pool-burst.mjs 和 pool-probe.sh 对照。它先暂停一条新查询连接的握手读取，预期只预热 min−1 条。正常读取按需建立连接。保留一条 LISTEN，锁住独立读表，让真实并发读在库中可观测。7 个读占满余量时下一次排队预期拒绝，解锁后必须读回全部记录。11.5 秒空闲后仅保留 min 条。四读加 LISTEN 时，min=5 的第六条会进入故障握手，min=6 应复用。再占满保留量，额外一条仍应建连超时，随后正常新请求成功。最后核对 3 条独立写入回执和唯一行。

sockets 的 tcpMs 是本地 socket connect，readyMs 是从建连起至 pg Client 可用的总时间，未就绪为 null。握手暂停只模拟一种故障，无法从旧日志确认具体网络或认证原因。上述故障均有断言，与自然观察分账。1180 轮自然负载用 elapsed 核实至少 5400000ms，按 failed、各池 report 和最终行数判读。它不固定 LISTEN，也不模拟真实页面及业务 ACK。

## R5.4 双心跳与轮询

仅运行下列自然负载。参数为秒。对照时在固定旧版的独立副本内仅叠加 pool-probe.sh 与 pool-heartbeat.mjs。

```sh
bash src/pilot/pool-probe.sh reserve heartbeat 65
bash src/pilot/pool-probe.sh reserve heartbeat 710
```

生产模式下仅显式 POCKETCTL_PILOT_POOL_RESERVE=1 预热 control/ingest/query/worker 各 3/1/7/0 条，仍按各池上限夹紧。仅开启 LOCAL 仍为 2/1/5/0。显式配置每个 Relay 最多多预热两条，默认第 4 条控制连接、第 8 条查询连接仍按需创建。预热失败、连接断开或回收后不能保证可用数。

每秒轮询和读取合成用量，每两秒执行一次团队领取事务（每 40 秒的第 10 秒除外）。每 10 秒两个合成主机调用实际心跳验权和更新函数，另写入一条独立回执。查询池有一条 LISTEN，每 5 秒读取配额，每 20 秒交替发起 5 或 6 路用量读取。峰值取决于实际调度和复用。结束后核对唯一回执、两台主机心跳及撤销一端后两端各自的验权结果。

对比 report 中 warm 与 live 各池的 connect、checkout、queue、transaction 样本数及 p95、最大毫秒数。waiting 含预热和同一事件循环内尚未发放的借用，不能直接认定池已满。maxLocked 每秒采样一次，可能漏掉短锁。maxGap 是心跳发起间隔，非实际 WebSocket 回包。errors 或 pending 非零退出 3，其他断言与初始化异常也会失败。只验证数据库侧的合成重叠负载，不证明页面成功、真实送达或进程暂停原因。

另用 `bash src/pilot/pool-probe.sh reserve heartbeat 65 density` 对照高频读取。在第 11、31、51 秒用合成读取替代普通单读。按各组首个 query 事件为起点，以借用完成时间减耗时估计借用发起时间，分秒取已有记录中最密集的一秒，再按 100 毫秒分桶。三个窗口分别对应 R5.3 桌面、丢回执、首次移动的已记录样本，目标 233、126、207 次。采样上限可能截断原分布。保留 LISTEN 后分别限 2、3、3 路，按各窗口事务数使用 5、7、4 次只读事务。没有原 SQL、业务参数或请求身份。与七八路借用峰值分开施压，耗时和并发不能视作页面复现。用 withinSecond 核对首秒实际发起数，launched 为最终发起数，pageRead.n 为成功数，超窗部分不能计入首秒。脚本不暂停数据库或网络。
