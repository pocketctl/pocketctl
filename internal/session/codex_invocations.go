package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"unicode"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"gopkg.in/yaml.v3"
)

type codexInvocationKey struct{}

func usesCodexSkillMention(text, entryID string) bool {
	return strings.HasPrefix(entryID, "skill:") && !strings.HasPrefix(strings.TrimSpace(text), "/")
}

// ErrCodexInvocationsUnsupported marks sessions that can never serve remote
// invocations (terminal/observer sessions without a project runtime backend).
// Deterministic, so clients hide their retry affordances for this code.
var ErrCodexInvocationsUnsupported = errors.New("此会话未启用 Codex 远程调用，请通过 iOS/Web 的新建会话入口远程创建 Codex 会话后使用")

// Recovery can register the daemon before its persisted project backends are
// attached. Do not cache that temporary absence as a permanent capability loss.
var ErrCodexRuntimeRecovering = errors.New("Codex 会话正在恢复，请稍后刷新重试")

var ErrCodexSkillMentionUnavailable = errors.New("Codex skill mention could not be resolved")

var codexCommandDescriptions = [][2]string{
	{"skills", "浏览当前项目技能"}, {"model", "选择模型与推理强度"}, {"permissions", "调整当前会话权限"}, {"review", "审查代码修改"}, {"compact", "压缩会话上下文"}, {"rename", "重命名当前会话"}, {"new", "在当前主机和目录新建会话"}, {"resume", "继续本项目已有会话"}, {"fork", "从当前会话创建分支"}, {"status", "查看会话模型、权限与状态"}, {"pwd", "查看工作目录"}, {"usage", "查看 Codex 账户额度"}, {"copy", "复制最近一条完整回复"}, {"export", "导出完整会话 Markdown"},
}

func (sm *SessionManager) invocationBackend(id string) (*CodexAppServerBackend, error) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps := sm.sessions[id]
	recovering := sm.codexProvider != nil && sm.codexProvider.recovering.Load() > 0
	if ps == nil {
		if recovering {
			return nil, ErrCodexRuntimeRecovering
		}
		return nil, errors.New("Codex session not found")
	}
	if ps.Agent != adapter.AgentCodex {
		return nil, errors.New("Codex session not found")
	}
	b, ok := ps.Backend.(*CodexAppServerBackend)
	if !ok || b.coord.projectCwd == "" {
		if recovering {
			return nil, ErrCodexRuntimeRecovering
		}
		return nil, ErrCodexInvocationsUnsupported
	}
	return b, nil
}
func (c *codexCoordinator) ownsInvocationThread(id string) bool {
	if c.sm == nil {
		return false
	}
	c.sm.mu.RLock()
	defer c.sm.mu.RUnlock()
	ps := c.sm.sessions[id]
	if ps == nil {
		return false
	}
	b, ok := ps.Backend.(*CodexAppServerBackend)
	return ok && b.coord == c
}
func nativeSkillID(sessionID, path string) string {
	hash := sha256.Sum256([]byte(sessionID + "\x00" + path))
	return "skill:" + hex.EncodeToString(hash[:16])
}
func (sm *SessionManager) codexSkillCatalog(ctx context.Context, id string) (codexapp.SkillsCatalog, error) {
	b, err := sm.invocationBackend(id)
	if err != nil {
		return codexapp.SkillsCatalog{}, err
	}
	b.coord.skillsMu.Lock()
	defer b.coord.skillsMu.Unlock()
	client, _, ok := b.coord.backendClient()
	if !ok {
		return codexapp.SkillsCatalog{}, errors.New("Codex runtime disconnected")
	}
	if err := b.coord.configureProjectSkills(ctx, client); err != nil {
		return codexapp.SkillsCatalog{}, err
	}
	var result codexapp.SkillsListResponse
	err = client.Call(ctx, "skills/list", map[string]any{"cwds": []string{b.coord.projectCwd}, "forceReload": true}, &result)
	if err != nil {
		return codexapp.SkillsCatalog{}, err
	}
	if len(result.Data) != 1 {
		return codexapp.SkillsCatalog{}, errors.New("invalid native skills response")
	}
	return result.Data[0], nil
}

func skillUnavailable(skill codexapp.SkillMetadata) string {
	if !skill.Enabled {
		return "技能已禁用"
	}
	if strings.Contains(filepath.ToSlash(skill.Path), "/.claude/") {
		file, err := os.Open(skill.Path)
		if err != nil {
			return "技能源文件不可读"
		}
		defer file.Close()
		data, err := io.ReadAll(io.LimitReader(file, (1<<20)+1))
		if err != nil {
			return "技能源文件不可读"
		}
		if len(data) > 1<<20 {
			return "技能定义过大"
		}
		// Native Codex validates the YAML; conservatively block Claude invocation,
		// permission and subagent extensions until equivalent semantics are supported.
		parts := strings.SplitN(strings.ReplaceAll(string(data), "\r\n", "\n"), "---", 3)
		if len(parts) < 3 {
			return "技能定义无有效 frontmatter"
		}
		var metadata map[string]any
		if yaml.Unmarshal([]byte(parts[1]), &metadata) != nil {
			return "技能 frontmatter 无效"
		}
		if value, exists := metadata["user-invocable"]; exists && value != true {
			return "此技能禁止用户显式调用"
		}
		for _, key := range []string{"allowed-tools", "context", "agent", "hooks", "disable-model-invocation"} {
			if value, exists := metadata[key]; exists && value != nil && value != false {
				return "含 Claude 专有调用或权限配置，暂不可远程调用"
			}
		}
	}
	return ""
}
func (sm *SessionManager) CodexInvocations(ctx context.Context, id string) ([]protocol.CommandItem, error) {
	catalog, err := sm.codexSkillCatalog(ctx, id)
	if err != nil {
		return nil, err
	}
	items := make([]protocol.CommandItem, 0, len(catalog.Skills)+14)
	for _, pair := range codexCommandDescriptions {
		items = append(items, protocol.CommandItem{ID: "command:" + pair[0], Name: pair[0], Source: "codex", Kind: "command", Description: pair[1]})
	}
	seen := make(map[string]bool)
	// Global skills can share both their name and scope (for example, user
	// skills from .codex and .agents). Only expose enough path to tell them apart.
	type skillSource struct {
		index int
		path  string
	}
	externalSources := make(map[[2]string][]skillSource)
	for _, skill := range catalog.Skills {
		if seen[skill.Path] || skill.Path == "" {
			continue
		}
		seen[skill.Path] = true
		origin := skill.Scope
		display := ""
		if origin == "repo" {
			origin = "project"
		}
		if origin == "system" {
			origin = "builtin"
		}
		if rel, err := filepath.Rel(catalog.Cwd, skill.Path); err == nil && !strings.HasPrefix(rel, "..") {
			origin = "project"
			display = filepath.ToSlash(rel)
		} else if i := strings.Index(filepath.ToSlash(skill.Path), "/.claude/"); i >= 0 {
			origin = "project"
			display = filepath.ToSlash(skill.Path)[i+1:]
		}
		desc := skill.ShortDescription
		if desc == "" {
			desc = skill.Description
		}
		if display == "" {
			key := [2]string{skill.Name, origin}
			externalSources[key] = append(externalSources[key], skillSource{len(items), filepath.ToSlash(filepath.Clean(skill.Path))})
		}
		items = append(items, protocol.CommandItem{ID: nativeSkillID(id, skill.Path), Name: skill.Name, Source: origin, Kind: "skill", Description: desc, DisplayPath: display, Unavailable: skillUnavailable(skill)})
	}
	for _, sources := range externalSources {
		if len(sources) < 2 {
			continue
		}
		for _, source := range sources {
			suffix := filepath.Base(source.path)
			for dir := filepath.Dir(source.path); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
				ambiguous := slices.ContainsFunc(sources, func(other skillSource) bool {
					return other.index != source.index && strings.HasSuffix(other.path, "/"+suffix)
				})
				if !ambiguous {
					break
				}
				suffix = filepath.Base(dir) + "/" + suffix
			}
			items[source.index].DisplayPath = suffix
		}
	}
	for _, loadErr := range catalog.Errors {
		display := loadErr.Path
		if rel, err := filepath.Rel(catalog.Cwd, display); err == nil && !strings.HasPrefix(rel, "..") {
			display = filepath.ToSlash(rel)
		}
		items = append(items, protocol.CommandItem{ID: "error:" + nativeSkillID(id, loadErr.Path), Name: filepath.Base(filepath.Dir(loadErr.Path)), Kind: "skill", Source: "project", DisplayPath: display, Unavailable: "加载失败：" + loadErr.Message})
	}
	sort.SliceStable(items, func(i, j int) bool { return strings.ToLower(items[i].Name) < strings.ToLower(items[j].Name) })
	return items, nil
}
func splitInvocation(text string) (string, string, error) {
	text = strings.TrimSpace(text)
	if !strings.HasPrefix(text, "/") {
		return "", "", errors.New("调用必须以 / 开头")
	}
	text = strings.TrimPrefix(text, "/")
	name, args := text, ""
	if index := strings.IndexFunc(text, unicode.IsSpace); index >= 0 {
		name, args = text[:index], text[index:]
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return "", "", errors.New("请选择命令或技能")
	}
	return name, strings.TrimSpace(args), nil
}
func skillWordByte(b byte) bool {
	return b >= 'A' && b <= 'Z' || b >= 'a' && b <= 'z' || b >= '0' && b <= '9' || b == '_'
}

// The catalog is authoritative: plugin namespaces, spaces and punctuation are
// part of native skill names. Prefer the longest complete match at each marker.
func mentionedCodexSkills(text string, skills []codexapp.SkillMetadata) map[string]bool {
	names := make(map[string]bool)
	for offset := 0; offset < len(text); {
		next := strings.IndexByte(text[offset:], '$')
		if next < 0 {
			break
		}
		start := offset + next
		offset = start + 1
		if start > 0 && (skillWordByte(text[start-1]) || text[start-1] == '$' || text[start-1] == '\\') {
			continue
		}
		longest := ""
		for _, skill := range skills {
			name := skill.Name
			if len(name) <= len(longest) || !strings.HasPrefix(text[offset:], name) || strings.IndexFunc(name, unicode.IsControl) >= 0 {
				continue
			}
			end := offset + len(name)
			if end < len(text) && (skillWordByte(text[end]) || text[end] == ':' || text[end] == '-') {
				continue
			}
			longest = name
		}
		if longest != "" {
			names[longest] = true
			offset += len(longest)
		}
	}
	return names
}

func (sm *SessionManager) resolveCodexSkill(ctx context.Context, id, text, entryID string) (codexapp.SkillMetadata, error) {
	catalog, err := sm.codexSkillCatalog(ctx, id)
	if err != nil {
		return codexapp.SkillMetadata{}, err
	}
	var name string
	if usesCodexSkillMention(text, entryID) {
		mentions := mentionedCodexSkills(text, catalog.Skills)
		if len(mentions) > 1 {
			return codexapp.SkillMetadata{}, errors.New("每条消息可选择一个技能")
		}
		for mentioned := range mentions {
			name = mentioned
		}
		if name == "" {
			return codexapp.SkillMetadata{}, errors.New("技能已失效，请刷新后选择")
		}
	} else {
		name, _, err = splitInvocation(text)
		if err != nil {
			return codexapp.SkillMetadata{}, err
		}
	}
	nativePath := ""
	if entryID != "" {
		for _, skill := range catalog.Skills {
			if skill.Name == name && skill.Path != "" && nativeSkillID(id, skill.Path) == entryID {
				nativePath = skill.Path
				break
			}
		}
		if nativePath == "" {
			return codexapp.SkillMetadata{}, errors.New("技能已失效，请刷新后选择")
		}
	}
	skill, err := catalog.ResolveSkill(name, nativePath)
	if err != nil {
		return skill, err
	}
	if why := skillUnavailable(skill); why != "" {
		return skill, errors.New(why)
	}
	return skill, nil
}
func choice(label, args string) map[string]any {
	return map[string]any{"label": label, "arguments": args}
}
func choices(title string, options []map[string]any) map[string]any {
	return map[string]any{"kind": "choose", "title": title, "options": options}
}
func textResult(text string) map[string]any { return map[string]any{"kind": "text", "text": text} }

// CodexPermissionCommandReceipt projects the result of an opted-in final
// permission submission. Option reads and confirmation prompts are ephemeral.
func CodexPermissionCommandReceipt(cmd protocol.ClientMessage, result map[string]any, invocationErr error) (protocol.DaemonEvent, bool) {
	if cmd.Type != "invoke_command" || cmd.SessionID == "" || cmd.CommandReceiptID == "" ||
		(cmd.InvocationID != "" && cmd.InvocationID != "command:permissions") {
		return protocol.DaemonEvent{}, false
	}
	name, args, err := splitInvocation(cmd.Content)
	permission := codexInvocationPermission(args)
	if err != nil || name != "permissions" || permission == nil ||
		(invocationErr == nil && result["kind"] != "text") {
		return protocol.DaemonEvent{}, false
	}

	event := protocol.DaemonEvent{
		Type: "command_receipt", SessionID: cmd.SessionID, RequestID: cmd.CommandReceiptID,
		EventID: "codex:permission-receipt:" + cmd.SessionID + ":" + cmd.CommandReceiptID,
		Command: "/permissions", ReceiptStatus: "success", Permission: permission,
		PermissionEffective: "next_turn",
	}
	event.Message, _ = result["text"].(string)
	if invocationErr != nil {
		event.ReceiptStatus = "failed"
		event.PermissionEffective = ""
		event.Message = invocationErr.Error()
		if errors.Is(invocationErr, context.DeadlineExceeded) || errors.Is(invocationErr, context.Canceled) {
			event.ReceiptStatus = "unknown"
		}
	}
	return event, true
}

func codexInvocationPermission(args string) *protocol.PermissionConfig {
	switch args {
	case "read-only", "workspace-write":
		return &protocol.PermissionConfig{Agent: "codex", Preset: "custom", SandboxMode: args, ApprovalPolicy: "on-request"}
	case "danger-full-access confirm":
		return &protocol.PermissionConfig{Agent: "codex", Preset: "full_access", DangerousBypass: true}
	default:
		return nil
	}
}

// InvokeCodexCommand performs control-only operations. Skills return a validated
// identity; clients then send the original draft through user_message, preserving
// quota admission, message correlation, hidden context and canonical turn identity.
func (sm *SessionManager) InvokeCodexCommand(ctx context.Context, id, text, entryID string) (map[string]any, error) {
	ctx, release, err := sm.acquireObserverDrive(ctx, id)
	if err != nil {
		return nil, err
	}
	defer release()
	return sm.invokeCodexCommand(ctx, id, text, entryID, false)
}

func (sm *SessionManager) invokeCodexCommand(ctx context.Context, id, text, entryID string, executeTurn bool) (map[string]any, error) {
	b, err := sm.invocationBackend(id)
	if err != nil {
		return nil, err
	}
	name, args, err := splitInvocation(text)
	if err != nil {
		return nil, err
	}
	if name == "cwd" {
		name = "pwd"
	}
	items, err := sm.CodexInvocations(ctx, id)
	if err != nil {
		return nil, err
	}
	var matches []protocol.CommandItem
	for _, item := range items {
		if item.Name == name && (entryID == "" || item.ID == entryID) {
			matches = append(matches, item)
		}
	}
	if len(matches) != 1 {
		return nil, errors.New("未找到唯一调用，请刷新目录并选择具体来源")
	}
	item := matches[0]
	if item.Unavailable != "" {
		return nil, errors.New(item.Unavailable)
	}
	client, _, ok := b.coord.backendClient()
	if !ok {
		return nil, errors.New("Codex runtime disconnected")
	}
	if b.coord.currentTurn(id) != "" && name != "skills" && name != "status" && name != "pwd" && name != "usage" && name != "copy" && name != "export" {
		return nil, errors.New("本轮结束后可调用")
	}
	if executeTurn || (name == "model" && args != "") {
		if b.freshTeamRuntime() {
			return nil, ErrCollaborationBinding
		}
		current, release, opErr := b.beginThreadOperation(ctx, id, name == "model" && b.coord.usesNativeThreadSettings())
		if opErr != nil {
			return nil, opErr
		}
		defer release()
		client = current.client
		b = current
	}
	if executeTurn {
		config := b.followupConfig(id)
		params := map[string]any{"threadId": id}
		applyCodexPermissionParams(params, config.Permission)
		if config.Model != "" {
			params["model"] = config.Model
		}
		if config.Effort != "" {
			params["config"] = map[string]any{"model_reasoning_effort": config.Effort}
		}
		var resumed codexNativeConfigFields
		if err := client.Call(ctx, "thread/resume", params, &resumed); err != nil {
			return nil, err
		}
		sm.rememberNativeCodexConfig(id, resumed)
		b.coord.markSubscribed(id)
	}
	if item.Kind == "skill" {
		return map[string]any{"kind": "skill", "entry_id": item.ID}, nil
	}
	switch name {
	case "skills":
		return map[string]any{"kind": "skills", "query": args, "commands": items}, nil
	case "pwd":
		return textResult(b.coord.projectCwd), nil
	case "status":
		sm.mu.RLock()
		ps := sm.sessions[id]
		result := fmt.Sprintf("模型：%s\n目录：%s\n状态：%s\n推理强度：%s", ps.Model, ps.Cwd, ps.Status, ps.Effort)
		permission, _ := json.Marshal(ps.Permission)
		sm.mu.RUnlock()
		return textResult(result + "\n权限：" + string(permission) + "\nToken：此接口未提供，可用 /cost 查看客户端统计"), nil
	case "usage":
		var result any
		if err = client.Call(ctx, "account/rateLimits/read", map[string]any{}, &result); err != nil {
			return nil, err
		}
		raw, _ := json.MarshalIndent(result, "", "  ")
		return textResult(string(raw)), nil
	case "model":
		models, err := listRuntimeCodexModels(ctx, client)
		if err != nil {
			return nil, err
		}
		var options []map[string]any
		for _, model := range models {
			options = append(options, choice(model.Alias, model.Alias))
			for _, effort := range model.SupportedReasoningEfforts {
				options = append(options, choice(model.Alias+" · "+effort, model.Alias+" "+effort))
			}
		}
		if args == "" {
			catalog := choices("选择模型与推理强度", options)
			catalog["models"] = models
			return catalog, nil
		}
		valid := false
		for _, o := range options {
			if o["arguments"] == args {
				valid = true
			}
		}
		if !valid {
			return nil, errors.New("模型或推理强度不可用")
		}
		model, effort, _ := strings.Cut(args, " ")
		if effort == "" {
			for _, available := range models {
				if available.Alias == model {
					effort = available.DefaultReasoningEffort
					break
				}
			}
			// Older servers can omit the default; require an explicit supported
			// choice rather than silently retaining an unrelated old override.
			if effort == "" {
				return choices("请选择推理强度", filterEffortChoices(options, model)), nil
			}
		}
		resultText := textResult("后续回合使用 " + args)
		resultText["model"], resultText["effort"] = model, effort
		if b.coord.usesNativeThreadSettings() {
			// The resulting notification is shared by all clients, including this daemon.
			err := client.Call(ctx, "thread/settings/update", map[string]any{"threadId": id, "model": model, "effort": effort}, nil)
			if err != nil {
				return nil, err
			}
			return resultText, nil
		}
		params := map[string]any{"threadId": id, "model": model}
		if effort != "" {
			params["config"] = map[string]any{"model_reasoning_effort": effort}
		}
		var resumed codexNativeConfigFields
		if err = client.Call(ctx, "thread/resume", params, &resumed); err != nil {
			return nil, err
		}
		sm.rememberNativeCodexConfig(id, resumed)
		b.coord.markSubscribed(id)
		sm.mu.Lock()
		previousModel, previousEffort := sm.sessions[id].Model, sm.sessions[id].Effort
		sm.sessions[id].Model = model
		sm.sessions[id].Effort = effort
		sm.mu.Unlock()
		sm.outputCh <- sm.codexSessionMetadata(protocol.DaemonEvent{Type: "session_meta", SessionID: id, Model: model, Effort: effort})
		if previousModel != model || previousEffort != effort {
			sm.outputCh <- protocol.DaemonEvent{
				Type: "session_model_changed", SessionID: id, Model: model, Effort: effort,
				PreviousModel: previousModel, PreviousEffort: previousEffort, Reason: protocol.TurnReasonUserRequested,
			}
		}
		return resultText, nil
	case "permissions":
		if args == "" {
			return choices("选择会话权限", []map[string]any{choice("只读", "read-only"), choice("工作目录可写，按需审批", "workspace-write"), choice("完全访问…", "danger-full-access")}), nil
		}
		if args == "danger-full-access" {
			return choices("完全访问会关闭沙箱和逐项审批，是否启用？", []map[string]any{choice("确认启用完全访问", "danger-full-access confirm")}), nil
		}
		permission := codexInvocationPermission(args)
		if permission == nil {
			return nil, errors.New("不支持的权限配置")
		}
		sm.mu.RLock()
		policy := sm.remotePermission
		sm.mu.RUnlock()
		if err := adapter.ValidateRemotePermissionConfigWithPolicy(adapter.AgentCodex, permission, policy); err != nil {
			return nil, err
		}
		err = sm.setPermissionConfig(ctx, id, permission)
		return textResult("权限将在下个回合生效"), err
	case "rename":
		if args == "" {
			return map[string]any{"kind": "input", "title": "重命名会话"}, nil
		}
		if len(args) > 512 {
			return nil, errors.New("名称过长")
		}
		err = client.Call(ctx, "thread/name/set", map[string]any{"threadId": id, "name": args}, nil)
		if err == nil {
			sm.outputCh <- protocol.DaemonEvent{Type: "session_title_update", SessionID: id, Title: args}
		}
		return textResult("名称已更新"), err
	case "compact":
		if !executeTurn {
			return map[string]any{"kind": "turn_command", "entry_id": "command:compact"}, nil
		}
		err = client.Call(ctx, "thread/compact/start", map[string]any{"threadId": id}, nil)
		if err == nil && !b.inputRuntimeCurrent() {
			return nil, errNativeSessionCreateUncertain
		}
		if err == nil {
			setInputOutcome(ctx, InputOutcome{Evidence: "native_ack"})
		}
		return textResult("已请求压缩上下文，请等待原生执行完成"), codexInputError(err)
	case "review":
		if args == "" {
			return choices("选择审查范围", []map[string]any{choice("当前未提交修改", "uncommitted"), choice("自定义审查范围…", "custom:")}), nil
		}
		target := map[string]any{"type": "custom", "instructions": args}
		switch {
		case args == "uncommitted":
			target = map[string]any{"type": "uncommittedChanges"}
		case strings.HasPrefix(args, "base:"):
			target = map[string]any{"type": "baseBranch", "branch": strings.TrimPrefix(args, "base:")}
		case strings.HasPrefix(args, "commit:"):
			target = map[string]any{"type": "commit", "sha": strings.TrimPrefix(args, "commit:")}
		case args == "custom:":
			return map[string]any{"kind": "input", "title": "输入 base:分支、commit:提交或审查说明"}, nil
		}
		if !executeTurn {
			return map[string]any{"kind": "turn_command", "entry_id": "command:review"}, nil
		}
		var response struct {
			Turn struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		_, revision := b.coord.turnSnapshot(id)
		err = client.Call(ctx, "review/start", map[string]any{"threadId": id, "target": target, "delivery": "inline"}, &response)
		if err == nil && (!b.inputRuntimeCurrent() || strings.TrimSpace(response.Turn.ID) == "") {
			return nil, errNativeSessionCreateUncertain
		}
		if err == nil && response.Turn.ID != "" {
			b.projectAcknowledgedTurn(id, response.Turn.ID, revision)
			setInputOutcome(ctx, InputOutcome{TurnID: logicalCodexTurnID(id, response.Turn.ID), Evidence: "native_ack"})
		}
		return textResult("已请求代码审查"), codexInputError(err)
	case "new", "fork":
		if args != "confirm" {
			if name == "fork" {
				return choices("分叉会创建独立会话，原会话不会停止。两个会话在同一目录修改文件时可能冲突。", []map[string]any{choice("创建分叉会话", "confirm")}), nil
			}
			return choices("当前目录已有本会话，是否继续创建？", []map[string]any{choice("继续创建独立会话", "confirm")}), nil
		}
		source := ""
		if name == "fork" {
			source = id
		}
		return map[string]any{"kind": "create", "cwd": b.coord.projectCwd, "force": true, "fork_from": source}, nil
	case "resume":
		sm.mu.RLock()
		var options []map[string]any
		for sessionID, ps := range sm.sessions {
			if backend, ok := ps.Backend.(*CodexAppServerBackend); ok && backend.coord == b.coord {
				options = append(options, choice(sessionID, sessionID))
			}
		}
		sm.mu.RUnlock()
		sort.Slice(options, func(i, j int) bool { return options[i]["label"].(string) < options[j]["label"].(string) })
		if args == "" {
			return choices("继续本项目会话", options), nil
		}
		if !b.coord.ownsInvocationThread(args) {
			return nil, errors.New("会话不属于当前项目运行时")
		}
		if err = b.Resume(ctx, args); err != nil {
			return nil, err
		}
		return map[string]any{"kind": "navigate", "session_id": args}, nil
	case "copy", "export":
		markdown, last, err := codexVisibleHistory(ctx, client, id)
		if err != nil {
			return nil, err
		}
		if name == "copy" {
			return map[string]any{"kind": "copy", "text": last}, nil
		}
		return map[string]any{"kind": "export", "text": markdown, "filename": "codex-" + id + ".md"}, nil
	}
	return nil, errors.New("不支持此调用")
}
func filterEffortChoices(options []map[string]any, model string) []map[string]any {
	var filtered []map[string]any
	for _, option := range options {
		if strings.HasPrefix(option["arguments"].(string), model+" ") {
			filtered = append(filtered, option)
		}
	}
	return filtered
}
func codexVisibleHistory(ctx context.Context, client codexRuntimeClient, id string) (string, string, error) {
	var sections []string
	last := ""
	cursor := ""
	seen := map[string]bool{}
	size := 0
	for page := 0; page < 1000; page++ {
		var result struct {
			Data []struct {
				Items []struct {
					Type    string `json:"type"`
					Text    string `json:"text"`
					Phase   string `json:"phase"`
					Content []struct {
						Type string `json:"type"`
						Text string `json:"text"`
					} `json:"content"`
				} `json:"items"`
			} `json:"data"`
			NextCursor string `json:"nextCursor"`
		}
		params := map[string]any{"threadId": id, "itemsView": "full", "sortDirection": "asc", "limit": 100}
		if cursor != "" {
			params["cursor"] = cursor
		}
		if err := client.Call(ctx, "thread/turns/list", params, &result); err != nil {
			return "", "", err
		}
		for _, turn := range result.Data {
			for _, item := range turn.Items {
				title := ""
				body := item.Text
				switch item.Type {
				case "userMessage":
					title = "用户"
					var parts []string
					for _, part := range item.Content {
						if part.Type == "text" {
							parts = append(parts, part.Text)
						}
					}
					body = strings.Join(parts, "\n")
				case "agentMessage":
					title = "Codex"
					if item.Phase == "" || item.Phase == "final_answer" {
						last = body
					}
				default:
					continue
				}
				size += len(body)
				if size > 8<<20 {
					return "", "", errors.New("会话导出超过 8 MiB，未生成部分导出")
				}
				sections = append(sections, "## "+title+"\n\n"+body)
			}
		}
		if result.NextCursor == "" {
			return strings.Join(sections, "\n\n"), last, nil
		}
		if seen[result.NextCursor] {
			return "", "", errors.New("历史分页循环")
		}
		cursor = result.NextCursor
		seen[cursor] = true
	}
	return "", "", errors.New("历史未完整读取，未生成部分导出")
}
