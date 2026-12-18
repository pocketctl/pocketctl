package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"

	"mvdan.cc/sh/v3/syntax"
)

// Set once at daemon startup, before any workers are started. Keeping file
// values out of os.Environ lets replacement daemons reread changed files.
var daemonSwitchDefaults map[string]string

func DaemonSwitch(name string) string {
	if value, ok := os.LookupEnv(name); ok {
		return value
	}
	return daemonSwitchDefaults[name]
}

func supportedDaemonSwitch(name string) bool {
	switch name {
	case "POCKETCTL_SESSION_DOCUMENT_CAPTURE", "POCKETCTL_SPOOL",
		"POCKETCTL_TEAM_STEPS_V1", "POCKETCTL_TRUSTED_ACTION_POLICY_V1",
		"POCKETCTL_CODEX_ADMISSION", "POCKETCTL_CODEX_EDITED_FILES",
		"POCKETCTL_CODEX_FILE_UPLOAD", "POCKETCTL_CODEX_IMAGE_UPLOAD",
		"POCKETCTL_CLAUDE_JSONL_V2", "POCKETCTL_CLAUDE_APPROVAL_V2",
		"POCKETCTL_TURN_ENRICHMENT":
		return true
	}
	return false
}

func LoadDaemonSwitches() error {
	home, err := HomeDir()
	if err != nil {
		return err
	}
	values := make(map[string]string)
	var shellErr error
	shell := filepath.Base(os.Getenv("SHELL"))
	if runtime.GOOS != "windows" {
		switch {
		case shell == "zsh" || (shell == "." && runtime.GOOS == "darwin"):
			dir := os.Getenv("ZDOTDIR")
			if dir == "" {
				dir = home
			}
			shellErr = readDaemonSwitches(filepath.Join(dir, ".zshrc"), syntax.LangZsh, false, values)
		case shell == "bash" || shell == ".":
			shellErr = readDaemonSwitches(filepath.Join(home, ".bashrc"), syntax.LangBash, false, values)
		}
	}
	fileErr := readDaemonSwitches(filepath.Join(home, ".pocketctl", "daemon.env"), syntax.LangBash, true, values)
	daemonSwitchDefaults = values
	return errors.Join(shellErr, fileErr)
}

func readDaemonSwitches(path string, dialect syntax.LangVariant, allowBare bool, values map[string]string) error {
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return fmt.Errorf("%s: expected a regular configuration file up to 1 MiB", path)
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	tree, err := syntax.NewParser(syntax.Variant(dialect)).Parse(file, path)
	if err != nil {
		// Parser errors may quote unrelated shell statements containing secrets.
		return fmt.Errorf("%s: could not parse daemon switches", path)
	}
	for _, stmt := range tree.Stmts {
		if stmt.Background || stmt.Negated || stmt.Coprocess || stmt.Disown || len(stmt.Redirs) != 0 {
			continue
		}
		var assignments []*syntax.Assign
		switch cmd := stmt.Cmd.(type) {
		case *syntax.DeclClause:
			if cmd.Variant.Value != "export" {
				continue
			}
			assignments = cmd.Args
		case *syntax.CallExpr:
			if len(cmd.Args) > 0 && cmd.Args[0].Lit() == "unset" {
				for _, arg := range cmd.Args[1:] {
					delete(values, arg.Lit())
				}
			}
			if !allowBare || len(cmd.Args) != 0 {
				continue
			}
			assignments = cmd.Assigns
		}
		for _, a := range assignments {
			// An export option such as -n changes the meaning of the statement.
			if a.Name == nil {
				break
			}
			key := a.Name.Value
			if !supportedDaemonSwitch(key) || a.Naked {
				continue
			}
			delete(values, key)
			if !a.Append && a.Index == nil && a.Array == nil {
				if value, ok := literalSwitchValue(a.Value); ok {
					values[key] = value
				}
			}
		}
	}
	return nil
}

func literalSwitchValue(word *syntax.Word) (string, bool) {
	if word == nil {
		return "", true
	}
	if len(word.Parts) == 1 {
		switch part := word.Parts[0].(type) {
		case *syntax.Lit:
			return part.Value, true
		case *syntax.SglQuoted:
			return part.Value, !part.Dollar
		case *syntax.DblQuoted:
			if !part.Dollar && len(part.Parts) == 1 {
				if lit, ok := part.Parts[0].(*syntax.Lit); ok {
					return lit.Value, true
				}
			}
		}
	}
	return "", false
}
