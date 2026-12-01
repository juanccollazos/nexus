package review

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

const sampleDiff = `diff --git a/src/pricing.ts b/src/pricing.ts
index 111..222 100644
--- a/src/pricing.ts
+++ b/src/pricing.ts
@@ -1,3 +1,6 @@
 export function applyCoupon(code: string) {
-  return COUPONS[code].percent;
+  const c = COUPONS[code];
+  if (!c) return 0;
+  return c.percent;
 }
diff --git a/tests/pricing.test.ts b/tests/pricing.test.ts
new file mode 100644
--- /dev/null
+++ b/tests/pricing.test.ts
@@ -0,0 +1,2 @@
+import { it } from 'vitest';
+it('ignores unknown coupons', () => {});
`

// ghStub serves a fake GitHub API and records the paths + Accept headers it receives.
type ghStub struct {
	mu       sync.Mutex
	calls    []string
	headSha  string
	diffCode int // status for the .diff media type on /pulls/{n} (0 = 200)
}

func (g *ghStub) handler(t *testing.T) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		g.calls = append(g.calls, r.URL.Path+" "+r.Header.Get("Accept"))
		g.mu.Unlock()
		if r.Header.Get("User-Agent") == "" {
			t.Errorf("GitHub requires a User-Agent")
		}
		if r.Header.Get("Authorization") != "" {
			t.Errorf("VIOLET must call GitHub anonymously")
		}
		diff := strings.Contains(r.Header.Get("Accept"), "diff")
		switch {
		case r.URL.Path == "/repos/o/r/pulls/7" && !diff:
			w.Write([]byte(`{"number":7,"title":"[NEXUS] Fix coupons","state":"open","html_url":"https://github.com/o/r/pull/7","head":{"sha":"` + g.headSha + `","ref":"nexus/run_1"},"base":{"sha":"bbbbbbb","ref":"main"}}`))
		case r.URL.Path == "/repos/o/r/pulls/7" && diff:
			if g.diffCode != 0 {
				w.WriteHeader(g.diffCode)
				w.Write([]byte(`{"message":"diff too large"}`))
				return
			}
			w.Write([]byte(sampleDiff))
		case strings.HasPrefix(r.URL.Path, "/repos/o/r/compare/main...") && diff:
			w.Write([]byte(sampleDiff[:strings.Index(sampleDiff, "diff --git a/tests")]))
		case r.URL.Path == "/repos/o/r/pulls/7/files":
			w.Write([]byte(`[{"filename":"src/pricing.ts","status":"modified","patch":"@@ -1 +1 @@\n-a\n+b"},{"filename":"logo.png","status":"added"}]`))
		default:
			w.WriteHeader(http.StatusNotFound)
			w.Write([]byte(`{"message":"Not Found"}`))
		}
	})
}

func newGH(t *testing.T, stub *ghStub) *GitHub {
	srv := httptest.NewServer(stub.handler(t))
	t.Cleanup(srv.Close)
	return NewGitHub(srv.URL)
}

func TestFetchPRAndDiff(t *testing.T) {
	stub := &ghStub{headSha: "abc1234def"}
	gh := newGH(t, stub)
	pr, err := gh.FetchPR(context.Background(), "o/r", 7)
	if err != nil || pr.Head.Sha != "abc1234def" || pr.Base.Ref != "main" || pr.Title == "" {
		t.Fatalf("FetchPR: %v %+v", err, pr)
	}
	d, err := gh.FetchDiff(context.Background(), "o/r", 7, "abc1234", pr) // prefix of the current head
	if err != nil || d.Source != "pulls.diff" {
		t.Fatalf("FetchDiff: %v %+v", err, d)
	}
	if strings.Join(d.Files, ",") != "src/pricing.ts,tests/pricing.test.ts" {
		t.Fatalf("files = %v", d.Files)
	}
	if !strings.Contains(strings.Join(stub.calls, "\n"), "/repos/o/r/pulls/7 application/vnd.github.v3.diff") {
		t.Fatalf("diff media type not requested: %v", stub.calls)
	}
}

func TestFetchDiffBoundToOlderHeadUsesCompare(t *testing.T) {
	stub := &ghStub{headSha: "fffffff999"} // YELLOW pushed tests after RED's head
	gh := newGH(t, stub)
	pr, _ := gh.FetchPR(context.Background(), "o/r", 7)
	d, err := gh.FetchDiff(context.Background(), "o/r", 7, "abc1234", pr)
	if err != nil || d.Source != "compare.diff" || strings.Join(d.Files, ",") != "src/pricing.ts" {
		t.Fatalf("compare diff expected: %v %+v", err, d)
	}
}

func TestFetchDiffFallsBackToFiles(t *testing.T) {
	stub := &ghStub{headSha: "abc1234", diffCode: http.StatusNotAcceptable}
	gh := newGH(t, stub)
	d, err := gh.FetchDiff(context.Background(), "o/r", 7, "", nil)
	if err != nil || d.Source != "pulls.files" {
		t.Fatalf("files fallback expected: %v %+v", err, d)
	}
	if strings.Join(d.Files, ",") != "src/pricing.ts,logo.png" || !strings.Contains(d.Text, "+b") || !strings.Contains(d.Text, "patch not available") {
		t.Fatalf("pseudo diff wrong: %+v\n%s", d.Files, d.Text)
	}
}

func TestFetchDiffNotFound(t *testing.T) {
	gh := newGH(t, &ghStub{})
	_, err := gh.FetchDiff(context.Background(), "o/r", 99, "", nil)
	if err == nil || IsRetryable(err) {
		t.Fatalf("404 must be a non-retryable error: %v", err)
	}
}

func TestTrimDiff(t *testing.T) {
	out, files, cut := TrimDiff(sampleDiff, 10_000)
	if cut || out != sampleDiff || len(files) != 2 {
		t.Fatalf("small diff must be untouched: cut=%v files=%v", cut, files)
	}
	big := sampleDiff + "diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n" + strings.Repeat("+x line of code\n", 5000) +
		"diff --git a/last.ts b/last.ts\n+y\n"
	out, files, cut = TrimDiff(big, 4096)
	if !cut || len(out) > 4096+200 || !strings.Contains(out, "truncated") {
		t.Fatalf("big diff must be cut: cut=%v len=%d", cut, len(out))
	}
	if strings.Join(files, ",") != "src/pricing.ts,tests/pricing.test.ts,big.ts" {
		t.Fatalf("included files = %v", files)
	}
}
