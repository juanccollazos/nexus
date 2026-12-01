package review

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestParseVerdict(t *testing.T) {
	cases := []struct {
		name, in, wantErr string
	}{
		{"valid pass", `{"verdict":"pass","findings":[],"summary":"Sin riesgos."}`, ""},
		{"valid fail", `{"verdict":"fail","findings":[{"severity":"high","file":"a.ts","issue":"eval","recommendation":"quitar eval"}],"summary":"x"}`, ""},
		{"bad verdict", `{"verdict":"maybe","findings":[],"summary":"x"}`, "verdict must be one of"},
		{"bad severity", `{"verdict":"warn","findings":[{"severity":"critical","file":"a","issue":"i","recommendation":"r"}],"summary":"x"}`, "severity must be one of"},
		{"missing fields", `{"verdict":"pass"}`, `missing required field "findings"`},
		{"empty summary", `{"verdict":"pass","findings":[],"summary":"  "}`, "summary must be a non-empty"},
		{"empty finding fields", `{"verdict":"warn","findings":[{"severity":"low","file":"","issue":"","recommendation":""}],"summary":"x"}`, "findings[0].file is empty"},
		{"wrong types", `{"verdict":"pass","findings":"none","summary":"x"}`, "invalid field types"},
		{"not object", `[1,2]`, "not a JSON object"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			v, err := ParseVerdict([]byte(c.in))
			if c.wantErr == "" {
				if err != nil || v == nil || v.Findings == nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), c.wantErr) {
				t.Fatalf("want error containing %q, got %v", c.wantErr, err)
			}
		})
	}
}

func TestNormalizePolicy(t *testing.T) {
	v := &Verdict{Verdict: "fail", Findings: []Finding{{Severity: "medium", File: "a", Issue: "i", Recommendation: "r"}}, Summary: "s"}
	if notes := Normalize(v); v.Verdict != "warn" || len(notes) != 1 {
		t.Fatalf("fail without high must become warn: %+v %v", v, notes)
	}
	v = &Verdict{Verdict: "fail", Findings: []Finding{{Severity: "high", File: "a", Issue: "i", Recommendation: "r"}}, Summary: "s"}
	if Normalize(v); v.Verdict != "fail" {
		t.Fatal("fail with a high finding must stay fail")
	}
	v = &Verdict{Verdict: "pass", Findings: []Finding{{Severity: "high", File: "a", Issue: "i", Recommendation: "r"}}, Summary: "s"}
	if Normalize(v); v.Verdict != "warn" {
		t.Fatal("pass with a high finding must become warn")
	}
	v = &Verdict{Verdict: "pass", Findings: []Finding{{Severity: "low", File: "a", Issue: "i", Recommendation: "r"}}, Summary: "s"}
	if Normalize(v); v.Verdict != "pass" {
		t.Fatal("pass with only low findings stays pass")
	}
}

func TestValidateFinalOutput(t *testing.T) {
	ok := &Output{Verdict: "pass", Findings: []Finding{}, Summary: "s", ReviewedFiles: []string{"a"}, HeadSha: "abc"}
	if err := Validate(ok); err != nil {
		t.Fatal(err)
	}
	if err := Validate(&Output{Verdict: "pass", Summary: "s", ReviewedFiles: []string{}}); err == nil {
		t.Fatal("nil findings must be rejected")
	}
	if err := Validate(&Output{Verdict: "pass", Findings: []Finding{}, Summary: "s"}); err == nil {
		t.Fatal("nil reviewedFiles must be rejected")
	}
	b, _ := json.Marshal(ok)
	if string(b) != `{"verdict":"pass","findings":[],"summary":"s","reviewedFiles":["a"],"headSha":"abc"}` {
		t.Fatalf("wire shape changed: %s", b)
	}
}

func TestSchemasAreValidJSON(t *testing.T) {
	for name, s := range map[string]json.RawMessage{"input": InputSchema, "output": OutputSchema, "llm": LLMSchema} {
		var m map[string]any
		if err := json.Unmarshal(s, &m); err != nil {
			t.Fatalf("%s schema is not valid JSON: %v", name, err)
		}
		if m["type"] != "object" {
			t.Fatalf("%s schema must describe an object", name)
		}
	}
}

func TestParseInput(t *testing.T) {
	in, err := ParseInput(json.RawMessage(`{"repo":"juanccollazos/nexus-demo-shop","prNumber":12,"headSha":"abc1234","plan":{"title":"x"}}`))
	if err != nil || in.PRNumber != 12 || in.HeadSha != "abc1234" || len(in.Plan) == 0 {
		t.Fatalf("%v %+v", err, in)
	}
	in, err = ParseInput(json.RawMessage(`{"repo":"o/r","prNumber":"#3","headSha":null}`))
	if err != nil || in.PRNumber != 3 || in.HeadSha != "" {
		t.Fatalf("%v %+v", err, in)
	}
	for _, bad := range []string{`{"repo":"../../etc","prNumber":1}`, `{"repo":"o/r"}`, `{"repo":"o/r","prNumber":0}`, `{"repo":"o/r","prNumber":1.5}`,
		`{"repo":"o/r","prNumber":1,"headSha":"x;rm"}`, `null`, `[]`} {
		if _, err := ParseInput(json.RawMessage(bad)); err == nil {
			t.Fatalf("input %s must be rejected", bad)
		}
	}
}
