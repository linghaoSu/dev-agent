package demo

import (
	"bytes"
	"context"
	"image/png"
	"io"
	"net/netip"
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

func TestAXSeleniumScreenshot(t *testing.T) {
	image := os.Getenv("AX_SELENIUM_FIXTURE_IMAGE")
	marker := os.Getenv("FIXTURE_MARKER")
	grid, err := netip.ParseAddr(os.Getenv("AX_SELENIUM_GRID_IP"))
	if e2e.KubeContext != "kind-ax-selenium" || err != nil || !grid.Is4() || !grid.IsPrivate() ||
		!regexp.MustCompile(`^localhost:5001/ax-selenium@sha256:[a-f0-9]{64}$`).MatchString(image) ||
		!regexp.MustCompile(`^ax-selenium-[0-9]+-[0-9]+$`).MatchString(marker) {
		t.Fatal("requires the disposable Kind cluster, immutable fixture and its private Grid address")
	}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	ns := e2e.CreateNamespace(t)
	template := e2e.CreateSubstrateCounterTemplate(ctx, t, clients, ns.Name, e2e.SubstrateTemplateOptions{
		Atespace: demoAtespace, Name: "selenium-" + ns.Name, PoolName: "selenium", PoolReplicas: 1,
		Labels: map[string]string{"demo": ns.Name},
		SnapshotsConfig: &ateapipb.SnapshotsConfig{StorageLocation: "gs://ate-snapshots/selenium-" + ns.Name},
		Modify: func(template *ateapipb.ActorTemplate) {
			if template.GetSandboxConfig().GetSandboxClass() != ateapipb.SandboxClass_SANDBOX_CLASS_GVISOR {
				t.Fatal("expected a gVisor template")
			}
			template.Volumes = nil
			template.Containers = []*ateapipb.Container{{
				Name: "screenshot", Image: image,
				Env: []*ateapipb.EnvVar{
					{Name: "FIXTURE_MARKER", Value: marker},
					{Name: "SELENIUM_REMOTE_URL", Value: "http://" + grid.String() + ":4444/wd/hub"},
				},
				Readyz: &ateapipb.ContainerReadyz{
					HttpGet: &ateapipb.HTTPGetAction{Port: 80, Path: "/readyz"}, TimeoutSeconds: 30,
				},
			}}
		},
	})
	ref := resources.ActorRef{Atespace: demoAtespace, Name: "browser-" + ns.Name}
	actor, err := api.CreateActor(ctx, &ateapipb.CreateActorRequest{Actor: &ateapipb.Actor{
		Metadata: &ateapipb.ResourceMetadata{Atespace: ref.Atespace, Name: ref.Name}, ActorTemplate: e2e.TemplateRef(template),
	}})
	if err != nil {
		t.Fatalf("create browser actor: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		_, _ = api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref.ToObjectRef(), AnyState: true})
	})
	e2e.EnsureEgressPolicy(t, ctx, clients, ref.ToObjectRef(), e2e.EgressAllowCIDRs(grid.String()+"/32"))
	if _, err := api.ResumeActor(ctx, &ateapipb.ResumeActorRequest{Actor: ref.ToObjectRef()}); err != nil {
		t.Fatalf("resume browser actor: %v", err)
	}
	running, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()})
	placement := running.GetStatus().GetWorkerAssignment()
	if err != nil || running.GetMetadata().GetUid() != actor.GetMetadata().GetUid() ||
		running.GetStatus().GetState() != ateapipb.ActorState_ACTOR_STATE_RUNNING ||
		placement.GetWorkerNamespace() != ns.Name || placement.GetWorkerPool() != "selenium" || placement.GetWorkerPodUid() == "" {
		t.Fatal("browser actor did not reach ready on the dedicated worker")
	}

	router, err := e2e.NewRouterClient(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer router.Close()
	response, err := router.PostJSON(ctx, ref, "/screenshot", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 128*1024))
	response.Body.Close()
	if err != nil || response.StatusCode != 200 || response.Header.Get("Content-Type") != "image/png" ||
		response.Header.Get("X-Fixture-Marker") != marker {
		if response.StatusCode == 502 && len(body) < 100 {
			t.Fatalf("Guest fixture HTTP 502: %s", body)
		}
		t.Fatalf("unexpected Guest screenshot response: HTTP %d", response.StatusCode)
	}
	decoded, err := png.Decode(bytes.NewReader(body))
	if err != nil || decoded.Bounds().Dx() != 96 || decoded.Bounds().Dy() != 64 {
		t.Fatal("fixture response is not the expected browser element PNG")
	}
	r, g, b, a := decoded.At(90, 60).RGBA()
	if r>>8 != 0x12 || g>>8 != 0x57 || b>>8 != 0xb0 || a>>8 != 0xff {
		t.Fatal("screenshot does not match the rendered test page")
	}
	if err := os.WriteFile(os.Getenv("AX_SELENIUM_SCREENSHOT"), body, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref.ToObjectRef(), AnyState: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()}); status.Code(err) != codes.NotFound {
		t.Fatalf("actor deletion not confirmed: %v", err)
	}
	t.Logf("selenium-screenshot actor=%s worker_pod=%s width=96 height=64 bytes=%d browser=closed actor=removed",
		actor.GetMetadata().GetUid(), placement.GetWorkerPodUid(), len(body))
}
