package main

import (
	"context"
	"fmt"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"time"

	"github.com/agent-substrate/substrate/internal/ateclient"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
)

const namespace = "ax-controlled-rollout"

func run() error {
	args := os.Args[1:]
	initialize := len(args) == 1 && args[0] == "--initialize"
	waitGolden := len(args) == 4 && args[0] == "--wait-golden"
	budget := 20 * time.Second
	if waitGolden {
		var err error
		budget, err = time.ParseDuration(args[3])
		if err != nil || budget <= 0 || !regexp.MustCompile(`^observe-[a-f0-9]{32}$`).MatchString(args[1]) {
			return fmt.Errorf("an exact observation Actor and a positive wait budget are required")
		}
		args = args[1:3]
	}
	if os.Getenv("GITHUB_ACTIONS") != "true" || os.Getenv("KUBECTL_CONTEXT") != "kind-ax-data-cache" ||
		(!initialize && (len(args) != 2 || !regexp.MustCompile(`^[a-z0-9-]{1,63}$`).MatchString(args[0]))) {
		return fmt.Errorf("an isolated fixture operation is required")
	}

	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	client, err := ateclient.NewClient(ctx, os.Getenv("KUBECONFIG"), "kind-ax-data-cache", "", os.Getenv("AX_SUBSTRATE_TOKEN_FILE"), false)
	if err != nil {
		return fmt.Errorf("isolated Substrate client setup failed")
	}
	defer client.Close()
	if initialize {
		space, err := client.CreateAtespace(ctx, &ateapipb.CreateAtespaceRequest{
			Atespace: &ateapipb.Atespace{Metadata: &ateapipb.ResourceMetadata{Name: namespace}},
		})
		if err != nil || space.GetMetadata().GetName() != namespace {
			return fmt.Errorf("could not create the Atespace in the disposable control plane")
		}
		return nil
	}
	ref := &ateapipb.ObjectRef{Atespace: namespace, Name: args[0]}
	actor, err := client.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref})
	if err != nil || actor.GetMetadata().GetUid() != args[1] || actor.GetMetadata().GetAtespace() != namespace {
		return fmt.Errorf("isolated Actor identity differs from the Worker receipt")
	}
	if waitGolden {
		return waitForGoldenRestore(ctx, client, actor)
	}
	policy, err := client.GetActorEgressPolicy(ctx, &ateapipb.GetActorEgressPolicyRequest{Actor: ref})
	if err != nil || policy.GetMetadata().GetAtespace() != namespace || policy.GetMetadata().GetName() != "default" ||
		len(policy.GetRules()) != 2 {
		return fmt.Errorf("did not read both Actor egress rules for the expected fixture scope")
	}
	prefix := os.Getenv("FIXTURE_PROXY_SERVICE_CIDR")
	parsed, err := netip.ParsePrefix(prefix)
	if err != nil || !parsed.Addr().Is4() || parsed.Bits() != 32 || parsed.String() != prefix {
		return fmt.Errorf("did not receive a single disposable proxy Service address")
	}
	hosts, addresses := policy.GetRules()[0], policy.GetRules()[1]
	if hosts.GetAll() != nil || hosts.GetCidrs() != nil || len(hosts.ProtoReflect().GetUnknown()) != 0 ||
		!slices.Equal(hosts.GetHostnames().GetPatterns(), []string{"git-fixture.ax-controlled-rollout.svc.cluster.local"}) ||
		addresses.GetAll() != nil || addresses.GetHostnames() != nil || len(addresses.ProtoReflect().GetUnknown()) != 0 ||
		!slices.Equal(addresses.GetCidrs().GetCidrs(), []string{prefix}) {
		return fmt.Errorf("Actor egress permits a destination outside the fixture")
	}
	return nil
}

func waitForGoldenRestore(ctx context.Context, client ateapipb.ControlClient, actor *ateapipb.Actor) error {
	ref := actor.GetActorTemplate()
	state := actor.GetStatus()
	uid := state.GetCurrentActorTemplateUid()
	if ref.GetAtespace() != namespace || ref.GetName() == "" || uid == "" || state.GetState() != ateapipb.ActorState_ACTOR_STATE_SUSPENDED {
		return fmt.Errorf("the observation Actor is missing its suspended template binding")
	}
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	waited := false
	for {
		template, err := client.GetActorTemplate(ctx, &ateapipb.GetActorTemplateRequest{ActorTemplate: ref})
		if err != nil || template.GetMetadata().GetUid() != uid {
			return fmt.Errorf("could not confirm the observation Actor's template identity")
		}
		snapshots := template.GetSnapshotsConfig()
		scope := state.GetExternalSnapshot().GetContentScope()
		if state.GetLocalSnapshotInfo() != nil {
			scope = snapshots.GetOnPause()
		}
		if scope != ateapipb.SnapshotContentScope_SNAPSHOT_CONTENT_SCOPE_DATA ||
			snapshots.GetOnResume().GetFromData() != ateapipb.ResumeSource_RESUME_SOURCE_GOLDEN {
			return nil
		}
		golden := template.GetStatus().GetGoldenSnapshotStatus()
		if golden.GetErrorMessage() != "" {
			return fmt.Errorf("Golden snapshot generation failed for the observation Actor's template")
		}
		if tagRef := golden.GetGoldenTag(); tagRef != nil {
			tag, err := client.GetTag(ctx, &ateapipb.GetTagRequest{Tag: tagRef})
			snapshot := tag.GetStatus().GetSnapshot()
			scope := snapshot.GetContentScope()
			if err != nil || tag.GetStatus().GetActorTemplateUid() != uid || snapshot.GetSnapshotUri() == "" ||
				(scope != ateapipb.SnapshotContentScope_SNAPSHOT_CONTENT_SCOPE_FULL &&
					scope != ateapipb.SnapshotContentScope_SNAPSHOT_CONTENT_SCOPE_UNSPECIFIED) {
				return fmt.Errorf("the observation Actor's GoldenTag is incomplete or belongs to another template")
			}
			fmt.Printf("Controlled rollout preflight: exact template GoldenTag ready for Data restore (waited=%t)\n", waited)
			return nil
		}
		waited = true
		select {
		case <-ctx.Done():
			return fmt.Errorf("the observation Actor's template did not publish its GoldenTag within the restore budget")
		case <-ticker.C:
		}
	}
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
