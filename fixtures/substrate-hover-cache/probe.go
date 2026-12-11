package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const module = "example.invalid/fixture/cache"
const version = "v1.0.0"
const mod = "module " + module + "\n\ngo 1.23\n"
const cache = "/deps/mod"

type evidence struct {
	Mode     string `json:"mode"`
	Requests int    `json:"requests"`
	Result   string `json:"result,omitempty"`
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "serve" {
		log.Fatal(serve())
	}
	if err := run(); err != nil {
		log.Fatal(err)
	}
	for {
		time.Sleep(time.Hour)
	}
}

func serve() error {
	var payload bytes.Buffer
	zipped := zip.NewWriter(&payload)
	for name, body := range map[string]string{"go.mod": mod, "cache.go": "package cache\nconst Marker = \"restored-dependency\"\n"} {
		entry, err := zipped.Create(module + "@" + version + "/" + name)
		if err != nil {
			return err
		}
		if _, err := io.WriteString(entry, body); err != nil {
			return err
		}
	}
	if err := zipped.Close(); err != nil {
		return err
	}
	content := map[string][]byte{version + ".mod": []byte(mod), version + ".zip": payload.Bytes(),
		version + ".info": []byte(`{"Version":"v1.0.0","Time":"2020-01-01T00:00:00Z"}`)}
	var lock sync.Mutex
	results := map[string]evidence{}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("PUT /actors/{uid}", func(w http.ResponseWriter, r *http.Request) {
		mode, _ := io.ReadAll(http.MaxBytesReader(w, r.Body, 32))
		if string(mode) != "prepare" && string(mode) != "offline" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		lock.Lock()
		defer lock.Unlock()
		uid := r.PathValue("uid")
		if _, ok := results[uid]; ok {
			w.WriteHeader(http.StatusConflict)
			return
		}
		results[uid] = evidence{Mode: string(mode)}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /actors/{uid}", func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		data, ok := results[r.PathValue("uid")]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(data)
	})
	mux.HandleFunc("POST /actors/{uid}", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(http.MaxBytesReader(w, r.Body, 80))
		lock.Lock()
		defer lock.Unlock()
		uid := r.PathValue("uid")
		data, ok := results[uid]
		if !ok || data.Result != "" {
			w.WriteHeader(http.StatusConflict)
			return
		}
		data.Result = string(body)
		results[uid] = data
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /proxy/{uid}/example.invalid/fixture/cache/@v/{file}", func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		uid := r.PathValue("uid")
		data, ok := results[uid]
		file := content[r.PathValue("file")]
		if !ok || file == nil {
			http.NotFound(w, r)
			return
		}
		data.Requests++
		results[uid] = data
		if data.Mode != "prepare" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = w.Write(file)
	})
	server := &http.Server{Addr: ":7070", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	pem := "/issuer/credential-bundle.pem"
	return server.ListenAndServeTLS(pem, pem)
}

func run() error {
	identity, err := os.ReadFile("/trust/actor-uid")
	if err != nil {
		return err
	}
	uid := strings.TrimSpace(string(identity))
	origin := os.Getenv("PROOF_ORIGIN")
	client := &http.Client{Timeout: 10 * time.Second}
	url := origin + "/actors/" + uid
	response, err := client.Get(url)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("read fixture role: %s", response.Status)
	}
	var data evidence
	if err := json.NewDecoder(response.Body).Decode(&data); err != nil {
		return err
	}
	work, err := os.MkdirTemp("", "cache-probe-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	download := func(proxy, modCache string) error {
		cmd := exec.Command("go", "mod", "download", module+"@"+version)
		cmd.Dir = work
		cmd.Env = append(os.Environ(), "GOTOOLCHAIN=local", "GOWORK=off", "GOSUMDB=off",
			"GONOSUMDB=", "GONOPROXY=", "GOPRIVATE=", "GOPROXY="+proxy, "GOMODCACHE="+modCache)
		output, err := cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("download: %w: %s", err, output)
		}
		return nil
	}
	proxy := origin + "/proxy/" + uid
	result := "prepared-dependency"
	if data.Mode == "offline" {
		proxy, result = "off", "restored-dependency"
		if err := download(proxy, filepath.Join(work, "empty-cache")); err == nil {
			return fmt.Errorf("offline negative control unexpectedly downloaded absent dependency")
		}
	} else if data.Mode != "prepare" {
		return fmt.Errorf("invalid role")
	}
	if err := download(proxy, cache); err != nil {
		return err
	}
	source, err := os.ReadFile(filepath.Join(cache, path.Clean(module+"@"+version), "cache.go"))
	if err != nil || !bytes.Contains(source, []byte(`"restored-dependency"`)) {
		return fmt.Errorf("verified module content missing: %v", err)
	}
	response, err = client.Post(url, "text/plain", strings.NewReader(result))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusNoContent {
		return fmt.Errorf("write fixture evidence: %s", response.Status)
	}
	return nil
}
