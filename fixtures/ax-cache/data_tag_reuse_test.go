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
	tags := make([]*ateapipb.ObjectRef, 0, 2)
	for _, generation := range []string{"g1", "g2"} {
		tag := &ateapipb.ObjectRef{Atespace: demoAtespace, Name: "data-" + generation + "-" + ns.Name}
		tags = append(tags, tag)
		t.Cleanup(func() {
			cleanup, stop := context.WithTimeout(context.Background(), 2*time.Minute)
			defer stop()
			_, _ = api.DeleteTag(cleanup, &ateapipb.DeleteTagRequest{Tag: tag})
		})
	}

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

	publish := func(producer, tag *ateapipb.ObjectRef, publisher ateapipb.ControlClient, dropped bool) string {
		t.Helper()
		stopped, err := api.SuspendActor(ctx, &ateapipb.SuspendActorRequest{Actor: producer})
		if err != nil {
			t.Fatal(err)
		}
		source := stopped.GetActor().GetStatus().GetExternalSnapshot()
		if source.GetContentScope() != data || source.GetSnapshotUri() == "" {
			t.Fatal("producer did not persist a DATA snapshot")
		}

		const scope = ateapipb.TagScope_TAG_SCOPE_ATESPACE
		_, err = publisher.CreateTag(ctx, &ateapipb.CreateTagRequest{Tag: &ateapipb.Tag{
			Metadata: &ateapipb.ResourceMetadata{Atespace: tag.Atespace, Name: tag.Name},
			Scope:    scope, SourceActor: producer,
		}})
		if dropped {
			if status.Code(err) != codes.Unavailable || status.Convert(err).Message() != "fixture dropped a successful CreateTag reply" {
				t.Fatalf("CreateTag did not reach the reply-loss fixture: %v", err)
			}
		} else if err != nil {
			t.Fatal(err)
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
		return uid
	}

	oldTag, replacementTag := tags[0], tags[1]
	oldProducer := create("writer-g1", nil)
	start(oldProducer)
	increment(oldProducer, 1, 1)
	oldUID := publish(oldProducer, oldTag, api.ControlClient, false)

	oldReader := create("reader-g1", oldTag)
	start(oldReader)
	increment(oldReader, 1, 2)
	// Keep its actor and DATA while yielding capacity to the replacement writer.
	if _, err := api.SuspendActor(ctx, &ateapipb.SuspendActorRequest{Actor: oldReader}); err != nil {
		t.Fatal(err)
	}

	replacement := create("writer-g2", nil)
	start(replacement)
	for count := 1; count <= 3; count++ {
		increment(replacement, count, count)
	}
	replacementUID := publish(replacement, replacementTag, dropCreateTagReply{api.ControlClient}, true)
	if replacementUID == oldUID {
		t.Fatal("replacement resolved to the original Tag UID")
	}

	for _, name := range []string{"reader-a", "reader-b"} {
		reader := create(name, replacementTag)
		start(reader)
		// Both cold clones read the replacement's persisted counter.
		increment(reader, 1, 4)
		remove(reader)
	}
	start(oldReader)
	increment(oldReader, 1, 3)
	remove(oldReader)
	original, err := api.GetTag(ctx, &ateapipb.GetTagRequest{Tag: oldTag})
	if err != nil || original.GetMetadata().GetUid() != oldUID {
		t.Fatalf("original Tag identity changed during replacement: %v", err)
	}
	for _, tag := range tags {
		if _, err := api.DeleteTag(ctx, &ateapipb.DeleteTagRequest{Tag: tag}); err != nil {
			t.Fatal(err)
		}
		if _, err := api.GetTag(ctx, &ateapipb.GetTagRequest{Tag: tag}); status.Code(err) != codes.NotFound {
			t.Fatalf("Tag still present after reader cleanup: %v", err)
		}
	}
}
