// Package nexus talks to NEXUS core: registration (POST /api/agents/register) and heartbeats
// (POST /api/agents/:id/heartbeat), see docs/INTEGRATION.md §3.
package nexus

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Client registers the agent with core and keeps it alive.
type Client struct {
	NexusURL   string
	AgentID    string
	AgentURL   string
	Token      string
	HTTP       *http.Client
	Log        *slog.Logger
	Interval   time.Duration // heartbeat interval (default 10 s)
	MaxBackoff time.Duration // registration backoff cap (default 15 s)
	Busy       func() bool   // reports whether a task is running
	started    time.Time
	lastCPU    time.Duration
	lastWall   time.Time
}

// HTTPError is a non-2xx core response.
type HTTPError struct {
	Status int
	Body   string
}

func (e *HTTPError) Error() string { return fmt.Sprintf("core answered HTTP %d: %s", e.Status, e.Body) }

func (c *Client) defaults() {
	if c.HTTP == nil {
		c.HTTP = &http.Client{Timeout: 10 * time.Second}
	}
	if c.Log == nil {
		c.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if c.Interval <= 0 {
		c.Interval = 10 * time.Second
	}
	if c.MaxBackoff <= 0 {
		c.MaxBackoff = 15 * time.Second
	}
	if c.started.IsZero() {
		c.started = time.Now()
		c.lastWall = c.started
		c.lastCPU = cpuTime()
	}
}

func (c *Client) post(ctx context.Context, path string, body any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.NexusURL, "/")+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.Token)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return &HTTPError{Status: resp.StatusCode, Body: strings.TrimSpace(string(rb))}
	}
	return nil
}

// Register posts {url} until core accepts it or ctx ends (exponential backoff, capped).
func (c *Client) Register(ctx context.Context) error {
	c.defaults()
	backoff := min(time.Second, c.MaxBackoff)
	for attempt := 1; ; attempt++ {
		err := c.post(ctx, "/api/agents/register", map[string]string{"url": c.AgentURL})
		if err == nil {
			c.Log.Info("registered with NEXUS core", "nexus", c.NexusURL, "url", c.AgentURL, "attempts", attempt)
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		lvl := slog.LevelDebug
		if attempt == 1 || attempt%10 == 0 {
			lvl = slog.LevelWarn
		}
		var he *HTTPError
		if errors.As(err, &he) {
			lvl = slog.LevelWarn // core is up but refused: always visible
		}
		c.Log.Log(ctx, lvl, "registration failed, retrying", "attempt", attempt, "in", backoff, "err", err)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
		backoff *= 2
		if backoff > c.MaxBackoff {
			backoff = c.MaxBackoff
		}
	}
}

// Heartbeat sends one heartbeat.
func (c *Client) Heartbeat(ctx context.Context) error {
	c.defaults()
	status := "online"
	if c.Busy != nil && c.Busy() {
		status = "busy"
	}
	return c.post(ctx, "/api/agents/"+c.AgentID+"/heartbeat", map[string]any{"status": status, "resources": c.Resources()})
}

// Run registers, then heartbeats every Interval; re-registers when core forgets the agent.
func (c *Client) Run(ctx context.Context) {
	c.defaults()
	if c.Register(ctx) != nil {
		return
	}
	t := time.NewTicker(c.Interval)
	defer t.Stop()
	for {
		if err := c.Heartbeat(ctx); err != nil && ctx.Err() == nil {
			var he *HTTPError
			if errors.As(err, &he) && (he.Status == http.StatusNotFound || he.Status == http.StatusUnauthorized) {
				c.Log.Warn("core does not know this agent anymore, re-registering", "err", err)
				if c.Register(ctx) != nil {
					return
				}
			} else {
				c.Log.Warn("heartbeat failed", "err", err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// Resources returns {rssMb, cpuPct, uptimeSec} for the heartbeat.
func (c *Client) Resources() map[string]float64 {
	c.defaults()
	now := time.Now()
	cpu := cpuTime()
	pct := 0.0
	if wall := now.Sub(c.lastWall); wall > 0 {
		pct = float64(cpu-c.lastCPU) / float64(wall) * 100
	}
	c.lastCPU, c.lastWall = cpu, now
	return map[string]float64{
		"rssMb":     round1(rssMB()),
		"cpuPct":    round1(pct),
		"uptimeSec": float64(int(now.Sub(c.started).Seconds())),
	}
}

func cpuTime() time.Duration {
	var ru syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil {
		return 0
	}
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

// rssMB reads the resident set size from /proc/self/status (Linux).
func rssMB() float64 {
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, "VmRSS:") {
			f := strings.Fields(line)
			if len(f) >= 2 {
				kb, _ := strconv.ParseFloat(f[1], 64)
				return kb / 1024
			}
		}
	}
	return 0
}

func round1(f float64) float64 { return float64(int(f*10+0.5)) / 10 }
