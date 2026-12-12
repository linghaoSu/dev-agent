// This fixture runs only in the disposable GitHub-hosted Substrate cluster.
package demo

import (
	"context"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestWorkerImageCachePrewarm(t *testing.T) {
	image := os.Getenv("SUBSTRATE_CACHE_FIXTURE_IMAGE")
	origin := os.Getenv("SUBSTRATE_CACHE_ORIGIN_IMAGE")
	if e2e.KubeContext != "kind-substrate-image-cache" || !regexp.MustCompile(`^localhost:5001/substrate-cache-probe@sha256:[0-9a-f]{64}$`).MatchString(image) {
		t.Fatal("image-cache fixture requires its own Kind context and local immutable image")
	}
	_, digest, _ := strings.Cut(image, "@")
	if origin != "substrate-cache-origin.invalid:5000/substrate-cache-probe@"+digest {
		t.Fatal("origin and mirror must use different fixture hosts and the same top-level digest")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Minute)
	defer cancel()
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	ns := e2e.CreateNamespace(t)
	const pool = "image-cache-probe"
	bucket := os.Getenv("BUCKET_NAME")
	if bucket != "ate-snapshots" {
		t.Fatal("unexpected fixture snapshot bucket")
	}
	template := e2e.CreateSubstrateCounterTemplate(ctx, t, clients, ns.Name, e2e.SubstrateTemplateOptions{
		Atespace: demoAtespace, Name: pool + "-" + ns.Name, PoolName: pool, PoolReplicas: 1,
		Labels: map[string]string{"demo": ns.Name},
		SnapshotsConfig: &ateapipb.SnapshotsConfig{
			StorageLocation: "gs://" + bucket + "/" + pool + "-" + ns.Name,
			OnCommit:        ateapipb.SnapshotContentScope_SNAPSHOT_CONTENT_SCOPE_DATA,
			OnPause:         ateapipb.SnapshotContentScope_SNAPSHOT_CONTENT_SCOPE_DATA,
			OnResume:        &ateapipb.OnResumeConfig{FromData: ateapipb.ResumeSource_RESUME_SOURCE_COLD_BOOT},
		},
		Modify: func(tmpl *ateapipb.ActorTemplate) {
			tmpl.Containers = []*ateapipb.Container{{Name: "cache-probe", Image: image}}
			tmpl.Volumes = nil
		},
	})
	templateRef := e2e.TemplateRef(template)
	ready, err := api.GetActorTemplate(ctx, &ateapipb.GetActorTemplateRequest{ActorTemplate: templateRef})
	if err != nil {
		t.Fatal("cannot read completed fixture template:", status.Code(err))
	}
	golden := ready.GetStatus().GetGoldenSnapshotStatus().GetGoldenTag()
	if golden == nil || ready.GetMetadata().GetUid() != template.GetMetadata().GetUid() ||
		ready.GetSandboxConfig().GetSandboxClass() != ateapipb.SandboxClass_SANDBOX_CLASS_GVISOR {
		t.Fatal("fixture golden or gVisor identity is missing")
	}
	tag, err := api.GetTag(ctx, &ateapipb.GetTagRequest{Tag: golden})
	if err != nil || tag.GetStatus().GetActorTemplateUid() != template.GetMetadata().GetUid() ||
		tag.GetStatus().GetSourceActorUid() == "" || tag.GetStatus().GetSnapshot().GetSnapshotUri() == "" {
		t.Fatal("golden receipt does not match this template")
	}
	t.Logf("mirror golden confirmed: template=%s source_actor=%s tag=%s",
		template.GetMetadata().GetUid(), tag.GetStatus().GetSourceActorUid(), tag.GetMetadata().GetUid())

	workers, err := api.ListWorkers(ctx, &ateapipb.ListWorkersRequest{PageSize: 100})
	if err != nil || workers.GetNextPageToken() != "" {
		t.Fatal("fixture cannot establish its worker identity")
	}
	var worker *ateapipb.Worker
	for _, candidate := range workers.GetWorkers() {
		if candidate.GetWorkerNamespace() != ns.Name || candidate.GetWorkerPool() != pool {
			continue
		}
		if worker != nil {
			t.Fatal("fixture pool has more than one worker")
		}
		worker = candidate
	}
	if worker.GetMetadata().GetUid() == "" || worker.GetNodeName() == "" || worker.GetWorkerPodUid() == "" {
		t.Fatal("fixture pool has no complete worker identity")
	}
	workerRef := &ateapipb.ObjectRef{Name: worker.GetMetadata().GetName()}
	assertFree := func() {
		t.Helper()
		claims, err := api.ListWorkerActorAssignments(ctx, &ateapipb.ListWorkerActorAssignmentsRequest{Worker: workerRef})
		if err != nil || len(claims.GetActorAssignments()) != 0 || claims.GetNextPageToken() != "" {
			t.Fatal("fixture worker is not empty:", status.Code(err))
		}
	}
	assertFree()
	cold := fixtureCacheLog(t, ctx, clients, worker.GetNodeName(), digest, origin)
	if cold.miss != 1 || cold.pulled != 1 || cold.hit != 0 {
		t.Fatalf("missing unique cold pull receipt: %+v", cold)
	}

	// Re-use the exact pool selector and runtime. The origin template builds
	// its own Golden; take a new log baseline only after that phase is over.
	originSpec := proto.CloneOf(template)
	originSpec.Metadata = &ateapipb.ResourceMetadata{Atespace: demoAtespace, Name: "origin-" + ns.Name}
	originSpec.Status = nil
	originSpec.Containers[0].Image = origin
	originSpec.SnapshotsConfig.StorageLocation += "-origin"
	originTemplate, err := api.CreateActorTemplate(ctx, &ateapipb.CreateActorTemplateRequest{ActorTemplate: originSpec})
	if err != nil {
		t.Fatal("origin template create failed:", status.Code(err))
	}
	originTemplateRef := e2e.TemplateRef(originTemplate)
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), time.Minute)
		defer stop()
		_, _ = api.DeleteActorTemplate(cleanup, &ateapipb.DeleteActorTemplateRequest{ActorTemplate: originTemplateRef})
	})
	// Create the fresh Actor before the template's Golden exists. Creation
	// freezes its initial snapshot selection, so a later Golden cannot turn
	// the user's launch into a snapshot restore.
	ref := &ateapipb.ObjectRef{Atespace: demoAtespace, Name: "warm-" + ns.Name}
	created, err := api.CreateActor(ctx, &ateapipb.CreateActorRequest{Actor: &ateapipb.Actor{
		Metadata: &ateapipb.ResourceMetadata{Atespace: ref.Atespace, Name: ref.Name}, ActorTemplate: originTemplateRef,
	}})
	if err != nil {
		t.Fatal("warm actor create failed:", status.Code(err))
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), time.Minute)
		defer stop()
		_, _ = api.DeleteActor(cleanup, &ateapipb.DeleteActorRequest{Actor: ref, AnyState: true})
	})
	if created.GetMetadata().GetUid() == "" || created.GetStatus().GetExternalSnapshot() != nil || created.GetSourceTag() != nil {
		t.Fatal("fresh Actor inherited a snapshot")
	}
	e2e.WaitForSubstrateTemplateReady(ctx, t, clients, originTemplateRef.Atespace, originTemplateRef.Name)
	originReady, err := api.GetActorTemplate(ctx, &ateapipb.GetActorTemplateRequest{ActorTemplate: originTemplateRef})
	if err != nil || len(originReady.GetContainers()) != 1 || originReady.GetContainers()[0].GetImage() != origin {
		t.Fatal("origin template did not retain its different registry reference")
	}
	originGolden := originReady.GetStatus().GetGoldenSnapshotStatus().GetGoldenTag()
	originTag, err := api.GetTag(ctx, &ateapipb.GetTagRequest{Tag: originGolden})
	if err != nil || originTag.GetStatus().GetActorTemplateUid() != originTemplate.GetMetadata().GetUid() ||
		originTag.GetStatus().GetSourceActorUid() == "" || originTag.GetStatus().GetSnapshot().GetSnapshotUri() == "" ||
		originTag.GetStatus().GetSnapshot().GetContentScope() != ateapipb.SnapshotContentScope_SNAPSHOT_CONTENT_SCOPE_FULL {
		t.Fatal("origin golden receipt does not match the second template")
	}
	t.Logf("origin golden confirmed separately: tag=%s", originTag.GetMetadata().GetUid())
	assertFree()
	before := fixtureCacheLog(t, ctx, clients, worker.GetNodeName(), digest, origin)
	if before.podUID != cold.podUID || before.miss != cold.miss || before.pulled != cold.pulled ||
		before.hit != cold.hit+1 || before.originHit != cold.originHit+1 {
		t.Fatalf("origin Golden did not independently hit the mirror-warmed cache: cold=%+v before=%+v", cold, before)
	}

	// No retry: scheduler backpressure and a failed launch are different from a cache hit.
	if _, err := api.ResumeActor(ctx, &ateapipb.ResumeActorRequest{Actor: ref}); err != nil {
		t.Fatal("fixture warm resume failed:", status.Code(err))
	}
	running, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref})
	assignment := running.GetStatus().GetWorkerAssignment()
	if err != nil || running.GetStatus().GetState() != ateapipb.ActorState_ACTOR_STATE_RUNNING ||
		running.GetStatus().GetCurrentActorTemplateUid() != originTemplate.GetMetadata().GetUid() ||
		running.GetMetadata().GetUid() != created.GetMetadata().GetUid() || running.GetSourceTag() != nil ||
		running.GetStatus().GetExternalSnapshot() != nil ||
		originReady.GetSnapshotsConfig().GetOnResume().GetFromData() != ateapipb.ResumeSource_RESUME_SOURCE_COLD_BOOT ||
		assignment.GetNodeName() != worker.GetNodeName() || assignment.GetWorker().GetName() != workerRef.Name ||
		assignment.GetWorkerPodUid() != worker.GetWorkerPodUid() {
		t.Fatal("warm actor did not run on the prewarm worker")
	}
	after := fixtureCacheLog(t, ctx, clients, worker.GetNodeName(), digest, origin)
	if after.podUID != before.podUID || after.miss != before.miss || after.pulled != before.pulled ||
		after.hit != before.hit+1 || after.originHit != before.originHit+1 {
		t.Fatalf("warm launch did not record one cache hit: before=%+v after=%+v", before, after)
	}
	if _, err := api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref, AnyState: true}); err != nil {
		t.Fatal("fixture actor cleanup failed:", status.Code(err))
	}
	if _, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref}); status.Code(err) != codes.NotFound {
		t.Fatal("fixture actor still exists after cleanup:", status.Code(err))
	}
	assertFree()
	for _, item := range []struct{ template, golden *ateapipb.ObjectRef }{
		{templateRef, golden}, {originTemplateRef, originGolden},
	} {
		if _, err := api.DeleteActorTemplate(ctx, &ateapipb.DeleteActorTemplateRequest{ActorTemplate: item.template}); err != nil {
			t.Fatal("fixture template cleanup failed:", status.Code(err))
		}
		if _, err := api.GetActorTemplate(ctx, &ateapipb.GetActorTemplateRequest{ActorTemplate: item.template}); status.Code(err) != codes.NotFound {
			t.Fatal("fixture template still exists after cleanup:", status.Code(err))
		}
		if _, err := api.GetTag(ctx, &ateapipb.GetTagRequest{Tag: item.golden}); status.Code(err) != codes.NotFound {
			t.Fatal("fixture Golden Tag still exists after cleanup:", status.Code(err))
		}
	}
	assertFree()
	t.Logf("cache confirmed: image=%s node=%s worker=%s worker_pod=%s miss=%d pull=%d warm_hit=%d cleanup=confirmed",
		digest, worker.GetNodeName(), worker.GetMetadata().GetUid(), worker.GetWorkerPodUid(), before.miss, before.pulled, after.hit-before.hit)
}

type fixtureCacheEvents struct {
	podUID            string
	miss, pulled, hit int
	originHit         int
}

func fixtureCacheLog(t *testing.T, ctx context.Context, clients *e2e.Clients, node, digest, origin string) fixtureCacheEvents {
	t.Helper()
	pods, err := clients.K8s.CoreV1().Pods("ate-system").List(ctx, metav1.ListOptions{LabelSelector: "app=atelet", FieldSelector: "spec.nodeName=" + node})
	if err != nil || len(pods.Items) != 1 {
		t.Fatal("cannot attribute the image cache to one atelet on the worker node")
	}
	pod := pods.Items[0]
	limit := int64(8 << 20)
	data, err := clients.K8s.CoreV1().Pods(pod.Namespace).GetLogs(pod.Name, &corev1.PodLogOptions{Container: "atelet", LimitBytes: &limit}).DoRaw(ctx)
	if err != nil || int64(len(data)) >= limit {
		t.Fatal("bounded atelet log unavailable or truncated")
	}
	events := fixtureCacheEvents{podUID: string(pod.UID)}
	for _, line := range strings.Split(string(data), "\n") {
		if !strings.Contains(line, digest) {
			continue
		}
		switch {
		case strings.Contains(line, "Image cache miss"):
			events.miss++
		case strings.Contains(line, "Image pulled into layer cache"):
			events.pulled++
		case strings.Contains(line, "Image cache hit"):
			events.hit++
			if strings.Contains(line, origin) {
				events.originHit++
			}
		}
	}
	return events
}
