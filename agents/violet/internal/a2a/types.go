// Package a2a implements the agent side of the A2A JSON-RPC 2.0 wire used by NEXUS:
// GET /.well-known/agent-card.json and POST /a2a with message/send, tasks/get, tasks/cancel.
package a2a

import "encoding/json"

// Task states (A2A 0.3).
const (
	StateSubmitted = "submitted"
	StateWorking   = "working"
	StateCompleted = "completed"
	StateCanceled  = "canceled"
	StateFailed    = "failed"
)

// MetaWaiting is set to true on status.message while the agent waits for an external resource (LLM quota queue).
const MetaWaiting = "nexus/waiting"

// MetaSkill carries the skill id in message/send metadata.
const MetaSkill = "nexus/skill"

// Part is an outgoing A2A part (text or data).
type Part struct {
	Kind     string         `json:"kind"`
	Text     string         `json:"text,omitempty"`
	Data     any            `json:"data,omitempty"`
	Metadata map[string]any `json:"metadata,omitempty"`
}

// Message is an outgoing A2A message.
type Message struct {
	Kind      string         `json:"kind"`
	Role      string         `json:"role"`
	MessageID string         `json:"messageId"`
	ContextID string         `json:"contextId,omitempty"`
	TaskID    string         `json:"taskId,omitempty"`
	Parts     []Part         `json:"parts"`
	Metadata  map[string]any `json:"metadata,omitempty"`
}

// TaskStatus is the status of an A2A task.
type TaskStatus struct {
	State     string   `json:"state"`
	Message   *Message `json:"message,omitempty"`
	Timestamp string   `json:"timestamp"`
}

// Artifact is an A2A artifact.
type Artifact struct {
	ArtifactID  string `json:"artifactId"`
	Name        string `json:"name,omitempty"`
	Description string `json:"description,omitempty"`
	Parts       []Part `json:"parts"`
}

// Task is an A2A task as returned by message/send and tasks/get.
type Task struct {
	Kind      string         `json:"kind"`
	ID        string         `json:"id"`
	ContextID string         `json:"contextId"`
	Status    TaskStatus     `json:"status"`
	Artifacts []Artifact     `json:"artifacts,omitempty"`
	Metadata  map[string]any `json:"metadata,omitempty"`
}

// IsTerminal reports whether a state is final.
func IsTerminal(state string) bool {
	switch state {
	case StateCompleted, StateCanceled, StateFailed, "rejected":
		return true
	}
	return false
}

// ---- JSON-RPC ---------------------------------------------------------------------------------

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

// JSON-RPC / A2A error codes.
const (
	codeParseError        = -32700
	codeInvalidRequest    = -32600
	codeMethodNotFound    = -32601
	codeInvalidParams     = -32602
	codeInternalError     = -32603
	codeTaskNotFound      = -32001
	codeTaskNotCancelable = -32002
)

// incoming message/send params (parts keep raw data so the dispatch can be decoded strictly).
type sendParams struct {
	Message struct {
		Kind      string `json:"kind"`
		Role      string `json:"role"`
		MessageID string `json:"messageId"`
		ContextID string `json:"contextId"`
		Parts     []struct {
			Kind string          `json:"kind"`
			Text string          `json:"text"`
			Data json.RawMessage `json:"data"`
		} `json:"parts"`
		Metadata map[string]any `json:"metadata"`
	} `json:"message"`
	Configuration *struct {
		Blocking bool `json:"blocking"`
	} `json:"configuration"`
}

type taskIDParams struct {
	ID string `json:"id"`
}
