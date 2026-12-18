<template>
  <div class="overlay" @click.self="$emit('close')">
    <div class="modal">
      <div class="modal-header">
        <h3>{{ t('settings.privacy_policy') }}</h3>
        <button class="close-btn" @click="$emit('close')">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
        </button>
      </div>
      <div class="modal-body">
        <div class="update-date">{{ locale === 'zh' ? '更新日期：2026年12月14日' : 'Updated: December 14, 2026' }}</div>

        <!-- Chinese version -->
        <template v-if="locale === 'zh'">
        <section>
          <h4>一、我们处理的信息</h4>
          <p>pocketctl（以下简称“我们”）为提供跨设备 AI 编程会话控制与 Team 协作服务，会处理以下信息：</p>
          <ol>
            <li>账户信息：邮箱地址、显示名称，以及邮箱验证码或 OAuth 设备授权产生的账户和令牌标识。</li>
            <li>设备与推送信息：设备型号、操作系统版本、设备标识符、推送令牌和应用环境。</li>
            <li>主机与连接信息：主机名、Daemon 标识、在线状态、网络地址、IP 地址和 User-Agent。</li>
            <li>会话内容与元数据：工作目录、会话标题、提示词、回复、命令、路径、差异内容、工具输入输出、审批与问题、错误、状态、时间和用量信息。</li>
            <li>远程文档信息：开启文档采集后上传的受支持文档正文、文件名、格式、大小、内容摘要、来源和版本等元数据，具体见“远程文档上传与阅读”。</li>
            <li>Memory 信息：在您显式开启 Memory 后，我们会从已同步的会话事件生成有界且按规则筛选的 Episode Packet，并处理由此提取的记忆候选、您审核接受的记忆、证据引用、向量表示、反馈和功能设置。</li>
            <li>Team 协作信息：Team 名称、邀请邮箱、成员身份与权限、共享的主机与 Agent 信息、任务及负责人、共享会话消息与 Agent 回复、Context（目标、共识、待解决问题和引用）的版本、Agent 调用与自动协作 Run 的状态、用量及审计记录。</li>
            <li>候补名单信息：您主动提交的 iOS Beta 通知邮箱。</li>
          </ol>
        </section>
        <section>
          <h4>二、处理目的</h4>
          <ol>
            <li>账户认证、设备授权和安全审计。</li>
            <li>在客户端、Relay 与 Daemon 之间路由控制消息，并持久化事件以支持历史记录和断线重放。</li>
            <li>发送任务完成、错误、审批、问题和主机状态等通知。</li>
            <li>执行配额统计、故障排查、滥用防护和服务改进。</li>
            <li>按照 Team 成员、共享会话参与者和 Agent 所有者的权限，提供邀请、任务协作、消息共享、Agent 调用、自动协作 Run、Context 传递与协作历史重放。</li>
            <li>在您显式同意并开启相应功能后，提取、审核、保存和检索个人工程记忆；Memory 默认关闭。</li>
          </ol>
          <p>我们不会出售您的个人信息。</p>
        </section>
        <section>
          <h4>三、Team 协作与共享</h4>
          <ol>
            <li>Team 资料与任务按成员权限可见；共享会话中的消息、Agent 回复与 Context 按参与者权限可见。加入 Team 不会自动公开您已有的个人会话、完整原生会话历史或私有 Memory。您主动提交或由 Agent 回复到共享会话的内容，会成为相应权限范围内的协作记录。</li>
            <li>调用共享 Agent 时，协作消息、目标、相关共享历史和 Context 会传递到该 Agent 所有者的 Daemon 主机，并可能发送给其配置的模型服务。启动自动协作 Run 后，协调 Agent 可继续调用其他获授权的 Agent，向其传递协作内容；调用与结果记录由 Relay 保存。</li>
            <li>共享 Agent 不等于共享整个主机或将原生会话的控制权交给所有 Team 成员。主机所有者可接触本机执行产生的会话与文件；原生工具审批与问题仍按 Agent 所有者的授权机制处理，Team 消息或 Context 不能替代审批。</li>
            <li>Team Memory 需要单独绑定相应的共享安装或知识范围。共享 Context 中的 Memory 引用仅使用该范围内已发布且当前获授权的知识版本及证据，并校验参与者与执行接收者的读取权限。个人记忆不会仅因加入 Team 自动发布；从个人范围分享知识，需要按相应治理规则提交、审核与发布。</li>
            <li>在启用相应 Memory 处理后，获授权的共享目标、最终 Agent 回复和调用结果可进入 Memory 的筛选、提取与候选审核流程。私有原生会话完整历史、工具中间输出和隐藏的记忆注入正文不会被自动作为 Team 共享来源采集；如果您或 Agent 将其中的信息写入共享消息或回复，该内容仍可能被共享和处理。</li>
            <li>Team Memory 的提取、向量和模型出口仍受相应安装的功能设置、权限与同意控制。加入 Team 或绑定共享知识，不代表同意将所有个人数据发送给其他成员或模型服务。请在共享前确认内容与 Agent 配置适合相应的协作范围。</li>
          </ol>
        </section>
        <section>
          <h4>四、远程文档上传与阅读</h4>
          <p>Codex CLI 和 Codex Desktop 的会话文件与图片上传默认关闭。打开 POCKETCTL_CODEX_FILE_UPLOAD 后，主机会检查新生成或修改的 Markdown 和静态 HTML。另开 POCKETCTL_CODEX_IMAGE_UPLOAD 后，主机也会压缩并上传符合条件的静态图片。主机将文件内容、名称、类型、大小、摘要、路径摘要和会话内生成标识经 TLS 发送至 Relay。正文保存在私有对象存储中，服务端可处理内容，不提供端到端加密。仅本人登录后可只读预览，公开分享不提供文件和跳转。聊天文字、截图和未知凭证中的敏感信息可能无法全部识别。历史链接指向最新副本。超出存储限额时按上传时间从早到晚清理。归档或删除会话、删除账号时撤销访问并删除远端副本，失败会重试。关闭开关不会删除已有副本。</p>
          <p>以下文档快照规则适用于其他支持采集的 Agent。当您在主机上开启文档采集且服务端启用相应功能时，Daemon 会读取授权会话工作目录或工作树内、符合采集规则的 Markdown 和 HTML 文档，将文档正文及文件名、格式、大小、内容摘要、来源会话和生成操作等元数据上传到 Relay，以供您在 Web 和 iOS 客户端远程查看。文档可能包含代码、业务资料、个人信息或其他敏感内容，请在开启采集前确认您有权上传这些内容。</p>
          <ol>
            <li>采集对象是已完成且可归属于该会话的文件生成或修改记录所指向的受支持文档，并受目录、文件类型和大小限制。开启后首次符合条件的同步也可能采集已有记录对应文件的当前内容；快照不保证与原始生成时刻一致。</li>
            <li>远程查看使用已上传的文档快照，读取需要通过身份验证及会话归属校验。快照不是实时远程文件浏览；文档正文不会自动加入公开分享、会话导出或普通会话重放。HTML 按静态隔离方式预览，脚本和外部资源受限制。</li>
            <li>文档通过 TLS 加密传输，但服务端存储不是端到端加密；Relay 及获授权的运维人员可访问存储的文档。文档预览本身不会将正文发送给额外的模型服务。</li>
            <li>您可关闭主机上的文档采集功能以停止后续采集。关闭预览、退出查看、删除主机上的源文件或关闭采集，不会删除已上传快照。快照可在来源主机离线时继续供获授权客户端查看。</li>
            <li>快照及其版本按文档配额、历史版本清理和会话生命周期规则保存。删除对应会话或成功删除账户，会触发云端关联文档快照、元数据及冷存储副本的删除，完成情况以各阶段结果为准；基础设施日志与备份按本政策所述的独立周期处理。已经在其他设备保存、复制或下载的副本不会随服务端删除而自动消失。</li>
          </ol>
        </section>
        <section>
          <h4>五、第三方处理者</h4>
          <ol>
            <li>腾讯云邮件服务（SES）：处理收件邮箱、验证码和必要的服务邮件内容。</li>
            <li>Xiaomi MiMo：在服务允许外部标题生成、配置了 API Key 且触发标题生成时，优先处理用于生成标题的用户消息和助手回复；在您对 Memory 模型出口显式同意并开启提取后，还会通过实时 API 处理经筛选、截断和脱敏规则生成的有界 Episode Packet，用于记忆候选提取。未配置或未开启相应功能时不会执行该调用。</li>
            <li>DeepSeek：在允许外部标题生成，且未配置 Xiaomi MiMo 或 MiMo 请求超时回退时，处理用于生成标题的用户消息和助手回复；在您对 Memory 模型出口显式同意并开启提取后，MiMo 请求超时时还可能处理相同的有界 Episode Packet。未配置回退模型或未开启相应功能时不会执行该调用。</li>
            <li>阿里云百炼 DashScope：仅在您对 Memory 模型出口显式同意并开启向量功能后，使用 qwen3.7-text-embedding 处理待索引的已接受记忆文本和检索查询，以生成向量嵌入；未配置或未开启时不会调用。</li>
            <li>Team 中所调用 Agent 使用的模型服务商：协作消息、Context、获授权的记忆内容以及执行过程中的代码、文件或工具信息，可能由该 Agent 所有者配置的模型服务处理。具体接收方、处理地域和保存规则取决于 Agent 配置；请在授权协作前向 Agent 所有者确认。此类调用与上述 pocketctl 标题生成及 Memory 模型出口是不同的数据处理路径。</li>
            <li>Apple Push Notification Service（APNs）：处理设备推送令牌和通知载荷。本版本发送通用提示、事件类型以及跳转所需的会话与请求标识。旧版服务可能在通知中包含会话标题、主机名、命令、路径、审批摘要或问题内容。</li>
          </ol>
          <p>第三方服务依据其自身条款处理数据，其处理地域可能不同于我们的主要服务地域。</p>
        </section>
        <section>
          <h4>六、存储与传输安全</h4>
          <ol>
            <li>生产环境客户端与服务之间使用 HTTPS/WSS（TLS）传输。</li>
            <li>iOS 认证令牌存储于 Keychain，Web 访问令牌仅保存在当前页面内存中，刷新令牌使用 HttpOnly Cookie。</li>
            <li>Relay 会处理并存储会话事件，并可以读取当前会话事件内容。</li>
            <li>主要数据库、基础设施日志和第三方处理服务可能位于不同地域，具体取决于实际部署与服务商配置。</li>
            <li>Memory 的模型 API Key 仅保存在服务端；模型出口按安装独立控制，关闭相应功能会停止后续文本提取或向量模型调用。</li>
          </ol>
        </section>
        <section>
          <h4>七、保存与删除</h4>
          <ol>
            <li>个人账户、主机及已接受的个人 Memory 记忆通常在账户有效期间保存，直至您删除相关数据、安装或账户；个人会话及其事件、文档适用下述生命周期规则。待审核候选和技术作业数据按产品与运维清理规则处理，Team 共享数据按共享范围另行处理。</li>
            <li>本规则适用于已有和新增的个人会话。已归档会话沿用实际归档时间。本次调整不设过渡期。规则生效后，已满足条件的会话可在下一次维护中清除。具体时间以官方网站公告为准。</li>
            <li>个人会话连续超过 5 天没有有效业务活动时自动归档，历史正文迁入私有冷存储。云端会话数据自实际归档起保留 2 天，超过 2 天且通过保护检查后彻底删除。延迟归档的会话从实际归档时刻计时。无论是否绑定主机，未归档的个人会话都不会自动删除。关联会话须全部归档，并从最后一次归档或之后的有效业务活动起超过 2 天，整组通过保护检查后才一起清除。 共享 Team 会话、Team Run 和已发布的共享知识不在自动维护范围内。系统每天北京时间凌晨 3 点开始维护，先归档再清除。每位用户当天的处理结果合并为一条系统维护通知，后续阶段完成时更新。</li>
            <li>有效业务活动是服务确认的会话消息与 Agent 执行活动。浏览历史、修改标题、置顶、将通知标为已读及设备重连不会延长保留期限。新的有效业务活动会重新计算期限，并恢复因不活跃而自动归档的会话；手动归档同样从实际归档起计时。手动归档后如有新的有效业务活动，保留归档状态，并从该活动起重新保留 2 天。有关联会话时，以整组最后活动及各成员适用的保留期判断清除时间。有新执行活动、待处理审批或问题、有效在途操作或未查明依赖，以及归属无法确认的会话受到保护。历史 running 或 pending 标记不单独延长保留期；对内容和执行数据在完整保留周期内均无新增的会话，服务会在重新核验归属与依赖后按期限处理，将遗留未决处理登记为中止，不将其表述为成功执行。App Store 审核专用演示会话排除在自动维护之外。</li>
            <li>冷存储使用当前服务服务器上的私有磁盘目录，不是公开下载目录，也不是独立灾备副本；不因此将正文交给新的第三方对象存储服务。归档后的历史和文档在清除前仍可由获授权客户端读取，且继续按原有身份与会话归属校验访问。服务端存储不是端到端加密，获授权的服务及运维人员可以访问存储内容。</li>
            <li>云端清除覆盖会话正文、上传的文档及版本、相关入站和派生源副本、私有冷存储副本，以及已安装 Memory 中依赖该会话的源数据。清除分阶段完成，只有相应删除任务和 Memory 回执均完成后，系统通知才显示全部完成；未完成阶段会显示为部分完成。独立、已接受的知识及必要用量汇总按其自身规则保留。</li>
            <li>系统维护通知只保留必要的会话、主机摘要和阶段结果，完成后的摘要保留 90 天，不保留已清除的完整对话正文。为防止已删除数据重新出现及完成删除对账，服务会保留必要标识和删除记录；这些记录不能用于恢复会话正文。</li>
            <li>成功完成账户删除后，当前业务数据库中的关联个人账户数据会被删除。Team 关联可能影响账户删除的完成；如无法完成，请通过“帮助与反馈”或下方联系方式申请处理。</li>
            <li>退出 Team、被移除、撤销 Agent 共享、移除 Memory 绑定、结束或归档共享会话以及解散 Team，属于权限或协作状态变更，不会自动清空已保存的 Team 任务、共享消息、Context 版本、Agent 调用和 Run 历史。已发布的团队知识与个人源数据分开处理，也不会仅因原作者退出或删除个人源数据而自动删除；如需处理仍保留的共享内容，请联系我们。</li>
            <li>撤回共享或删除服务端数据不会自动删除其他成员已经查看、复制或导出的内容，也不会自动清理 Agent 主机上已产生的原生会话、文件或模型服务商保存的数据；这些副本由相应成员、主机所有者或服务商按其规则处理。</li>
            <li>Nginx 访问日志、Relay 审计日志、第三方服务日志和备份按照各自的运维保留周期清理，可能不会与会话或账户删除同步完成。删除运行中的业务数据不表示备份副本立即消失；恢复备份时须核对并重放最新删除记录，避免已删除会话重新对外提供。</li>
            <li>iOS Beta 候补邮箱保存至完成通知、您请求删除或候补计划终止。</li>
          </ol>
        </section>
        <section>
          <h4>八、您的权利</h4>
          <ol>
            <li>在应用中查看和更新账户资料。</li>
            <li>导出当前产品支持导出的账户和会话数据。</li>
            <li>通过“设置 → 账户 → 删除账户”发起账户删除；Team 共享资料的保留与删除范围见上文。</li>
            <li>通过关闭推送权限、退出候补名单或联系我们撤回可撤回的处理同意。</li>
            <li>在 Memory 设置中关闭提取或向量功能会停止后续相应模型调用；删除记忆、安装或账户会触发当前业务数据库中对应 Memory 数据的删除或失效处理。</li>
            <li>通过退出 Team、撤销自己共享的 Agent 或由有权限的管理者调整成员、参与者和 Memory 绑定，停止相应的后续访问或调用授权。已经接受的调用可能仍需完成结算；撤权不承诺立即中断主机上已开始的执行。需要处理已共享内容或账户删除受 Team 关联限制时，可联系我们。</li>
          </ol>
        </section>
        <section>
          <h4>九、未成年人和政策更新</h4>
          <p>本服务不面向 14 岁以下未成年人。我们更新本政策时会修改版本和生效日期；重大变更将通过应用内通知、网站或电子邮件告知。</p>
        </section>
        <section>
          <h4>十、联系我们</h4>
          <p>如需行使权利或咨询本政策，请通过应用内“帮助与反馈”或邮箱 james_2001_2001@163.com 联系我们。</p>
        </section>
        </template>

        <!-- English version -->
        <template v-else>
        <section>
          <h4>1. Information We Process</h4>
          <p>pocketctl (&quot;we&quot;) processes the following information to provide cross-device control of AI coding sessions and Team collaboration:</p>
          <ol>
            <li>Account information: email address, display name, and account or token identifiers created by email verification or OAuth device authorization.</li>
            <li>Device and push information: device model, operating-system version, device identifiers, push token, and app environment.</li>
            <li>Host and connection information: hostname, Daemon identifier, online state, network address, IP address, and User-Agent.</li>
            <li>Session content and metadata: working directory, title, prompts, responses, commands, paths, diffs, tool inputs and outputs, approvals, questions, errors, status, timestamps, and usage.</li>
            <li>Remote document information: supported document bodies uploaded after document capture is enabled, and metadata such as file name, format, size, content digest, source, and version, as described under Remote Document Upload and Viewing.</li>
            <li>Memory information: after you explicitly enable Memory, we generate a bounded, policy-filtered Episode Packet from synchronized session events and process extracted memory candidates, memories you accept, evidence references, vector representations, feedback, and feature settings.</li>
            <li>Team collaboration information: Team names, invitation email addresses, member identities and permissions, shared host and Agent information, tasks and holders, shared-session messages and Agent replies, versions of Context (goals, consensus, open questions, and references), and Agent-call and automated Run status, usage, and audit records.</li>
            <li>Waitlist information: an email address you submit for iOS Beta notifications.</li>
          </ol>
        </section>
        <section>
          <h4>2. Purposes</h4>
          <ol>
            <li>Account authentication, device authorization, and security auditing.</li>
            <li>Routing control messages among clients, Relay, and Daemon, and persisting events for history and reconnect replay.</li>
            <li>Sending task, error, approval, question, and host-status notifications.</li>
            <li>Quota measurement, troubleshooting, abuse prevention, and service improvement.</li>
            <li>Providing invitations, task collaboration, message sharing, Agent calls, automated Runs, Context delivery, and collaboration-history replay according to Team-member, shared-session-participant, and Agent-owner permissions.</li>
            <li>After your explicit consent and activation of the relevant feature, extracting, reviewing, retaining, and retrieving personal engineering memories. Memory is off by default.</li>
          </ol>
          <p>We do not sell your personal information.</p>
        </section>
        <section>
          <h4>3. Team Collaboration and Sharing</h4>
          <ol>
            <li>Team information and tasks are visible according to member permissions; shared-session messages, Agent replies, and Context are visible according to participant permissions. Joining a Team does not automatically expose your existing personal sessions, complete native-session history, or private Memory. Content you submit or an Agent replies to a shared session becomes part of the collaboration record within the applicable permission scope.</li>
            <li>When a shared Agent is called, collaboration messages, goals, relevant shared history, and Context are delivered to the Agent owner's Daemon host and may be sent to its configured model services. After an automated Run starts, the coordinating Agent may continue calling other authorized Agents and passing collaboration content to them. Relay retains call and result records.</li>
            <li>Sharing an Agent does not share the entire host or give every Team member control of its native sessions. The host owner can access sessions and files produced locally. Native tool approvals and questions remain subject to the Agent owner's authorization mechanisms; Team messages or Context do not replace approval.</li>
            <li>Team Memory requires a separate binding to the applicable shared installation or knowledge scope. Memory references in shared Context use only published knowledge versions and evidence in that scope that remain authorized, with read permissions checked for participants and execution receivers. Personal memories are not automatically published when you join a Team; sharing knowledge from a personal scope requires submission, review, and publication under the applicable governance rules.</li>
            <li>When the relevant Memory processing is enabled, authorized shared goals, final Agent replies, and call outcomes may enter Memory filtering, extraction, and candidate-review workflows. Complete private native-session history, intermediate tool outputs, and hidden memory-injection text are not automatically collected as Team shared sources. If you or an Agent places that information in a shared message or reply, it may still be shared and processed.</li>
            <li>Team Memory extraction, vector features, and model egress remain controlled by the relevant installation's settings, permissions, and consent. Joining a Team or binding shared knowledge is not consent to send all personal data to other members or model services. Before sharing, confirm that the content and Agent configuration are appropriate for the collaboration scope.</li>
          </ol>
        </section>
        <section>
          <h4>4. Remote Document Upload and Viewing</h4>
          <p>Uploads of Codex CLI and Codex Desktop files and images are off by default. POCKETCTL_CODEX_FILE_UPLOAD enables host checks for newly generated or modified Markdown and static HTML. Enabling POCKETCTL_CODEX_IMAGE_UPLOAD as well permits eligible static images to be compressed on the host and uploaded. File content, name, format, size, digests including path hashes, and session output identifiers go to Relay over TLS. Content is stored in private object storage and can be processed by the service. It is not end-to-end encrypted. Only the signed-in owner can preview files, read-only. Public shares exclude files and links. Checks may miss sensitive details in text, screenshots and unfamiliar credentials. Earlier links show the latest copy. The oldest uploads are removed first to free storage. Archiving or deleting the session or deleting the account revokes access and removes remote copies, with retries on failure. Disabling uploads leaves existing copies intact.</p>
          <p>The following snapshot rules cover other supported agents. When you enable document capture on a host and the corresponding server features are enabled, the Daemon reads eligible Markdown and HTML documents within the authorized session working directory or worktree and uploads their contents and metadata, including file name, format, size, content digest, source session, and generating operation, to Relay for remote viewing in Web and iOS clients. Documents may contain code, business materials, personal information, or other sensitive content. Before enabling capture, ensure that you are authorized to upload this content.</p>
          <ol>
            <li>Capture applies to supported documents identified by completed file creation or modification records attributable to the session, subject to directory, file type, and size limits. The first eligible synchronization after enabling capture may also capture the current contents of files identified by existing records; a snapshot is not guaranteed to match the original generation time.</li>
            <li>Remote viewing uses uploaded snapshots and requires authentication and session ownership checks. Snapshots are not a live remote-file browser. Document bodies are not automatically included in public shares, session exports, or ordinary session replay. HTML uses an isolated static preview with restrictions on scripts and external resources.</li>
            <li>Documents are encrypted in transit using TLS, but server-side storage is not end-to-end encrypted. Relay and authorized operators can access stored documents. Document preview itself does not send document bodies to additional model services.</li>
            <li>You can disable document capture on the host to stop future capture. Disabling preview, closing the viewer, deleting the source file on the host, or disabling capture does not delete uploaded snapshots. Authorized clients may continue viewing snapshots while the source host is offline.</li>
            <li>Snapshots and versions follow document quotas, historical-version cleanup, and session lifecycle rules. Deleting the associated session or successfully deleting the account triggers deletion of associated cloud document snapshots, metadata, and cold-storage copies; completion is determined by the stage results. Infrastructure logs and backups follow the separate cycles described in this policy. Copies already saved, copied, or downloaded on other devices do not disappear automatically when server-side data is deleted.</li>
          </ol>
        </section>
        <section>
          <h4>5. Third-Party Processors</h4>
          <ol>
            <li>Tencent Cloud Simple Email Service (SES): processes recipient email addresses, verification codes, and necessary service-email content.</li>
            <li>Xiaomi MiMo: when external titles are enabled, an API key is configured and title generation is triggered, preferentially processes user messages and assistant responses used to create a title. After your explicit consent to Memory model egress and activation of extraction, it also processes a bounded Episode Packet through its real-time API for memory candidate extraction. The applicable call is not made when unconfigured or disabled.</li>
            <li>DeepSeek: when external titles are enabled and Xiaomi MiMo is unconfigured or times out with fallback available, processes user messages and assistant responses used to create a title. After your explicit consent to Memory model egress and activation of extraction, it may also process the same bounded Episode Packet after a MiMo request timeout. The applicable fallback call is not made when unconfigured or disabled.</li>
            <li>Alibaba Cloud Model Studio DashScope: only after your explicit consent to Memory model egress and activation of vector features, qwen3.7-text-embedding processes accepted-memory text to be indexed and retrieval queries to produce vector embeddings. It is not called when unconfigured or disabled.</li>
            <li>Model providers used by Agents called in Team: collaboration messages, Context, authorized memory content, and code, files, or tool information used during execution may be processed by model services configured by the Agent owner. Recipients, processing regions, and retention rules depend on that configuration; confirm them with the Agent owner before authorizing collaboration. These calls are separate from pocketctl title generation and Memory model egress described above.</li>
            <li>Apple Push Notification Service (APNs): processes device push tokens and notification payloads. This version sends generic alerts, event types and the session and request identifiers needed for navigation. Older servers may include session titles, hostnames, commands, paths, approval summaries or questions in notification previews.</li>
          </ol>
          <p>Third parties process data under their own terms, and their processing regions may differ from our primary service region.</p>
        </section>
        <section>
          <h4>6. Storage and Transport Security</h4>
          <ol>
            <li>Production client-to-service traffic uses HTTPS/WSS (TLS).</li>
            <li>iOS authentication tokens are stored in Keychain. Web access tokens stay in page memory, while refresh tokens use an HttpOnly cookie.</li>
            <li>Relay processes and stores session events and can read current session-event content.</li>
            <li>Primary databases, infrastructure logs, and third-party processors may operate in different regions according to the actual deployment and provider configuration.</li>
            <li>Memory model API keys remain server-side. Model egress is controlled per installation; disabling the relevant feature stops future text-extraction or vector-model calls.</li>
          </ol>
        </section>
        <section>
          <h4>7. Retention and Deletion</h4>
          <ol>
            <li>Personal account, host, and accepted personal Memory data is generally retained while your account is active, until you delete applicable data, the installation, or the account. Personal sessions, their events, and documents follow the lifecycle rules below. Pending candidates and technical job data follow product and operational cleanup rules; Team shared data is handled separately within its shared scope.</li>
            <li>This policy applies to existing and new personal sessions. Previously archived sessions keep their original archive time. There is no transition period for this change. Once the policy takes effect, eligible sessions may be purged in the next maintenance batch. The official website notice specifies the dates.</li>
            <li>Personal sessions are automatically archived after more than 5 consecutive days without valid business activity. Archived history moves to private cold storage. Cloud session data is retained for 2 days from the actual time of archiving and permanently deleted after that period once protection checks pass. A delayed archive receives the full 2 days. Personal sessions with or without a host must be archived before automatic deletion. Linked sessions are deleted together only after every member has been archived, more than 2 days have passed since the latest archive or subsequent qualifying activity, and protection checks pass. Shared Team sessions, Team Runs and published shared knowledge are excluded. Daily maintenance begins at 03:00 Asia/Shanghai, with archiving first. Each user receives one combined maintenance notice per day, updated as later stages finish.</li>
            <li>Valid business activity means session messages and Agent execution activity confirmed by the service. Reading history, editing titles, pinning, marking notices as read, and reconnecting devices do not renew retention. New valid business activity recalculates retention and restores sessions archived for inactivity. Manual archives remain archived, with a fresh 2-day retention period after any new valid business activity. Linked sessions are evaluated together using the latest group activity and each member’s applicable retention period. Sessions with new execution activity, pending approvals or questions, valid in-flight operations, unresolved dependencies, or unverified ownership remain protected. Historical running or pending flags alone do not renew retention. When no new content or execution data has appeared throughout the applicable retention period, the service rechecks ownership and dependencies before maintenance and records stale unfinished work as abandoned rather than successfully executed. App Store review demo sessions are excluded.</li>
            <li>Cold storage uses a private disk directory on the current service server. It is neither a public download directory nor an independent disaster-recovery copy, and does not introduce a new third-party object storage service for these bodies. Archived history and documents remain readable by authorized clients until purge, subject to the existing identity and session-ownership checks. Server-side storage is not end-to-end encrypted; authorized services and operations personnel can access stored content.</li>
            <li>Cloud purge covers conversation bodies, uploaded documents and versions, relevant ingress and derived source copies, private cold-storage copies, and source data dependent on the session in installed Memory. Purge completes in stages. A system notice reports full completion only after the required deletion tasks and Memory receipts finish; unfinished stages are reported as partial completion. Independent accepted knowledge and necessary usage aggregates follow their own retention rules.</li>
            <li>System maintenance notices retain only necessary session and host summaries and stage results for 90 days after completion, without the full bodies of purged conversations. The service retains necessary identifiers and deletion records to prevent deleted data from reappearing and to reconcile deletion. These records cannot restore conversation bodies.</li>
            <li>When account deletion completes successfully, associated personal account data is deleted from the current application database. Team relationships may prevent account deletion from completing; if it cannot be completed, request assistance through Help &amp; Feedback or the contact details below.</li>
            <li>Leaving or being removed from a Team, revoking an Agent offer, removing a Memory binding, ending or archiving a shared session, or dissolving a Team changes permissions or collaboration state; it does not automatically erase stored Team tasks, shared messages, Context versions, Agent calls, or Run history. Published shared knowledge is handled separately from personal source data and is not automatically deleted solely because its author leaves or deletes the personal source. Contact us to request handling of retained shared content.</li>
            <li>Withdrawing sharing or deleting server-side data does not automatically delete content other members have already viewed, copied, or exported, native sessions or files created on Agent hosts, or data retained by model providers. Those copies are handled by the relevant member, host owner, or provider under their rules.</li>
            <li>Nginx access logs, Relay audit logs, third-party service logs, and backups follow separate operational retention cycles and may not be deleted synchronously with sessions or accounts. Deleting live application data does not immediately erase backup copies. Backup restoration must reconcile and replay the latest deletion records before making restored sessions available, to prevent deleted sessions from reappearing.</li>
            <li>An iOS Beta waitlist email is retained until notification is complete, you request deletion, or the waitlist program ends.</li>
          </ol>
        </section>
        <section>
          <h4>8. Your Rights</h4>
          <ol>
            <li>View and update account profile information in the app.</li>
            <li>Export account and session data supported by the current product.</li>
            <li>Initiate account deletion through Settings → Account → Delete Account; the retention and deletion scope for Team shared data is described above.</li>
            <li>Withdraw applicable consent by disabling push permissions, leaving the waitlist, or contacting us.</li>
            <li>Disabling extraction or vector features in Memory settings stops future calls to the corresponding model. Deleting a memory, installation, or account triggers deletion or invalidation of corresponding Memory data in the current application database.</li>
            <li>End the relevant authorization for future access or calls by leaving a Team, revoking your own Agent offer, or having an authorized manager adjust membership, participants, or Memory bindings. Already accepted calls may still need to settle; revocation does not promise immediate interruption of execution already started on a host. Contact us to request handling of shared content or account deletion affected by Team relationships.</li>
          </ol>
        </section>
        <section>
          <h4>9. Minors and Policy Updates</h4>
          <p>The service is not directed to children under 14. When this policy changes, we update its version and effective date; material changes will be communicated in the app, on the website, or by email.</p>
        </section>
        <section>
          <h4>10. Contact</h4>
          <p>To exercise your rights or ask about this policy, use Help &amp; Feedback in the app or email james_2001_2001@163.com.</p>
        </section>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useLocale } from '../composables/useLocale'
defineEmits<{ close: [] }>()
const { locale, t } = useLocale()
</script>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.6); display: flex; align-items: center; justify-content: center; z-index: 100; animation: fade-in 0.15s ease; }
.modal { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 28px; width: 620px; max-width: 90vw; max-height: 80vh; overflow-y: auto; animation: slide-up 0.2s ease; }
.modal-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; position: sticky; top: 0; background: var(--surface); z-index: 1; }
.modal-header h3 { font-size: 18px; font-weight: 700; color: var(--fg); margin: 0; }
.close-btn { background: none; border: none; color: var(--fg-tertiary); cursor: pointer; padding: 4px; border-radius: 6px; display: flex; transition: color 0.15s; }
.close-btn:hover { color: var(--fg); }

.modal-body { font-size: 14px; color: var(--fg-secondary); line-height: 1.7; }
.update-date { font-size: 13px; color: var(--fg-tertiary); margin-bottom: 20px; }
section { margin-bottom: 20px; }
section h4 { font-size: 15px; font-weight: 600; color: var(--fg); margin: 0 0 8px; }
section p { margin: 0 0 8px; }
section ol { margin: 0 0 8px; padding-left: 24px; }
section li { margin-bottom: 4px; }
section a { color: var(--accent); text-decoration: none; }
section a:hover { text-decoration: underline; }

@keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes slide-up { from { transform: translateY(12px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }

@media (max-width: 768px) {
  .overlay { align-items: flex-end; }
  .modal { width: 100%; max-width: 100%; border-radius: 16px 16px 0 0; padding: 20px 16px; padding-bottom: max(20px, env(safe-area-inset-bottom)); max-height: 90vh; }
}
</style>
