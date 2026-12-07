package combinedvolumes

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
)

func TestOperatorProjectProfileWorker(t *testing.T) {
	testOperatorProjectReferenceTemplate(t, func(ctx context.Context, clients *e2e.Clients, namespace string, template *ateapipb.ActorTemplate) {
		allowReferencePreparerRouter(ctx, t, clients, namespace, probeName)
		metadata := template.GetMetadata()
		command := exec.CommandContext(ctx, "pnpm", "exec", "tsx", "fixtures/ax-reference-index/profile-worker.mts")
		command.Dir = os.Getenv("GITHUB_WORKSPACE")
		command.Env = append(os.Environ(), "AX_ATESPACE="+metadata.GetAtespace(),
			"AX_PROFILE_TEMPLATE_NAME="+metadata.GetName(), "AX_PROFILE_TEMPLATE_UID="+metadata.GetUid())
		output, err := command.CombinedOutput()
		t.Logf("%s", output)
		if err != nil || !strings.Contains(string(output), "AX project tasks used the pinned commit, saved both results and released both Actors") {
			t.Fatalf("ordinary project Worker did not produce its acceptance receipt: %v", err)
		}
	})
}
