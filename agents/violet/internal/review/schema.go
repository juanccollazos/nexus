package review

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// SkillID is the only skill VIOLET serves.
const SkillID = "security.review"

// Finding is one security finding (mirrors SecurityReviewOutputSchema in skills/maintenance.ts).
type Finding struct {
	Severity       string `json:"severity"`
	File           string `json:"file"`
	Issue          string `json:"issue"`
	Recommendation string `json:"recommendation"`
}

// Output is the skill output (`nodes.security.output`).
type Output struct {
	Verdict       string    `json:"verdict"`
	Findings      []Finding `json:"findings"`
	Summary       string    `json:"summary"`
	ReviewedFiles []string  `json:"reviewedFiles"`
	HeadSha       string    `json:"headSha"`
}

// Verdict is what the LLM produces; reviewedFiles and headSha are filled deterministically by VIOLET.
type Verdict struct {
	Verdict  string    `json:"verdict"`
	Findings []Finding `json:"findings"`
	Summary  string    `json:"summary"`
}

var (
	verdicts   = map[string]bool{"pass": true, "warn": true, "fail": true}
	severities = map[string]bool{"low": true, "medium": true, "high": true}
)

const findingSchema = `{"type":"object","properties":{"severity":{"type":"string","enum":["low","medium","high"]},"file":{"type":"string"},"issue":{"type":"string"},"recommendation":{"type":"string"}},"required":["severity","file","issue","recommendation"],"additionalProperties":false}`

// OutputSchema is the JSON Schema of the skill output, equivalent to z.toJSONSchema(SecurityReviewOutputSchema).
var OutputSchema = json.RawMessage(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{` +
	`"verdict":{"type":"string","enum":["pass","warn","fail"]},` +
	`"findings":{"type":"array","items":` + findingSchema + `},` +
	`"summary":{"type":"string"},` +
	`"reviewedFiles":{"type":"array","items":{"type":"string"}},` +
	`"headSha":{"type":"string"}},` +
	`"required":["verdict","findings","summary","reviewedFiles","headSha"],"additionalProperties":false}`)

// InputSchema is the JSON Schema of the skill input (node `security` in autonomous-maintenance v2).
var InputSchema = json.RawMessage(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{` +
	`"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$","description":"owner/name of the public GitHub repository"},` +
	`"prNumber":{"type":"integer","minimum":1},` +
	`"headSha":{"type":["string","null"],"description":"Head SHA the review is bound to (defaults to the PR head)"},` +
	`"plan":{"type":["object","null"],"description":"BLUE plan (PlanSchema), used as review context"}},` +
	`"required":["repo","prNumber"],"additionalProperties":true}`)

// LLMSchema is the --json-schema handed to the CLI (only the judgement; the rest is deterministic).
var LLMSchema = json.RawMessage(`{"type":"object","properties":{` +
	`"verdict":{"type":"string","enum":["pass","warn","fail"]},` +
	`"findings":{"type":"array","maxItems":10,"items":` + findingSchema + `},` +
	`"summary":{"type":"string"}},` +
	`"required":["verdict","findings","summary"],"additionalProperties":false}`)

// ParseVerdict decodes and validates the LLM structured output.
func ParseVerdict(raw []byte) (*Verdict, error) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("output is not a JSON object: %v", err)
	}
	var problems []string
	for _, k := range []string{"verdict", "findings", "summary"} {
		if _, ok := m[k]; !ok {
			problems = append(problems, fmt.Sprintf("missing required field %q", k))
		}
	}
	if len(problems) > 0 {
		return nil, errors.New(strings.Join(problems, "; "))
	}
	var v Verdict
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, fmt.Errorf("invalid field types: %v", err)
	}
	if v.Findings == nil {
		v.Findings = []Finding{}
	}
	if err := validateJudgement(v.Verdict, v.Findings, v.Summary); err != nil {
		return nil, err
	}
	return &v, nil
}

// Validate checks a final Output against SecurityReviewOutputSchema.
func Validate(o *Output) error {
	if o == nil {
		return errors.New("output is nil")
	}
	if err := validateJudgement(o.Verdict, o.Findings, o.Summary); err != nil {
		return err
	}
	if o.Findings == nil {
		return errors.New("findings must be an array (not null)")
	}
	if o.ReviewedFiles == nil {
		return errors.New("reviewedFiles must be an array (not null)")
	}
	return nil
}

func validateJudgement(verdict string, findings []Finding, summary string) error {
	var problems []string
	if !verdicts[verdict] {
		problems = append(problems, fmt.Sprintf("verdict must be one of pass|warn|fail (got %q)", verdict))
	}
	if strings.TrimSpace(summary) == "" {
		problems = append(problems, "summary must be a non-empty string")
	}
	for i, f := range findings {
		if !severities[f.Severity] {
			problems = append(problems, fmt.Sprintf("findings[%d].severity must be one of low|medium|high (got %q)", i, f.Severity))
		}
		if strings.TrimSpace(f.File) == "" {
			problems = append(problems, fmt.Sprintf("findings[%d].file is empty", i))
		}
		if strings.TrimSpace(f.Issue) == "" {
			problems = append(problems, fmt.Sprintf("findings[%d].issue is empty", i))
		}
		if strings.TrimSpace(f.Recommendation) == "" {
			problems = append(problems, fmt.Sprintf("findings[%d].recommendation is empty", i))
		}
	}
	if len(problems) > 0 {
		return errors.New(strings.Join(problems, "; "))
	}
	return nil
}

// Normalize enforces the verdict policy deterministically and returns notes about adjustments:
//   - "fail" requires at least one high-severity finding (otherwise downgraded to "warn");
//   - "pass" with findings of medium/high severity is upgraded to "warn".
func Normalize(v *Verdict) []string {
	var notes []string
	high, mediumOrHigh := 0, 0
	for _, f := range v.Findings {
		if f.Severity == "high" {
			high++
		}
		if f.Severity == "high" || f.Severity == "medium" {
			mediumOrHigh++
		}
	}
	switch {
	case v.Verdict == "fail" && high == 0:
		v.Verdict = "warn"
		notes = append(notes, "policy: verdict fail without high-severity findings downgraded to warn")
	case v.Verdict == "pass" && mediumOrHigh > 0:
		v.Verdict = "warn"
		notes = append(notes, "policy: verdict pass with medium/high findings upgraded to warn")
	}
	return notes
}
