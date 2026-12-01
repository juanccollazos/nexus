package review

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// GitHub reads public pull requests anonymously (VIOLET is read-only by construction).
type GitHub struct {
	BaseURL   string // default https://api.github.com
	Client    *http.Client
	UserAgent string
	// GitRemote enables the anonymous git fallback when the REST API is rate limited or down
	// (e.g. "https://github.com"; "" disables it). Set by NewGitHub only for the public GitHub API.
	GitRemote  string
	GitBin     string        // default "git"
	GitTimeout time.Duration // default 120 s
}

const defaultAPI = "https://api.github.com"

// NewGitHub returns a client for the given API base URL.
func NewGitHub(baseURL string) *GitHub {
	if baseURL == "" {
		baseURL = defaultAPI
	}
	g := &GitHub{
		BaseURL:   strings.TrimRight(baseURL, "/"),
		Client:    &http.Client{Timeout: 30 * time.Second},
		UserAgent: "nexus-violet-security-reviewer",
	}
	if g.BaseURL == defaultAPI {
		g.GitRemote = "https://github.com"
	}
	return g
}

var repoRe = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$`)
var shaRe = regexp.MustCompile(`^[0-9a-fA-F]{7,64}$`)

// HTTPError is a non-2xx GitHub response.
type HTTPError struct {
	Status int
	URL    string
	Body   string
}

func (e *HTTPError) Error() string {
	return fmt.Sprintf("GitHub %s → HTTP %d: %s", e.URL, e.Status, e.Body)
}

// Retryable reports whether retrying later may help (rate limits, server errors).
func (e *HTTPError) Retryable() bool {
	return e.Status >= 500 || e.Status == http.StatusTooManyRequests || e.Status == http.StatusForbidden
}

// IsRetryable classifies any error returned by this client.
func IsRetryable(err error) bool {
	var he *HTTPError
	if errors.As(err, &he) {
		return he.Retryable()
	}
	return true // network errors
}

// PRInfo is the subset of the pull request object VIOLET uses.
type PRInfo struct {
	Number  int    `json:"number"`
	Title   string `json:"title"`
	State   string `json:"state"`
	HTMLURL string `json:"html_url"`
	Head    struct {
		Sha string `json:"sha"`
		Ref string `json:"ref"`
	} `json:"head"`
	Base struct {
		Sha string `json:"sha"`
		Ref string `json:"ref"`
	} `json:"base"`
}

// Diff is the unified diff of a PR plus the list of changed files.
type Diff struct {
	Text    string
	Files   []string
	Source  string // "pulls.diff" | "compare.diff" | "pulls.files" | "git"
	HeadSha string // commit reviewed (set by the git fallback)
}

func (g *GitHub) get(ctx context.Context, path, accept string, limit int64) ([]byte, error) {
	url := g.BaseURL + path
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", accept)
	req.Header.Set("User-Agent", g.UserAgent)
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	resp, err := g.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		msg := strings.TrimSpace(string(body))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return nil, &HTTPError{Status: resp.StatusCode, URL: path, Body: msg}
	}
	return body, nil
}

// FetchPR returns the pull request metadata.
func (g *GitHub) FetchPR(ctx context.Context, repo string, number int) (*PRInfo, error) {
	body, err := g.get(ctx, fmt.Sprintf("/repos/%s/pulls/%d", repo, number), "application/vnd.github+json", 4<<20)
	if err != nil {
		return nil, err
	}
	var pr PRInfo
	if err := json.Unmarshal(body, &pr); err != nil {
		return nil, fmt.Errorf("invalid PR JSON: %w", err)
	}
	return &pr, nil
}

// FetchDiff returns the diff to review. When headSha is set and differs from the PR's current head
// (e.g. YELLOW pushed tests meanwhile), the diff base...headSha is used so the review is bound to
// the exact SHA that RED produced. Falls back to the /files list when the diff media type fails
// (GitHub answers 406 for very large diffs).
//
// When the REST API is rate limited (403/429) or unavailable, the diff is computed with anonymous git instead
// (FetchDiffGit), still bound to headSha. A 404 (PR does not exist) is returned as is.
func (g *GitHub) FetchDiff(ctx context.Context, repo string, number int, headSha string, pr *PRInfo) (*Diff, error) {
	d, apiErr := g.fetchDiffAPI(ctx, repo, number, headSha, pr)
	if apiErr == nil {
		return d, nil
	}
	if !g.shouldFallBackToGit(ctx, apiErr) {
		return nil, apiErr
	}
	base := "main"
	if pr != nil && pr.Base.Ref != "" {
		base = pr.Base.Ref
	}
	gd, gerr := g.FetchDiffGit(ctx, repo, number, headSha, base)
	if gerr == nil {
		return gd, nil
	}
	return nil, fmt.Errorf("%w (git fallback failed: %v)", apiErr, gerr)
}

func (g *GitHub) fetchDiffAPI(ctx context.Context, repo string, number int, headSha string, pr *PRInfo) (*Diff, error) {
	const diffAccept = "application/vnd.github.v3.diff"
	const limit = 32 << 20
	var errs []string
	if pr != nil && headSha != "" && pr.Head.Sha != "" && !strings.HasPrefix(pr.Head.Sha, headSha) && pr.Base.Ref != "" && shaRe.MatchString(headSha) {
		body, err := g.get(ctx, fmt.Sprintf("/repos/%s/compare/%s...%s", repo, pr.Base.Ref, headSha), diffAccept, limit)
		if err == nil {
			return &Diff{Text: string(body), Files: DiffFiles(string(body)), Source: "compare.diff"}, nil
		}
		if isRateLimited(err) {
			return nil, err
		}
		errs = append(errs, err.Error())
	}
	body, err := g.get(ctx, fmt.Sprintf("/repos/%s/pulls/%d", repo, number), diffAccept, limit)
	if err == nil {
		return &Diff{Text: string(body), Files: DiffFiles(string(body)), Source: "pulls.diff"}, nil
	}
	errs = append(errs, err.Error())
	var he *HTTPError
	if errors.As(err, &he) && he.Status == http.StatusNotFound {
		return nil, err // PR does not exist: the files list would 404 too
	}
	if isRateLimited(err) {
		return nil, err // the files endpoint is rate limited too
	}
	d, ferr := g.fetchFiles(ctx, repo, number)
	if ferr == nil {
		return d, nil
	}
	errs = append(errs, ferr.Error())
	return nil, fmt.Errorf("%w (all diff strategies failed: %s)", ferr, strings.Join(errs, "; "))
}

func (g *GitHub) fetchFiles(ctx context.Context, repo string, number int) (*Diff, error) {
	type file struct {
		Filename string `json:"filename"`
		Status   string `json:"status"`
		Patch    string `json:"patch"`
	}
	var all []file
	for page := 1; page <= 3; page++ {
		body, err := g.get(ctx, fmt.Sprintf("/repos/%s/pulls/%d/files?per_page=100&page=%d", repo, number, page), "application/vnd.github+json", 16<<20)
		if err != nil {
			return nil, err
		}
		var batch []file
		if err := json.Unmarshal(body, &batch); err != nil {
			return nil, fmt.Errorf("invalid files JSON: %w", err)
		}
		all = append(all, batch...)
		if len(batch) < 100 {
			break
		}
	}
	var b strings.Builder
	files := make([]string, 0, len(all))
	for _, f := range all {
		files = append(files, f.Filename)
		fmt.Fprintf(&b, "diff --git a/%s b/%s\n--- a/%s\n+++ b/%s\n", f.Filename, f.Filename, f.Filename, f.Filename)
		if f.Patch == "" {
			fmt.Fprintf(&b, "(%s; patch not available — binary or too large)\n", f.Status)
		} else {
			b.WriteString(f.Patch)
			if !strings.HasSuffix(f.Patch, "\n") {
				b.WriteByte('\n')
			}
		}
	}
	return &Diff{Text: b.String(), Files: files, Source: "pulls.files"}, nil
}

// DiffFiles extracts the post-image paths ("b/<path>") from a unified git diff.
func DiffFiles(diff string) []string {
	var files []string
	seen := map[string]bool{}
	for _, line := range strings.Split(diff, "\n") {
		if !strings.HasPrefix(line, "diff --git ") {
			continue
		}
		rest := strings.TrimPrefix(line, "diff --git ")
		i := strings.LastIndex(rest, " b/")
		if i < 0 {
			continue
		}
		f := rest[i+3:]
		if !seen[f] {
			seen[f] = true
			files = append(files, f)
		}
	}
	return files
}

// TrimDiff keeps whole file sections until maxBytes; the section that crosses the limit is cut.
// Returns the trimmed diff, the files included (fully or partially) and whether anything was cut.
func TrimDiff(diff string, maxBytes int) (string, []string, bool) {
	sections := splitSections(diff)
	var (
		b        strings.Builder
		included []string
		cut      bool
	)
	for i, sec := range sections {
		if b.Len()+len(sec.text) <= maxBytes {
			b.WriteString(sec.text)
			if sec.file != "" {
				included = append(included, sec.file)
			}
			continue
		}
		remaining := maxBytes - b.Len()
		if remaining > 512 {
			part := sec.text[:remaining]
			if j := strings.LastIndexByte(part, '\n'); j > 0 {
				part = part[:j+1]
			}
			b.WriteString(part)
			if sec.file != "" {
				included = append(included, sec.file)
			}
		}
		omitted := len(sections) - i - 1
		fmt.Fprintf(&b, "\n[… diff truncated by VIOLET: %d more file section(s) omitted …]\n", omitted)
		cut = true
		break
	}
	return b.String(), included, cut
}

type section struct {
	file string
	text string
}

func splitSections(diff string) []section {
	var out []section
	idx := 0
	for idx < len(diff) {
		next := strings.Index(diff[idx+1:], "\ndiff --git ")
		end := len(diff)
		if next >= 0 {
			end = idx + 1 + next + 1
		}
		text := diff[idx:end]
		files := DiffFiles(text)
		f := ""
		if len(files) > 0 {
			f = files[0]
		}
		out = append(out, section{file: f, text: text})
		idx = end
	}
	return out
}
