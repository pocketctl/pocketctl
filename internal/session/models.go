package session

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func indexOfString(slice []string, val string) int {
	for i, v := range slice {
		if v == val {
			return i
		}
	}
	return -1
}

// stripModelSuffix removes any trailing "[...]" suffix that some config tools
// (e.g. cc switch) append to model names (like "GLM-5.2[1M]"). Such suffixes
// are not valid model identifiers and cause provider API errors.
func stripModelSuffix(s string) string {
	if idx := strings.Index(s, "["); idx > 0 {
		return strings.TrimSpace(s[:idx])
	}
	return s
}

type claudeModelSettings struct {
	Model string            `json:"model"`
	Env   map[string]string `json:"env"`
}

var claudeModelSlots = [...]string{"opus", "sonnet", "haiku"}

func readClaudeModelSettings() claudeModelSettings {
	home, err := config.HomeDir()
	if err != nil {
		return claudeModelSettings{}
	}
	data, err := os.ReadFile(filepath.Join(home, ".claude", "settings.json"))
	var settings claudeModelSettings
	if err != nil || json.Unmarshal(data, &settings) != nil {
		return claudeModelSettings{}
	}
	return settings
}

func (s claudeModelSettings) modelID(model string) string {
	switch alias := strings.ToLower(strings.TrimSpace(model)); alias {
	case "opus", "sonnet", "haiku":
		model = s.Env["ANTHROPIC_DEFAULT_"+strings.ToUpper(alias)+"_MODEL"]
	}
	return stripModelSuffix(strings.TrimSpace(model))
}

// resolveCleanModel returns the explicit host model used by personal Claude sessions.
func resolveCleanModel() string {
	settings := readClaudeModelSettings()
	return settings.modelID(settings.Model)
}

// ListAvailableModels returns the display labels for the host's Claude model picker.
func ListAvailableModels() []protocol.ModelOption {
	settings := readClaudeModelSettings()
	var out []protocol.ModelOption
	for _, alias := range claudeModelSlots {
		key := "ANTHROPIC_DEFAULT_" + strings.ToUpper(alias) + "_MODEL_NAME"
		name := strings.TrimSpace(settings.Env[key])
		if name == "" {
			name = settings.modelID(alias)
		}
		if name != "" {
			out = append(out, protocol.ModelOption{Alias: alias, Name: name})
		}
	}
	return out
}

// ListModelsForAgent dispatches model-listing to the right agent source.
// Claude reads ~/.claude/settings.json; codex returns its default model list.
func ListModelsForAgent(agentType string) []protocol.ModelOption {
	switch agentType {
	case adapter.AgentCodex:
		return listCodexModels()
	case adapter.AgentDSH, adapter.AgentOpencode, adapter.AgentZcodeManaged, adapter.AgentZcode, adapter.AgentCodexDesktop:
		// opencode models are provider/model and come from its serve API
		// (GET /api/model); surfacing them through this stateless helper needs a
		// running server, so it's deferred. Empty = the client shows no picker and
		// opencode uses its own configured default. NOT the Claude list (which the
		// default branch would wrongly return).
		return nil
	default:
		return ListAvailableModels()
	}
}

// listCodexModels returns the model options for the Codex agent.
//
// Codex's interactive /model picker is backed by ~/.codex/models_cache.json
// (falling back to models_catalog.json). Reading that catalog keeps iOS/web in
// sync with the local Codex install instead of maintaining a version-coupled
// hard-coded list.
func listCodexModels() []protocol.ModelOption {
	return listCodexModelsAt(adapter.CodexHome())
}

func listCodexModelsAt(home string) []protocol.ModelOption {
	preferred := codexConfigModelAt(home)
	if out := readCodexModelCatalogAt(home, preferred); len(out) > 0 {
		return out
	}
	return codexFallbackModels(preferred)
}

func codexFallbackModels(preferred string) []protocol.ModelOption {
	var out []protocol.ModelOption
	for _, m := range []string{"gpt-5.5", "gpt-5.4", "gpt-5.4-mini"} {
		out = appendModelOption(out, m)
	}
	out = movePreferredFirst(out, preferred)
	return out
}

func readCodexModelCatalog(preferred string) []protocol.ModelOption {
	return readCodexModelCatalogAt(adapter.CodexHome(), preferred)
}

func readCodexModelCatalogAt(home, preferred string) []protocol.ModelOption {
	for _, name := range []string{"models_cache.json", "models_catalog.json"} {
		models := readCodexModelCatalogFile(filepath.Join(home, name))
		if len(models) > 0 {
			return movePreferredFirst(models, preferred)
		}
	}
	return nil
}

func readCodexModelCatalogFile(path string) []protocol.ModelOption {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var catalog struct {
		Models []struct {
			Slug                     string `json:"slug"`
			Visibility               string `json:"visibility"`
			DefaultReasoningLevel    string `json:"default_reasoning_level"`
			SupportedReasoningLevels []struct {
				Effort string `json:"effort"`
			} `json:"supported_reasoning_levels"`
		} `json:"models"`
	}
	if err := json.Unmarshal(data, &catalog); err != nil {
		return nil
	}
	var out []protocol.ModelOption
	for _, m := range catalog.Models {
		if m.Visibility != "list" {
			continue
		}
		before := len(out)
		out = appendModelOption(out, m.Slug)
		if len(out) > before {
			for _, level := range m.SupportedReasoningLevels {
				if effort := strings.TrimSpace(level.Effort); effort != "" && indexOfString(out[before].SupportedReasoningEfforts, effort) < 0 {
					out[before].SupportedReasoningEfforts = append(out[before].SupportedReasoningEfforts, effort)
				}
			}
			out[before].DefaultReasoningEffort = m.DefaultReasoningLevel
		}
	}
	return out
}

func appendModelOption(out []protocol.ModelOption, slug string) []protocol.ModelOption {
	slug = strings.TrimSpace(slug)
	if slug == "" {
		return out
	}
	for _, existing := range out {
		if existing.Alias == slug {
			return out
		}
	}
	return append(out, protocol.ModelOption{Alias: slug, Name: slug})
}

func movePreferredFirst(models []protocol.ModelOption, preferred string) []protocol.ModelOption {
	preferred = strings.TrimSpace(preferred)
	if preferred == "" {
		return models
	}
	out := make([]protocol.ModelOption, 0, len(models)+1)
	for _, model := range models {
		if model.Alias == preferred {
			out = append(out, model)
			break
		}
	}
	if len(out) == 0 {
		out = appendModelOption(out, preferred)
	}
	for _, model := range models {
		if model.Alias != preferred {
			out = append(out, model)
		}
	}
	return out
}

// codexConfigModel reads the model set in ~/.codex/config.toml (line `model = "x"`),
// returning "" if not set or unreadable. Codex uses TOML, not JSON; we do a
// lightweight scan rather than pulling a TOML dependency for one field.
func codexConfigModel() string {
	return codexConfigModelAt(adapter.CodexHome())
}

func codexConfigModelAt(home string) string {
	data, err := os.ReadFile(filepath.Join(home, "config.toml"))
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "model") {
			continue
		}
		// match: model = "gpt-5.5"  (top-level key)
		if idx := strings.Index(line, "="); idx > 0 {
			val := strings.TrimSpace(line[idx+1:])
			val = strings.Trim(val, `"'`)
			if val != "" && !strings.Contains(val, " ") {
				return val
			}
		}
	}
	return ""
}

// resolveModelAlias maps a claude alias (opus/sonnet/haiku) to its concrete model name
// from ~/.claude/settings.json (e.g. haiku → glm-4.7). Used so /model shows the real
// model, while the alias is still passed to claude's --model (which resolves via
// ANTHROPIC_DEFAULT_*_MODEL, preserving e.g. [1M] context). Non-alias input is returned as-is.
func resolveModelAlias(alias string) string {
	for _, m := range ListAvailableModels() {
		if m.Alias == alias {
			return m.Name
		}
	}
	return alias
}

// listRuntimeCodexModels reads the catalog of the app-server that owns the thread.
func listRuntimeCodexModels(ctx context.Context, client codexRuntimeClient) ([]protocol.ModelOption, error) {
	models := []protocol.ModelOption{}
	params := map[string]any{"limit": 100}
	seen := map[string]bool{}
	for {
		var result struct {
			NextCursor string `json:"nextCursor"`
			Data       []struct {
				ID            string `json:"id"`
				Model         string `json:"model"`
				IsDefault     bool   `json:"isDefault"`
				DefaultEffort string `json:"defaultReasoningEffort"`
				Efforts       []struct {
					Value string `json:"reasoningEffort"`
				} `json:"supportedReasoningEfforts"`
			} `json:"data"`
		}
		if err := client.Call(ctx, "model/list", params, &result); err != nil {
			return nil, err
		}
		for _, m := range result.Data {
			id := m.Model
			if id == "" {
				id = m.ID
			}
			if id == "" {
				continue
			}
			option := protocol.ModelOption{Alias: id, Name: id, IsDefault: m.IsDefault, DefaultReasoningEffort: m.DefaultEffort}
			for _, e := range m.Efforts {
				if e.Value != "" {
					option.SupportedReasoningEfforts = append(option.SupportedReasoningEfforts, e.Value)
				}
			}
			models = append(models, option)
		}
		if result.NextCursor == "" {
			return models, nil
		}
		if seen[result.NextCursor] {
			return nil, errors.New("Codex model catalog cursor repeated")
		}
		seen[result.NextCursor] = true
		params["cursor"] = result.NextCursor
	}
}
