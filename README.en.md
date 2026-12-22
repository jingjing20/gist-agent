# Gist Agent

Evidence-driven natural-language data analysis assistant for CSV / Excel files: ask questions in plain language, inspect read-only SQL, interactive tables and charts backed by persisted query artifacts.

English · [简体中文](README.md)

## Entry Points

- [Design Documentation Index](docs/README.md) (maintained in Chinese): L1 product & architecture overviews, L2 module specs, L3 feature contracts, and ADRs.
- [Product Roadmap](docs/product/roadmap.md): V0 baseline, architectural diagnosis, and R0–R5 refactoring slices.
- [Development Conventions](docs/architecture/conventions.md): Spec-driven workflow, code rules, and verification gates.
- [AGENTS.md](AGENTS.md): Repository guardrails for AI coding agents.
- [Deployment Guide](DEPLOY.md): Docker Compose setup, environment variables, migrations, and operations.

## Quick Start

Requires Node.js 22, pnpm 9.15.9, PostgreSQL 17, and Redis 7.

```bash
pnpm install
test -e .env || cp .env.example .env
```

Configure an OpenAI-compatible model supporting streaming tool calls (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`), PostgreSQL credentials, a dedicated `JWT_SECRET` (at least 32 characters in production), `APP_ORIGIN`, and the least-privilege read-only database role `AGENT_DB_USER` / `AGENT_DB_PASSWORD`.

Start locally with hot reload using either native Homebrew services or Dockerized PostgreSQL/Redis:

```bash
# Option A: macOS Homebrew PostgreSQL 17 + Redis
pnpm dev:local

# Option B: Docker PostgreSQL (15432) + Redis (16379) with host hot-reload apps
pnpm dev:docker
```

Web runs at `http://localhost:5173` and proxies `/api` to `http://localhost:3000`. Run `pnpm typecheck`, `pnpm build`, and `node --test tests/*.test.cjs` for offline verification.

## License

[MIT](LICENSE)
