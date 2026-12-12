package demo

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image/png"
	"io"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/internal/resources"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestSubstrateSeleniumScreenshot(t *testing.T) {
	image := os.Getenv("SUBSTRATE_SELENIUM_FIXTURE_IMAGE")
	marker := os.Getenv("FIXTURE_MARKER")
	broker, brokerErr := netip.ParseAddr(os.Getenv("SUBSTRATE_SELENIUM_BROKER_IP"))
	primaryGrant, otherGrant := os.Getenv("SUBSTRATE_SELENIUM_PRIMARY_GRANT"), os.Getenv("SUBSTRATE_SELENIUM_OTHER_GRANT")
	validGrant := regexp.MustCompile(`^[a-f0-9]{48}$`)
	grid, err := netip.ParseAddr(os.Getenv("SUBSTRATE_SELENIUM_GRID_IP"))
	if e2e.KubeContext != "kind-substrate-selenium" || err != nil || !grid.Is4() || !grid.IsPrivate() ||
		brokerErr != nil || !broker.Is4() || !broker.IsPrivate() || broker == grid ||
		!validGrant.MatchString(primaryGrant) || !validGrant.MatchString(otherGrant) || primaryGrant == otherGrant ||
		!regexp.MustCompile(`^localhost:5001/substrate-selenium@sha256:[a-f0-9]{64}$`).MatchString(image) ||
		!regexp.MustCompile(`^substrate-selenium-[0-9]+-[0-9]+$`).MatchString(marker) {
		t.Fatal("requires the disposable Kind cluster, immutable fixture and its private Grid address")
	}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	ns := e2e.CreateNamespace(t)
	template := e2e.CreateSubstrateCounterTemplate(ctx, t, clients, ns.Name, e2e.SubstrateTemplateOptions{
		Atespace: demoAtespace, Name: "selenium-" + ns.Name, PoolName: "selenium", PoolReplicas: 1,
		Labels:          map[string]string{"demo": ns.Name},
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
					{Name: "SELENIUM_REMOTE_URL", Value: "http://" + broker.String() + ":4444/" + primaryGrant + "/wd/hub"},
					{Name: "GRID_DIRECT_URL", Value: "http://" + grid.String() + ":4444/wd/hub"},
					{Name: "OTHER_TASK_GRANT", Value: otherGrant},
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
	e2e.EnsureEgressPolicy(t, ctx, clients, ref.ToObjectRef(), e2e.EgressAllowCIDRs(broker.String()+"/32"))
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
	ended := false
	defer func() {
		if ended {
			return
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if response, err := router.PostJSON(cleanup, ref, "/end", []byte("{}")); err == nil {
			response.Body.Close()
		}
	}()
	response, err := router.PostJSON(ctx, ref, "/screenshot", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 128*1024))
	response.Body.Close()
	if err != nil || response.StatusCode != 200 || response.Header.Get("Content-Type") != "image/png" ||
		response.Header.Get("X-Fixture-Marker") != marker ||
		response.Header.Get("X-Fixture-Grid-Access") != "broker-only" ||
		response.Header.Get("X-Fixture-Foreign-Delete") != "denied" {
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
	if err := os.WriteFile(os.Getenv("SUBSTRATE_SELENIUM_SCREENSHOT"), body, 0600); err != nil {
		t.Fatal(err)
	}
	session := response.Header.Get("X-Fixture-Session")
	if !regexp.MustCompile(`^[a-f0-9]{32}$`).MatchString(session) {
		t.Fatal("missing exact screenshot session identifier")
	}
	video := filepath.Join(os.Getenv("SUBSTRATE_SELENIUM_VIDEO_DIR"), session+".mp4")
	videoCtx, cancelVideo := context.WithTimeout(ctx, 45*time.Second)
	defer cancelVideo()
	if err := waitForRecordingFile(videoCtx, video, false); err != nil {
		t.Fatal("recorder did not write this session's MP4 before end:", err)
	}
	t.Logf("selenium-recording-started session=%s", session)
	endResponse, err := router.PostJSON(ctx, ref, "/end", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	endResponse.Body.Close()
	if endResponse.StatusCode != 200 || endResponse.Header.Get("X-Fixture-Session") != session {
		t.Fatal("Guest did not confirm WebDriver teardown for the recorded session")
	}
	ended = true
	finalCtx, cancelFinal := context.WithTimeout(ctx, 40*time.Second)
	defer cancelFinal()
	if err := waitForRecordingFile(finalCtx, video, true); err != nil {
		t.Fatal("recorder did not finalize this session's MP4:", err)
	}
	ffmpeg := exec.CommandContext(finalCtx, "ffmpeg", "-v", "error", "-xerror", "-i", video, "-map", "0:v:0", "-f", "null", "-")
	if output, err := ffmpeg.CombinedOutput(); err != nil {
		t.Fatalf("recorded frames did not decode: %v (%s)", err, output)
	}
	if err := os.Rename(video, os.Getenv("SUBSTRATE_SELENIUM_RECORDING")); err != nil {
		t.Fatal(err)
	}
	t.Logf("selenium-recording-finalized session=%s decoded=true", session)
	if _, err := api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref.ToObjectRef(), AnyState: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()}); status.Code(err) != codes.NotFound {
		t.Fatalf("actor deletion not confirmed: %v", err)
	}
	t.Logf("selenium-screenshot actor=%s worker_pod=%s width=96 height=64 bytes=%d browser=closed actor=removed",
		actor.GetMetadata().GetUid(), placement.GetWorkerPodUid(), len(body))
}

func waitForRecordingFile(ctx context.Context, video string, finalized bool) error {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	var last error
	for {
		info, err := os.Lstat(video)
		if err == nil && info.Mode().IsRegular() && info.Size() > 256 {
			if !finalized {
				return nil
			}
			probe := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0",
				"-show_entries", "stream=codec_name,nb_read_frames,width,height", "-of", "json", video)
			output, err := probe.CombinedOutput()
			if err != nil {
				last = fmt.Errorf("ffprobe: %w (%s)", err, bytes.TrimSpace(output))
			}
			var receipt struct {
				Streams []struct {
					Codec  string `json:"codec_name"`
					Frames string `json:"nb_read_frames"`
					Width  int
					Height int
				}
			}
			if err == nil && json.Unmarshal(output, &receipt) == nil && len(receipt.Streams) == 1 {
				stream := receipt.Streams[0]
				frames, err := strconv.Atoi(stream.Frames)
				if stream.Codec != "" && stream.Width > 0 && stream.Height > 0 && err == nil && frames > 0 {
					return nil
				}
				last = fmt.Errorf("ffprobe reported no decodable video stream: %s", bytes.TrimSpace(output))
			}
		}
		select {
		case <-ctx.Done():
			if last != nil {
				return last
			}
			return ctx.Err()
		case <-ticker.C:
		}
	}
}
