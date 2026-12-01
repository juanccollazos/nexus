package review

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// gitRepo builds a local bare repo "o/r.git" with main, a PR head ref refs/pull/7/head = RED's commit + a
// YELLOW tests commit on top. Returns the file:// remote base, RED's SHA and the PR head SHA.
func gitRepo(t *testing.T) (remote, redSha, prHead string) {
	t.Helper()
	root := t.TempDir()
	bare := filepath.Join(root, "remote", "o", "r.git")
	seed := filepath.Join(root, "seed")
	git := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-c", "user.name=t", "-c", "user.email=t@x", "-c", "init.defaultBranch=main"}, args...)...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	write := func(rel, content string) {
		p := filepath.Join(seed, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(bare, 0o755); err != nil {
		t.Fatal(err)
	}
	git(bare, "init", "-q", "--bare")
	if err := os.MkdirAll(seed, 0o755); err != nil {
		t.Fatal(err)
	}
	git(seed, "init", "-q")
	write("src/pricing.ts", "export function applyCoupon(code: string) {\n  return COUPONS[code].percent;\n}\n")
	write("README.md", "shop\n")
	git(seed, "add", "-A")
	git(seed, "commit", "-q", "-m", "init")
	git(seed, "push", "-q", bare, "HEAD:refs/heads/main")
	git(seed, "checkout", "-q", "-b", "nexus/run_1")
	write("src/pricing.ts", "export function applyCoupon(code: string) {\n  const c = COUPONS[code];\n  if (!c) return 0;\n  return c.percent;\n}\n")
	git(seed, "commit", "-q", "-am", "fix(pricing): ignora cupones desconocidos")
	redSha = git(seed, "rev-parse", "HEAD")
	write("tests/nexus/inc_1.test.ts", "it('x', () => {});\n")
	git(seed, "add", "-A")
	git(seed, "commit", "-q", "-m", "test(nexus): regresión")
	prHead = git(seed, "rev-parse", "HEAD")
	git(seed, "push", "-q", bare, "HEAD:refs/pull/7/head")
	return "file://" + filepath.Join(root, "remote"), redSha, prHead
}

// failingAPI answers every request with `status` (rate limit) and counts the calls.
type failingAPI struct {
	mu     sync.Mutex
	status int
	calls  []string
}

func (f *failingAPI) server(t *testing.T) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.calls = append(f.calls, r.URL.Path)
		f.mu.Unlock()
		w.Header().Set("X-RateLimit-Remaining", "0")
		w.WriteHeader(f.status)
		w.Write([]byte(`{"message":"API rate limit exceeded for 1.2.3.4."}`))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestNewGitHubEnablesGitFallbackOnlyForPublicAPI(t *testing.T) {
	if NewGitHub("").GitRemote != "https://github.com" || NewGitHub("https://api.github.com/").GitRemote != "https://github.com" {
		t.Fatal("public API must enable the git fallback")
	}
	if NewGitHub("http://127.0.0.1:1").GitRemote != "" {
		t.Fatal("custom API bases must not fall back to github.com implicitly")
	}
}

func TestFetchDiffFallsBackToGitOnRateLimitBoundToHeadSha(t *testing.T) {
	remote, redSha, prHead := gitRepo(t)
	for _, status := range []int{http.StatusForbidden, http.StatusTooManyRequests} {
		api := &failingAPI{status: status}
		gh := NewGitHub(api.server(t).URL)
		gh.GitRemote = remote
		pr, perr := gh.FetchPR(context.Background(), "o/r", 7)
		if perr == nil || pr != nil {
			t.Fatalf("FetchPR must fail with %d", status)
		}
		d, err := gh.FetchDiff(context.Background(), "o/r", 7, redSha, nil)
		if err != nil {
			t.Fatalf("status %d: git fallback failed: %v", status, err)
		}
		if d.Source != "git" || d.HeadSha != redSha {
			t.Fatalf("want git diff bound to RED's head %s, got %+v", redSha, d)
		}
		if strings.Join(d.Files, ",") != "src/pricing.ts" { // YELLOW's tests commit is after headSha
			t.Fatalf("files = %v", d.Files)
		}
		if !strings.Contains(d.Text, "+  if (!c) return 0;") || !strings.Contains(d.Text, "-  return COUPONS[code].percent;") {
			t.Fatalf("unexpected diff:\n%s", d.Text)
		}
		// rate limited ⇒ no pointless /files call after the first 403/429 on the diff endpoint
		for _, c := range api.calls {
			if strings.HasSuffix(c, "/files") {
				t.Fatalf("files endpoint called while rate limited: %v", api.calls)
			}
		}
	}
	_ = prHead
}

func TestFetchDiffGitWithoutHeadShaUsesPRHead(t *testing.T) {
	remote, _, prHead := gitRepo(t)
	gh := NewGitHub("http://127.0.0.1:1") // API down (connection refused)
	gh.GitRemote = remote
	d, err := gh.FetchDiff(context.Background(), "o/r", 7, "", nil)
	if err != nil {
		t.Fatalf("fallback on network error: %v", err)
	}
	if d.HeadSha != prHead || strings.Join(d.Files, ",") != "src/pricing.ts,tests/nexus/inc_1.test.ts" {
		t.Fatalf("want full PR diff at %s, got %s %v", prHead, d.HeadSha, d.Files)
	}
}

func TestFetchDiffNoGitFallbackWhenPRDoesNotExist(t *testing.T) {
	remote, _, _ := gitRepo(t)
	api := &failingAPI{status: http.StatusNotFound}
	gh := NewGitHub(api.server(t).URL)
	gh.GitRemote = remote
	_, err := gh.FetchDiff(context.Background(), "o/r", 7, "", nil)
	if err == nil || IsRetryable(err) || strings.Contains(err.Error(), "git fallback") {
		t.Fatalf("404 must not fall back to git: %v", err)
	}
}

func TestFetchDiffGitErrors(t *testing.T) {
	remote, _, _ := gitRepo(t)
	api := &failingAPI{status: http.StatusTooManyRequests}
	gh := NewGitHub(api.server(t).URL)
	gh.GitRemote = remote
	// unknown head SHA: the review cannot be bound to it ⇒ error that still carries the (retryable) API error
	_, err := gh.FetchDiff(context.Background(), "o/r", 7, strings.Repeat("ab", 20), nil)
	if err == nil || !strings.Contains(err.Error(), "git fallback failed") || !IsRetryable(err) {
		t.Fatalf("want retryable error with git detail, got %v", err)
	}
	// unknown PR number on the git side
	if _, err := gh.FetchDiffGit(context.Background(), "o/r", 99, "", "main"); err == nil {
		t.Fatal("missing refs/pull/99/head must fail")
	}
	// option/ref injection and unsupported remotes are refused before running git
	if _, err := gh.FetchDiffGit(context.Background(), "o/r", 7, "", "--upload-pack=evil"); err == nil {
		t.Fatal("invalid base branch must be refused")
	}
	bad := NewGitHub("http://127.0.0.1:1")
	bad.GitRemote = "ssh://example.com"
	if _, err := bad.FetchDiffGit(context.Background(), "o/r", 7, "", "main"); err == nil {
		t.Fatal("only https:// and file:// remotes are allowed")
	}
}

func TestRunReviewsViaGitWhenGitHubIsRateLimited(t *testing.T) {
	remote, redSha, _ := gitRepo(t)
	api := &failingAPI{status: http.StatusForbidden}
	gh := NewGitHub(api.server(t).URL)
	gh.GitRemote = remote
	fake := &scriptedLLM{answers: []string{`{"verdict":"pass","findings":[],"summary":"Sin riesgos."}`}}
	rv := &Reviewer{GitHub: gh, LLM: fake}
	in := `{"repo":"o/r","prNumber":7,"headSha":"` + redSha + `","plan":{"title":"x"}}`
	res, terr := rv.Run(context.Background(), dispatch(in), &fakeReporter{})
	if terr != nil {
		t.Fatalf("unexpected error: %+v", terr)
	}
	out := res.Output.(*Output)
	if out.Verdict != "pass" || out.HeadSha != redSha || strings.Join(out.ReviewedFiles, ",") != "src/pricing.ts" {
		t.Fatalf("bad output: %+v", out)
	}
	if len(fake.prompts) != 1 || !strings.Contains(fake.prompts[0], "if (!c) return 0;") {
		t.Fatal("the git diff must reach the LLM prompt")
	}
	if !strings.Contains(strings.Join(res.Logs, "\n"), "diff fetched via git") {
		t.Fatalf("logs should mention the git fallback: %v", res.Logs)
	}

	// Without headSha the reviewed SHA is the PR head resolved by git (PR metadata unavailable).
	res2, terr := (&Reviewer{GitHub: gh, LLM: &scriptedLLM{answers: []string{`{"verdict":"pass","findings":[],"summary":"ok"}`}}}).
		Run(context.Background(), dispatch(`{"repo":"o/r","prNumber":7}`), &fakeReporter{})
	if terr != nil || res2.Output.(*Output).HeadSha == "" {
		t.Fatalf("head SHA must come from the git fallback: %+v %+v", terr, res2)
	}
}
