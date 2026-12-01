package card

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/funnelchat/nexus/agents/violet/internal/contracts"
)

// Uses the real, lead-owned agent card (read-only).
func TestBuildRealCard(t *testing.T) {
	path, err := Find(filepath.Join("..", "..", "agent-card.json"))
	if err != nil {
		t.Skip("agent-card.json not present")
	}
	before, _ := os.ReadFile(path)
	out, id, err := Build(path, "http://localhost:4105/", map[string]IO{
		"security.review": {Input: json.RawMessage(`{"type":"object"}`), Output: json.RawMessage(`{"type":"object","properties":{}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	if id != "violet" {
		t.Fatalf("profile id = %q", id)
	}
	var c struct {
		URL          string `json:"url"`
		Capabilities struct {
			Extensions []struct {
				URI    string `json:"uri"`
				Params struct {
					Capabilities []string `json:"capabilities"`
					IO           map[string]struct {
						Input  map[string]any `json:"input"`
						Output map[string]any `json:"output"`
					} `json:"io"`
				} `json:"params"`
			} `json:"extensions"`
		} `json:"capabilities"`
		Skills []struct {
			ID string `json:"id"`
		} `json:"skills"`
	}
	if err := json.Unmarshal(out, &c); err != nil {
		t.Fatal(err)
	}
	if c.URL != "http://localhost:4105/a2a" {
		t.Fatalf("url = %s", c.URL)
	}
	ext := c.Capabilities.Extensions[0]
	if ext.URI != contracts.ProfileExtURI || ext.Params.IO["security.review"].Input["type"] != "object" || ext.Params.IO["security.review"].Output == nil {
		t.Fatalf("profile.io not filled: %s", out)
	}
	if c.Skills[0].ID != "security.review" || ext.Params.Capabilities[0] != "security.review" {
		t.Fatal("card skills/capabilities must expose security.review")
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("Build must never modify the card on disk")
	}
}

func TestBuildRejectsCardWithoutProfile(t *testing.T) {
	p := filepath.Join(t.TempDir(), "card.json")
	_ = os.WriteFile(p, []byte(`{"name":"x","capabilities":{"extensions":[]}}`), 0o644)
	if _, _, err := Build(p, "http://x", nil); err == nil {
		t.Fatal("card without NEXUS profile must be rejected")
	}
}
