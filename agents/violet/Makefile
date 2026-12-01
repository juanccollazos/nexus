GO ?= $(shell command -v go 2>/dev/null || echo $(HOME)/.local/go/bin/go)

.PHONY: build test vet run clean

build:
	$(GO) build -trimpath -o bin/violet .

test:
	$(GO) test -race -count=1 ./...

vet:
	$(GO) vet ./...

run: build
	./bin/violet

clean:
	rm -rf bin
