package protocol

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
)

const CapabilityTeamConfigV2 = "team_collaboration_config_v2"
const CapabilityTeamPrivateInteractionsV2 = "team_private_interactions_v2"

type TeamRuntimeConfig struct {
	Model             string  `json:"model"`
	ReasoningEffort   *string `json:"reasoning_effort"`
	PermissionProfile string  `json:"permission_profile"`
}

func (c TeamRuntimeConfig) Hash() string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(c)
	digest := sha256.Sum256(bytes.TrimSuffix(b.Bytes(), []byte("\n")))
	return hex.EncodeToString(digest[:])
}

type TeamConfigModel struct {
	ID                     string   `json:"id"`
	DefaultReasoningEffort *string  `json:"default_reasoning_effort,omitempty"`
	ReasoningEfforts       []string `json:"reasoning_efforts"`
}

const (
	CapabilityTeamCodexFresh = "team_codex_context_fresh_v1"
	CapabilityTeamCodexIdle  = "team_codex_context_idle_v1"
)

type TeamConfigCapabilities struct {
	// Registration publishes this provider-specific result after live schema discovery.
	CodexContextCapability string            `json:"-"`
	CodeWorkspaces         []TeamCodeGrant   `json:"code_workspaces,omitempty"`
	SchemaVersion          int               `json:"schema_version"`
	Revision               string            `json:"revision"`
	Models                 []TeamConfigModel `json:"models"`
	PermissionProfiles     []string          `json:"permission_profiles"`
	DefaultConfig          TeamRuntimeConfig `json:"default_config"`
	DefaultSource          string            `json:"default_source"`
	ReadOnly               bool              `json:"read_only"`
	RuntimeSwitch          string            `json:"runtime_switch"`
}

type TeamCodeScope struct {
	Repository    string   `json:"repository"`
	BaseSHA       string   `json:"base_sha"`
	GrantRevision string   `json:"grant_revision"`
	Paths         []string `json:"paths"`
	Tools         []string `json:"tools"`
}
type TeamCodeGrant struct {
	TeamCodeScope
	DeployEnvironments []string `json:"deploy_environments,omitempty"`
	TeamID             string   `json:"team_id"`
	OfferID            string   `json:"offer_id"`
}
type TeamCodeDependency struct {
	StepID       string `json:"step_id"`
	AttemptID    string `json:"attempt_id"`
	SubmissionID string `json:"submission_id"`
}

// TeamCodeWorkspaceReceipt is emitted only after attempting this exact leased workspace.
type TeamCodeWorkspaceReceipt struct {
	AttemptID       string            `json:"attempt_id"`
	LeaseGeneration int64             `json:"lease_generation,string"`
	Phase           string            `json:"phase"`
	Conflict        *TeamCodeConflict `json:"conflict,omitempty"`
}
type TeamCodeConflict struct {
	Paths     []TeamCodeConflictPath `json:"paths"`
	Truncated bool                   `json:"truncated"`
}
type TeamCodeConflictPath struct {
	Path          string   `json:"path"`
	SubmissionIDs []string `json:"submission_ids"`
}
type TeamCodeStep struct {
	InputHash       string               `json:"input_hash,omitempty"`
	Upstream        []TeamCodeDependency `json:"upstream,omitempty"`
	LeaseGeneration int64                `json:"lease_generation,omitempty"`
	TeamCodeScope
	TeamID string `json:"team_id"`
	Kind   string `json:"kind"`
}
