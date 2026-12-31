# Quality gate for a TypeScript-on-Node project. Node runs .ts directly (type stripping); tsc only type-checks.
.PHONY: image check help install install-dev uninstall run format test-lint test-unit test-coverage test-format test-typecheck clean

NPM ?= npm
CONTAINER_TOOL ?= podman
IMAGE_REF ?= discord-agent-runner:dev

check: test-format test-lint test-typecheck test-coverage  ## Run full quality gate (default)

.DEFAULT_GOAL := check

help:  ## Show available targets
	@grep -hE '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

node_modules: package-lock.json
	$(NPM) ci --ignore-scripts

install: node_modules  ## Install locked dependencies (no install scripts)

install-dev: install  ## Same as install (all dependencies are dev dependencies)

uninstall:  ## Remove installed dependencies
	rm -rf node_modules

run: install  ## Run the runner (pass options with ARGS="--debug")
	$(NPM) start --silent -- $(ARGS)

format: install  ## Rewrite sources with prettier
	$(NPM) run --silent format

test-format: install  ## Check formatting
	$(NPM) run --silent format:check

test-lint: install  ## Lint with oxlint (warnings fail)
	$(NPM) run --silent lint

test-typecheck: install  ## Type check with tsc
	$(NPM) run --silent typecheck

test-unit: install  ## Run unit tests
	$(NPM) test --silent

test-coverage: install  ## Run unit tests with an 80% line coverage threshold
	node --test --test-timeout=120000 --experimental-test-coverage --test-coverage-lines=80 --test-coverage-exclude="test/**" --test-coverage-exclude="testkit/**" "test/**/*.test.ts"

clean:  ## Remove installed dependencies and coverage output
	rm -rf node_modules coverage

image:  ## Build the container image (podman or docker: CONTAINER_TOOL=docker)
	$(CONTAINER_TOOL) build -t $(IMAGE_REF) -f Containerfile .
