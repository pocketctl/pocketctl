//go:build !darwin

package service

func PrepareLaunchAgentUpdate(_ int, _ string) (func() error, error) { return nil, nil }
