# cf_ai_domain_onboarding

A chat assistant that helps a SaaS customer connect their own hostname (for example `shop.acme.com`) to a SaaS app. The assistant plans the DNS records, checks them over Cloudflare's DNS-over-HTTPS, and reports the status. A Domains panel beside the chat does the same things with buttons, so the app keeps working when the AI limit is reached.

**Live demo:** https://cf-ai-domain-onboarding.vipin-818.workers.dev

Built on Cloudflare Workers with the Agents SDK (`AIChatAgent`), Durable Objects, Workers AI (Llama 3.3 70B) through AI Gateway, and React.

## What it does

1. You say "Please connect shop.acme.com" (or type it into the Domains panel).
2. The assistant plans two records and shows them in a card:
   - `CNAME shop.acme.com → edge.saas-demo.example` (the SaaS app's target);
   - `TXT _saas-verify.shop.acme.com → saas-verify=<random token>` (proves you control the domain).
3. You create them at your DNS provider and ask the assistant to check (or press **Check now**).
4. The domain becomes **Validated** only when a real DNS check finds both records with the right values. Until then it stays **Pending**, and the agent re-checks on its own for a while.

Things to try on the live demo: "connect shop.example.com", then "check shop.example.com", or "mark shop.example.com as validated" (it refuses, and the badge stays Pending).

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI["React page<br/>chat + Domains panel"]
  end
  subgraph Worker["Worker (src/server.ts)"]
    S["POST /api/session<br/>signed cookie"]
    R["/agents/session<br/>checks the cookie and Origin"]
  end
  subgraph DO["DomainAgent Durable Object<br/>(one per session)"]
    A["chat turn<br/>3 tools"]
    DB[("SQLite<br/>chat, domains,<br/>re-check schedule")]
    SCH["scheduler<br/>automatic re-checks"]
  end
  U["UsageLimiter Durable Object<br/>global daily cap"]
  GW["AI Gateway<br/>logs + budget policy"]
  AI["Workers AI<br/>Llama 3.3 70B"]
  DOH["Cloudflare DoH<br/>cloudflare-dns.com"]

  UI -- "1. start a session" --> S
  UI -- "2. WebSocket (cookie)" --> R
  R -- "agent named after<br/>the session id" --> A
  A <--> DB
  SCH --> DB
  A -- "1 slot per model call" --> U
  A --> GW --> AI
  A -- "DNS checks" --> DOH
  SCH -- "DNS checks" --> DOH
```

- **Worker** ([src/server.ts](src/server.ts)) serves the page as static files and handles two paths. `POST /api/session` sets a signed session cookie. `/agents/session` verifies the cookie and the Origin, then forwards the request to the visitor's own agent. Every other path is 404.
- **DomainAgent** ([src/agent.ts](src/agent.ts)) is a Durable Object named after the session id, with its own SQLite database. It holds the chat history, the planned domains ([src/domains.ts](src/domains.ts)) and the re-check schedule ([src/rechecks.ts](src/rechecks.ts)). The page talks to it over one WebSocket (plus one request that loads the chat history): chat messages, and four panel actions (`addDomain`, `checkNow`, `removeDomain`, `listDomains`).
- **The model's three tools** ([src/tools.ts](src/tools.ts)) are `plan_records`, `check_dns` and `get_status`. None of them can set a status.
- **DNS checks** ([src/dns.ts](src/dns.ts)) use Cloudflare's DoH JSON API.
- **UsageLimiter** ([src/usage.ts](src/usage.ts)) is a single Durable Object that counts model calls per day for the global cap.
- **Model calls** ([src/model.ts](src/model.ts), [src/turn.ts](src/turn.ts)) go through AI Gateway. Each call first takes a slot from the daily cap, and errors become a fixed message.
- **The page** ([src/client/](src/client/)) is React, built with Vite. Model text is shown as plain text, never as HTML.

## What's real and what's simulated

| Part | Real or simulated |
|---|---|
| DNS lookups | **Real**: Cloudflare DNS-over-HTTPS (`cloudflare-dns.com`), for your actual hostname |
| The SaaS app and its CNAME target `edge.saas-demo.example` | **Simulated**: there's no app behind it, and nothing is served on your hostname after validation |
| The verification token | **Real**: random, one per planned domain, checked exactly |
| The model | **Real**: Workers AI, through AI Gateway |
| Sessions | **Real** but anonymous: a signed cookie, no accounts or login |
| In tests | The model is scripted and DNS is faked. Tests never make network or model calls (a guard fails the test if they try) |

## Why Llama 3.3 70B (fp8-fast)

- The assignment suggests Llama 3.3 on Workers AI. `@cf/meta/llama-3.3-70b-instruct-fp8-fast` is Workers AI's Llama 3.3 70B: 8-bit (fp8) weights, a speed-optimised variant. It supports tool calling.
- It worked for this job in live testing: it called the right tool, then answered. Two quirks are handled in code, not by prompting:
  - **It keeps calling tools after a tool result** (in testing: planning twice, checking and then reading the status). Each turn now allows one tool round. Later steps are offered no tools, a turn has at most 2 model calls, and a call to a tool that wasn't offered is dropped ([src/turn.ts](src/turn.ts)).
  - **Workers AI accepts only one tool call per assistant message** (a 400 otherwise). The history is split so that each tool call gets its own message.
- **Cost measured in AI Gateway:** about $0.0003 per call on short replies.

**Future work:** a small comparison with a second model (for example Llama 4 Scout). It would cover the same scripted conversations against the real models, measuring tool-call accuracy, unnecessary tool calls, refusals of "mark it validated", and cost per turn. It's left out of this submission.

## Run it locally

You need Node.js (developed with Node 26), a Cloudflare account, and an AI Gateway. The gateway's name goes in `AI_GATEWAY_ID` in [wrangler.jsonc](wrangler.jsonc); here it's `cf-ai-domain-onboarding`. Workers AI has no local version, so **local chat calls the real Workers AI** (through the gateway and the daily cap). DNS checks and the panel don't use the model.

```sh
npm ci
# Recent npm versions may warn that workerd's install script was skipped. That's harmless:
# the tests, the dev server and the build all work without it.
npx wrangler login

# .dev.vars (git-ignored): a new random session secret, and the dev server's origin.
# The secret is written straight to the file, never printed.
printf 'SESSION_SECRET=%s\nALLOWED_ORIGINS=http://localhost:5173\n' "$(openssl rand -base64 32)" > .dev.vars

npm run dev        # http://localhost:5173
```

- Use Chrome (or another Chromium browser) for local testing. Safari doesn't keep `Secure` cookies on `http://localhost`, so it never gets a session.
- Without the `ALLOWED_ORIGINS` line in `.dev.vars`, local dev refuses every session with 403. Production allows only the live site's origin.

**Tests** (no network, no model calls):

```sh
npm test           # unit, end-to-end and the 5 scripted conversation evals (test/evals.test.ts)
npm run typecheck
```

## Deploy

1. In [wrangler.jsonc](wrangler.jsonc), set `ALLOWED_ORIGINS` to your own `https://<worker-name>.<your-subdomain>.workers.dev` (exact, no trailing slash). Set `AI_GATEWAY_ID` to your gateway.
2. Build, then deploy:
   ```sh
   npm run build
   npx wrangler deploy
   ```
3. Set the session secret, without printing it:
   ```sh
   openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET
   ```
   Until the secret is set, the Worker refuses to create sessions (503). It never falls back to a default.

## Limits

**Product**
- At most 3 domains per session. Sessions last 7 days and aren't renewed; a new session starts empty.
- Root domains (like `acme.com`) aren't supported, because a CNAME can't sit at a zone apex. They're detected with an SOA lookup.
- **Automatic re-checks** run 1, 2, 4, 8 … minutes apart, for up to 10 tries within 24 hours. They stop once the domain is validated. After that, use **Check now**.
- **One tool round per chat message**, so "plan it and then check it" takes two messages.
- Messages are limited to 2,000 characters.

**DNS**
- **Caching:** a record you just created may take a while to show up, and a "not found" answer can be cached by resolvers for a few minutes. A failed lookup is reported as "the DNS lookup failed", never as "missing", and it doesn't change the status.
- **CNAME flattening and proxying:** if your hostname is proxied by Cloudflare (orange cloud), or your provider flattens CNAMEs, DNS returns addresses instead of the CNAME. The check then reports the CNAME as missing. Use a DNS-only CNAME.
- A later check that gets a clear answer (records missing or wrong) sets a validated domain back to Pending.

**Cost controls** (the account is on Workers Paid, so Workers AI usage above the included amounts is billed)
- **A global cap of 300 model calls a day**, counted in a Durable Object (`DAILY_MODEL_CALL_CAP`). Once it's reached, the chat shows "Demo limit reached" and makes no model call. DNS checks and the panel keep working.
- **About $0.0003 per call**, measured on short replies, so **about $0.10 a day** at the cap. Longer replies cost more: up to 400 output tokens per call, and the input grows with the conversation.
- **AI Gateway** logs every call and has a daily budget policy. A 429 from the gateway is treated like the daily cap.
- **Per call:** 400 output tokens at most, the last 10 chat messages only, at most 2 model calls per message, and no automatic retries.
- **Rate limits:** 10 chat messages per minute per session, 30 session or connection requests per minute per IP, and 6 manual checks per minute per session. The per-IP limit uses the IP only as a limiter key; IPs are never stored or logged.

## Security notes

- **The model can't validate a domain.** Status changes in exactly one place. That place accepts only a result object that the DNS module creates after a real lookup, for that hostname, token and target. A database constraint allows only `pending` and `validated`. The model's tools can plan and check, but they can't hand the store a "pass". Tests cover a user asking, a model that tries to comply, and a forged history.
- **The model never sees raw DNS text.** It gets only structured outcomes like "TXT missing". A TXT record is attacker-controlled text, so it can't inject instructions through it. The token and record values go to the page through tool outputs, not through the model.
- **History from the browser isn't trusted.** Status is never read from chat messages, which a client could forge, and client state changes are rejected.
- **Sessions:**
  - the `__Host-sid` cookie is HttpOnly, Secure, SameSite=Strict, `Path=/`;
  - it's HMAC-signed with `SESSION_SECRET` and has a fixed 7-day expiry;
  - the page never reads it (`document.cookie` is empty);
  - each session gets its own agent, and one visitor can't reach another's.
- **Origin checks:** session creation and the WebSocket accept only the exact allowed origin. This stops other sites from opening a socket with a visitor's cookie.
- **Fail closed:** with no session secret, no sessions are created. With no gateway ID, no model calls are made. A broken usage counter refuses calls instead of allowing them.
- **Plain-text rendering:** model text is a React text node, so markup shows as characters. A test fails if `dangerouslySetInnerHTML`, `innerHTML` or similar ever appear in the page code.
- **Logs:**
  - logs hold event names, hostnames and outcomes only: no chat text, tokens, cookies or IPs;
  - Workers Logs is on, so errors are recorded even when nobody is watching;
  - secrets live in `.dev.vars` (git-ignored) and `wrangler secret`, never in the repo;
  - a gitleaks pre-commit hook scans every commit.

## Built with Claude Code

This project was built with [Claude Code](https://claude.com/claude-code). The full prompt history is in [PROMPTS.md](PROMPTS.md).
