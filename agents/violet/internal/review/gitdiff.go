package review

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// Anonymous git fallback: when the GitHub REST API is rate limited (403/429) or unavailable, VIOLET fetches the
// pull request with plain git (read-only, no credentials) in a throw-away directory and computes the diff itself:
//
//	git fetch --depth=50 <remote>/<repo>.git refs/pull/<n>/head refs/heads/<base>
//	git diff <base>...<headSha>
//
// The review stays bound to the exact headSha produced by RED (YELLOW may have pushed tests on top since).

var branchRe = regexp.MustCompile(`^[A-Za-z0-9._/-]{1,200}$`)

const gitFetchDepth = 50

func (g *GitHub) gitBin() string {
	if g.GitBin != "" {
		return g.GitBin
	}
	return "git"
}

func (g *GitHub) gitTimeout() time.Duration {
	if g.GitTimeout > 0 {
		return g.GitTimeout
	}
	return 120 * time.Second
}

// shouldFallBackToGit: any API failure except "the PR does not exist" (404), when a git remote is configured.
func (g *GitHub) shouldFallBackToGit(ctx context.Context, err error) bool {
	if g.GitRemote == "" || err == nil || ctx.Err() != nil {
		return false
	}
	var he *HTTPError
	if errors.As(err, &he) && he.Status == http.StatusNotFound {
		return false
	}
	return true
}

// isRateLimited reports a GitHub rate-limit/abuse answer (no point trying more REST endpoints).
func isRateLimited(err error) bool {
	var he *HTTPError
	return errors.As(err, &he) && (he.Status == http.StatusForbidden || he.Status == http.StatusTooManyRequests)
}

// gitEnv is a minimal environment: no user/system git config (no credential helpers or URL rewrites),
// no prompts, plus the proxy/CA variables git-remote-https may need.
func gitEnv(home string) []string {
	env := []string{
		"HOME=" + home,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=" + os.DevNull,
		"LC_ALL=C",
	}
	for _, k := range []string{"PATH", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO"} {
		if v, ok := os.LookupEnv(k); ok {
			env = append(env, k+"="+v)
		}
	}
	return env
}

// FetchDiffGit computes the PR diff with anonymous git. baseRef defaults to "main"; headSha (optional) pins
// the reviewed commit. The returned Diff.HeadSha is the commit that was actually reviewed.
func (g *GitHub) FetchDiffGit(ctx context.Context, repo string, number int, headSha, baseRef string) (*Diff, error) {
	if g.GitRemote == "" {
		return nil, errors.New("git fallback disabled (no git remote configured)")
	}
	remote := strings.TrimRight(g.GitRemote, "/")
	if !strings.HasPrefix(remote, "https://") && !strings.HasPrefix(remote, "file://") {
		return nil, fmt.Errorf("unsupported git remote %q (https:// or file:// only)", remote)
	}
	if !repoRe.MatchString(repo) || number <= 0 {
		return nil, fmt.Errorf("invalid repo/PR %q #%d", repo, number)
	}
	if baseRef == "" {
		baseRef = "main"
	}
	if !branchRe.MatchString(baseRef) || strings.Contains(baseRef, "..") || strings.HasPrefix(baseRef, "-") {
		return nil, fmt.Errorf("invalid base branch %q", baseRef)
	}
	if headSha != "" && !shaRe.MatchString(headSha) {
		return nil, fmt.Errorf("invalid head SHA %q", headSha)
	}

	ctx, cancel := context.WithTimeout(ctx, g.gitTimeout())
	defer cancel()
	dir, err := os.MkdirTemp("", "violet-git-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)

	run := func(args ...string) (string, error) {
		cmd := exec.CommandContext(ctx, g.gitBin(), args...)
		cmd.Dir = dir
		cmd.Env = gitEnv(dir)
		cmd.WaitDelay = 5 * time.Second
		var out, stderr bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			msg := strings.TrimSpace(stderr.String())
			if len(msg) > 300 {
				msg = msg[len(msg)-300:]
			}
			if ctx.Err() != nil {
				return "", fmt.Errorf("git %s: %w", args[0], ctx.Err())
			}
			return "", fmt.Errorf("git %s: %v: %s", args[0], err, msg)
		}
		return out.String(), nil
	}

	url := fmt.Sprintf("%s/%s.git", remote, repo)
	prRef := fmt.Sprintf("+refs/pull/%d/head:refs/remotes/pr/head", number)
	baseSpec := fmt.Sprintf("+refs/heads/%s:refs/remotes/pr/base", baseRef)
	if _, err := run("init", "-q"); err != nil {
		return nil, err
	}
	fetch := func(extra ...string) error {
		args := append([]string{"fetch", "--quiet", "--no-tags", "--no-recurse-submodules"}, extra...)
		_, err := run(append(args, url, prRef, baseSpec)...)
		return err
	}
	if err := fetch(fmt.Sprintf("--depth=%d", gitFetchDepth)); err != nil {
		return nil, err
	}
	head := "refs/remotes/pr/head"
	if headSha != "" {
		if _, err := run("cat-file", "-e", headSha+"^{commit}"); err != nil {
			// Older than the shallow window (or force-pushed away): ask for that exact commit.
			if _, ferr := run("fetch", "--quiet", "--no-tags", fmt.Sprintf("--depth=%d", gitFetchDepth), url, headSha); ferr != nil {
				return nil, fmt.Errorf("head %s is not reachable from PR #%d: %v", headSha, number, ferr)
			}
		}
		head = headSha
	}
	resolved, err := run("rev-parse", "--verify", head+"^{commit}")
	if err != nil {
		return nil, err
	}
	resolved = strings.TrimSpace(resolved)
	diffArgs := []string{"diff", "--no-color", "--no-ext-diff", "--no-textconv", "refs/remotes/pr/base..." + resolved}
	text, err := run(diffArgs...)
	if err != nil && strings.Contains(err.Error(), "merge base") {
		// Shallow history too short to find the merge base: deepen once and retry.
		if ferr := fetch("--deepen=500"); ferr == nil {
			text, err = run(diffArgs...)
		}
	}
	if err != nil {
		return nil, err
	}
	return &Diff{Text: text, Files: DiffFiles(text), Source: "git", HeadSha: resolved}, nil
}
