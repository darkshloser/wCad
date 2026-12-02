# Every target runs inside Docker. No host toolchain required beyond Docker itself.
#
# `--profile tools` is a top-level flag and must come BEFORE the subcommand — putting it after
# `run` is silently accepted by some Compose versions and rejected by others.
COMPOSE := docker compose
TOOLS := docker compose --profile tools
TILES_URL ?= http://localhost:$(or $(TILES_PORT),3001)
FILE ?= fixtures/small.dxf

.PHONY: help up down logs ps test test-watch test-integration typecheck lint depcruise \
        shell psql valkey seed bench tile-metrics projects verify e2e fixtures fixture-large \
        flush-tiles test-workers import import-bench migrate migrate-status clean keycloak-logs keycloak-reset \
        optimize prepare-tiles build-wasm

.DEFAULT_GOAL := help

# `make --help` belongs to make itself (its own options) and cannot be changed by a Makefile;
# `make` or `make help` lists this project's commands. Every target documents itself with `## text`
# after its name; `## ---- name` lines start a group.
ifeq ($(OS),Windows_NT)
# Windows usually has no awk (and may have no sh): list the commands with PowerShell instead.
help: ## List all commands (also: plain `make`)
	@powershell -NoProfile -ExecutionPolicy Bypass -File tools/make-help.ps1 Makefile
else
help: ## List all commands (also: plain `make`)
	@echo ""
	@echo "  wCAD commands   (usage: make <command> [VAR=value])"
	@awk 'BEGIN {FS = ":.*?## "} \
	  /^## -+ [a-z]/ { sub(/^## -+ /, ""); printf "\n  \033[1m%s\033[0m\n", $$0; next } \
	  /^[a-zA-Z0-9_-]+:.*?## / && !seen[$$1]++ { printf "    \033[36m%-18s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@echo ""
	@echo "  Variables: FILE=fixtures/small.dxf (seed, import)   PROJECT=<id> (optimize, prepare-tiles)"
	@echo "  First run: make up && make fixtures && make seed FILE=fixtures/blocks.dxf"
	@echo ""
endif

## ---------------------------------------------------------------- stack

up: ## Start the full stack
	@echo "Resolving dependencies (one-time lockfile bootstrap)..."
	@# Every service below bind-mounts this same host directory, including pnpm-lock.yaml. If each
	@# service's own entrypoint tried to generate that file itself, containers starting together
	@# would race to write it concurrently. Doing it once here, sequentially, first, means every
	@# service's entrypoint can safely treat the lockfile as read-only afterward. Cheap to repeat:
	@# if the lockfile already matches, this is a fast no-op.
	$(TOOLS) run -e WCAD_BOOTSTRAP=1 --build --rm test pnpm install --no-frozen-lockfile
	$(COMPOSE) up -d --build
	@echo "Applying schema migrations..."
	@# init.sql only runs on an empty data directory; migrations are how a schema change reaches
	@# a database that already exists. Idempotent, so running it every time is safe.
	$(COMPOSE) run --rm workers python -m wcad_workers.migrate
	@echo ""
	@echo "  web     http://localhost:$(or $(WEB_PORT),5173)"
	@echo "  tiles   http://localhost:$(or $(TILES_PORT),3001)/health"
	@echo "  api     http://localhost:$(or $(API_PORT),3000)/health"
	@echo "  Keycloak http://localhost:$(or $(KEYCLOAK_PORT),8080)/admin  (admin / admin)"
	@echo ""
	@echo "  next:   make seed        (load a fixture)"
	@echo "          make verify      (run the Phase 2 exit gate)"

down: ## Stop everything
	$(COMPOSE) down

ps: ## Show service status
	$(COMPOSE) ps

logs: ## Tail logs from all services
	$(COMPOSE) logs -f

## ---------------------------------------------------------------- tests

test: ## Unit, property and contract tests (no Docker-in-Docker needed)
	$(TOOLS) run --build --rm test pnpm test

test-watch: ## Tests in watch mode
	$(TOOLS) run --build --rm test pnpm test:watch

test-integration: ## Testcontainers suites against a real PostGIS (needs the Docker socket)
	$(TOOLS) run --build --rm test pnpm vitest run --config vitest.integration.config.ts

typecheck: ## Project-wide TypeScript check
	$(TOOLS) run --build --rm test pnpm typecheck

lint: ## ESLint: unused code, React hooks, files over 600 lines
	$(TOOLS) run --build --rm test pnpm lint

build-wasm: ## EXPERIMENT: build the Rust cell module into apps/web/public/cellprep.wasm
	docker run --rm -v "$(CURDIR)/apps/web:/web" -v wcad-rustup:/usr/local/rustup -v wcad-cellprep-target:/target \
	  -e CARGO_TARGET_DIR=/target -w /web/wasm/cellprep rust:1-slim sh -c 'rustup target add wasm32-unknown-unknown && \
	  cargo build --release --target wasm32-unknown-unknown && mkdir -p /web/public && \
	  cp /target/wasm32-unknown-unknown/release/cellprep.wasm /web/public/cellprep.wasm && ls -l /web/public/cellprep.wasm'

depcruise: ## Enforce architectural boundaries (guardrail G1)
	$(TOOLS) run --build --rm test pnpm depcruise

test-workers: ## Python worker suites in a fresh wcad_test database
	$(COMPOSE) run --build --rm workers python -m wcad_workers.testdb pytest -q

e2e: ## Playwright render-budget tests against the running stack
	$(TOOLS) run --build --rm e2e pnpm --filter @wcad/web exec playwright test

## ---------------------------------------------------------------- data

fixtures: ## Generate the standard fixture set
	$(TOOLS) run --build --rm test pnpm fixtures:generate

fixture-large: ## Generate the 10M-entity fixture (~1.4 GB, a few minutes)
	$(TOOLS) run --build --rm test pnpm fixtures:generate --entities 10000000 --out large.dxf

seed: ## Load a fixture into PostGIS (FILE=fixtures/small.dxf)
	@# `run` on the tooling container, not `exec` on the tile service: exec skips the image
	@# ENTRYPOINT, so it depends on that long-running container having relinked correctly at start.
	$(TOOLS) run --rm -e TILES_URL=http://tiles:3001 test \
		node --experimental-strip-types tools/seed/loadFixture.ts --file $(FILE)

import: ## Import a DXF through the real pipeline (FILE=fixtures/small.dxf)
	$(COMPOSE) run --build --rm workers \
		python -m wcad_workers.main import --file $(subst fixtures/,/fixtures/,$(FILE))

import-bench: ## Phase 3 exit gate: import 10M entities against the budgets
	@# Present is not the same as usable: a fixture written before the DXF writer was fixed declares
	@# AC1009 while containing R2000 entities, and a real reader rejects it part-way through.
	@if ! head -40 fixtures/large.dxf 2>/dev/null | grep -q AC1015; then \
		echo "large.dxf missing or predates the DXF writer fix; regenerating"; \
		$(TOOLS) run --build --rm test pnpm fixtures:generate --entities 10000000 --out large.dxf; \
	fi
	$(COMPOSE) run --build --rm workers python -m wcad_workers.main import \
		--file /fixtures/large.dxf --name large-import-bench --budgets

## ---------------------------------------------------------------- database, tiles and maintenance

migrate: ## Apply pending schema migrations
	$(COMPOSE) run --rm workers python -m wcad_workers.migrate

migrate-status: ## Show which migrations are applied
	$(COMPOSE) run --rm workers python -m wcad_workers.migrate status

flush-tiles: ## Clear both tile cache tiers (needed before a meaningful bench)
	@# Both tiers, or the cold tier silently repopulates the hot one with the same stale bytes.
	$(COMPOSE) exec valkey valkey-cli FLUSHALL
	$(COMPOSE) exec tiles sh -c 'rm -rf /var/lib/wcad/objects/tiles/* 2>/dev/null; echo cleared'

bench: ## Benchmark the tile service against the Phase 2 budgets
	$(TOOLS) run --rm -e TILES_URL=http://tiles:3001 test \
		node --experimental-strip-types tools/bench/tileBench.ts --url http://tiles:3001

tile-metrics: ## Show tile cache counters
	@curl -s $(TILES_URL)/metrics

optimize: ## Rewrite a project in map order (PROJECT=<id>); locks it while running
	@test -n "$(PROJECT)" || (echo "Usage: make optimize PROJECT=<id>" && exit 1)
	$(COMPOSE) exec postgis psql -U wcad -d wcad -c "SELECT wcad_optimize_project($(PROJECT))"

prepare-tiles: ## Build a project's zoomed-out tiles in the background (PROJECT=<id>)
	@test -n "$(PROJECT)" || (echo "Usage: make prepare-tiles PROJECT=<id>" && exit 1)
	$(COMPOSE) exec tiles sh -c "node -e \"fetch('http://localhost:3001/admin/prepare?project=$(PROJECT)',{method:'POST',headers:{'x-wcad-admin':process.env.TILES_ADMIN_SECRET}}).then(r=>r.text()).then(console.log)\""

projects: ## List all projects and their owners (database view)
	$(COMPOSE) exec postgis psql -U wcad -d wcad -c "SELECT p.id, p.name, p.crs_code AS crs FROM projects p ORDER BY p.id"

keycloak-logs: ## Tail the Keycloak (sign-in) logs
	$(COMPOSE) logs -f keycloak

keycloak-reset: ## Re-import the Keycloak realm (deletes Keycloak users/settings, not wCAD data)
	$(COMPOSE) rm -s -f keycloak
	$(COMPOSE) exec postgis psql -U wcad -d wcad -c 'DROP DATABASE IF EXISTS keycloak WITH (FORCE)'
	$(COMPOSE) exec postgis psql -U wcad -d wcad -c 'CREATE DATABASE keycloak'
	$(COMPOSE) up -d keycloak

verify: ## Phase 2 exit gate: unit + integration + budgets, end to end
	@echo "== 1/4 unit, property and contract tests =="
	@$(MAKE) --no-print-directory test
	@echo ""
	@echo "== 2/4 integration tests against real PostGIS =="
	@$(MAKE) --no-print-directory test-integration
	@echo ""
	@echo "== 3/4 tile service reachable =="
	@curl -fsS $(TILES_URL)/health && echo ""
	@echo ""
	@echo "== 4/4 performance budgets =="
	@# Flush first: a cached tile is served exactly as it was built, so without this the gate
	@# measures whatever the last run left behind and reports zero cache misses as a pass.
	@$(MAKE) --no-print-directory flush-tiles
	@$(MAKE) --no-print-directory bench

## ---------------------------------------------------------------- shells

shell: ## Shell into the tooling container
	$(TOOLS) run --build --rm test bash

psql: ## psql into the database
	$(COMPOSE) exec postgis psql -U $${POSTGRES_USER:-wcad} -d $${POSTGRES_DB:-wcad}

valkey: ## valkey-cli against the running cache
	$(COMPOSE) exec valkey valkey-cli

clean: ## Stop and remove volumes (destroys local data)
	$(COMPOSE) down -v
