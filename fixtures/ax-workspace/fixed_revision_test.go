// This fixture is copied into the pinned Substrate demo package by CI.
package demo

import (
	"context"
	"encoding/json"
	"os"
	"regexp"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/internal/resources"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestFixedRevisionWorkspace(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	image := os.Getenv("FIXED_REVISION_IMAGE")
	if !regexp.MustCompile(`^localhost:5001/fixed-revision@sha256:[0-9a-f]{64}$`).MatchString(image) {
		t.Fatal("Expected an immutable fixture image in the isolated Kind registry")
	}
	var host struct {
		Head     string
		Base     string
		Tip      string
		Released bool
		Docker   struct {
			Head        string
			Pid         int
			Content     string
			ContainerID string
			Exited      int
			Removed     bool
		}

		WrongProjectRejected bool
	}
	raw, err := os.ReadFile(os.Getenv("FIXED_REVISION_HOST_RECEIPT"))
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &host); err != nil || !host.Released || !host.WrongProjectRejected ||
		!regexp.MustCompile(`^[a-f0-9]{40}$`).MatchString(host.Head) ||
		!regexp.MustCompile(`^[a-f0-9]{40}$`).MatchString(host.Base) || host.Head == host.Tip || host.Base == host.Head ||
		host.Docker.Head != host.Head || host.Docker.Pid <= 0 || host.Docker.Content != "original\n" ||
		!regexp.MustCompile(`^[a-f0-9]{64}$`).MatchString(host.Docker.ContainerID) || host.Docker.Exited == 0 || !host.Docker.Removed {
		t.Fatalf("Invalid host snapshot receipt: %v", err)
	}
	ns := e2e.CreateNamespace(t)
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	scope := ateapipb.SnapshotContentScope_SNAPSHOT_CONTENT_SCOPE_DATA
	template, err := createActorTemplateInternal(ctx, t, clients, ns, "fixed-revision", scope, scope,
		ateapipb.ResumeSource_RESUME_SOURCE_COLD_BOOT, func(template *ateapipb.ActorTemplate) {
			container := template.Containers[0]
			container.Image = image
			container.Command = []string{"node", "/fixture/guest.mjs"}
			container.Args = nil
			container.Readyz = &ateapipb.ContainerReadyz{
				HttpGet: &ateapipb.HTTPGetAction{Path: "/readyz", Port: 80},
			}
		})
	if err != nil {
		t.Fatal(err)
	}
	ref := &ateapipb.ObjectRef{Atespace: demoAtespace, Name: "fixed-" + ns.Name}
	if _, err := api.CreateActor(ctx, &ateapipb.CreateActorRequest{Actor: &ateapipb.Actor{
		Metadata:      &ateapipb.ResourceMetadata{Atespace: ref.Atespace, Name: ref.Name},
		ActorTemplate: e2e.TemplateRef(template),
	}}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), time.Minute)
		defer stop()
		_, _ = api.DeleteActor(cleanup, &ateapipb.DeleteActorRequest{Actor: ref, AnyState: true})
	})
	if _, err := e2e.ResumeActorAwaitCapacity(t, ctx, clients, &ateapipb.ResumeActorRequest{Actor: ref}); err != nil {
		t.Fatal(err)
	}
	waitForActorState(ctx, t, clients, ref.Name, ateapipb.ActorState_ACTOR_STATE_RUNNING)
	actor := resources.ActorRef{Atespace: ref.Atespace, Name: ref.Name}
	if started, err := callActorPath(t, actor, "POST", "/fixed-revision"); err != nil || started != "started" {
		t.Fatalf("Failed to start fixed revision Guest work: %v", err)
	}
	completion, stopWaiting := context.WithTimeout(ctx, 2*time.Minute)
	defer stopWaiting()
	lastCheckpoint := "unavailable"
	for {
		checkpoint, _ := callActorPathOnce(t, actor, "GET", "/fixed-revision-progress")
		switch checkpoint {
		case "complete":
			lastCheckpoint = checkpoint
		case "failed":
			_, err := callActorPathOnce(t, actor, "GET", "/fixed-revision")
			t.Fatalf("Fixed revision Guest work failed: %v", err)
		case "idle", "request-received", "pinned-workspace-and-hover", "project-symbols", "review-and-rebase":
			lastCheckpoint = checkpoint
		}
		if lastCheckpoint == "complete" {
			break
		}
		select {
		case <-completion.Done():
			t.Fatalf("Fixed revision Guest work did not finish (checkpoint: %s): %v", lastCheckpoint, completion.Err())
		case <-time.After(time.Second):
		}
	}
	t.Log("Fixed revision Guest work completed before its receipt was requested")
	body, err := callActorPath(t, actor, "GET", "/fixed-revision")
	if err != nil {
		t.Fatalf("Completed fixed revision Guest receipt was unavailable: %v", err)
	}
	var guest struct {
		Head                 string
		Base                 string
		Tip                  string
		InvalidOwnerRejected bool
		WrongProjectRejected bool
		HeadPath             string
		BasePath             string
		Unavailable          bool
		Pid                  int
		Content              string
		Rebase               struct {
			Source                string
			Target                string
			Candidate             string
			Stale                 string
			UpdateCount           int
			StaleRejected         bool
			RetryNoop             bool
			CandidateTree         string
			InterruptedAfterPush  bool
			RecoveredFromReadback bool
		}
		ReviewIndexes struct {
			Current                 string
			Previous                string
			PreviousMatchesDocker   bool
			CurrentIndexesMovedTree bool
		}
		ReviewGit struct {
			From              string
			To                string
			Base              string
			MatchesHost       bool
			WrongHeadRejected bool
			NonAncestor       bool
		}
		MixedSymbols struct {
			PinnedHead         string
			MatchedDocker      bool
			IndependentFailure bool
		}
		TSIndex struct {
			PinnedHead          string
			MatchedDocker       bool
			RepoCompilerIgnored bool
		}
		GoSymbols struct {
			PinnedHead    string
			MatchedDocker bool
			ExportIgnored bool
		}
		ProjectInput struct {
			PinnedHead         string
			RecoveredInstalls  int
			CrossScopeRejected bool
		}
	}
	if err := json.Unmarshal([]byte(body), &guest); err != nil || !guest.InvalidOwnerRejected || !guest.WrongProjectRejected ||
		guest.Head != host.Head || guest.Base != host.Base || guest.Tip != host.Tip ||
		guest.HeadPath != "current.ts" || guest.BasePath != "previous.ts" || !guest.Unavailable ||
		guest.Pid <= 0 || guest.Content != host.Docker.Content ||
		guest.ProjectInput.PinnedHead != host.Head || guest.ProjectInput.RecoveredInstalls != 2 ||
		!guest.ProjectInput.CrossScopeRejected || guest.GoSymbols.PinnedHead != host.Head ||
		!guest.GoSymbols.MatchedDocker || !guest.GoSymbols.ExportIgnored || guest.TSIndex.PinnedHead != host.Head ||
		!guest.TSIndex.MatchedDocker || !guest.TSIndex.RepoCompilerIgnored || guest.MixedSymbols.PinnedHead != host.Head ||
		!guest.MixedSymbols.MatchedDocker || !guest.MixedSymbols.IndependentFailure ||
		guest.ReviewGit.From != host.Head || guest.ReviewGit.To != host.Tip || guest.ReviewGit.Base != host.Base ||
		!guest.ReviewGit.MatchesHost || !guest.ReviewGit.WrongHeadRejected || !guest.ReviewGit.NonAncestor ||
		guest.ReviewIndexes.Current != host.Tip || guest.ReviewIndexes.Previous != host.Head ||
		!guest.ReviewIndexes.PreviousMatchesDocker || !guest.ReviewIndexes.CurrentIndexesMovedTree {
		t.Fatalf("Guest did not match the host pinned revision and advanced branch: %v", err)
	}
	t.Log("Fixed revision: Docker and AX rejected the same mismatched merge request project")
	t.Logf("AX project inputs image=%s pinned-head=%s recovered-installs=%d cross-scope-rejected=true",
		image, guest.ProjectInput.PinnedHead, guest.ProjectInput.RecoveredInstalls)
	t.Logf("AX Go symbols image=%s pinned-head=%s matched-Docker=true export-ignored=true", image, guest.GoSymbols.PinnedHead)
	t.Logf("AX TypeScript index image=%s pinned-head=%s matched-Docker=true repo-compiler-ignored=true", image, guest.TSIndex.PinnedHead)
	t.Logf("AX mixed symbols image=%s pinned-head=%s matched-Docker=true independent-failure=true", image, guest.MixedSymbols.PinnedHead)
	t.Logf("AX review Git image=%s from=%s to=%s base=%s matches-host=true wrong-head-rejected=true non-ancestor=true",
		image, guest.ReviewGit.From, guest.ReviewGit.To, guest.ReviewGit.Base)
	t.Logf("AX review indexes image=%s current=%s previous=%s previous-matches-Docker=true current-indexes-moved-tree=true",
		image, guest.ReviewIndexes.Current, guest.ReviewIndexes.Previous)
	rebase := guest.Rebase
	if rebase.Source != host.Head || rebase.Stale != host.Base || rebase.Target == rebase.Source ||
		rebase.Candidate == rebase.Source || rebase.Candidate == rebase.Target ||
		!regexp.MustCompile(`^[a-f0-9]{40}$`).MatchString(rebase.Target) ||
		!regexp.MustCompile(`^[a-f0-9]{40}$`).MatchString(rebase.Candidate) ||
		!regexp.MustCompile(`^[a-f0-9]{40}$`).MatchString(rebase.CandidateTree) ||
		rebase.UpdateCount != 1 || !rebase.StaleRejected || !rebase.RetryNoop ||
		!rebase.InterruptedAfterPush || !rebase.RecoveredFromReadback {
		t.Fatalf("Invalid isolated rebase receipt: %+v", rebase)
	}
	t.Logf("AX rebase image=%s source=%s target=%s candidate=%s stale=%s source-updates=%d stale-rejected=%t retry-noop=%t interrupted-after-push=%t recovered-from-readback=%t",
		image, rebase.Source, rebase.Target, rebase.Candidate, rebase.Stale, rebase.UpdateCount, rebase.StaleRejected, rebase.RetryNoop, rebase.InterruptedAfterPush, rebase.RecoveredFromReadback)
	cancelled, err := callActorPath(t, actor, "POST", "/stop-fixed-revision")
	if err != nil {
		t.Fatal(err)
	}
	var cancellation struct {
		Pid                       int
		ExitCode                  int
		RequestHash               string
		OutputBytes               int
		RecoveredWithoutProcessID bool
		Removed                   bool
	}
	if err := json.Unmarshal([]byte(cancelled), &cancellation); err != nil ||
		cancellation.Pid != guest.Pid || cancellation.ExitCode != 143 || cancellation.OutputBytes <= 0 ||
		!regexp.MustCompile(`^[a-f0-9]{64}$`).MatchString(cancellation.RequestHash) ||
		!cancellation.RecoveredWithoutProcessID || !cancellation.Removed {
		t.Fatalf("AX child cancellation was not confirmed: %v", err)
	}
	repeated, err := callActorPath(t, actor, "POST", "/stop-fixed-revision")
	if err != nil || repeated != cancelled {
		t.Fatalf("Repeated AX cancellation did not return the original receipt: %v", err)
	}
	t.Logf("process lifecycle docker-container=%s docker-pid=%d docker-exit=%d ax-pid=%d ax-exit=%d ax-request-hash=%s ax-recovered-without-process-id=true",
		host.Docker.ContainerID, host.Docker.Pid, host.Docker.Exited, guest.Pid, cancellation.ExitCode, cancellation.RequestHash)

	// The stop receipt covers the child process. Suspend the supporting Actor
	// and confirm that its worker was released before deleting its record.
	stopped, err := api.SuspendActor(ctx, &ateapipb.SuspendActorRequest{Actor: ref})
	if err != nil {
		t.Fatalf("Failed to suspend fixed revision Actor: %v", err)
	}
	placement := stopped.GetActor().GetStatus()
	if placement.GetState() != ateapipb.ActorState_ACTOR_STATE_SUSPENDED || placement.GetWorkerAssignment().GetWorkerPodUid() != "" {
		t.Fatal("Fixed revision Actor did not release its worker after suspension")
	}
	if _, err := api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref, AnyState: true}); err != nil {
		t.Fatalf("Failed to delete suspended fixed revision Actor: %v", err)
	}
	if _, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref}); status.Code(err) != codes.NotFound {
		t.Fatalf("Actor still present after cleanup: %v", err)
	}
	t.Logf("fixed-revision image=%s head=%s base=%s advanced=%s head-definition=%s base-definition=%s unavailable=true host-released=true actor-not-found=true",
		image, host.Head, host.Base, host.Tip, guest.HeadPath, guest.BasePath)
}
