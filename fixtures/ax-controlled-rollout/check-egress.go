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
	initialize := len(os.Args) == 2 && os.Args[1] == "--initialize"
	if os.Getenv("GITHUB_ACTIONS") != "true" || os.Getenv("KUBECTL_CONTEXT") != "kind-ax-data-cache" ||
		(!initialize && (len(os.Args) != 3 || !regexp.MustCompile(`^[a-z0-9-]{1,63}$`).MatchString(os.Args[1]))) {
		return fmt.Errorf("an isolated fixture operation is required")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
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
	ref := &ateapipb.ObjectRef{Atespace: namespace, Name: os.Args[1]}
	actor, err := client.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref})
	if err != nil || actor.GetMetadata().GetUid() != os.Args[2] || actor.GetMetadata().GetAtespace() != namespace {
		return fmt.Errorf("isolated Actor identity differs from the Worker receipt")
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

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
