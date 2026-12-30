package demo

import (
	"bytes"
	"context"
	"encoding/json"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/internal/resources"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestSubstratePlaywright(t *testing.T) {
	image := os.Getenv("SUBSTRATE_PLAYWRIGHT_FIXTURE_IMAGE")
	marker := os.Getenv("FIXTURE_MARKER")
	if e2e.KubeContext != "kind-substrate-playwright" ||
		!regexp.MustCompile(`^localhost:5001/substrate-playwright@sha256:[a-f0-9]{64}$`).MatchString(image) ||
		!regexp.MustCompile(`^substrate-playwright-[0-9]+-[0-9]+$`).MatchString(marker) {
		t.Fatal("requires the disposable Kind cluster and its immutable Playwright fixture")
	}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	ns := e2e.CreateNamespace(t)
	template := e2e.CreateSubstrateCounterTemplate(ctx, t, clients, ns.Name, e2e.SubstrateTemplateOptions{
		Atespace: demoAtespace, Name: "playwright-" + ns.Name, PoolName: "playwright", PoolReplicas: 1,
		Labels:          map[string]string{"demo": ns.Name},
		SnapshotsConfig: &ateapipb.SnapshotsConfig{StorageLocation: "gs://ate-snapshots/playwright-" + ns.Name},
		Modify: func(template *ateapipb.ActorTemplate) {
			if template.GetSandboxConfig().GetSandboxClass() != ateapipb.SandboxClass_SANDBOX_CLASS_GVISOR {
				t.Fatal("expected a gVisor template")
			}
			for _, limit := range template.GetResources().GetLimits() {
				if limit.GetName() == "memory" {
					limit.Quantity = "1024Mi"
				}
			}
			template.Volumes = nil
			template.Containers = []*ateapipb.Container{{
				Name: "proof", Image: image,
				Env: []*ateapipb.EnvVar{{Name: "FIXTURE_MARKER", Value: marker}},
				// Use the owner launcher's UID/GID and chown capabilities. The
				// harness also reads the private command file as the test Runner.
				SecurityContext: &ateapipb.SecurityContext{Capabilities: &ateapipb.Capabilities{
					Drop: []string{"ALL"},
					Add:  []string{"CHOWN", "SETGID", "SETUID", "DAC_OVERRIDE", "KILL", "NET_BIND_SERVICE"},
				}},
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
	if _, err := api.ResumeActor(ctx, &ateapipb.ResumeActorRequest{Actor: ref.ToObjectRef()}); err != nil {
		t.Fatalf("resume browser actor: %v", err)
	}
	running, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()})
	placement := running.GetStatus().GetWorkerAssignment()
	if err != nil || running.GetMetadata().GetUid() != actor.GetMetadata().GetUid() ||
		running.GetStatus().GetState() != ateapipb.ActorState_ACTOR_STATE_RUNNING ||
		placement.GetWorkerNamespace() != ns.Name || placement.GetWorkerPool() != "playwright" || placement.GetWorkerPodUid() == "" {
		t.Fatal("browser actor did not reach ready on the dedicated worker")
	}

	router, err := e2e.NewRouterClient(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer router.Close()
	// The host test and the running Guest exchange only the synthetic public
	// binding and signed message. Keep both outside the uploaded receipts.
	dir := os.Getenv("PREVIEW_PAIR_DIR")
	if dir == "" {
		t.Fatal("missing paired browser test directory")
	}
	post := func(path string, body []byte) []byte {
		for {
			response, err := router.PostJSON(ctx, ref, path, body)
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(io.LimitReader(response.Body, 8192))
			response.Body.Close()
			if err != nil || (response.StatusCode != 200 && response.StatusCode != 202) {
				t.Fatalf("live browser fixture %s: HTTP %d", path, response.StatusCode)
			}
			if response.StatusCode == 200 {
				return data
			}
			time.Sleep(500 * time.Millisecond)
		}
	}
	publish := func(name string, body []byte) {
		if err := os.WriteFile(filepath.Join(dir, name), body, 0600); err != nil {
			t.Fatal(err)
		}
	}
	await := func(name string) []byte {
		for {
			if data, err := os.ReadFile(filepath.Join(dir, name)); err == nil && json.Valid(data) {
				return data
			}
			select {
			case <-ctx.Done():
				t.Fatalf("timed out waiting for %s", name)
			case <-time.After(500 * time.Millisecond):
			}
		}
	}
	identity, err := json.Marshal(map[string]any{
		"actor": map[string]string{"atespace": ref.Atespace, "name": ref.Name, "uid": actor.GetMetadata().GetUid()},
		"manager": json.RawMessage(post("/manager", []byte("{}"))),
	})
	if err != nil {
		t.Fatal(err)
	}
	publish("identity.json", identity)
	publish("report.json", post("/live", await("binding.json")))
	post("/received", await("received.json"))

	var proof struct {
		Marker     string
		Layout     string
		PNG        []byte
		Preview    []byte
		Video      []byte
		API        json.RawMessage
		Profile    json.RawMessage
		AfterClose json.RawMessage
	}
	for {
		response, err := router.PostJSON(ctx, ref, "/result", []byte("{}"))
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(io.LimitReader(response.Body, 12<<20))
		response.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if response.StatusCode == 202 {
			time.Sleep(time.Second)
			continue
		}
		if response.StatusCode == 502 && len(body) < 320 {
			t.Fatalf("Playwright Guest failed at %s", body)
		}
		if response.StatusCode != 200 || json.Unmarshal(body, &proof) != nil || proof.Marker != marker {
			t.Fatalf("unexpected Playwright proof: HTTP %d", response.StatusCode)
		}
		break
	}
	t.Logf("launcher %s", proof.Layout)
	decoded, err := png.Decode(bytes.NewReader(proof.PNG))
	if err != nil || decoded.Bounds().Dx() != 96 || decoded.Bounds().Dy() != 64 {
		t.Fatal("missing element screenshot")
	}
	r, g, b, a := decoded.At(90, 60).RGBA()
	if r>>8 != 0x12 || g>>8 != 0x57 || b>>8 != 0xb0 || a>>8 != 0xff {
		t.Fatal("screenshot does not match the rendered test page")
	}
	frame, err := jpeg.Decode(bytes.NewReader(proof.Preview))
	if err != nil || frame.Bounds().Dx() != 1280 || frame.Bounds().Dy() != 720 {
		t.Fatal("missing task preview")
	}
	r, g, b, _ = frame.At(160, 40).RGBA()
	if r>>8 > 12 || g>>8 > 12 || b>>8 > 12 {
		t.Fatal("password control was not masked")
	}
	_, g, b, _ = frame.At(48, 32).RGBA()
	if b>>8 < 150 || g>>8 < 60 {
		t.Fatal("missing visible blue element in the preview")
	}
	for file, contents := range map[string][]byte{
		"substrate-test-api.json": proof.API,
		"element.png": proof.PNG, "preview.jpg": proof.Preview, "session.webm": proof.Video,
	} {
		if err := os.WriteFile(filepath.Join(os.Getenv("PLAYWRIGHT_RECEIPT_DIR"), file), contents, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref.ToObjectRef(), AnyState: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()}); status.Code(err) != codes.NotFound {
		t.Fatalf("actor deletion not confirmed: %v", err)
	}
	limits := make(map[string]string)
	for _, limit := range template.GetResources().GetLimits() {
		limits[limit.GetName()] = limit.GetQuantity()
	}
	receipt, err := json.Marshal(map[string]any{
		"profile": proof.Profile, "afterClose": proof.AfterClose, "templateLimits": limits,
		"actorRemoved": true, "workerCgroup": "unmeasured",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(os.Getenv("PLAYWRIGHT_RECEIPT_DIR"), "substrate-pressure.json"), receipt, 0600); err != nil {
		t.Fatal(err)
	}
	var profile struct{ Passed bool }
	if json.Unmarshal(proof.Profile, &profile) != nil || !profile.Passed || limits["memory"] == "" {
		t.Fatal("mixed workload or recovery failed, see substrate-pressure.json")
	}
	t.Logf("playwright actor=%s worker_pod=%s png=%d jpeg=%d webm=%d browser=closed actor=removed",
		actor.GetMetadata().GetUid(), placement.GetWorkerPodUid(), len(proof.PNG), len(proof.Preview), len(proof.Video))
}
