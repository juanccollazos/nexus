package a2a

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/funnelchat/nexus/agents/violet/internal/contracts"
)

const token = "test-token"

type rpcResp struct {
	ID     any             `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  *rpcError       `json:"error"`
}

func newTestServer(t *testing.T, skills map[string]Skill) (*Server, *httptest.Server) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	s := NewServer(ctx, token, []byte(`{"name":"VIOLET"}`), skills, nil)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(func() { ts.Close(); cancel(); s.Wait() })
	return s, ts
}

func call(t *testing.T, ts *httptest.Server, auth, method string, params any) (int, rpcResp) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 7, "method": method, "params": params})
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/a2a", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out rpcResp
	b, _ := io.ReadAll(resp.Body)
	_ = json.Unmarshal(b, &out)
	return resp.StatusCode, out
}

func dispatchParams(skill string) map[string]any {
	return map[string]any{
		"message": map[string]any{
			"kind": "message", "role": "user", "messageId": "msg_1", "contextId": "run_1",
			"parts": []any{map[string]any{"kind": "data", "data": map[string]any{"nexus": map[string]any{
				"skill": skill,
				"run":   map[string]any{"runId": "run_1", "nodeId": "security", "taskId": "nt_1", "iteration": 1, "attempt": 1},
				"input": map[string]any{"repo": "o/r", "prNumber": 1},
				"inbox": []any{}, "context": nil, "nexusUrl": "http://localhost:4000",
			}}}},
			"metadata": map[string]any{"nexus/skill": skill},
		},
		"configuration": map[string]any{"blocking": false},
	}
}

func decodeTask(t *testing.T, r rpcResp) Task {
	t.Helper()
	if r.Error != nil {
		t.Fatalf("rpc error: %+v", r.Error)
	}
	var task Task
	if err := json.Unmarshal(r.Result, &task); err != nil {
		t.Fatalf("bad task: %v (%s)", err, r.Result)
	}
	return task
}

func waitState(t *testing.T, ts *httptest.Server, id, state string) (Task, json.RawMessage) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_, r := call(t, ts, "Bearer "+token, "tasks/get", map[string]string{"id": id})
		task := decodeTask(t, r)
		if task.Status.State == state {
			return task, r.Result
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("task %s never reached %s", id, state)
	return Task{}, nil
}

func TestAuthRequired(t *testing.T) {
	_, ts := newTestServer(t, nil)
	for _, auth := range []string{"", "Bearer wrong", "Basic " + token, "Bearer "} {
		code, _ := call(t, ts, auth, "tasks/get", map[string]string{"id": "x"})
		if code != http.StatusUnauthorized {
			t.Fatalf("auth %q: want 401, got %d", auth, code)
		}
	}
	code, r := call(t, ts, "bearer "+token, "tasks/get", map[string]string{"id": "x"})
	if code != http.StatusOK || r.Error == nil || r.Error.Code != codeTaskNotFound {
		t.Fatalf("valid token (case-insensitive scheme) must reach the RPC layer: %d %+v", code, r.Error)
	}
}

func TestAgentCardIsPublic(t *testing.T) {
	_, ts := newTestServer(t, nil)
	resp, err := http.Get(ts.URL + "/.well-known/agent-card.json")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || string(b) != `{"name":"VIOLET"}` || resp.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("card: %d %s", resp.StatusCode, b)
	}
}

func TestLifecycleCompleted(t *testing.T) {
	release := make(chan struct{})
	skills := map[string]Skill{"security.review": func(ctx context.Context, d *contracts.TaskDispatch, r Reporter) (*contracts.TaskResult, *contracts.TaskError) {
		if d.Run.NodeID != "security" || string(d.Input) == "" {
			t.Errorf("dispatch not decoded: %+v", d)
		}
		r.Progress("En cola", true)
		<-release
		return &contracts.TaskResult{Output: map[string]any{"verdict": "pass"}, Summary: "ok"}, nil
	}}
	_, ts := newTestServer(t, skills)
	_, r := call(t, ts, "Bearer "+token, "message/send", dispatchParams("security.review"))
	task := decodeTask(t, r)
	if task.Kind != "task" || task.ContextID != "run_1" || (task.Status.State != StateSubmitted && task.Status.State != StateWorking) {
		t.Fatalf("bad initial task: %+v", task)
	}
	waiting, _ := waitState(t, ts, task.ID, StateWorking)
	deadline := time.Now().Add(2 * time.Second)
	for (waiting.Status.Message == nil || waiting.Status.Message.Metadata[MetaWaiting] != true) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
		waiting, _ = waitState(t, ts, task.ID, StateWorking)
	}
	if waiting.Status.Message == nil || waiting.Status.Message.Parts[0].Text != "En cola" || waiting.Status.Message.Metadata[MetaWaiting] != true {
		t.Fatalf("waiting progress not exposed: %+v", waiting.Status.Message)
	}
	close(release)
	done, raw := waitState(t, ts, task.ID, StateCompleted)
	if len(done.Artifacts) != 1 || done.Artifacts[0].Name != contracts.ResultArtifactName {
		t.Fatalf("missing nexus-result artifact: %s", raw)
	}
	var shaped struct {
		Artifacts []struct {
			Parts []struct {
				Kind string               `json:"kind"`
				Data contracts.TaskResult `json:"data"`
			} `json:"parts"`
		} `json:"artifacts"`
	}
	_ = json.Unmarshal(raw, &shaped)
	p := shaped.Artifacts[0].Parts[0]
	if p.Kind != "data" || p.Data.Summary != "ok" || p.Data.Messages == nil || p.Data.Usage.LLMCalls == nil || p.Data.Logs == nil || p.Data.Artifacts == nil {
		t.Fatalf("TaskResult not normalized: %s", raw)
	}
	if !bytes.Contains(raw, []byte(`"messages":[]`)) || !bytes.Contains(raw, []byte(`"llmCalls":[]`)) {
		t.Fatalf("empty arrays must be [] not null: %s", raw)
	}
}

func TestLifecycleFailed(t *testing.T) {
	skills := map[string]Skill{"security.review": func(context.Context, *contracts.TaskDispatch, Reporter) (*contracts.TaskResult, *contracts.TaskError) {
		return nil, &contracts.TaskError{Code: contracts.ErrLLMQuotaUnavailable, Message: "sin cupo", Retryable: true}
	}}
	_, ts := newTestServer(t, skills)
	_, r := call(t, ts, "Bearer "+token, "message/send", dispatchParams("security.review"))
	task := decodeTask(t, r)
	failed, raw := waitState(t, ts, task.ID, StateFailed)
	if failed.Status.Message == nil || failed.Status.Message.Parts[0].Text != "sin cupo" {
		t.Fatalf("status message must carry the error text: %+v", failed.Status)
	}
	if !bytes.Contains(raw, []byte(`"error":{"code":"LLM_QUOTA_UNAVAILABLE","message":"sin cupo","retryable":true}`)) {
		t.Fatalf("failed artifact must hold {error: TaskError}: %s", raw)
	}
}

func TestCancel(t *testing.T) {
	stopped := make(chan struct{})
	skills := map[string]Skill{"security.review": func(ctx context.Context, _ *contracts.TaskDispatch, _ Reporter) (*contracts.TaskResult, *contracts.TaskError) {
		<-ctx.Done()
		close(stopped)
		return &contracts.TaskResult{Summary: "late result must be ignored"}, nil
	}}
	_, ts := newTestServer(t, skills)
	_, r := call(t, ts, "Bearer "+token, "message/send", dispatchParams("security.review"))
	task := decodeTask(t, r)
	waitState(t, ts, task.ID, StateWorking)
	_, r = call(t, ts, "Bearer "+token, "tasks/cancel", map[string]string{"id": task.ID})
	if c := decodeTask(t, r); c.Status.State != StateCanceled {
		t.Fatalf("cancel returned %s", c.Status.State)
	}
	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("skill context was not cancelled")
	}
	time.Sleep(50 * time.Millisecond)
	final, raw := waitState(t, ts, task.ID, StateCanceled)
	if len(final.Artifacts) != 0 {
		t.Fatalf("late result leaked into a canceled task: %s", raw)
	}
	// cancelling again is idempotent
	_, r = call(t, ts, "Bearer "+token, "tasks/cancel", map[string]string{"id": task.ID})
	if c := decodeTask(t, r); c.Status.State != StateCanceled {
		t.Fatalf("second cancel returned %s", c.Status.State)
	}
}

func TestUnsupportedSkillAndBadRequests(t *testing.T) {
	_, ts := newTestServer(t, map[string]Skill{})
	_, r := call(t, ts, "Bearer "+token, "message/send", dispatchParams("code.merge"))
	task := decodeTask(t, r)
	if task.Status.State != StateFailed {
		t.Fatalf("unsupported skill must fail immediately, got %s", task.Status.State)
	}
	_, r = call(t, ts, "Bearer "+token, "message/send", map[string]any{"message": map[string]any{"parts": []any{map[string]any{"kind": "text", "text": "hi"}}}})
	if r.Error == nil || r.Error.Code != codeInvalidParams {
		t.Fatalf("missing dispatch must be invalid params: %+v", r.Error)
	}
	_, r = call(t, ts, "Bearer "+token, "tasks/resubscribe", map[string]string{"id": "x"})
	if r.Error == nil || r.Error.Code != codeMethodNotFound {
		t.Fatalf("unknown method: %+v", r.Error)
	}
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/a2a", bytes.NewReader([]byte("{not json")))
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var pe rpcResp
	_ = json.NewDecoder(resp.Body).Decode(&pe)
	resp.Body.Close()
	if pe.Error == nil || pe.Error.Code != codeParseError {
		t.Fatalf("parse error expected: %+v", pe.Error)
	}
}

func TestShutdownCancelsTasks(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	s := NewServer(ctx, token, []byte(`{}`), map[string]Skill{"security.review": func(ctx context.Context, _ *contracts.TaskDispatch, _ Reporter) (*contracts.TaskResult, *contracts.TaskError) {
		<-ctx.Done()
		return nil, &contracts.TaskError{Code: contracts.ErrCanceled, Message: "stopped", Retryable: true}
	}}, nil)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	_, r := call(t, ts, "Bearer "+token, "message/send", dispatchParams("security.review"))
	decodeTask(t, r)
	if s.Active() != 1 {
		t.Fatalf("active = %d", s.Active())
	}
	cancel()
	done := make(chan struct{})
	go func() { s.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("tasks did not stop on shutdown")
	}
	if s.Active() != 0 {
		t.Fatalf("active after shutdown = %d", s.Active())
	}
}

func TestA2AVersionHeader(t *testing.T) {
	_, ts := newTestServer(t, nil)
	for _, sent := range []string{"", "0.3"} {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/a2a", bytes.NewReader([]byte(`{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{"id":"x"}}`)))
		req.Header.Set("Authorization", "Bearer "+token)
		if sent != "" {
			req.Header.Set("A2A-Version", sent)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var r rpcResp
		_ = json.NewDecoder(resp.Body).Decode(&r)
		resp.Body.Close()
		if resp.Header.Get("A2A-Version") != "0.3" || r.Error == nil || r.Error.Code != codeTaskNotFound {
			t.Fatalf("A2A-Version %q: header=%q err=%+v", sent, resp.Header.Get("A2A-Version"), r.Error)
		}
	}
	resp, err := http.Post(ts.URL+"/a2a", "application/json", bytes.NewReader([]byte(`{}`)))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized || resp.Header.Get("A2A-Version") != "0.3" {
		t.Fatalf("401 must also carry A2A-Version: %d %q", resp.StatusCode, resp.Header.Get("A2A-Version"))
	}
}
