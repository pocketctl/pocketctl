package main

import (
	"os"
	"testing"

	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
)

type updateVerificationService struct {
	capturingServiceManager
	job platform.ServiceStatus
}

func (s *updateVerificationService) Status() (platform.ServiceStatus, error) { return s.job, nil }

func TestUpdatedDaemonRequiresSupervisorOwnerAndPolicy(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("POCKETCTL_RUNTIME_DIR", t.TempDir())
	lock, err := daemon.AcquireInstanceLock()
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	token, err := daemon.CurrentInstanceToken()
	if err != nil {
		t.Fatal(err)
	}
	policy := config.DaemonSecurityPolicy{AllowedCwdRoots: []string{t.TempDir()}, TrustedActionPolicy: "observe"}
	pid := os.Getpid()
	if err := daemon.PublishDaemonStart(&daemon.DaemonState{PID: pid, RuntimeInstanceToken: token, Version: "v1.2.3"}, policy, false, nil); err != nil {
		t.Fatal(err)
	}
	job := &updateVerificationService{job: platform.ServiceStatus{Running: true, Loaded: true, PID: pid + 1}}
	before := serviceMgr
	serviceMgr = job
	t.Cleanup(func() { serviceMgr = before })
	if ok, err := updatedDaemonReady("1.2.3", &policy); ok || err != nil {
		t.Fatalf("accepted another supervisor PID: %t, %v", ok, err)
	}
	job.job.PID = pid
	if ok, err := updatedDaemonReady("v1.2.4", &policy); ok || err != nil {
		t.Fatalf("accepted stale version: %t, %v", ok, err)
	}
	if ok, err := updatedDaemonReady("v1.2.3", &policy); !ok || err != nil {
		t.Fatalf("verified owner: %t, %v", ok, err)
	}
	wider := policy
	wider.AllowDangerousRemotePermissions = true
	if err := config.SaveDaemonSecurityPolicy(wider); err != nil {
		t.Fatal(err)
	}
	if ok, err := updatedDaemonReady("v1.2.3", &policy); ok || err == nil {
		t.Fatalf("accepted changed policy: %t, %v", ok, err)
	}
}
