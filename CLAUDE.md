# CLAUDE.md

A chat agent that onboards custom hostnames: Cloudflare Workers, the Agents SDK, Durable Objects, and Workers AI through AI Gateway. See README.md for the architecture.

## Commands

```sh
npm ci              # install (exact versions, lockfile committed)
npm run dev         # local dev at http://localhost:5173 (chat calls the real Workers AI)
npm test            # all tests; no network or model calls
npm run typecheck   # Worker and browser code
npm run build       # required before deploying
npx wrangler deploy # deploys the build
```

Local dev needs `.dev.vars` with `SESSION_SECRET` and `ALLOWED_ORIGINS=http://localhost:5173` (see `.dev.vars.example`).

## Hard rules

- Never create or edit `PROMPTS.md`.
- No secrets in the repo: not in code, tests, config or docs. Tests use obviously fake values.
- Never bypass the gitleaks pre-commit hook (no `--no-verify`). If it flags something, stop and report it.
- Ask before editing `.dev.vars` in any way.
- Never change the repo's visibility.
- Ask first before: deploying, pushing, adding dependencies, changing bindings in `wrangler.jsonc`.
