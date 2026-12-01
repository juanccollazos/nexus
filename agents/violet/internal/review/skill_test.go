package review

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/funnelchat/nexus/agents/violet/internal/contracts"
	"github.com/funnelchat/nexus/agents/violet/internal/llm"
)

type fakeReporter struct {
	mu    sync.Mutex
	texts []string
	waits []bool
}

func (r *fakeReporter) Progress(text string, waiting bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.texts = append(r.texts, text)
	r.waits = append(r.waits, waiting)
}

// scriptedLLM returns canned answers in order and records the prompts.
type scriptedLLM struct {
	answers []string
	errs    []error
	prompts []string
}

func (s *scriptedLLM) Generate(_ context.Context, req llm.Request, _ func(bool)) (json.RawMessage, contracts.LLMCallRecord, error) {
	i := len(s.prompts)
	s.prompts = append(s.prompts, req.Prompt)
	rec := contracts.LLMCallRecord{Provider: "fake", Model: "m", Purpose: req.Purpose, OK: true}
	if i < len(s.errs) && s.errs[i] != nil {
		rec.OK = false
		return nil, rec, s.errs[i]
	}
	return json.RawMessage(s.answers[i]), rec, nil
}

func dispatch(input string) *contracts.TaskDispatch {
	return &contracts.TaskDispatch{
		Skill:   SkillID,
		Run:     contracts.DispatchRunInfo{RunID: "run_1", NodeID: "security", Iteration: 1, Attempt: 1},
		Input:   json.RawMessage(input),
		Context: &contracts.ContextPacket{ID: "ctx_1", Digest: "## BusinessRule rule:unknown-coupons\nUnknown coupons are ignored with a warning."},
		Inbox: []contracts.Envelope{{ID: "m1", From: "red", Type: "changes", Content: struct {
			Summary string          `json:"summary"`
			Data    json.RawMessage `json:"data,omitempty"`
		}{Summary: "PR #7 abierto"}}},
	}
}

const validInput = `{"repo":"o/r","prNumber":7,"headSha":"abc1234def","plan":{"title":"Ignorar cupones desconocidos","rootCause":"COUPONS[code] undefined","steps":["x"]}}`

func TestRunRepairsInvalidOutputAndNormalizes(t *testing.T) {
	gh := newGH(t, &ghStub{headSha: "abc1234def"})
	fake := &scriptedLLM{answers: []string{
		`{"verdict":"maybe","findings":[],"summary":"?"}`,
		`{"verdict":"fail","findings":[{"severity":"medium","file":"src/pricing.ts","issue":"Mensaje de error expone detalles","recommendation":"Usar un mensaje genérico"}],"summary":"Un riesgo menor."}`,
	}}
	rv := &Reviewer{GitHub: gh, LLM: fake, MaxAttempts: 2}
	rep := &fakeReporter{}
	res, terr := rv.Run(context.Background(), dispatch(validInput), rep)
	if terr != nil {
		t.Fatalf("unexpected error: %+v", terr)
	}
	out := res.Output.(*Output)
	if out.Verdict != "warn" { // fail without high-severity findings is downgraded by policy
		t.Fatalf("verdict = %s", out.Verdict)
	}
	if out.HeadSha != "abc1234def" || strings.Join(out.ReviewedFiles, ",") != "src/pricing.ts,tests/pricing.test.ts" {
		t.Fatalf("deterministic fields wrong: %+v", out)
	}
	if len(fake.prompts) != 2 || !strings.Contains(fake.prompts[1], "Your previous answer was rejected") || !strings.Contains(fake.prompts[1], "verdict must be one of") {
		t.Fatalf("repair prompt missing the validation error")
	}
	p := fake.prompts[0]
	for _, want := range []string{"Unknown coupons are ignored", "Ignorar cupones desconocidos", "PR #7 abierto", "<diff>", "applyCoupon", "Head SHA: abc1234def"} {
		if !strings.Contains(p, want) {
			t.Fatalf("prompt lacks %q", want)
		}
	}
	if len(res.Usage.LLMCalls) != 2 || res.Messages == nil || len(res.Artifacts) != 1 || !strings.HasPrefix(res.Summary, "Seguridad WARN") {
		t.Fatalf("bad TaskResult: %+v", res)
	}
	b, _ := json.Marshal(res)
	if !strings.Contains(string(b), `"output":{"verdict":"warn","findings":[{"severity":"medium"`) {
		t.Fatalf("wire shape: %s", b)
	}
}

func TestRunGivesUpAfterRepair(t *testing.T) {
	gh := newGH(t, &ghStub{headSha: "abc1234def"})
	fake := &scriptedLLM{answers: []string{`{"verdict":"x"}`, `{"verdict":"y"}`}}
	rv := &Reviewer{GitHub: gh, LLM: fake}
	_, terr := rv.Run(context.Background(), dispatch(validInput), &fakeReporter{})
	if terr == nil || terr.Code != contracts.ErrLLMInvalidOutput || !terr.Retryable || len(fake.prompts) != 2 {
		t.Fatalf("want LLM_INVALID_OUTPUT after 2 calls, got %+v (%d calls)", terr, len(fake.prompts))
	}
}

func TestRunQuotaIsNotRepaired(t *testing.T) {
	gh := newGH(t, &ghStub{headSha: "abc1234def"})
	fake := &scriptedLLM{errs: []error{&llm.Error{Code: contracts.ErrLLMQuotaUnavailable, Message: "exit 75", Retryable: true}}}
	rv := &Reviewer{GitHub: gh, LLM: fake}
	_, terr := rv.Run(context.Background(), dispatch(validInput), &fakeReporter{})
	if terr == nil || terr.Code != contracts.ErrLLMQuotaUnavailable || !terr.Retryable || len(fake.prompts) != 1 {
		t.Fatalf("quota errors must fail fast and retryable: %+v", terr)
	}
}

func TestRunInvalidInput(t *testing.T) {
	rv := &Reviewer{GitHub: NewGitHub("http://127.0.0.1:1"), LLM: &scriptedLLM{}}
	_, terr := rv.Run(context.Background(), dispatch(`{"repo":"bad repo","prNumber":1}`), &fakeReporter{})
	if terr == nil || terr.Code != contracts.ErrInvalidInput || terr.Retryable {
		t.Fatalf("want non-retryable INVALID_INPUT, got %+v", terr)
	}
}

func TestRunGitHubDownIsRetryableToolFailure(t *testing.T) {
	rv := &Reviewer{GitHub: NewGitHub("http://127.0.0.1:1"), LLM: &scriptedLLM{}}
	_, terr := rv.Run(context.Background(), dispatch(validInput), &fakeReporter{})
	if terr == nil || terr.Code != contracts.ErrToolFailed || !terr.Retryable {
		t.Fatalf("want retryable TOOL_FAILED, got %+v", terr)
	}
}

// End-to-end through the real CLI client with a fake `claude-tarea` script.
func TestRunWithFakeCLI(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "claude-tarea")
	script := `#!/bin/sh
echo "en cola: ninguna cuenta tiene margen ahora" >&2
sleep 0.2
echo "cuenta x reservada" >&2
cat > "` + dir + `/stdin"
echo '{"type":"result","is_error":false,"structured_output":{"verdict":"pass","findings":[],"summary":"La validación nueva reduce el riesgo."},"total_cost_usd":0.02,"usage":{"input_tokens":900,"output_tokens":80},"modelUsage":{"claude-sonnet-test":{"outputTokens":80}}}'
`
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	gh := newGH(t, &ghStub{headSha: "abc1234def"})
	rv := &Reviewer{GitHub: gh, LLM: llm.New(llm.Config{Bin: bin, Timeout: 10 * time.Second})}
	rep := &fakeReporter{}
	res, terr := rv.Run(context.Background(), dispatch(validInput), rep)
	if terr != nil {
		t.Fatalf("unexpected error: %+v", terr)
	}
	out := res.Output.(*Output)
	if out.Verdict != "pass" || res.Usage.LLMCalls[0].Model != "claude-sonnet-test" || res.Usage.LLMCalls[0].CostUsd != 0.02 {
		t.Fatalf("bad result: %+v %+v", out, res.Usage)
	}
	sawWaiting := false
	for i, w := range rep.waits {
		if w && strings.Contains(rep.texts[i], "cola") {
			sawWaiting = true
		}
	}
	if !sawWaiting || rep.waits[len(rep.waits)-1] {
		t.Fatalf("waiting progress not reported correctly: %v %v", rep.texts, rep.waits)
	}
	stdin, _ := os.ReadFile(filepath.Join(dir, "stdin"))
	if !strings.Contains(string(stdin), "<diff>") {
		t.Fatal("prompt was not sent on stdin")
	}
}

func TestRunEmptyDiffSkipsLLM(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("Accept"), "diff") {
			return // empty diff
		}
		w.Write([]byte(`{"number":7,"head":{"sha":"0123456789"},"base":{"ref":"main"}}`))
	}))
	t.Cleanup(srv.Close)
	fake := &scriptedLLM{}
	rv := &Reviewer{GitHub: NewGitHub(srv.URL), LLM: fake}
	res, terr := rv.Run(context.Background(), dispatch(`{"repo":"o/r","prNumber":7}`), &fakeReporter{})
	if terr != nil || res.Output.(*Output).Verdict != "pass" || len(fake.prompts) != 0 || res.Output.(*Output).HeadSha != "0123456789" {
		t.Fatalf("empty diff must pass without LLM: %+v %+v", terr, res)
	}
}

func TestRunCanceled(t *testing.T) {
	gh := newGH(t, &ghStub{headSha: "abc1234def"})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	rv := &Reviewer{GitHub: gh, LLM: &scriptedLLM{errs: []error{errors.New("never")}}}
	_, terr := rv.Run(ctx, dispatch(validInput), &fakeReporter{})
	if terr == nil || terr.Code != contracts.ErrCanceled {
		t.Fatalf("want CANCELED, got %+v", terr)
	}
}
