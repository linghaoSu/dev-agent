package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCollectRefs(t *testing.T) {
	dir := t.TempDir()
	write := func(name, text string) {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("internal/owner/resolve.go", `package owner

import (
	"context"

	userv1 "account.io/api/user/v1"
	"other.example/lib"
)

var defaultRole = userv1.Role_ADMIN

func Resolve(ctx context.Context, conn any) (*userv1.User, error) {
	client := userv1.NewUsersClient(conn)
	resp, err := client.GetUser(ctx, &userv1.GetUserRequest{Id: "1"})
	_ = lib.X
	return resp, err
}
`)
	write("internal/owner/resolve_test.go", `package owner

import userv1 "account.io/api/user/v1"

var _ = userv1.User{}
`)
	write("vendor/account.io/api/user/v1/user.pb.go", `package v1
type User struct{}
`)
	write("cmd/main.go", `package main

import "account.io/api/user/v2"

func main() { _ = user.ListUsersRequest{PageSize: 1} }
`)

	result, err := collectRefs(refsRequest{Dir: dir, Modules: []string{"account.io/api"}})
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for file, refs := range result.Files {
		for _, ref := range refs {
			got[file+"|"+ref.Spec+"|"+ref.Name] = true
		}
	}
	for _, want := range []string{
		"internal/owner/resolve.go|account.io/api/user/v1|Role_ADMIN",
		"internal/owner/resolve.go|account.io/api/user/v1|User",
		"internal/owner/resolve.go|account.io/api/user/v1|NewUsersClient",
		"internal/owner/resolve.go|account.io/api/user/v1|UsersClient.GetUser",
		"internal/owner/resolve.go|account.io/api/user/v1|GetUserRequest",
		"internal/owner/resolve.go|account.io/api/user/v1|GetUserRequest.Id",
		"cmd/main.go|account.io/api/user/v2|ListUsersRequest",
		"cmd/main.go|account.io/api/user/v2|ListUsersRequest.PageSize",
	} {
		if !got[want] {
			t.Errorf("missing %s; got %v", want, got)
		}
	}
	if _, ok := result.Files["internal/owner/resolve_test.go"]; ok {
		t.Errorf("test files must be skipped")
	}
	if _, ok := result.Files["vendor/account.io/api/user/v1/user.pb.go"]; ok {
		t.Errorf("vendor must be skipped")
	}
	for _, refs := range result.Files {
		for _, ref := range refs {
			if ref.Spec == "other.example/lib" {
				t.Errorf("external import recorded: %+v", ref)
			}
		}
	}
}

func TestDefaultImportNames(t *testing.T) {
	cases := map[string][]string{
		"account.io/api/user/v1":    {"v1", "user"},
		"gitlab.example.com/a/b-cd": {"b_cd"},
	}
	for path, want := range cases {
		got := defaultImportNames(path)
		if len(got) != len(want) {
			t.Errorf("defaultImportNames(%q) = %v, want %v", path, got, want)
			continue
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("defaultImportNames(%q) = %v, want %v", path, got, want)
			}
		}
	}
}
