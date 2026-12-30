package demo

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/internal/resources"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	corev1 "k8s.io/api/core/v1"
)

type codegraphReceipt struct {
	Preserved      bool `json:"preserved"`
	Mode           string
	SHA            string
	Requests       int
	Cases          []string
	Discovered     bool
	Advertised     bool
	Called         bool
	SourceProof    bool
	ExitCode       int
	ArtifactParsed bool `json:"artifactParsed"`
}

func TestSubstrateNativeCodeGraph(t *testing.T) {
	image := os.Getenv("SUBSTRATE_CODEGRAPH_FIXTURE_IMAGE")
	if e2e.KubeContext != "kind-substrate-codegraph" || !regexp.MustCompile(`^localhost:5001/substrate-codegraph@sha256:[a-f0-9]{64}$`).MatchString(image) {
		t.Fatal("requires disposable Kind and the immutable CodeGraph fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Minute)
	defer cancel()
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	ns := e2e.CreateNamespace(t)
	template := e2e.CreateSubstrateCounterTemplate(ctx, t, clients, ns.Name, e2e.SubstrateTemplateOptions{
		Atespace: demoAtespace, Name: "codegraph-" + ns.Name, PoolName: "codegraph", PoolReplicas: 1,
		Labels:          map[string]string{"demo": ns.Name},
		SnapshotsConfig: &ateapipb.SnapshotsConfig{StorageLocation: "gs://ate-snapshots/codegraph-" + ns.Name},
		Modify: func(template *ateapipb.ActorTemplate) {
			if template.GetSandboxConfig().GetSandboxClass() != ateapipb.SandboxClass_SANDBOX_CLASS_GVISOR {
				t.Fatal("expected gVisor")
			}
			// Leave headroom for the real CLI and its CodeGraph MCP process.
			for _, limit := range template.GetResources().GetLimits() {
				if limit.GetName() == "memory" {
					limit.Quantity = "768Mi"
				}
			}
			template.Volumes = nil
			template.Containers = []*ateapipb.Container{{
				Name: "codegraph", Image: image,
				Readyz: &ateapipb.ContainerReadyz{HttpGet: &ateapipb.HTTPGetAction{Port: 80, Path: "/readyz"}, TimeoutSeconds: 30},
			}}
		},
	})
	startActor := func(suffix string) (resources.ActorRef, *ateapipb.Actor, *ateapipb.WorkerAssignment) {
		t.Helper()
		ref := resources.ActorRef{Atespace: demoAtespace, Name: "codegraph-" + suffix + "-" + ns.Name}
		actor, err := api.CreateActor(ctx, &ateapipb.CreateActorRequest{Actor: &ateapipb.Actor{
			Metadata: &ateapipb.ResourceMetadata{Atespace: ref.Atespace, Name: ref.Name}, ActorTemplate: e2e.TemplateRef(template),
		}})
		if err != nil {
			t.Fatalf("create %s Actor: %v", suffix, err)
		}
		t.Cleanup(func() {
			cleanup, done := context.WithTimeout(context.Background(), time.Minute)
			defer done()
			_, _ = api.DeleteActor(cleanup, &ateapipb.DeleteActorRequest{Actor: ref.ToObjectRef(), AnyState: true})
		})
		if _, err := api.ResumeActor(ctx, &ateapipb.ResumeActorRequest{Actor: ref.ToObjectRef()}); err != nil {
			t.Fatalf("resume %s Actor: %v", suffix, err)
		}
		running, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()})
		placement := running.GetStatus().GetWorkerAssignment()
		if err != nil || running.GetMetadata().GetUid() != actor.GetMetadata().GetUid() ||
			running.GetStatus().GetState() != ateapipb.ActorState_ACTOR_STATE_RUNNING ||
			placement.GetWorkerNamespace() != ns.Name || placement.GetWorkerPool() != "codegraph" || placement.GetWorkerPodUid() == "" {
			t.Fatalf("%s Actor did not reach the dedicated gVisor worker", suffix)
		}
		return ref, actor, placement
	}
	removeActor := func(ref resources.ActorRef) {
		t.Helper()
		if _, err := api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref.ToObjectRef(), AnyState: true}); err != nil {
			t.Fatalf("delete CodeGraph Actor: %v", err)
		}
		if _, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()}); status.Code(err) != codes.NotFound {
			t.Fatalf("Actor removal unconfirmed: %v", err)
		}
	}
	ref, actor, placement := startActor("codex")
	router, err := e2e.NewRouterClient(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer router.Close()
	waitForReceipts := func(mode string, ref resources.ActorRef) []codegraphReceipt {
		t.Helper()
		endpoint := "/" + mode
		started, err := router.PostJSON(ctx, ref, endpoint, []byte("{}"))
		if err != nil {
			t.Fatalf("start %s Guest call: %v", mode, err)
		}
		started.Body.Close()
		if started.StatusCode != http.StatusAccepted {
			t.Fatalf("start %s Guest returned HTTP %d", mode, started.StatusCode)
		}
		poll, cancelPoll := context.WithTimeout(ctx, 90*time.Second)
		defer cancelPoll()
		for {
			select {
			case <-poll.Done():
				t.Fatalf("%s Guest did not produce a receipt: %v", mode, poll.Err())
			case <-time.After(time.Second):
			}
			response, err := router.Get(poll, ref, endpoint)
			if err != nil {
				t.Fatalf("get %s Guest receipt: %v", mode, err)
			}
			body, err := io.ReadAll(io.LimitReader(response.Body, 4096))
			response.Body.Close()
			if err != nil {
				t.Fatalf("read %s Guest receipt: %v", mode, err)
			}
			if response.StatusCode == http.StatusAccepted {
				continue
			}
			if response.StatusCode != http.StatusOK {
				t.Fatalf("%s Guest HTTP %d: %s", mode, response.StatusCode, body)
			}
			var receipts []codegraphReceipt
			if err := json.Unmarshal(body, &receipts); err != nil {
				t.Fatalf("invalid %s receipt: %v", mode, err)
			}
			return receipts
		}
	}
	receipts := waitForReceipts("codegraph", ref)
	if len(receipts) != 4 {
		t.Fatalf("expected four Codex launch receipts, got %d", len(receipts))
	}
	on, off := receipts[0], receipts[1]
	if len(off.Cases) > 0 {
		t.Logf("Native Actor %s Codex verified Worker inputs: %v", actor.GetMetadata().GetUid(), off.Cases)
	}
	if !regexp.MustCompile(`^[a-f0-9]{40}$`).MatchString(on.SHA) || on.SHA != off.SHA ||
		on.SHA != os.Getenv("DOCKER_CODEGRAPH_FIXTURE_SHA") ||
		on.Mode != "enabled" || !on.Advertised || !on.Called || !on.SourceProof || on.Requests != 2+boolCount(on.Discovered) || on.ExitCode != 0 ||
		off.Mode != "disabled" || off.Advertised || off.Called || off.SourceProof || off.Requests != 1+boolCount(off.Discovered) || off.ExitCode != 0 {
		t.Fatalf("CodeGraph proof did not bind both launch modes: %+v", receipts)
	}
	for index, mode := range []string{"configured-grace", "configured-other"} {
		item := receipts[index+2]
		if item.Mode != mode || item.SHA != on.SHA || item.Requests != 1 || item.ExitCode != 0 || !item.Preserved {
			t.Fatal("CodeGraph changed an existing optional startup setting or another configured MCP")
		}
	}
	recovery := waitForReceipts("mr-recovery", ref)
	if len(recovery) != 1 || recovery[0].Mode != "mr-recovery" || !recovery[0].Preserved {
		t.Fatal("missing approved MR recovery and candidate proof")
	}
	t.Log("verified interrupted MR changes, one replacement and candidate export in gVisor")
	removeActor(ref)
	openCodeRef, _, openCodePlacement := startActor("opencode")
	defer func() {
		if !t.Failed() {
			return
		}
		discover, done := context.WithTimeout(context.Background(), 10*time.Second)
		defer done()
		live, err := api.GetActor(discover, &ateapipb.GetActorRequest{Actor: openCodeRef.ToObjectRef()})
		t.Logf("opencode Actor state=%s api=%s", live.GetStatus().GetState(), status.Code(err))
		tail, bytes := int64(160), int64(64*1024)
		log, err := clients.K8s.CoreV1().Pods(openCodePlacement.GetWorkerNamespace()).GetLogs(
			openCodePlacement.GetWorkerPod(), &corev1.PodLogOptions{TailLines: &tail, LimitBytes: &bytes},
		).DoRaw(discover)
		if err == nil {
			for _, line := range strings.Split(string(log), "\n") {
				for _, marker := range []string{"opencode-fixture-start", "opencode-fixture-finished", "opencode-fixture-error", "OOMKilled", "out of memory"} {
					if strings.Contains(line, marker) {
						t.Logf("opencode worker signal=%s", marker)
					}
				}
			}
		}
	}()
	verifyAgent := func(mode string, ref resources.ActorRef) {
		t.Helper()
		receipts := waitForReceipts(mode, ref)
		if len(receipts) != 1 {
			t.Fatalf("expected one %s receipt, got %d", mode, len(receipts))
		}
		agent := receipts[0]
		if agent.Mode != mode || agent.SHA != on.SHA || !agent.Advertised ||
			!agent.Called || !agent.SourceProof || agent.Requests != 2 || agent.ExitCode != 0 {
			t.Fatalf("%s proof did not bind the same source revision and tool: %+v", mode, agent)
		}
		if mode == "opencode" && !agent.ArtifactParsed {
			t.Fatal("OpenCode's completed Actor execution did not produce the expected parsed review artifact")
		}
	}
	verifyAgent("opencode", openCodeRef)
	removeActor(openCodeRef)
	claudeRef, _, _ := startActor("claude")
	verifyAgent("claude", claudeRef)
	removeActor(claudeRef)
	t.Logf("substrate-native-codegraph sha=%s actor=%s worker_pod=%s tool=codegraph_explore opencode=verified opencode_artifact=parsed claude=verified discovery=%t source=verified disabled=absent configured_grace=preserved other_mcp=preserved actor=removed",
		on.SHA, actor.GetMetadata().GetUid(), placement.GetWorkerPodUid(), on.Discovered)
}

func boolCount(value bool) int {
	if value {
		return 1
	}
	return 0
}
