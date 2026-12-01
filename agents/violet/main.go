// VIOLET — Security Reviewer agent of NEXUS, written in Go.
//
// NEXUS only knows VIOLET through its agent card (/.well-known/agent-card.json) and the A2A
// JSON-RPC wire (POST /a2a). Nothing in NEXUS core is specific to this agent or to Go.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/funnelchat/nexus/agents/violet/internal/a2a"
	"github.com/funnelchat/nexus/agents/violet/internal/card"
	"github.com/funnelchat/nexus/agents/violet/internal/llm"
	"github.com/funnelchat/nexus/agents/violet/internal/nexus"
	"github.com/funnelchat/nexus/agents/violet/internal/review"
)

type config struct {
	AgentID        string
	Port           string
	Host           string
	AgentURL       string
	NexusURL       string
	Token          string
	ClaudeBin      string
	Model          string
	LLMTimeout     time.Duration
	LLMConcurrency int
	GitHubAPI      string
	GitRemote      string
	Effort         string
	CardPath       string
}

func env(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if v, err := strconv.Atoi(env(k, "")); err == nil && v > 0 {
		return v
	}
	return def
}

func loadConfig() config {
	c := config{
		AgentID:        env("AGENT_ID", "violet"),
		Port:           env("AGENT_PORT", "4105"),
		Host:           env("AGENT_HOST", ""),
		NexusURL:       env("NEXUS_URL", "http://localhost:4000"),
		Token:          env("NEXUS_AGENT_TOKEN", ""),
		ClaudeBin:      env("NEXUS_CLAUDE_BIN", "claude-tarea"),
		Model:          env("NEXUS_LLM_MODEL", "sonnet"),
		LLMTimeout:     time.Duration(envInt("NEXUS_LLM_TIMEOUT_SEC", 300)) * time.Second,
		LLMConcurrency: envInt("NEXUS_LLM_MAX_CONCURRENCY", 3),
		GitHubAPI:      env("GITHUB_API_URL", "https://api.github.com"),
		// Anonymous git fallback when the REST API is rate limited or down.
		GitRemote: env("NEXUS_GIT_REMOTE_BASE", "https://github.com"),
		Effort:    llm.ValidEffort(env("NEXUS_LLM_EFFORT", "")),
		CardPath:  env("VIOLET_CARD_PATH", ""),
	}
	c.AgentURL = env("AGENT_URL", "http://localhost:"+c.Port)
	return c
}

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(log); err != nil {
		log.Error("violet stopped", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg := loadConfig()
	if cfg.Token == "" {
		return errors.New("NEXUS_AGENT_TOKEN is required (the A2A endpoint never runs unauthenticated)")
	}

	cardPath, err := card.Find(card.DefaultCandidates(cfg.CardPath)...)
	if err != nil {
		return err
	}
	cardJSON, profileID, err := card.Build(cardPath, cfg.AgentURL, map[string]card.IO{
		review.SkillID: {Input: review.InputSchema, Output: review.OutputSchema},
	})
	if err != nil {
		return err
	}
	if profileID != cfg.AgentID {
		log.Warn("AGENT_ID differs from the card profile id; core binds the token to the profile id",
			"agentId", cfg.AgentID, "profileId", profileID)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	tasksCtx, cancelTasks := context.WithCancel(context.Background())
	defer cancelTasks()

	gh := review.NewGitHub(cfg.GitHubAPI)
	gh.GitRemote = strings.TrimRight(cfg.GitRemote, "/")
	reviewer := &review.Reviewer{
		GitHub: gh,
		LLM: llm.New(llm.Config{
			Bin: cfg.ClaudeBin, Model: cfg.Model, Timeout: cfg.LLMTimeout,
			MaxConcurrency: cfg.LLMConcurrency, AgentID: cfg.AgentID, Effort: cfg.Effort,
		}),
		Log:         log.With("skill", review.SkillID),
		MaxAttempts: 2,
	}
	srv := a2a.NewServer(tasksCtx, cfg.Token, cardJSON, map[string]a2a.Skill{review.SkillID: reviewer.Run}, log.With("component", "a2a"))

	httpSrv := &http.Server{
		Addr:              net.JoinHostPort(cfg.Host, cfg.Port),
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	ln, err := net.Listen("tcp", httpSrv.Addr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", httpSrv.Addr, err)
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- httpSrv.Serve(ln) }()
	log.Info("VIOLET listening", "addr", ln.Addr().String(), "card", cardPath, "a2a", cfg.AgentURL+"/a2a",
		"llm", cfg.ClaudeBin, "model", cfg.Model, "effort", cfg.Effort, "gitFallback", gh.GitRemote)

	core := &nexus.Client{
		NexusURL: cfg.NexusURL, AgentID: cfg.AgentID, AgentURL: cfg.AgentURL, Token: cfg.Token,
		Log: log.With("component", "registry"), Busy: func() bool { return srv.Active() > 0 },
	}
	go core.Run(ctx)

	select {
	case <-ctx.Done():
		log.Info("shutdown signal received")
	case err := <-serveErr:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	}

	// Graceful shutdown: stop accepting requests, cancel running tasks (kills LLM process groups).
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(shutdownCtx)
	cancelTasks()
	done := make(chan struct{})
	go func() { srv.Wait(); close(done) }()
	select {
	case <-done:
	case <-shutdownCtx.Done():
		log.Warn("tasks did not stop in time")
	}
	log.Info("VIOLET stopped")
	return nil
}
