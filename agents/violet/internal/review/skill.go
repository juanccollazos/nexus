package review

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/funnelchat/nexus/agents/violet/internal/a2a"
	"github.com/funnelchat/nexus/agents/violet/internal/contracts"
	"github.com/funnelchat/nexus/agents/violet/internal/llm"
)

// Generator is the LLM port (implemented by *llm.Client).
type Generator interface {
	Generate(ctx context.Context, req llm.Request, onWaiting func(bool)) (json.RawMessage, contracts.LLMCallRecord, error)
}

// Reviewer implements the `security.review` skill.
type Reviewer struct {
	GitHub      *GitHub
	LLM         Generator
	Log         *slog.Logger
	MaxAttempts int // LLM attempts per task incl. the repair attempt (card: maxLlmCallsPerTask = 2)
}

// Input is the resolved node input.
type Input struct {
	Repo     string
	PRNumber int
	HeadSha  string
	Plan     json.RawMessage
}

// ParseInput decodes and validates the dispatch input.
func ParseInput(raw json.RawMessage) (*Input, error) {
	var m map[string]json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &m) != nil || m == nil {
		return nil, errors.New("input must be a JSON object")
	}
	in := &Input{Plan: m["plan"]}
	if err := json.Unmarshal(m["repo"], &in.Repo); err != nil || !repoRe.MatchString(in.Repo) {
		return nil, fmt.Errorf("input.repo must be \"owner/name\" (got %s)", string(m["repo"]))
	}
	var n any
	if err := json.Unmarshal(m["prNumber"], &n); err != nil {
		return nil, errors.New("input.prNumber is required")
	}
	switch v := n.(type) {
	case float64:
		in.PRNumber = int(v)
		if float64(in.PRNumber) != v {
			in.PRNumber = 0
		}
	case string:
		in.PRNumber, _ = strconv.Atoi(strings.TrimPrefix(strings.TrimSpace(v), "#"))
	}
	if in.PRNumber <= 0 {
		return nil, fmt.Errorf("input.prNumber must be a positive integer (got %s)", string(m["prNumber"]))
	}
	if raw, ok := m["headSha"]; ok && string(raw) != "null" {
		if err := json.Unmarshal(raw, &in.HeadSha); err != nil {
			return nil, errors.New("input.headSha must be a string")
		}
		in.HeadSha = strings.TrimSpace(in.HeadSha)
		if in.HeadSha != "" && !shaRe.MatchString(in.HeadSha) {
			return nil, fmt.Errorf("input.headSha is not a git SHA (got %q)", in.HeadSha)
		}
	}
	return in, nil
}

// Run executes one review. It matches the a2a.Skill signature.
func (rv *Reviewer) Run(ctx context.Context, d *contracts.TaskDispatch, rep a2a.Reporter) (*contracts.TaskResult, *contracts.TaskError) {
	log := rv.Log
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	log = log.With("run", d.Run.RunID, "node", d.Run.NodeID, "iteration", d.Run.Iteration, "attempt", d.Run.Attempt)
	var (
		logs  []string
		calls []contracts.LLMCallRecord
	)
	logf := func(format string, args ...any) {
		line := fmt.Sprintf(format, args...)
		logs = append(logs, line)
		log.Info(line)
	}
	failure := func(code, msg string, retryable bool) (*contracts.TaskResult, *contracts.TaskError) {
		if ctx.Err() != nil {
			code, msg, retryable = contracts.ErrCanceled, "task canceled: "+msg, true
		}
		logf("failed: %s %s", code, msg)
		return nil, &contracts.TaskError{Code: code, Message: msg, Retryable: retryable,
			Details: map[string]any{"logs": logs, "llmCalls": nonNil(calls)}}
	}

	in, err := ParseInput(d.Input)
	if err != nil {
		return failure(contracts.ErrInvalidInput, err.Error(), false)
	}

	// 1) Pull request + diff from the public GitHub API (anonymous, read-only).
	rep.Progress(fmt.Sprintf("Leyendo el diff del PR #%d en %s…", in.PRNumber, in.Repo), false)
	t0 := time.Now()
	pr, perr := rv.GitHub.FetchPR(ctx, in.Repo, in.PRNumber)
	if perr != nil {
		logf("PR metadata unavailable (%v); falling back to the PR diff", perr)
	}
	diff, err := rv.GitHub.FetchDiff(ctx, in.Repo, in.PRNumber, in.HeadSha, pr)
	if err != nil {
		return failure(contracts.ErrToolFailed, fmt.Sprintf("No se pudo obtener el diff del PR #%d: %v", in.PRNumber, err), IsRetryable(err))
	}
	headSha := in.HeadSha
	prTitle := ""
	prURL := fmt.Sprintf("https://github.com/%s/pull/%d", in.Repo, in.PRNumber)
	if headSha == "" && diff.HeadSha != "" {
		headSha = diff.HeadSha // git fallback: the commit that was actually reviewed
	}
	if pr != nil {
		if headSha == "" {
			headSha = pr.Head.Sha
		}
		prTitle = pr.Title
		if pr.HTMLURL != "" {
			prURL = pr.HTMLURL
		}
	}
	logf("diff fetched via %s: %d bytes, %d file(s) in %s", diff.Source, len(diff.Text), len(diff.Files), time.Since(t0).Round(time.Millisecond))

	artifact := contracts.ArtifactRef{
		ID:   fmt.Sprintf("security-review-%s-%d-%s", strings.ReplaceAll(in.Repo, "/", "-"), in.PRNumber, short(headSha)),
		Kind: "security_review", Name: fmt.Sprintf("Revisión de seguridad PR #%d", in.PRNumber),
		URI: prURL, Sha: headSha, MediaType: "application/json",
	}

	if len(diff.Files) == 0 || strings.TrimSpace(diff.Text) == "" {
		out := &Output{Verdict: "pass", Findings: []Finding{}, ReviewedFiles: []string{}, HeadSha: headSha,
			Summary: "El PR no contiene cambios que revisar."}
		logf("empty diff: verdict pass without LLM call")
		return rv.result(out, artifact, logs, calls), nil
	}

	// 2) Prompt (diff ≤ 60 KB + plan + Brain digest + inbox).
	trimmed, included, truncated := TrimDiff(diff.Text, MaxDiffBytes)
	if truncated {
		logf("diff truncated to %d bytes (%d of %d files)", len(trimmed), len(included), len(diff.Files))
	}
	pin := PromptInput{
		Repo: in.Repo, PRNumber: in.PRNumber, HeadSha: headSha, PRTitle: prTitle, Plan: in.Plan,
		Context: d.Context, Inbox: d.Inbox, Diff: trimmed, Files: included, AllFiles: len(diff.Files), Truncated: truncated,
	}
	analyzing := fmt.Sprintf("Analizando %d archivo(s) con el LLM…", len(included))
	onWaiting := func(waiting bool) {
		if waiting {
			rep.Progress("En cola de claude-tarea: esperando cupo del LLM…", true)
		} else {
			rep.Progress(analyzing, false)
		}
	}

	// 3) LLM call with one repair attempt.
	maxAttempts := rv.MaxAttempts
	if maxAttempts <= 0 {
		maxAttempts = 2
	}
	var verdict *Verdict
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if attempt == 1 {
			rep.Progress(analyzing, false)
		} else {
			rep.Progress("Respuesta del LLM inválida; reintentando con corrección…", false)
		}
		prompt := BuildPrompt(pin)
		raw, rec, gerr := rv.LLM.Generate(ctx, llm.Request{System: SystemPrompt, Prompt: prompt, Schema: LLMSchema, Purpose: "security-review"}, onWaiting)
		calls = append(calls, rec)
		logf("llm call %d: ok=%t model=%s in=%d out=%d cost=$%.4f %dms prompt=%dB",
			attempt, rec.OK, rec.Model, rec.InputTokens, rec.OutputTokens, rec.CostUsd, rec.DurationMs, len(prompt))
		if gerr != nil {
			var le *llm.Error
			if errors.As(gerr, &le) {
				if le.Repairable && attempt < maxAttempts {
					pin.RepairReason = le.Message
					continue
				}
				return failure(le.Code, le.Message, le.Retryable)
			}
			return failure(contracts.ErrInternal, gerr.Error(), true)
		}
		v, verr := ParseVerdict(raw)
		if verr != nil {
			logf("llm output rejected: %v", verr)
			if attempt < maxAttempts {
				pin.RepairReason = verr.Error()
				continue
			}
			return failure(contracts.ErrLLMInvalidOutput, "La salida del LLM no cumple el esquema tras la reparación: "+verr.Error(), true)
		}
		verdict = v
		break
	}
	if verdict == nil {
		return failure(contracts.ErrLLMInvalidOutput, "no valid LLM output", true)
	}

	// 4) Deterministic policy guard + final shape.
	for _, note := range Normalize(verdict) {
		logf("%s", note)
	}
	out := &Output{Verdict: verdict.Verdict, Findings: verdict.Findings, Summary: strings.TrimSpace(verdict.Summary),
		ReviewedFiles: included, HeadSha: headSha}
	if err := Validate(out); err != nil {
		return failure(contracts.ErrLLMInvalidOutput, err.Error(), true)
	}
	logf("verdict %s with %d finding(s)", out.Verdict, len(out.Findings))
	return rv.result(out, artifact, logs, calls), nil
}

func (rv *Reviewer) result(out *Output, art contracts.ArtifactRef, logs []string, calls []contracts.LLMCallRecord) *contracts.TaskResult {
	if out.Findings == nil {
		out.Findings = []Finding{}
	}
	if out.ReviewedFiles == nil {
		out.ReviewedFiles = []string{}
	}
	summary := fmt.Sprintf("Seguridad %s · %d hallazgo(s) en %d archivo(s): %s",
		strings.ToUpper(out.Verdict), len(out.Findings), len(out.ReviewedFiles), oneLine(out.Summary, 220))
	res := &contracts.TaskResult{
		Output:    out,
		Summary:   summary,
		Artifacts: []contracts.ArtifactRef{art},
		Usage:     contracts.Usage{LLMCalls: nonNil(calls)},
		Logs:      logs,
	}
	res.Normalize()
	return res
}

func nonNil(c []contracts.LLMCallRecord) []contracts.LLMCallRecord {
	if c == nil {
		return []contracts.LLMCallRecord{}
	}
	return c
}

func short(sha string) string {
	if len(sha) > 7 {
		return sha[:7]
	}
	if sha == "" {
		return "head"
	}
	return sha
}
