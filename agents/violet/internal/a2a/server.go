package a2a

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"github.com/funnelchat/nexus/agents/violet/internal/contracts"
)

// Reporter lets a running skill publish progress through status.message.
type Reporter interface {
	// Progress sets the progress text; waiting=true adds metadata "nexus/waiting": true.
	Progress(text string, waiting bool)
}

// Skill executes one dispatched task. Exactly one of the return values must be non-nil.
type Skill func(ctx context.Context, d *contracts.TaskDispatch, r Reporter) (*contracts.TaskResult, *contracts.TaskError)

const (
	maxBodyBytes  = 16 << 20
	taskRetention = time.Hour
)

type entry struct {
	task     Task
	cancel   context.CancelFunc
	done     chan struct{}
	finished time.Time
}

// Server is the A2A endpoint of the agent.
type Server struct {
	token   string
	card    []byte
	skills  map[string]Skill
	baseCtx context.Context
	log     *slog.Logger
	now     func() time.Time

	mu    sync.Mutex
	tasks map[string]*entry
	wg    sync.WaitGroup
}

// NewServer builds a server. baseCtx is the parent of every task context (cancel it on shutdown).
func NewServer(baseCtx context.Context, token string, card []byte, skills map[string]Skill, log *slog.Logger) *Server {
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Server{
		token:   token,
		card:    card,
		skills:  skills,
		baseCtx: baseCtx,
		log:     log,
		now:     time.Now,
		tasks:   map[string]*entry{},
	}
}

// Handler returns the HTTP handler (agent card, A2A JSON-RPC endpoint, health).
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/agent-card.json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(s.card)
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "activeTasks": s.Active()})
	})
	mux.HandleFunc("POST /a2a", s.handleRPC)
	return withVersion(mux)
}

// ProtocolVersion is the A2A wire version VIOLET speaks (NEXUS contract: 0.3 — message/send,
// tasks/get, tasks/cancel, parts with "kind").
const ProtocolVersion = "0.3"

// withVersion answers every response with `A2A-Version: 0.3`. Requests are accepted with or
// without the A2A-Version header (core sends "0.3").
func withVersion(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("A2A-Version", ProtocolVersion)
		next.ServeHTTP(w, r)
	})
}

// Active returns the number of non-terminal tasks.
func (s *Server) Active() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, e := range s.tasks {
		if !IsTerminal(e.task.Status.State) {
			n++
		}
	}
	return n
}

// Wait blocks until every task goroutine has returned (use after cancelling baseCtx).
func (s *Server) Wait() { s.wg.Wait() }

func (s *Server) authorized(r *http.Request) bool {
	h := r.Header.Get("Authorization")
	const prefix = "bearer "
	if len(h) <= len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) || s.token == "" {
		return false
	}
	got := strings.TrimSpace(h[len(prefix):])
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) == 1
}

func (s *Server) handleRPC(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		w.Header().Set("WWW-Authenticate", `Bearer realm="nexus-agent"`)
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED", "message": "missing or invalid bearer token"})
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		writeRPC(w, nil, nil, &rpcError{Code: codeInvalidRequest, Message: "cannot read body: " + err.Error()})
		return
	}
	var req rpcRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeRPC(w, nil, nil, &rpcError{Code: codeParseError, Message: "parse error: " + err.Error()})
		return
	}
	if req.JSONRPC != "2.0" || req.Method == "" {
		writeRPC(w, req.ID, nil, &rpcError{Code: codeInvalidRequest, Message: "invalid JSON-RPC 2.0 request"})
		return
	}
	var (
		result any
		rerr   *rpcError
	)
	switch req.Method {
	case "message/send":
		result, rerr = s.messageSend(r.Context(), req.Params)
	case "tasks/get":
		result, rerr = s.tasksGet(req.Params)
	case "tasks/cancel":
		result, rerr = s.tasksCancel(req.Params)
	default:
		rerr = &rpcError{Code: codeMethodNotFound, Message: "method not found: " + req.Method}
	}
	writeRPC(w, req.ID, result, rerr)
}

func (s *Server) messageSend(reqCtx context.Context, raw json.RawMessage) (any, *rpcError) {
	var p sendParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, &rpcError{Code: codeInvalidParams, Message: "invalid params: " + err.Error()}
	}
	var dispatch *contracts.TaskDispatch
	for _, part := range p.Message.Parts {
		if part.Kind != "data" || len(part.Data) == 0 {
			continue
		}
		var wrapper struct {
			Nexus *contracts.TaskDispatch `json:"nexus"`
		}
		if err := json.Unmarshal(part.Data, &wrapper); err != nil {
			return nil, &rpcError{Code: codeInvalidParams, Message: "invalid nexus dispatch: " + err.Error()}
		}
		if wrapper.Nexus != nil {
			dispatch = wrapper.Nexus
			break
		}
	}
	if dispatch == nil {
		return nil, &rpcError{Code: codeInvalidParams, Message: "message has no DataPart { nexus: TaskDispatch }"}
	}
	skillID, _ := p.Message.Metadata[MetaSkill].(string)
	if skillID == "" {
		skillID = dispatch.Skill
	}
	contextID := p.Message.ContextID
	if contextID == "" {
		contextID = dispatch.Run.RunID
	}

	s.prune()
	id := "task_" + randomHex(12)
	e := &entry{
		task: Task{
			Kind:      "task",
			ID:        id,
			ContextID: contextID,
			Status:    TaskStatus{State: StateSubmitted, Timestamp: s.stamp()},
			Metadata: map[string]any{
				MetaSkill:         skillID,
				"nexus/taskId":    dispatch.Run.TaskID,
				"nexus/nodeId":    dispatch.Run.NodeID,
				"nexus/messageId": p.Message.MessageID,
			},
		},
		done: make(chan struct{}),
	}

	skill, ok := s.skills[skillID]
	if !ok {
		s.mu.Lock()
		s.tasks[id] = e
		s.finishLocked(e, nil, &contracts.TaskError{
			Code:      contracts.ErrSkillNotSupported,
			Message:   fmt.Sprintf("skill %q is not supported by this agent", skillID),
			Retryable: false,
		})
		snap := e.task
		s.mu.Unlock()
		return snap, nil
	}

	ctx, cancel := context.WithCancel(s.baseCtx)
	e.cancel = cancel
	s.mu.Lock()
	s.tasks[id] = e
	snap := e.task
	s.mu.Unlock()

	s.log.Info("task submitted", "task", id, "skill", skillID, "run", dispatch.Run.RunID, "node", dispatch.Run.NodeID,
		"iteration", dispatch.Run.Iteration, "attempt", dispatch.Run.Attempt)
	s.wg.Add(1)
	go s.run(ctx, e, skill, dispatch)

	if p.Configuration != nil && p.Configuration.Blocking {
		select {
		case <-e.done:
		case <-reqCtx.Done():
		}
		s.mu.Lock()
		snap = e.task
		s.mu.Unlock()
	}
	return snap, nil
}

func (s *Server) run(ctx context.Context, e *entry, skill Skill, d *contracts.TaskDispatch) {
	defer s.wg.Done()
	defer e.cancel()
	var (
		res  *contracts.TaskResult
		terr *contracts.TaskError
	)
	func() {
		defer func() {
			if rec := recover(); rec != nil {
				s.log.Error("skill panicked", "task", e.task.ID, "panic", rec, "stack", string(debug.Stack()))
				terr = &contracts.TaskError{Code: contracts.ErrInternal, Message: fmt.Sprintf("panic: %v", rec), Retryable: true}
			}
		}()
		s.setStatus(e, StateWorking, "Iniciando revisión…", false)
		res, terr = skill(ctx, d, &reporter{s: s, e: e})
	}()
	if res == nil && terr == nil {
		terr = &contracts.TaskError{Code: contracts.ErrInternal, Message: "skill returned neither result nor error", Retryable: true}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if IsTerminal(e.task.Status.State) { // canceled meanwhile: the late result is discarded
		return
	}
	s.finishLocked(e, res, terr)
	s.log.Info("task finished", "task", e.task.ID, "state", e.task.Status.State)
}

// finishLocked moves a task to completed/failed with its nexus-result artifact. Caller holds s.mu.
func (s *Server) finishLocked(e *entry, res *contracts.TaskResult, terr *contracts.TaskError) {
	var (
		state string
		text  string
		data  any
	)
	if terr != nil {
		state, text = StateFailed, terr.Message
		data = map[string]any{"error": terr}
	} else {
		res.Normalize()
		state, text, data = StateCompleted, res.Summary, res
	}
	e.task.Artifacts = []Artifact{{
		ArtifactID: "art_" + randomHex(8),
		Name:       contracts.ResultArtifactName,
		Parts:      []Part{{Kind: "data", Data: data}},
	}}
	e.task.Status = TaskStatus{State: state, Message: s.agentMessage(e, text, false), Timestamp: s.stamp()}
	e.finished = s.now()
	closeOnce(e.done)
}

func (s *Server) tasksGet(raw json.RawMessage) (any, *rpcError) {
	var p taskIDParams
	if err := json.Unmarshal(raw, &p); err != nil || p.ID == "" {
		return nil, &rpcError{Code: codeInvalidParams, Message: "params.id is required"}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.tasks[p.ID]
	if !ok {
		return nil, &rpcError{Code: codeTaskNotFound, Message: "task not found: " + p.ID}
	}
	return e.task, nil
}

func (s *Server) tasksCancel(raw json.RawMessage) (any, *rpcError) {
	var p taskIDParams
	if err := json.Unmarshal(raw, &p); err != nil || p.ID == "" {
		return nil, &rpcError{Code: codeInvalidParams, Message: "params.id is required"}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.tasks[p.ID]
	if !ok {
		return nil, &rpcError{Code: codeTaskNotFound, Message: "task not found: " + p.ID}
	}
	if IsTerminal(e.task.Status.State) {
		// Idempotent: cancelling a finished task returns it unchanged.
		return e.task, nil
	}
	if e.cancel != nil {
		e.cancel() // kills the LLM process group, aborts HTTP calls
	}
	e.task.Status = TaskStatus{State: StateCanceled, Message: s.agentMessage(e, "Tarea cancelada por NEXUS", false), Timestamp: s.stamp()}
	e.finished = s.now()
	closeOnce(e.done)
	s.log.Info("task canceled", "task", e.task.ID)
	return e.task, nil
}

func (s *Server) setStatus(e *entry, state, text string, waiting bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if IsTerminal(e.task.Status.State) {
		return
	}
	e.task.Status = TaskStatus{State: state, Message: s.agentMessage(e, text, waiting), Timestamp: s.stamp()}
}

func (s *Server) agentMessage(e *entry, text string, waiting bool) *Message {
	if text == "" {
		return nil
	}
	m := &Message{
		Kind:      "message",
		Role:      "agent",
		MessageID: "msg_" + randomHex(8),
		ContextID: e.task.ContextID,
		TaskID:    e.task.ID,
		Parts:     []Part{{Kind: "text", Text: text}},
	}
	if waiting {
		m.Metadata = map[string]any{MetaWaiting: true}
	}
	return m
}

// prune drops terminal tasks older than taskRetention.
func (s *Server) prune() {
	s.mu.Lock()
	defer s.mu.Unlock()
	cutoff := s.now().Add(-taskRetention)
	for id, e := range s.tasks {
		if IsTerminal(e.task.Status.State) && !e.finished.IsZero() && e.finished.Before(cutoff) {
			delete(s.tasks, id)
		}
	}
}

func (s *Server) stamp() string { return s.now().UTC().Format(time.RFC3339Nano) }

type reporter struct {
	s *Server
	e *entry
}

func (r *reporter) Progress(text string, waiting bool) {
	r.s.setStatus(r.e, StateWorking, text, waiting)
}

func closeOnce(ch chan struct{}) {
	select {
	case <-ch:
	default:
		close(ch)
	}
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func writeRPC(w http.ResponseWriter, id json.RawMessage, result any, rerr *rpcError) {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	resp := rpcResponse{JSONRPC: "2.0", ID: id}
	if rerr != nil {
		resp.Error = rerr
	} else {
		resp.Result = result
	}
	writeJSON(w, http.StatusOK, resp)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		status = http.StatusInternalServerError
		b, _ = json.Marshal(rpcResponse{JSONRPC: "2.0", ID: json.RawMessage("null"),
			Error: &rpcError{Code: codeInternalError, Message: "cannot encode response: " + err.Error()}})
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(b)
}
