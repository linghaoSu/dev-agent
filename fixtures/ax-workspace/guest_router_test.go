// This fixture runs against the isolated Kind router and a real gVisor Actor.
package demo

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestFixedRevisionGuestRouter(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	image := os.Getenv("FIXED_REVISION_IMAGE")
	if !regexp.MustCompile(`^localhost:5001/fixed-revision@sha256:[0-9a-f]{64}$`).MatchString(image) {
		t.Fatal("Expected an immutable fixture image in the isolated Kind registry")
	}
	var host struct{ Head string }
	raw, err := os.ReadFile(os.Getenv("FIXED_REVISION_HOST_RECEIPT"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &host); err != nil || !regexp.MustCompile(`^[a-f0-9]{40}$`).MatchString(host.Head) {
		t.Fatalf("Expected fixed revision host receipt: %v", err)
	}
	ns := e2e.CreateNamespace(t)
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	scope := ateapipb.SnapshotContentScope_SNAPSHOT_CONTENT_SCOPE_DATA
	template, err := createActorTemplateInternal(ctx, t, clients, ns, "fixed-guest-router", scope, scope,
		ateapipb.ResumeSource_RESUME_SOURCE_COLD_BOOT, func(template *ateapipb.ActorTemplate) {
			container := template.Containers[0]
			container.Image = image
			container.Command = []string{"/bin/sh", "-ec"}
			container.Args = []string{`node /fixture/router-bootstrap.mjs && AX_WORKSPACES_YAML='' exec /fixture/ax-task-runner --port 80 --task-file /workspace/fixed-guest-router/task.json`}
			container.Readyz = &ateapipb.ContainerReadyz{
				HttpGet: &ateapipb.HTTPGetAction{Path: "/readyz", Port: 80},
			}
		})
	if err != nil {
		t.Fatal(err)
	}
	ref := &ateapipb.ObjectRef{Atespace: demoAtespace, Name: "router-" + ns.Name}
	if _, err := api.CreateActor(ctx, &ateapipb.CreateActorRequest{Actor: &ateapipb.Actor{
		Metadata: &ateapipb.ResourceMetadata{Atespace: ref.Atespace, Name: ref.Name}, ActorTemplate: e2e.TemplateRef(template),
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

	root := os.Getenv("GITHUB_WORKSPACE")
	router := os.Getenv("FIXTURE_GUEST_ROUTER")
	if root == "" || !regexp.MustCompile(`^127\.0\.0\.1:[0-9]+$`).MatchString(router) {
		t.Fatal("Expected a runner-local forward to the isolated Kind router")
	}
	saved := filepath.Join(t.TempDir(), "execution.json")
	for _, phase := range []string{"start", "recover"} {
		command := exec.CommandContext(ctx, "pnpm", "exec", "tsx", "fixtures/ax-workspace/router-lifecycle.mts",
			phase, router, ref.Atespace, ref.Name, saved, host.Head)
		command.Dir = root
		output, err := command.CombinedOutput()
		t.Logf("Guest Router %s:\n%s", phase, output)
		if err != nil || !strings.Contains(string(output), map[string]string{
			"start":   "Router acknowledged Start, downstream reply lost",
			"recover": "Router recovered from persisted request after caller process exit",
		}[phase]) {
			t.Fatalf("Guest Router phase %s had no expected receipt: %v", phase, err)
		}
	}

	interactive := exec.CommandContext(ctx, "pnpm", "exec", "tsx", "fixtures/ax-workspace/session-lifecycle.mts",
		"ax", router, ref.Atespace, ref.Name)
	interactive.Dir = root
	output, err := interactive.CombinedOutput()
	t.Logf("Guest Router interactive session:\n%s", output)
	if err != nil || !strings.Contains(string(output), "Interactive ax owner reconnect preserved process and input order") {
		t.Fatalf("Guest Router interactive session had no expected receipt: %v", err)
	}

	credentialExclusion := exec.CommandContext(ctx, "pnpm", "exec", "tsx", "fixtures/ax-workspace/credential-exclusion.mts",
		router, ref.Atespace, ref.Name)
	credentialExclusion.Dir = root
	output, err = credentialExclusion.CombinedOutput()
	t.Logf("Cross-runtime credential exclusion:\n%s", output)
	if err != nil || !strings.Contains(string(output), "Credential exclusion docker-first") ||
		!strings.Contains(string(output), "Credential exclusion ax-first") {
		t.Fatalf("Cross-runtime credential exclusion had no expected receipt: %v", err)
	}

	if _, err := api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref, AnyState: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref}); status.Code(err) != codes.NotFound {
		t.Fatalf("Guest Router fixture Actor still present after cleanup: %v", err)
	}
}
