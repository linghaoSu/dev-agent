package combinedvolumes

import (
	"context"
	"net/http"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/internal/resources"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
)

func TestOperatorProjectReferenceTemplate(t *testing.T) {
	testOperatorProjectReferenceTemplate(t, nil)
}

func testOperatorProjectReferenceTemplate(t *testing.T, run func(context.Context, *e2e.Clients, string, *ateapipb.ActorTemplate)) {
	t.Helper()
	if e2e.KubeContext != "kind-ax-reference-oci" {
		t.Fatal("operator reference fixture requires the disposable Kind context")
	}
	env, err := e2e.CheckEnv("BUCKET_NAME", "AX_OPERATOR_FIXTURE_IMAGE", "GITHUB_WORKSPACE")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Minute)
	defer cancel()
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	ns := e2e.CreateNamespace(t)
	bucket := "gs://" + env["BUCKET_NAME"] + "/" + ns.Name
	probeAtespace, _ := e2e.DeployProbe(t, env["BUCKET_NAME"], "reference")
	source := e2e.SubstrateFixture{
		Atespace: probeAtespace, Name: probeName, PoolNamespace: probeAtespace, PoolName: probeName,
		DeployWith: "reference fixture",
	}
	e2e.CreateSubstrateTemplateFrom(ctx, t, clients, ns.Name, source, e2e.SubstrateTemplateOptions{
		Atespace: atespace, Name: "pool-" + ns.Name, PoolName: probeName, PoolReplicas: 2,
		Labels:          map[string]string{"operator-reference": ns.Name},
		SnapshotsConfig: &ateapipb.SnapshotsConfig{StorageLocation: bucket + "/fixture/"},
	})

	renderer := filepath.Join(env["GITHUB_WORKSPACE"], "scripts", "ax-project-reference-template.mjs")
	raw, err := exec.CommandContext(ctx, "node", renderer, "--atespace", atespace, "--image",
		env["AX_OPERATOR_FIXTURE_IMAGE"], "--snapshot-root", bucket, "--worker-label",
		"operator-reference="+ns.Name).Output()
	if err != nil {
		t.Fatal("render operator template:", err)
	}
	var manifest ateapipb.ActorTemplate
	if err := protojson.Unmarshal(raw, &manifest); err != nil {
		t.Fatal("decode unmodified operator template:", err)
	}
	template, err := api.CreateActorTemplate(ctx, &ateapipb.CreateActorTemplateRequest{ActorTemplate: &manifest})
	if err != nil {
		t.Fatal("register unmodified operator template:", err)
	}
	templateRef := e2e.TemplateRef(template)
	templateUID := template.GetMetadata().GetUid()
	if templateUID == "" {
		t.Fatal("registration did not return a template UID")
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), time.Minute)
		defer stop()
		if _, err := api.DeleteActorTemplate(cleanup, &ateapipb.DeleteActorTemplateRequest{ActorTemplate: templateRef}); err != nil {
			t.Errorf("delete operator template: %v", err)
		}
	})
	e2e.WaitForSubstrateTemplateReady(ctx, t, clients, templateRef.Atespace, templateRef.Name)
	if run != nil {
		run(ctx, clients, ns.Name, template)
		return
	}

	ref := resources.ActorRef{Atespace: atespace, Name: "operator-" + ns.Name}
	actor, err := api.CreateActor(ctx, &ateapipb.CreateActorRequest{Actor: &ateapipb.Actor{
		Metadata:               &ateapipb.ResourceMetadata{Atespace: ref.Atespace, Name: ref.Name},
		ActorTemplate:          templateRef,
		PinnedActorTemplateUid: templateUID,
	}})
	if err != nil {
		t.Fatal("create Actor from the registered UID:", err)
	}
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), time.Minute)
		defer stop()
		if _, err := api.DeleteActor(cleanup, &ateapipb.DeleteActorRequest{Actor: ref.ToObjectRef(), AnyState: true}); err != nil {
			t.Errorf("delete operator Actor: %v", err)
			return
		}
		for {
			_, err := api.GetActor(cleanup, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()})
			if status.Code(err) == codes.NotFound {
				t.Log("operator project reference Actor released")
				return
			}
			select {
			case <-cleanup.Done():
				t.Errorf("confirm operator Actor removal: %v", err)
				return
			case <-time.After(250 * time.Millisecond):
			}
		}
	}()
	if _, err := e2e.ResumeActorAwaitCapacity(t, ctx, clients, &ateapipb.ResumeActorRequest{Actor: ref.ToObjectRef()}); err != nil {
		t.Fatal("boot Actor from the registered operator template:", err)
	}
	router, err := e2e.NewRouterClient(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer router.Close()
	response, err := router.Get(ctx, ref, "/readyz")
	if err != nil {
		t.Fatal("reach operator reader Guest:", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("operator reader Guest readiness returned HTTP %d", response.StatusCode)
	}
	t.Logf("operator project reference API registered template=%s actor=%s image=%s", templateUID,
		actor.GetMetadata().GetUid(), env["AX_OPERATOR_FIXTURE_IMAGE"])
}
