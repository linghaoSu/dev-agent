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
replace_once(
    probe,
    '''	if len(os.Args) == 2 && os.Args[1] == "prepare-reference" {
		if err := os.WriteFile(filepath.Join(referenceDir, "seed.txt"), []byte(referencePayload), 0o644); err != nil {
			log.Fatalf("preparing read-only reference fixture: %v", err)
		}
		return
	}''',
    '''	if len(os.Args) == 2 && os.Args[1] == "prepare-reference" {
		done := make(chan struct{})
		mux := http.NewServeMux()
		mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		})
		mux.HandleFunc("POST /prepare-reference", func(w http.ResponseWriter, r *http.Request) {
			if out, err := exec.CommandContext(r.Context(), "/usr/local/bin/node", "/opt/reference-index/index.mjs", "prepare").CombinedOutput(); err != nil {
				log.Fatalf("prepare reference: %v %s", err, out)
			}
			if err := os.WriteFile(filepath.Join(referenceDir, "seed.txt"), []byte(referencePayload), 0o644); err != nil {
				log.Fatalf("preparing read-only reference fixture: %v", err)
			}
			w.WriteHeader(http.StatusNoContent)
			w.(http.Flusher).Flush()
			done <- struct{}{}
		})
		go func() { log.Fatal(http.ListenAndServe(":18081", mux)) }()
		<-done
		return
	}''',
)
replace_once(test, '\t"net"\n', '\t"net"\n\t"net/http"\n')
replace_once(test, '\twaitForStoppedPreparer(ctx, t, clients, tmpl, running, ns.Name)\n', "")
replace_once(
    test,
    '\t\t\t\tName: "prepare", Image: probe.GetImage(), Command: probe.GetCommand(), Args: []string{"prepare-reference"},\n',
    '\t\t\t\tName: "prepare", Image: probe.GetImage(), Command: probe.GetCommand(), Args: []string{"prepare-reference"},\n'
    '\t\t\t\tReadyz: &ateapipb.ContainerReadyz{HttpGet: &ateapipb.HTTPGetAction{Path: "/readyz", Port: 18081}, TimeoutSeconds: 30},\n',
)
replace_once(
    test,
    '\tref := resources.ActorRef{Atespace: atespace, Name: "ref-" + ns.Name}\n',
    '\tallowReferencePreparerRouter(ctx, t, clients, ns.Name, probeName)\n'
    '\tref := resources.ActorRef{Atespace: atespace, Name: "ref-" + ns.Name}\n',
)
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
	runReferencePreparation(ctx, t, ref)
	waitForStoppedPreparer(ctx, t, clients, tmpl, running, ns.Name)
''',
)
replace_once(
    test,
    '\tif got := probeJSON(ctx, t, router, ref, "/reference-check"); got["proof"] != "read-only-reference-writable-output" {',
    '''	image := tmpl.Containers[1].GetImage()
	if !strings.Contains(image, "@sha256:") {
		t.Fatal("the synthetic runner reference must be immutable")
	}
	referenceStart := time.Now()
	got := probeJSON(ctx, t, router, ref, "/reference-check")
	t.Logf("gVisor reference round trip including guest execution: %d ms", time.Since(referenceStart).Milliseconds())
	expected := os.Getenv("SUBSTRATE_REFERENCE_INDEX_EXPECTED")
	receipt, measured, ok := strings.Cut(fmt.Sprint(got["vueIndex"]), "\\n")
	if expected == "" || !ok || measured == "" || receipt != expected {
		t.Fatalf("Vue caller receipt differs from Docker: got %+v", got)
	}
	t.Logf("locked Vue caller parity runner=%s receipt=%s", image, expected)
	t.Logf("synthetic review measurements=%s", measured)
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
if '"fmt"' not in test.read_text():
    replace_once(test, '\t"net/url"\n', '\t"net/url"\n\t"fmt"\n')
