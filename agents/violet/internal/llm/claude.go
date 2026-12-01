// Package llm calls the Claude Code CLI (through the claude-tarea quota wrapper) exactly like the
// TypeScript ClaudeCliProvider described in docs/INTEGRATION.md §8.
package llm

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/funnelchat/nexus/agents/violet/internal/contracts"
)

// Config configures the CLI provider.
type Config struct {
	Bin            string        // NEXUS_CLAUDE_BIN (default "claude-tarea")
	Model          string        // NEXUS_LLM_MODEL (default "sonnet")
	Timeout        time.Duration // NEXUS_LLM_TIMEOUT_SEC (default 300 s)
	MaxConcurrency int           // NEXUS_LLM_MAX_CONCURRENCY (default 3)
	AgentID        string        // used in the claude-tarea task label "nexus:<agent>:<purpose>"
	ExtraEnv       []string      // appended to the process environment
	KillGrace      time.Duration // SIGTERM → SIGKILL grace period (default 3 s)
	Effort         string        // NEXUS_LLM_EFFORT: low|medium|high ⇒ "--effort <v>"; empty/invalid ⇒ flag omitted
}

// ValidEffort normalizes an effort level ("" when unset or not one of low|medium|high).
func ValidEffort(v string) string {
	switch e := strings.ToLower(strings.TrimSpace(v)); e {
	case "low", "medium", "high":
		return e
	}
	return ""
}

// Request is one structured-output generation.
type Request struct {
	System  string
	Prompt  string
	Schema  []byte // JSON Schema passed as --json-schema
	Purpose string // e.g. "security-review"
}

// Error is a classified LLM failure.
type Error struct {
	Code      string
	Message   string
	Retryable bool
	// Repairable means a second attempt with the error appended to the prompt may succeed.
	Repairable bool
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// Client runs the CLI. It is safe for concurrent use.
type Client struct {
	cfg Config
	sem chan struct{}
}

// New returns a client with defaults applied.
func New(cfg Config) *Client {
	if cfg.Bin == "" {
		cfg.Bin = "claude-tarea"
	}
	if cfg.Model == "" {
		cfg.Model = "sonnet"
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 300 * time.Second
	}
	if cfg.MaxConcurrency <= 0 {
		cfg.MaxConcurrency = 3
	}
	if cfg.AgentID == "" {
		cfg.AgentID = "violet"
	}
	if cfg.KillGrace <= 0 {
		cfg.KillGrace = 3 * time.Second
	}
	return &Client{cfg: cfg, sem: make(chan struct{}, cfg.MaxConcurrency)}
}

// Model returns the configured model alias.
func (c *Client) Model() string { return c.cfg.Model }

// Args builds the full argument list for a request (exported for tests and logs).
func (c *Client) Args(req Request) []string {
	var args []string
	if filepath.Base(c.cfg.Bin) == "claude-tarea" {
		args = append(args, fmt.Sprintf("nexus:%s:%s", c.cfg.AgentID, req.Purpose), "--tipo", "nexus", "--estimado", "1", "--")
	}
	args = append(args,
		"-p", "--output-format", "json",
		"--json-schema", string(req.Schema),
		"--model", c.cfg.Model,
		"--system-prompt", req.System,
		"--tools", "",
		"--setting-sources", "",
		"--strict-mcp-config",
		"--disable-slash-commands",
		"--no-session-persistence",
		"--max-turns", maxTurns(),
	)
	if e := ValidEffort(c.cfg.Effort); e != "" {
		args = append(args, "--effort", e)
	}
	return args
}

var (
	waitingRe  = regexp.MustCompile(`(?i)(en cola|esperando|waiting|queued)`)
	reservedRe = regexp.MustCompile(`(?i)(reservad[oa]|reserved)`)
)

// Generate runs one CLI process and returns its structured_output. The returned record is always
// filled (also on failure). onWaiting (optional) is called with true while claude-tarea waits in its
// quota queue and with false once a reservation is obtained.
func (c *Client) Generate(ctx context.Context, req Request, onWaiting func(bool)) (json.RawMessage, contracts.LLMCallRecord, error) {
	rec := contracts.LLMCallRecord{Provider: "claude-cli", Model: c.cfg.Model, Purpose: req.Purpose}
	start := time.Now()
	fail := func(e *Error) (json.RawMessage, contracts.LLMCallRecord, error) {
		rec.OK = false
		rec.Error = e.Error()
		rec.DurationMs = time.Since(start).Milliseconds()
		return nil, rec, e
	}

	select {
	case c.sem <- struct{}{}:
		defer func() { <-c.sem }()
	case <-ctx.Done():
		return fail(&Error{Code: contracts.ErrCanceled, Message: "canceled while waiting for an LLM slot", Retryable: true})
	}

	dir, err := os.MkdirTemp("", "violet-llm-")
	if err != nil {
		return fail(&Error{Code: contracts.ErrInternal, Message: "cannot create temp dir: " + err.Error(), Retryable: true})
	}
	defer os.RemoveAll(dir)

	cmd := exec.Command(c.cfg.Bin, c.Args(req)...)
	cmd.Dir = dir
	cmd.Env = c.env()
	cmd.Stdin = strings.NewReader(req.Prompt)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	stderr := &lineWriter{onLine: func(line string) {
		if onWaiting == nil {
			return
		}
		if reservedRe.MatchString(line) {
			onWaiting(false)
		} else if waitingRe.MatchString(line) {
			onWaiting(true)
		}
	}}
	cmd.Stderr = stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = 5 * time.Second

	if err := cmd.Start(); err != nil {
		return fail(&Error{Code: contracts.ErrLLMUnavailable, Message: fmt.Sprintf("cannot start %s: %v", c.cfg.Bin, err), Retryable: false})
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	timer := time.NewTimer(c.cfg.Timeout)
	defer timer.Stop()
	var waitErr error
	select {
	case waitErr = <-done:
	case <-ctx.Done():
		c.killGroup(cmd.Process.Pid, done)
		return fail(&Error{Code: contracts.ErrCanceled, Message: "LLM call canceled", Retryable: true})
	case <-timer.C:
		c.killGroup(cmd.Process.Pid, done)
		return fail(&Error{Code: contracts.ErrTimeout, Message: fmt.Sprintf("LLM call exceeded %s", c.cfg.Timeout), Retryable: true})
	}

	exitCode := 0
	if waitErr != nil {
		var ee *exec.ExitError
		if errors.As(waitErr, &ee) {
			exitCode = ee.ExitCode()
		} else {
			return fail(&Error{Code: contracts.ErrLLMUnavailable, Message: waitErr.Error(), Retryable: true})
		}
	}
	if exitCode == 75 || exitCode == 77 {
		return fail(&Error{Code: contracts.ErrLLMQuotaUnavailable,
			Message:   fmt.Sprintf("claude-tarea exited with %d (no quota available): %s", exitCode, stderr.Tail(300)),
			Retryable: true})
	}

	out, perr := ParseOutput(stdout.Bytes())
	if out != nil {
		rec.InputTokens = out.Usage.InputTokens + out.Usage.CacheCreationInputTokens
		rec.OutputTokens = out.Usage.OutputTokens
		rec.CacheReadTokens = out.Usage.CacheReadInputTokens
		rec.CostUsd = out.TotalCostUSD
		if m := out.PrimaryModel(); m != "" {
			rec.Model = m
		}
	}
	switch {
	case perr != nil:
		msg := perr.Error()
		if exitCode != 0 {
			msg = fmt.Sprintf("exit %d: %s; stderr: %s", exitCode, msg, stderr.Tail(300))
		}
		return fail(&Error{Code: contracts.ErrLLMInvalidOutput, Message: msg, Retryable: true, Repairable: true})
	case out.IsError:
		return fail(&Error{Code: contracts.ErrLLMInvalidOutput, Message: fmt.Sprintf("CLI reported is_error (exit %d, subtype %q): %s", exitCode, out.Subtype, truncate(out.Result, 300)), Retryable: true, Repairable: true})
	case exitCode != 0:
		return fail(&Error{Code: contracts.ErrLLMInvalidOutput, Message: fmt.Sprintf("CLI exited with %d: %s", exitCode, stderr.Tail(300)), Retryable: true, Repairable: true})
	}
	structured := out.Structured()
	if structured == nil {
		return fail(&Error{Code: contracts.ErrLLMInvalidOutput, Message: "CLI output has no structured_output", Retryable: true, Repairable: true})
	}
	rec.OK = true
	rec.DurationMs = time.Since(start).Milliseconds()
	return structured, rec, nil
}

// secretEnv reports variables the CLI must never receive (NEXUS/GitHub credentials).
func secretEnv(key string) bool {
	k := strings.ToUpper(key)
	switch k {
	case "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PAT", "NEXUS_AGENT_TOKEN", "NEXUS_MASTER_SECRET", "NEXUS_INGEST_TOKEN", "VERCEL_TOKEN", "NGROK_AUTHTOKEN":
		return true
	}
	if strings.HasPrefix(k, "NEXUS_") && (strings.Contains(k, "TOKEN") || strings.Contains(k, "SECRET")) {
		return true
	}
	return (strings.HasPrefix(k, "GITHUB_") || strings.HasPrefix(k, "GH_")) && strings.Contains(k, "TOKEN")
}

// env is the CLI environment: the process env minus credentials (HOME, PATH, CLAUDE_RESERVAS_*,
// XDG_CONFIG_HOME, CLAUDE_CODE_OAUTH_TOKEN… are kept), plus ExtraEnv and the reservation defaults.
func (c *Client) env() []string {
	var env []string
	for _, kv := range os.Environ() {
		if k, _, _ := strings.Cut(kv, "="); secretEnv(k) {
			continue
		}
		env = append(env, kv)
	}
	env = append(env, c.cfg.ExtraEnv...)
	has := func(k string) bool {
		for _, kv := range env {
			if strings.HasPrefix(kv, k+"=") && len(kv) > len(k)+1 {
				return true
			}
		}
		return false
	}
	if !has("CLAUDE_RESERVAS_AGENTE") {
		env = append(env, "CLAUDE_RESERVAS_AGENTE=nexus-"+c.cfg.AgentID)
	}
	if !has("CLAUDE_RESERVAS_ESPERA_MAX_MIN") {
		env = append(env, "CLAUDE_RESERVAS_ESPERA_MAX_MIN=10")
	}
	return env
}

// killGroup terminates the whole process group (wrapper + claude + children): SIGTERM first so
// claude-tarea can release its reservation, SIGKILL after the grace period.
func (c *Client) killGroup(pid int, done <-chan error) {
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	select {
	case <-done:
		return
	case <-time.After(c.cfg.KillGrace):
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	<-done
}

// CLIOutput is the single JSON object printed by `claude -p --output-format json`.
type CLIOutput struct {
	Type             string          `json:"type"`
	Subtype          string          `json:"subtype"`
	IsError          bool            `json:"is_error"`
	Result           string          `json:"result"`
	StructuredOutput json.RawMessage `json:"structured_output"`
	TotalCostUSD     float64         `json:"total_cost_usd"`
	DurationMs       int64           `json:"duration_ms"`
	Usage            struct {
		InputTokens              int64 `json:"input_tokens"`
		OutputTokens             int64 `json:"output_tokens"`
		CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
		CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
	} `json:"usage"`
	ModelUsage map[string]struct {
		InputTokens  int64   `json:"inputTokens"`
		OutputTokens int64   `json:"outputTokens"`
		CostUSD      float64 `json:"costUSD"`
	} `json:"modelUsage"`
}

// ParseOutput decodes the CLI stdout. It tolerates noise before the JSON object (wrapper output).
func ParseOutput(stdout []byte) (*CLIOutput, error) {
	trimmed := bytes.TrimSpace(stdout)
	if len(trimmed) == 0 {
		return nil, errors.New("empty CLI output")
	}
	var out CLIOutput
	if err := json.Unmarshal(trimmed, &out); err == nil {
		return &out, nil
	}
	// Fallback: the last line that is a complete JSON object.
	lines := bytes.Split(trimmed, []byte("\n"))
	for i := len(lines) - 1; i >= 0; i-- {
		l := bytes.TrimSpace(lines[i])
		if len(l) == 0 || l[0] != '{' {
			continue
		}
		if err := json.Unmarshal(l, &out); err == nil {
			return &out, nil
		}
	}
	return nil, fmt.Errorf("CLI output is not JSON: %s", truncate(string(trimmed), 200))
}

// Structured returns structured_output, or a JSON object embedded in `result` as a fallback.
func (o *CLIOutput) Structured() json.RawMessage {
	s := bytes.TrimSpace(o.StructuredOutput)
	if len(s) > 0 && !bytes.Equal(s, []byte("null")) {
		return json.RawMessage(s)
	}
	r := strings.TrimSpace(o.Result)
	r = strings.TrimPrefix(r, "```json")
	r = strings.TrimPrefix(r, "```")
	r = strings.TrimSuffix(r, "```")
	r = strings.TrimSpace(r)
	if strings.HasPrefix(r, "{") && json.Valid([]byte(r)) {
		return json.RawMessage(r)
	}
	return nil
}

// PrimaryModel returns the model with most output tokens in modelUsage.
func (o *CLIOutput) PrimaryModel() string {
	keys := make([]string, 0, len(o.ModelUsage))
	for k := range o.ModelUsage {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	best, bestOut := "", int64(-1)
	for _, k := range keys {
		if u := o.ModelUsage[k]; u.OutputTokens > bestOut {
			best, bestOut = k, u.OutputTokens
		}
	}
	return best
}

// lineWriter splits stderr into lines, calls onLine for each and keeps a bounded tail.
type lineWriter struct {
	mu      sync.Mutex
	onLine  func(string)
	partial []byte
	tail    []byte
}

func (w *lineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.tail = append(w.tail, p...)
	if len(w.tail) > 4096 {
		w.tail = w.tail[len(w.tail)-4096:]
	}
	w.partial = append(w.partial, p...)
	for {
		i := bytes.IndexByte(w.partial, '\n')
		if i < 0 {
			break
		}
		line := string(w.partial[:i])
		w.partial = w.partial[i+1:]
		if w.onLine != nil {
			w.onLine(line)
		}
	}
	if len(w.partial) > 8192 { // a very long line without newline: flush it
		if w.onLine != nil {
			w.onLine(string(w.partial))
		}
		w.partial = nil
	}
	return len(p), nil
}

// Tail returns the last n bytes of stderr (single line, trimmed).
func (w *lineWriter) Tail(n int) string {
	w.mu.Lock()
	defer w.mu.Unlock()
	t := strings.TrimSpace(string(w.tail))
	if len(t) > n {
		t = t[len(t)-n:]
	}
	return strings.ReplaceAll(t, "\n", " | ")
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// maxTurns > 1 lets the CLI retry internally when the first structured output fails schema validation
// (with --max-turns 1, large schemas can end in subtype "error_max_turns", exit 1).
func maxTurns() string {
	if v := os.Getenv("NEXUS_LLM_MAX_TURNS"); v != "" {
		return v
	}
	return "4"
}
