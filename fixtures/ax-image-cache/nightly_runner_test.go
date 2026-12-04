package demo

import (
	"context"
	"encoding/json"
	"io"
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
	"google.golang.org/protobuf/proto"
)

// Readiness becomes available only once the installed native CLI exits 0.
const nightlyVersionServer = `
const { execFileSync } = require("node:child_process");
const stdout = execFileSync("codex", ["--version"], {
  encoding: "utf8", timeout: 15000, maxBuffer: 256
}).trim();
const receipt = JSON.stringify({stdout, exit: 0});
require("node:http").createServer((request, response) => {
  response.writeHead(request.url === "/readyz" ? 200 : 404, {"Content-Type": "application/json"});
  response.end(receipt);
}).listen(80, "0.0.0.0");
`

func TestReleasedNightlyRunner(t *testing.T) {
	image := os.Getenv("AX_NIGHTLY_RUNNER")
	if e2e.KubeContext != "kind-ax-image-cache" ||
		!regexp.MustCompile(`^ghcr\.io/linghaosu/dev-agent-ax-runner@sha256:[0-9a-f]{64}$`).MatchString(image) {
		t.Fatal("Nightly preflight requires the verified immutable release image and its disposable Kind context")
	}
	_, digest, _ := strings.Cut(image, "@")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Minute)
	defer cancel()
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	ns := e2e.CreateNamespace(t)
	const pool = "nightly-runner"
	seed := e2e.CreateSubstrateCounterTemplate(ctx, t, clients, ns.Name, e2e.SubstrateTemplateOptions{
		Atespace: demoAtespace, Name: pool + "-seed-" + ns.Name, PoolName: pool, PoolReplicas: 1,
		Labels: map[string]string{"demo": ns.Name},
		SnapshotsConfig: &ateapipb.SnapshotsConfig{
			StorageLocation: "gs://ate-snapshots/" + pool + "-" + ns.Name,
		},
	})

	workers, err := api.ListWorkers(ctx, &ateapipb.ListWorkersRequest{PageSize: 100})
	if err != nil || workers.GetNextPageToken() != "" {
		t.Fatal("cannot establish Nightly worker identity")
	}
	var worker *ateapipb.Worker
	for _, candidate := range workers.GetWorkers() {
		if candidate.GetWorkerNamespace() == ns.Name && candidate.GetWorkerPool() == pool {
			if worker != nil {
				t.Fatal("expected just one worker in the disposable pool")
			}
			worker = candidate
		}
	}
	if worker.GetMetadata().GetUid() == "" || worker.GetNodeName() == "" || worker.GetWorkerPodUid() == "" {
		t.Fatal("Nightly worker identity is incomplete")
	}
	workerRef := &ateapipb.ObjectRef{Name: worker.GetMetadata().GetName()}
	empty := func() {
		t.Helper()
		assignments, err := api.ListWorkerActorAssignments(ctx, &ateapipb.ListWorkerActorAssignmentsRequest{Worker: workerRef})
		if err != nil || len(assignments.GetActorAssignments()) != 0 || assignments.GetNextPageToken() != "" {
			t.Fatal("Nightly worker assignment is not empty")
		}
	}
	empty()
	baseline := fixtureCacheLog(t, ctx, clients, worker.GetNodeName(), digest, image)
	if baseline.miss != 0 || baseline.pulled != 0 || baseline.hit != 0 {
		t.Fatalf("Nightly image was not cold at the start: %+v", baseline)
	}

	spec := proto.CloneOf(seed)
	spec.Metadata = &ateapipb.ResourceMetadata{Atespace: demoAtespace, Name: pool + "-" + ns.Name}
	spec.Status = nil
	spec.Volumes = nil
	spec.SnapshotsConfig.StorageLocation += "-nightly"
	spec.Containers = []*ateapipb.Container{{
		Name: "version", Image: image, Command: []string{"node"}, Args: []string{"-e", nightlyVersionServer},
		Readyz: &ateapipb.ContainerReadyz{
			HttpGet: &ateapipb.HTTPGetAction{Path: "/readyz", Port: 80}, TimeoutSeconds: 90,
		},
	}}
	tmpl, err := api.CreateActorTemplate(ctx, &ateapipb.CreateActorTemplateRequest{ActorTemplate: spec})
	if err != nil {
		t.Fatal("Nightly template create failed:", status.Code(err))
	}
	templateRef := e2e.TemplateRef(tmpl)
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), time.Minute)
		defer stop()
		_, _ = api.DeleteActorTemplate(cleanup, &ateapipb.DeleteActorTemplateRequest{ActorTemplate: templateRef})
	})
	ref := resources.ActorRef{Atespace: demoAtespace, Name: "nightly-" + ns.Name}
	actor, err := api.CreateActor(ctx, &ateapipb.CreateActorRequest{Actor: &ateapipb.Actor{
		Metadata: &ateapipb.ResourceMetadata{Atespace: ref.Atespace, Name: ref.Name}, ActorTemplate: templateRef,
	}})
	if err != nil {
		t.Fatal("Nightly actor create failed:", status.Code(err))
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), time.Minute)
		defer stop()
		_, _ = api.DeleteActor(cleanup, &ateapipb.DeleteActorRequest{Actor: ref.ToObjectRef(), AnyState: true})
	})
	if actor.GetMetadata().GetUid() == "" || actor.GetStatus().GetExternalSnapshot() != nil {
		t.Fatal("Nightly actor must start with no snapshot")
	}
	e2e.WaitForSubstrateTemplateReady(ctx, t, clients, templateRef.Atespace, templateRef.Name)
	empty()
	cold := fixtureCacheLog(t, ctx, clients, worker.GetNodeName(), digest, image)
	if cold.podUID != baseline.podUID || cold.miss != 1 || cold.pulled != 1 || cold.hit != 0 {
		t.Fatalf("missing complete Nightly cold pull: %+v", cold)
	}
	t.Logf("nightly-pull image=%s worker=%s atelet_pod=%s miss=%d completed=%d", image, worker.GetMetadata().GetUid(), cold.podUID, cold.miss, cold.pulled)
	if _, err := api.ResumeActor(ctx, &ateapipb.ResumeActorRequest{Actor: ref.ToObjectRef()}); err != nil {
		t.Fatal("Nightly actor did not become ready:", status.Code(err))
	}
	running, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()})
	assignment := running.GetStatus().GetWorkerAssignment()
	if err != nil || running.GetMetadata().GetUid() != actor.GetMetadata().GetUid() ||
		running.GetStatus().GetState() != ateapipb.ActorState_ACTOR_STATE_RUNNING ||
		running.GetStatus().GetExternalSnapshot() != nil ||
		assignment.GetWorkerPodUid() != worker.GetWorkerPodUid() || assignment.GetNodeName() != worker.GetNodeName() {
		t.Fatal("Nightly actor placement or fresh readiness proof is missing")
	}
	router, err := e2e.NewRouterClient(ctx)
	if err != nil {
		t.Fatal("Nightly readiness route unavailable")
	}
	defer router.Close()
	response, err := router.Get(ctx, ref, "/readyz")
	if err != nil {
		t.Fatal("Nightly guest receipt could not be read")
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 257))
	response.Body.Close()
	var version struct {
		Stdout string
		Exit   *int
	}
	if err != nil || response.StatusCode != 200 || json.Unmarshal(body, &version) != nil ||
		version.Exit == nil || *version.Exit != 0 ||
		!regexp.MustCompile(`^codex-cli [0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.-]+)?$`).MatchString(version.Stdout) {
		t.Fatalf("Nightly guest did not return the native Codex version and an exit receipt (HTTP %d, %d bytes)", response.StatusCode, len(body))
	}
	t.Logf("nightly-exec actor=%s worker_pod=%s exit=%d stdout=%q", actor.GetMetadata().GetUid(), assignment.GetWorkerPodUid(), *version.Exit, version.Stdout)
	warm := fixtureCacheLog(t, ctx, clients, worker.GetNodeName(), digest, image)
	if warm.podUID != cold.podUID || warm.miss != 1 || warm.pulled != 1 || warm.originHit != 1 {
		t.Fatalf("Nightly Actor did not execute from the freshly pulled local image: %+v", warm)
	}
	if _, err := api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref.ToObjectRef(), AnyState: true}); err != nil {
		t.Fatal("Nightly actor deletion failed:", status.Code(err))
	}
	if _, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()}); status.Code(err) != codes.NotFound {
		t.Fatal("Nightly actor deletion was not confirmed")
	}
	if _, err := api.DeleteActorTemplate(ctx, &ateapipb.DeleteActorTemplateRequest{ActorTemplate: templateRef}); err != nil {
		t.Fatal("Nightly template deletion failed:", status.Code(err))
	}
	empty()
	t.Logf("nightly-cleanup actor=%s worker=%s assignments=0", actor.GetMetadata().GetUid(), worker.GetMetadata().GetUid())
}
