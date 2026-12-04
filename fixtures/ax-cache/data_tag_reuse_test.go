// This fixture is copied into the pinned Substrate demo package by CI.
package demo

import (
	"context"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/internal/resources"
	"github.com/agent-substrate/substrate/pkg/proto/ateapipb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type dropCreateTagReply struct {
	ateapipb.ControlClient
}

func (client dropCreateTagReply) CreateTag(ctx context.Context, request *ateapipb.CreateTagRequest, options ...grpc.CallOption) (*ateapipb.Tag, error) {
	if _, err := client.ControlClient.CreateTag(ctx, request, options...); err != nil {
		return nil, err
	}
	return nil, status.Error(codes.Unavailable, "fixture dropped a successful CreateTag reply")
}

func TestPrivateDataTagReuse(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	clients := e2e.GetClients()
	api := clients.SubstrateAPI
	ns := e2e.CreateNamespace(t)
	data := ateapipb.SnapshotContentScope_SNAPSHOT_CONTENT_SCOPE_DATA
	template, err := createActorTemplate(ctx, t, clients, ns, data, data, ateapipb.ResumeSource_RESUME_SOURCE_COLD_BOOT)
	if err != nil {
		t.Fatal(err)
	}
	tag := &ateapipb.ObjectRef{Atespace: demoAtespace, Name: "data-" + ns.Name}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 2*time.Minute)
		defer stop()
		_, _ = api.DeleteTag(cleanup, &ateapipb.DeleteTagRequest{Tag: tag})
	})

	create := func(name string, source *ateapipb.ObjectRef) *ateapipb.ObjectRef {
		t.Helper()
		ref := &ateapipb.ObjectRef{Atespace: demoAtespace, Name: name + "-" + ns.Name}
		if _, err := api.CreateActor(ctx, &ateapipb.CreateActorRequest{Actor: &ateapipb.Actor{
			Metadata:      &ateapipb.ResourceMetadata{Atespace: ref.Atespace, Name: ref.Name},
			ActorTemplate: e2e.TemplateRef(template), SourceTag: source,
		}}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			cleanup, stop := context.WithTimeout(context.Background(), 2*time.Minute)
			defer stop()
			_, _ = api.DeleteActor(cleanup, &ateapipb.DeleteActorRequest{Actor: ref, AnyState: true})
		})
		return ref
	}
	start := func(ref *ateapipb.ObjectRef) {
		t.Helper()
		if _, err := e2e.ResumeActorAwaitCapacity(t, ctx, clients, &ateapipb.ResumeActorRequest{Actor: ref}); err != nil {
			t.Fatal(err)
		}
		waitForActorState(ctx, t, clients, ref.Name, ateapipb.ActorState_ACTOR_STATE_RUNNING)
	}
	remove := func(ref *ateapipb.ObjectRef) {
		t.Helper()
		if _, err := api.DeleteActor(ctx, &ateapipb.DeleteActorRequest{Actor: ref, AnyState: true}); err != nil {
			t.Fatal(err)
		}
		if _, err := api.GetActor(ctx, &ateapipb.GetActorRequest{Actor: ref}); status.Code(err) != codes.NotFound {
			t.Fatalf("actor still present after cleanup: %v", err)
		}
	}
	increment := func(ref *ateapipb.ObjectRef, memory, disk int) {
		t.Helper()
		response, err := callActor(t, resources.ActorRef{Atespace: ref.Atespace, Name: ref.Name})
		if err != nil {
			t.Fatal(err)
		}
		validateCounterResponse(t, response, ref.Name, memory, disk)
	}

	producer := create("writer", nil)
	start(producer)
	increment(producer, 1, 1)
	stopped, err := api.SuspendActor(ctx, &ateapipb.SuspendActorRequest{Actor: producer})
	if err != nil {
		t.Fatal(err)
	}
	source := stopped.GetActor().GetStatus().GetExternalSnapshot()
	if source.GetContentScope() != data || source.GetSnapshotUri() == "" {
		t.Fatal("producer did not persist a DATA snapshot")
	}

	// Hide a successful remote result from the caller and reconcile by the reserved name.
	const scope = ateapipb.TagScope_TAG_SCOPE_ATESPACE
	publisher := dropCreateTagReply{api.ControlClient}
	if _, err := publisher.CreateTag(ctx, &ateapipb.CreateTagRequest{Tag: &ateapipb.Tag{
		Metadata: &ateapipb.ResourceMetadata{Atespace: tag.Atespace, Name: tag.Name},
		Scope:    scope, SourceActor: producer,
	}}); status.Code(err) != codes.Unavailable || status.Convert(err).Message() != "fixture dropped a successful CreateTag reply" {
		t.Fatalf("CreateTag did not reach the reply-loss fixture: %v", err)
	}
	recovered, err := api.GetTag(ctx, &ateapipb.GetTagRequest{Tag: tag})
	if err != nil {
		t.Fatal(err)
	}
	uid := recovered.GetMetadata().GetUid()
	snapshot := recovered.GetStatus().GetSnapshot()
	if uid == "" || recovered.GetScope() != scope ||
		recovered.GetStatus().GetSourceActorUid() != stopped.GetActor().GetMetadata().GetUid() ||
		recovered.GetStatus().GetActorTemplateUid() != template.GetMetadata().GetUid() ||
		snapshot.GetContentScope() != data || snapshot.GetSnapshotUri() == "" ||
		snapshot.GetSnapshotUri() == source.GetSnapshotUri() {
		t.Fatal("published Tag lacks independently copied DATA or producer provenance")
	}
	remove(producer)

	for _, name := range []string{"reader-a", "reader-b"} {
		reader := create(name, tag)
		start(reader)
		// The same persisted counter starts at 1 for both clones. Memory cold boots.
		increment(reader, 1, 2)
		remove(reader)
	}
	if _, err := api.DeleteTag(ctx, &ateapipb.DeleteTagRequest{Tag: tag}); err != nil {
		t.Fatal(err)
	}
	if _, err := api.GetTag(ctx, &ateapipb.GetTagRequest{Tag: tag}); status.Code(err) != codes.NotFound {
		t.Fatalf("Tag still present after reader cleanup: %v", err)
	}
}
