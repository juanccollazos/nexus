// Package card loads the lead-owned agent-card.json and fills the runtime fields
// (url, profile.io) without modifying the file on disk.
package card

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/funnelchat/nexus/agents/violet/internal/contracts"
)

// IO is the JSON Schema pair published in profile.io for one skill.
type IO struct {
	Input  json.RawMessage `json:"input"`
	Output json.RawMessage `json:"output"`
}

// Find returns the first existing card path among the candidates.
func Find(candidates ...string) (string, error) {
	for _, c := range candidates {
		if c == "" {
			continue
		}
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c, nil
		}
	}
	return "", fmt.Errorf("agent-card.json not found (tried %s)", strings.Join(candidates, ", "))
}

// DefaultCandidates returns ./agent-card.json, then paths next to the executable (bin/../agent-card.json).
func DefaultCandidates(override string) []string {
	c := []string{override, "agent-card.json"}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		c = append(c, filepath.Join(dir, "..", "agent-card.json"), filepath.Join(dir, "agent-card.json"))
	}
	return c
}

// Build reads the card and returns it serialized with `url` = agentURL + "/a2a" and
// profile.io[skill] = schemas. It also returns the profile id for sanity checks.
func Build(path, agentURL string, io map[string]IO) ([]byte, string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, "", err
	}
	var c map[string]any
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, "", fmt.Errorf("invalid agent card %s: %w", path, err)
	}
	c["url"] = strings.TrimRight(agentURL, "/") + "/a2a"

	caps, _ := c["capabilities"].(map[string]any)
	if caps == nil {
		return nil, "", errors.New("agent card has no capabilities")
	}
	exts, _ := caps["extensions"].([]any)
	var profile map[string]any
	for _, e := range exts {
		if m, ok := e.(map[string]any); ok && m["uri"] == contracts.ProfileExtURI {
			profile, _ = m["params"].(map[string]any)
			if profile == nil {
				profile = map[string]any{}
				m["params"] = profile
			}
			break
		}
	}
	if profile == nil {
		return nil, "", fmt.Errorf("agent card lacks the NEXUS profile extension %s", contracts.ProfileExtURI)
	}
	ioMap, _ := profile["io"].(map[string]any)
	if ioMap == nil {
		ioMap = map[string]any{}
	}
	for skill, schemas := range io {
		ioMap[skill] = schemas
	}
	profile["io"] = ioMap
	id, _ := profile["id"].(string)

	out, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return nil, "", err
	}
	return out, id, nil
}
