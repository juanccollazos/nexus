package llm

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/funnelchat/nexus/agents/violet/internal/contracts"
)

const sampleOK = `{"type":"result","subtype":"success","is_error":false,"duration_ms":1234,"result":"","structured_output":{"verdict":"pass","findings":[],"summary":"Sin riesgos."},"total_cost_usd":0.0123,"usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":2000,"cache_creation_input_tokens":10},"modelUsage":{"claude-haiku-x":{"inputTokens":5,"outputTokens":3,"costUSD":0.0001},"claude-sonnet-x":{"inputTokens":100,"outputTokens":50,"costUSD":0.0122}}}`

// fakeCLI writes an executable shell script named `name` whose body is `body`.
func fakeCLI(t *testing.T, name, body string) (bin, dir string) {
	t.Helper()
	dir = t.TempDir()
	bin = filepath.Join(dir, name)
	script := "#!/bin/sh\nD=\"" + dir + "\"\n" + body + "\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin, dir
}

func req() Request {
	return Request{System: "sys prompt", Prompt: "the prompt on stdin", Schema: []byte(`{"type":"object"}`), Purpose: "security-review"}
}

func TestGenerateOKWrapperArgsStdinEnvAndWaiting(t *testing.T) {
	bin, dir := fakeCLI(t, "claude-tarea", `
echo "en cola: ninguna cuenta tiene margen ahora" >&2
echo "cuenta x@example.com reservada (1% de 5 h)" >&2
printf '%s\n' "$@" > "$D/args"
cat > "$D/stdin"
env > "$D/env"
cat <<'EOF'
`+sampleOK+`
EOF`)
	c := New(Config{Bin: bin, Model: "sonnet", Timeout: 10 * time.Second, AgentID: "violet"})
	var mu sync.Mutex
	var waits []bool
	raw, rec, err := c.Generate(context.Background(), req(), func(w bool) { mu.Lock(); waits = append(waits, w); mu.Unlock() })
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(string(raw), `"verdict":"pass"`) {
		t.Fatalf("structured output not returned: %s", raw)
	}
	if !rec.OK || rec.Model != "claude-sonnet-x" || rec.InputTokens != 110 || rec.OutputTokens != 50 || rec.CacheReadTokens != 2000 || rec.CostUsd != 0.0123 || rec.Provider != "claude-cli" || rec.Purpose != "security-review" {
		t.Fatalf("bad record: %+v", rec)
	}
	args, _ := os.ReadFile(filepath.Join(dir, "args"))
	want := []string{"nexus:violet:security-review", "--tipo", "nexus", "--estimado", "1", "--", "-p", "--output-format", "json",
		"--json-schema", `{"type":"object"}`, "--model", "sonnet", "--system-prompt", "sys prompt", "--tools", "", "--setting-sources", "",
		"--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--max-turns", "4"}
	if got := strings.Split(strings.TrimSuffix(string(args), "\n"), "\n"); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("args mismatch\n got: %q\nwant: %q", got, want)
	}
	stdin, _ := os.ReadFile(filepath.Join(dir, "stdin"))
	if string(stdin) != "the prompt on stdin" {
		t.Fatalf("stdin = %q", stdin)
	}
	envOut, _ := os.ReadFile(filepath.Join(dir, "env"))
	if !strings.Contains(string(envOut), "CLAUDE_RESERVAS_AGENTE=") || !strings.Contains(string(envOut), "CLAUDE_RESERVAS_ESPERA_MAX_MIN=") {
		t.Fatalf("reservation env missing:\n%s", envOut)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(waits) != 2 || waits[0] != true || waits[1] != false {
		t.Fatalf("waiting callbacks = %v, want [true false]", waits)
	}
}

func TestArgsWithoutWrapper(t *testing.T) {
	c := New(Config{Bin: "/usr/bin/claude"})
	args := c.Args(req())
	if args[0] != "-p" {
		t.Fatalf("plain claude must not get wrapper args: %q", args[:3])
	}
}

func TestGenerateIsError(t *testing.T) {
	bin, _ := fakeCLI(t, "fake-claude", `cat >/dev/null
echo '{"type":"result","subtype":"error_max_turns","is_error":true,"result":"boom","total_cost_usd":0.001,"usage":{"input_tokens":1,"output_tokens":1}}'`)
	c := New(Config{Bin: bin, Timeout: 10 * time.Second})
	_, rec, err := c.Generate(context.Background(), req(), nil)
	var le *Error
	if !errors.As(err, &le) || le.Code != contracts.ErrLLMInvalidOutput || !le.Repairable || !le.Retryable {
		t.Fatalf("want repairable LLM_INVALID_OUTPUT, got %v", err)
	}
	if rec.OK || rec.Error == "" || rec.CostUsd != 0.001 {
		t.Fatalf("bad failure record: %+v", rec)
	}
}

func TestGenerateQuotaExit75And77(t *testing.T) {
	for _, code := range []string{"75", "77"} {
		bin, _ := fakeCLI(t, "claude-tarea", "cat >/dev/null\necho 'no hay ninguna cuenta con margen' >&2\nexit "+code)
		c := New(Config{Bin: bin, Timeout: 10 * time.Second})
		_, rec, err := c.Generate(context.Background(), req(), nil)
		var le *Error
		if !errors.As(err, &le) || le.Code != contracts.ErrLLMQuotaUnavailable || !le.Retryable || le.Repairable {
			t.Fatalf("exit %s: want retryable LLM_QUOTA_UNAVAILABLE, got %v", code, err)
		}
		if rec.OK {
			t.Fatalf("record must be marked failed")
		}
	}
}

func TestGenerateMissingStructuredOutputFallsBackToResult(t *testing.T) {
	bin, _ := fakeCLI(t, "fake-claude", "cat >/dev/null\necho '{\"type\":\"result\",\"is_error\":false,\"result\":\"```json\\n{\\\"verdict\\\":\\\"warn\\\",\\\"findings\\\":[],\\\"summary\\\":\\\"x\\\"}\\n```\",\"structured_output\":null}'")
	c := New(Config{Bin: bin, Timeout: 10 * time.Second})
	raw, _, err := c.Generate(context.Background(), req(), nil)
	if err != nil || !strings.Contains(string(raw), `"warn"`) {
		t.Fatalf("fallback to result failed: %v %s", err, raw)
	}
}

func TestGenerateNoJSON(t *testing.T) {
	bin, _ := fakeCLI(t, "fake-claude", "cat >/dev/null\necho 'not json at all'")
	c := New(Config{Bin: bin, Timeout: 10 * time.Second})
	_, _, err := c.Generate(context.Background(), req(), nil)
	var le *Error
	if !errors.As(err, &le) || le.Code != contracts.ErrLLMInvalidOutput || !le.Repairable {
		t.Fatalf("want repairable invalid output, got %v", err)
	}
}

func TestGenerateTimeoutKillsProcessGroup(t *testing.T) {
	bin, dir := fakeCLI(t, "fake-claude", `cat >/dev/null
sleep 30 &
echo $! > "$D/child"
wait`)
	c := New(Config{Bin: bin, Timeout: 300 * time.Millisecond, KillGrace: time.Second})
	start := time.Now()
	_, _, err := c.Generate(context.Background(), req(), nil)
	var le *Error
	if !errors.As(err, &le) || le.Code != contracts.ErrTimeout || !le.Retryable {
		t.Fatalf("want TIMEOUT, got %v", err)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("timeout took too long: %s", time.Since(start))
	}
	assertDead(t, dir)
}

func TestGenerateCancelKillsProcessGroup(t *testing.T) {
	bin, dir := fakeCLI(t, "fake-claude", `cat >/dev/null
sleep 30 &
echo $! > "$D/child"
wait`)
	c := New(Config{Bin: bin, Timeout: time.Minute, KillGrace: time.Second})
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(300 * time.Millisecond); cancel() }()
	_, _, err := c.Generate(ctx, req(), nil)
	var le *Error
	if !errors.As(err, &le) || le.Code != contracts.ErrCanceled {
		t.Fatalf("want CANCELED, got %v", err)
	}
	assertDead(t, dir)
}

func TestGenerateMissingBinary(t *testing.T) {
	c := New(Config{Bin: filepath.Join(t.TempDir(), "does-not-exist")})
	_, rec, err := c.Generate(context.Background(), req(), nil)
	var le *Error
	if !errors.As(err, &le) || le.Code != contracts.ErrLLMUnavailable || le.Retryable {
		t.Fatalf("want non-retryable LLM_UNAVAILABLE, got %v", err)
	}
	if rec.OK {
		t.Fatal("record must be failed")
	}
}

func TestParseOutputWithNoise(t *testing.T) {
	out, err := ParseOutput([]byte("some wrapper noise\n" + sampleOK + "\n"))
	if err != nil || out.PrimaryModel() != "claude-sonnet-x" || out.Structured() == nil {
		t.Fatalf("parse with noise failed: %v %+v", err, out)
	}
	if _, err := ParseOutput(nil); err == nil {
		t.Fatal("empty output must fail")
	}
}

// assertDead checks that the grandchild recorded in $D/child is no longer running.
func assertDead(t *testing.T, dir string) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "child"))
	if err != nil {
		t.Fatalf("child pid not recorded: %v", err)
	}
	pid := strings.TrimSpace(string(b))
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat("/proc/" + pid); os.IsNotExist(err) {
			return
		}
		st, _ := os.ReadFile("/proc/" + pid + "/stat")
		if strings.Contains(string(st), ") Z ") { // zombie = dead, awaiting reaping by init
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("grandchild %s still alive after the process group kill", pid)
}

func TestArgsEffort(t *testing.T) {
	has := func(args []string, v string) bool {
		for i, a := range args {
			if a == "--effort" && i+1 < len(args) && args[i+1] == v {
				return true
			}
		}
		return false
	}
	if !has(New(Config{Bin: "/usr/bin/claude", Effort: "high"}).Args(req()), "high") {
		t.Fatal("--effort high expected")
	}
	if !has(New(Config{Bin: "claude-tarea", Effort: " LOW "}).Args(req()), "low") {
		t.Fatal("effort must be normalized")
	}
	for _, e := range []string{"", "turbo"} {
		for _, a := range New(Config{Bin: "/usr/bin/claude", Effort: e}).Args(req()) {
			if a == "--effort" {
				t.Fatalf("effort %q must not add --effort", e)
			}
		}
	}
}

func TestEnvStripsCredentialsButKeepsCLIAuth(t *testing.T) {
	for k, v := range map[string]string{
		"GITHUB_TOKEN": "ghp_x", "GH_TOKEN": "gh_x", "NEXUS_AGENT_TOKEN": "agent-secret", "NEXUS_MASTER_SECRET": "master-secret",
		"NEXUS_INGEST_TOKEN": "ingest-secret", "CLAUDE_CODE_OAUTH_TOKEN": "oauth-keep", "XDG_CONFIG_HOME": "/cfg", "CLAUDE_RESERVAS_AGENTE": "nexus-violet-x",
	} {
		t.Setenv(k, v)
	}
	env := strings.Join(New(Config{AgentID: "violet"}).env(), "\n")
	for _, bad := range []string{"GITHUB_TOKEN=", "GH_TOKEN=", "NEXUS_AGENT_TOKEN=", "NEXUS_MASTER_SECRET=", "NEXUS_INGEST_TOKEN=", "secret", "ghp_x"} {
		if strings.Contains(env, bad) {
			t.Fatalf("CLI env leaks %q", bad)
		}
	}
	for _, good := range []string{"CLAUDE_CODE_OAUTH_TOKEN=oauth-keep", "XDG_CONFIG_HOME=/cfg", "CLAUDE_RESERVAS_AGENTE=nexus-violet-x", "CLAUDE_RESERVAS_ESPERA_MAX_MIN=10", "PATH="} {
		if !strings.Contains(env, good) {
			t.Fatalf("CLI env misses %q", good)
		}
	}
}
