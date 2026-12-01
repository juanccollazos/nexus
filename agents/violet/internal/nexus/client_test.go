package nexus

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRegisterRetriesThenHeartbeats(t *testing.T) {
	var (
		registerCalls atomic.Int32
		mu            sync.Mutex
		beats         []map[string]any
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/api/agents/register":
			if registerCalls.Add(1) < 3 { // core not ready yet
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["url"] != "http://localhost:4105" {
				t.Errorf("register body = %v", body)
			}
			w.Write([]byte(`{"id":"violet"}`))
		case "/api/agents/violet/heartbeat":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			beats = append(beats, body)
			mu.Unlock()
			w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := &Client{NexusURL: srv.URL, AgentID: "violet", AgentURL: "http://localhost:4105", Token: "tok",
		Interval: 50 * time.Millisecond, MaxBackoff: 20 * time.Millisecond, Busy: func() bool { return true }}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	go c.Run(ctx)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(beats)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	mu.Lock()
	defer mu.Unlock()
	if registerCalls.Load() < 3 || len(beats) < 2 {
		t.Fatalf("register calls = %d, heartbeats = %d", registerCalls.Load(), len(beats))
	}
	hb := beats[0]
	res, _ := hb["resources"].(map[string]any)
	if hb["status"] != "busy" || res == nil || res["rssMb"].(float64) <= 0 {
		t.Fatalf("bad heartbeat: %v", hb)
	}
	for _, k := range []string{"rssMb", "cpuPct", "uptimeSec"} {
		if _, ok := res[k]; !ok {
			t.Fatalf("heartbeat lacks resources.%s", k)
		}
	}
}

func TestRegisterStopsOnCancel(t *testing.T) {
	c := &Client{NexusURL: "http://127.0.0.1:1", AgentID: "violet", AgentURL: "http://x", Token: "t", MaxBackoff: 10 * time.Millisecond}
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if err := c.Register(ctx); err == nil {
		t.Fatal("register must return the context error when core never answers")
	}
}
