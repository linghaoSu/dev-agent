from pathlib import Path
import sys


def replace_once(path, original, updated):
    content = path.read_text()
    if content.count(original) != 1:
        raise RuntimeError(f"unexpected pinned probe source: {path.name}")
    path.write_text(content.replace(original, updated))


source = Path(sys.argv[1])
image = sys.argv[2]
ko = source / ".ko.yaml"
replace_once(
    ko,
    "defaultPlatforms:\n  - linux/amd64\n  - linux/arm64\n",
    "defaultPlatforms:\n  - linux/amd64\n",
)
replace_once(
    ko,
    "baseImageOverrides:\n",
    f"baseImageOverrides:\n  github.com/agent-substrate/substrate/internal/e2e/fixtures/probe: {image}\n",
)
probe = source / "internal/e2e/fixtures/probe/main.go"
test = source / "internal/e2e/suites/combinedvolumes/read_only_reference_test.go"
replace_once(probe, '\t"os"\n', '\t"os"\n\t"os/exec"\n')
replace_once(
    probe,
    'func checkReference(w http.ResponseWriter, _ *http.Request) {',
    'func checkReference(w http.ResponseWriter, request *http.Request) {',
)
replace_once(
    probe,
    '\t\tresp["proof"] = "read-only-reference-writable-output"',
    '''		receipt, err := exec.CommandContext(request.Context(), "/usr/local/bin/node", "/opt/reference-index/index.mjs", "gvisor").Output()
		if err != nil || len(receipt) == 0 || len(receipt) > 8192 {
			if exit, ok := err.(*exec.ExitError); ok {
				log.Printf("synthetic Vue index failed: %s", exit.Stderr)
			}
			resp["error"] = "reference index receipt unavailable"
		} else {
			resp["proof"] = "read-only-reference-writable-output"
			resp["vueIndex"] = string(receipt)
		}''',
)
replace_once(probe, '\t"bufio"\n', '\t"bufio"\n\t"context"\n')
replace_once(probe, '\t"log"\n', '\t"log"\n\t"net"\n')
replace_once(probe, '\t"strings"\n', '\t"strings"\n\t"sync"\n')
replace_once(
    probe,
    '''	if len(os.Args) == 2 && os.Args[1] == "prepare-reference" {
		if err := os.WriteFile(filepath.Join(referenceDir, "seed.txt"), []byte(referencePayload), 0o644); err != nil {
			log.Fatalf("preparing read-only reference fixture: %v", err)
		}
		return
	}''',
    '''	if len(os.Args) == 2 && os.Args[1] == "prepare-reference" {
		listener, err := net.Listen("tcp", ":18081")
		if err != nil {
			log.Fatalf("listening on the synthetic preparer port: %v", err)
		}
		done := make(chan struct{})
		var seed sync.Once
		server := &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
			if request.Method != http.MethodPost || request.URL.Path != "/prepare-reference" {
				http.NotFound(w, request)
				return
			}
			seed.Do(func() {
				if out, err := exec.Command("/usr/local/bin/node", "/opt/reference-index/index.mjs", "prepare").CombinedOutput(); err != nil {
					log.Fatalf("preparing locked fixture: %v %s", err, out)
				}
				if err := os.WriteFile(filepath.Join(referenceDir, "seed.txt"), []byte(referencePayload), 0o644); err != nil {
					log.Fatalf("preparing read-only reference fixture: %v", err)
				}
				close(done)
			})
			w.WriteHeader(http.StatusNoContent)
		})}
		go func() {
			if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
				log.Fatalf("serving the synthetic preparer: %v", err)
			}
		}()
		<-done
		ctx, cancel := context.WithTimeout(context.Background(), 10 * time.Second)
		defer cancel()
		if err := server.Shutdown(ctx); err != nil {
			log.Fatalf("closing the synthetic preparer: %v", err)
		}
		return
	}''',
)
replace_once(test, '\t"context"\n', '\t"bufio"\n\t"context"\n')
replace_once(test, '\t"net"\n', '\t"net"\n\t"net/http"\n')
replace_once(test, '\twaitForStoppedPreparer(ctx, t, clients, tmpl, running, ns.Name)\n', "")
replace_once(
    test,
    '\tdefer router.Close()\n',
    '''	defer router.Close()
	defaultResponse, err := router.PostJSON(ctx, ref, "/prepare-reference", nil)
	if err != nil {
		t.Fatal("default reader route unavailable:", err)
	}
	defaultResponse.Body.Close()
	if defaultResponse.StatusCode != http.StatusNotFound {
		t.Fatalf("reader route accepted the preparer request: HTTP %d", defaultResponse.StatusCode)
	}
	prepareThroughReferenceTunnel(ctx, t, router, ref)
	waitForStoppedPreparer(ctx, t, clients, tmpl, running, ns.Name)
''',
)
with test.open("a") as output:
    output.write('''

func prepareThroughReferenceTunnel(ctx context.Context, t *testing.T, router *e2e.RouterClient, ref resources.ActorRef) {
	t.Helper()
	conn, err := router.Connect(ctx, ref, 18081)
	if err != nil {
		t.Fatal("could not connect to the distinct preparer port:", err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(30 * time.Second)); err != nil {
		t.Fatal(err)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+ref.Name+"/prepare-reference", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("ate-target-actor", ref.String())
	request.Close = true
	if err := request.Write(conn); err != nil {
		t.Fatal("could not send the synthetic preparation request:", err)
	}
	response, err := http.ReadResponse(bufio.NewReader(conn), request)
	if err != nil {
		t.Fatal("could not confirm the synthetic preparation request:", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNoContent {
		t.Fatalf("preparer route did not seal the reference: HTTP %d", response.StatusCode)
	}
	t.Log("trusted fixture reached the distinct preparer route")
}
''')
replace_once(
    test,
    '\tif got := probeJSON(ctx, t, router, ref, "/reference-check"); got["proof"] != "read-only-reference-writable-output" {',
    '''	image := tmpl.Containers[1].GetImage()
	if !strings.Contains(image, "@sha256:") {
		t.Fatal("the synthetic runner reference must be immutable")
	}
	got := probeJSON(ctx, t, router, ref, "/reference-check")
	expected := os.Getenv("AX_REFERENCE_INDEX_EXPECTED")
	if expected == "" || got["vueIndex"] != expected {
		t.Fatalf("Vue caller receipt differs from Docker: got %+v", got)
	}
	t.Logf("locked Vue caller parity runner=%s receipt=%s", image, expected)
	if got["proof"] != "read-only-reference-writable-output" {''',
)
replace_once(
    test,
    '\t\t\tt.Errorf("delete synthetic reference actor: %v", err)\n\t\t}',
    """			t.Errorf("delete synthetic reference actor: %v", err)
			return
		}
		for {
			_, err := clients.SubstrateAPI.GetActor(cleanup, &ateapipb.GetActorRequest{Actor: ref.ToObjectRef()})
			if status.Code(err) == codes.NotFound {
				t.Log("synthetic reference actor released")
				break
			}
			select {
			case <-cleanup.Done():
				t.Errorf("could not confirm synthetic Actor removal: %v", err)
				return
			case <-time.After(250 * time.Millisecond):
			}
		}""",
)
if '"os"' not in test.read_text():
    replace_once(test, '\t"net/url"\n', '\t"net/url"\n\t"os"\n')
