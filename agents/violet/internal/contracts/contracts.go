// Package contracts mirrors, by hand, the subset of the NEXUS wire contracts
// (packages/contracts/src/a2a.ts, message.ts, brain.ts) that VIOLET needs.
// NEXUS never sees this code: it only sees the agent card and the A2A JSON-RPC wire.
package contracts

import "encoding/json"

// ResultArtifactName is the A2A artifact name that carries a TaskResult / TaskError.
const ResultArtifactName = "nexus-result"

// ProfileExtURI is the URI of the NEXUS agent-profile extension inside the agent card.
const ProfileExtURI = "https://nexus.funnelchat.dev/extensions/agent-profile/v1"

// TaskDispatch is the DataPart payload `{ nexus: TaskDispatch }` of a message/send.
type TaskDispatch struct {
	Envelope json.RawMessage `json:"envelope,omitempty"`
	Skill    string          `json:"skill"`
	Run      DispatchRunInfo `json:"run"`
	Input    json.RawMessage `json:"input"`
	Context  *ContextPacket  `json:"context"`
	Inbox    []Envelope      `json:"inbox"`
	NexusURL string          `json:"nexusUrl"`
}

// DispatchRunInfo is the run metadata attached to every dispatch.
type DispatchRunInfo struct {
	RunID           string         `json:"runId"`
	WorkflowID      string         `json:"workflowId"`
	WorkflowVersion int            `json:"workflowVersion"`
	NodeID          string         `json:"nodeId"`
	TaskID          string         `json:"taskId"`
	Iteration       int            `json:"iteration"`
	Attempt         int            `json:"attempt"`
	TraceID         string         `json:"traceId"`
	SpanID          string         `json:"spanId"`
	Deadline        string         `json:"deadline"`
	Options         map[string]any `json:"options"`
}

// ContextPacket is the subset of the Brain context packet VIOLET uses (the digest goes into the prompt).
type ContextPacket struct {
	ID           string `json:"id"`
	BrainVersion int    `json:"brainVersion"`
	Digest       string `json:"digest"`
}

// Envelope is the subset of a bus message VIOLET reads from its inbox.
type Envelope struct {
	ID      string `json:"id"`
	From    string `json:"from"`
	To      string `json:"to"`
	Type    string `json:"type"`
	Content struct {
		Summary string          `json:"summary"`
		Data    json.RawMessage `json:"data,omitempty"`
	} `json:"content"`
}

// ArtifactRef points to an artifact produced by a task.
type ArtifactRef struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	URI       string `json:"uri"`
	MediaType string `json:"mediaType,omitempty"`
	Sha       string `json:"sha,omitempty"`
	Inline    any    `json:"inline,omitempty"`
}

// OutboundMessage is a message the agent asks NEXUS to route.
type OutboundMessage struct {
	To        string        `json:"to"`
	Type      string        `json:"type"`
	Summary   string        `json:"summary"`
	Data      any           `json:"data,omitempty"`
	Artifacts []ArtifactRef `json:"artifacts"`
	InReplyTo string        `json:"inReplyTo,omitempty"`
}

// LLMCallRecord describes one LLM invocation (one per CLI process).
type LLMCallRecord struct {
	Provider        string  `json:"provider"`
	Model           string  `json:"model"`
	Purpose         string  `json:"purpose"`
	InputTokens     int64   `json:"inputTokens"`
	OutputTokens    int64   `json:"outputTokens"`
	CacheReadTokens int64   `json:"cacheReadTokens"`
	CostUsd         float64 `json:"costUsd"`
	DurationMs      int64   `json:"durationMs"`
	OK              bool    `json:"ok"`
	Error           string  `json:"error,omitempty"`
}

// Usage groups the LLM calls of a task.
type Usage struct {
	LLMCalls []LLMCallRecord `json:"llmCalls"`
}

// TaskResult is the content of the "nexus-result" artifact when a task completes.
type TaskResult struct {
	Output    any               `json:"output"`
	Summary   string            `json:"summary"`
	Artifacts []ArtifactRef     `json:"artifacts"`
	Messages  []OutboundMessage `json:"messages"`
	Usage     Usage             `json:"usage"`
	Logs      []string          `json:"logs"`
}

// Normalize replaces nil slices with empty ones: zod `.default([])` accepts a missing key but rejects null.
func (r *TaskResult) Normalize() {
	if r.Artifacts == nil {
		r.Artifacts = []ArtifactRef{}
	}
	if r.Messages == nil {
		r.Messages = []OutboundMessage{}
	}
	for i := range r.Messages {
		if r.Messages[i].Artifacts == nil {
			r.Messages[i].Artifacts = []ArtifactRef{}
		}
	}
	if r.Usage.LLMCalls == nil {
		r.Usage.LLMCalls = []LLMCallRecord{}
	}
	if r.Logs == nil {
		r.Logs = []string{}
	}
	if r.Output == nil {
		r.Output = map[string]any{}
	}
}

// TaskError is the payload `{ error: TaskError }` of a failed task.
type TaskError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
	Details   any    `json:"details,omitempty"`
}

func (e *TaskError) Error() string { return e.Code + ": " + e.Message }

// Common error codes (see TaskErrorSchema in a2a.ts).
const (
	ErrInvalidInput        = "INVALID_INPUT"
	ErrSkillNotSupported   = "SKILL_NOT_SUPPORTED"
	ErrToolFailed          = "TOOL_FAILED"
	ErrLLMQuotaUnavailable = "LLM_QUOTA_UNAVAILABLE"
	ErrLLMInvalidOutput    = "LLM_INVALID_OUTPUT"
	ErrLLMUnavailable      = "LLM_UNAVAILABLE"
	ErrTimeout             = "TIMEOUT"
	ErrCanceled            = "CANCELED"
	ErrInternal            = "INTERNAL"
)
