package teamdelivery

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/teamcode"
)

type workerFixture struct {
	*publicationFixture
	page     JobPage
	cursors  []string
	statuses []ExportDiagnostic
}

func TestGitExportDiagnosticReportsOnlyTheBoundedReason(t *testing.T) {
	for cause, code := range map[error]string{teamcode.ErrUncommitted: "code_changes_uncommitted", teamcode.ErrOutsideGrant: "code_path_outside_grant"} {
		err := fmt.Errorf("delivery_manifest_invalid: %w: private-path", cause)
		got := exportDiagnostic(protocol.TeamDeliveryJob{ExportRevision: 7}, err)
		if got.Phase != "blocked" || got.ErrorCode != code || got.ExpectedRevision != 7 || DiagnosticCode(err) != code {
			t.Fatalf("wrong diagnostic for %v: %+v", cause, got)
		}
	}
}

func (f *workerFixture) ReportStatus(_ context.Context, _ protocol.TeamDeliveryJob, status ExportDiagnostic) error {
	f.statuses = append(f.statuses, status)
	return nil
}

type blockingWorkerAPI struct {
	*publicationFixture
	started chan struct{}
}

func (a *blockingWorkerAPI) Jobs(ctx context.Context, _, _ string) (JobPage, error) {
	close(a.started)
	<-ctx.Done()
	return JobPage{}, ctx.Err()
}

func TestWorkerRunStopsOnCancellation(t *testing.T) {
	api := &blockingWorkerAPI{newPublicationFixture(), make(chan struct{})}
	worker, err := NewWorker(api, t.TempDir(), "relay", "daemon-1", func(protocol.TeamDeliveryJob) (string, error) { return "", fmt.Errorf("unused") }, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { worker.Run(ctx); close(done) }()
	select {
	case <-api.started:
	case <-time.After(time.Second):
		t.Fatal("worker did not poll")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("worker ignored cancellation")
	}
}

func (f *workerFixture) Jobs(_ context.Context, _ string, cursor string) (JobPage, error) {
	f.cursors = append(f.cursors, cursor)
	return f.page, nil
}

func TestWorkerPublishesThenReclaimsOnlyConfirmedBytes(t *testing.T) {
	ctx := context.Background()
	root := fixtureWorkspace(t)
	job := fixtureJob()
	api := &workerFixture{publicationFixture: newPublicationFixture(), page: JobPage{OwnerUserID: 1, Jobs: []protocol.TeamDeliveryJob{job}}}
	api.dropPublish = true
	var codes []string
	worker, err := NewWorker(api, t.TempDir(), "relay", "daemon-1", func(protocol.TeamDeliveryJob) (string, error) { return root, nil }, func(_ string, code string) { codes = append(codes, code) })
	if err != nil {
		t.Fatal(err)
	}
	defer worker.Close()
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := worker.journal.Load(ctx, job.CallID); err != nil {
		t.Fatal("unconfirmed bytes discarded", err)
	}
	// Relay stops returning the job once publication commits, even if its HTTP
	// response was lost. Receipt reconciliation must work on an empty job page.
	api.page.Jobs = []protocol.TeamDeliveryJob{}
	api.receiptError = &HTTPError{503, "database_unavailable"}
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := worker.journal.Load(ctx, job.CallID); err != nil {
		t.Fatal("failed read authorized cleanup", err)
	}
	api.receiptError = nil
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := worker.journal.Load(ctx, job.CallID); !errors.Is(err, ErrSnapshotMissing) {
		t.Fatalf("confirmed bytes retained: %v", err)
	}
	snapshot, err := Collect(root, job)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := worker.journal.Save(ctx, snapshot); !errors.Is(err, ErrPublicationRetired) {
		t.Fatalf("retired call recaptured: %v", err)
	}
	if api.prepareEffects != 1 || api.publishEffects != 1 {
		t.Fatal("reconcile caused a second publication")
	}
	if len(codes) < 2 {
		t.Fatal("missing recovery diagnostics")
	}
}

func TestWorkerBadManifestDoesNotStarveNextJobOrPage(t *testing.T) {
	ctx := context.Background()
	root := fixtureWorkspace(t)
	bad, good := fixtureJob(), fixtureJob()
	good.CallID = "call-2"
	good.Authorization.CallID = good.CallID
	if err := os.Rename(filepath.Join(root, protocol.TeamDeliveryDirectory(bad.CallID)), filepath.Join(root, protocol.TeamDeliveryDirectory(good.CallID))); err != nil {
		t.Fatal(err)
	}
	next := "call-2"
	api := &workerFixture{publicationFixture: newPublicationFixture(), page: JobPage{OwnerUserID: 1, Jobs: []protocol.TeamDeliveryJob{bad, good}, NextCursor: &next}}
	worker, err := NewWorker(api, t.TempDir(), "relay", "daemon-1", func(protocol.TeamDeliveryJob) (string, error) { return root, nil }, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer worker.Close()
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	if api.publishEffects != 1 {
		t.Fatal("missing manifest prevented later job")
	}
	if len(api.statuses) != 1 || api.statuses[0].Phase != "waiting_for_files" || api.statuses[0].ErrorCode != "manifest_unavailable" {
		t.Fatalf("missing durable diagnostic: %+v", api.statuses)
	}
	api.page = JobPage{OwnerUserID: 1, Jobs: []protocol.TeamDeliveryJob{}}
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	if len(api.cursors) != 2 || api.cursors[1] != next || worker.cursor != "" {
		t.Fatalf("pagination failed: %v", api.cursors)
	}
}

func TestWorkerRechecksPrivateBindingBeforeResuming(t *testing.T) {
	ctx := context.Background()
	root := fixtureWorkspace(t)
	job := fixtureJob()
	api := &workerFixture{publicationFixture: newPublicationFixture(), page: JobPage{OwnerUserID: 1, Jobs: []protocol.TeamDeliveryJob{job}}}
	api.failUpload = true
	authorized := true
	worker, err := NewWorker(api, t.TempDir(), "relay", "daemon-1", func(protocol.TeamDeliveryJob) (string, error) {
		if !authorized {
			return "", fmt.Errorf("collaboration_binding_mismatch")
		}
		return root, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer worker.Close()
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	authorized = false
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	if api.uploadCalls != 1 || api.publishCalls != 0 {
		t.Fatal("private binding revocation ignored on retry")
	}
}

func TestWorkerChangesOwnerNamespaceAndResetsPagination(t *testing.T) {
	ctx := context.Background()
	next := "old-owner-cursor"
	api := &workerFixture{publicationFixture: newPublicationFixture(), page: JobPage{OwnerUserID: 1, Jobs: []protocol.TeamDeliveryJob{}, NextCursor: &next}}
	worker, err := NewWorker(api, t.TempDir(), "relay", "daemon-1", func(protocol.TeamDeliveryJob) (string, error) { return "", fmt.Errorf("unused") }, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer worker.Close()
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	oldJournal := worker.journal
	api.page = JobPage{OwnerUserID: 2, Jobs: []protocol.TeamDeliveryJob{}}
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	if worker.journal == oldJournal || worker.owner != 2 || worker.cursor != "" {
		t.Fatal("identity namespace not reset")
	}
	if err := worker.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	if api.cursors[2] != "" {
		t.Fatal("new identity skipped first page")
	}
}

type deniedJobs struct {
	*workerFixture
	mu         sync.Mutex
	credential [32]byte
	status     int
	attempts   []time.Time
}

func (a *deniedJobs) credentialStamp() [32]byte {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.credential
}

func (a *deniedJobs) renew() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.status = 0
	a.credential[0]++
}

func (a *deniedJobs) attemptTimes() []time.Time {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]time.Time(nil), a.attempts...)
}

func (a *deniedJobs) Jobs(ctx context.Context, id, cursor string) (JobPage, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.attempts = append(a.attempts, time.Now())
	if a.status != 0 {
		return JobPage{}, fmt.Errorf("request: %w", &HTTPError{Status: a.status, Code: "denied"})
	}
	return JobPage{OwnerUserID: 1, Jobs: []protocol.TeamDeliveryJob{}}, nil
}

func TestDeliveryDeniedPollingRecoversOnCredentialChange(t *testing.T) {
	for _, status := range []int{401, 403} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			root := t.TempDir()
			synctest.Test(t, func(t *testing.T) {
				api := &deniedJobs{workerFixture: &workerFixture{publicationFixture: newPublicationFixture()}, status: status}
				w, err := NewWorker(api, root, "relay", "daemon", func(protocol.TeamDeliveryJob) (string, error) { return "", fmt.Errorf("unused") }, nil)
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				go w.Run(ctx)
				synctest.Wait()
				for i, d := range []time.Duration{30, 60, 120, 240, 300, 300} {
					time.Sleep(d * time.Second)
					synctest.Wait()
					attempts := api.attemptTimes()
					if len(attempts) != i+2 || attempts[i+1].Sub(attempts[i]) != d*time.Second {
						t.Fatalf("denied interval %ds, attempts %d", d, len(attempts))
					}
				}
				api.renew()
				time.Sleep(5 * time.Second)
				synctest.Wait()
				if attempts := api.attemptTimes(); len(attempts) != 8 {
					t.Fatalf("credential refresh failed to wake polling: %d", len(attempts))
				}
				time.Sleep(5 * time.Second)
				synctest.Wait()
				if len(api.attemptTimes()) != 9 {
					t.Fatal("success did not restore normal polling")
				}
				cancel()
				synctest.Wait()
			})
		})
	}
}
