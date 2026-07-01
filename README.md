# blend-skills

Agent skills for [BLEND](https://app.getblend.com) (getblend.com) — professional human translation.

## What it is

`blend` is an agent skill that lets a coding agent order professional human translation, proofreading, or transcription on the user's behalf through the BLEND API v2 — upload content, estimate cost, and create a project that's charged against the user's credits. The agent acts as the requester; human linguists do the translation inside BLEND.

## Install

```bash
npx skills add OneHourTranslation/blend-skills
```

This registers the `blend` skill with your agent's skill discovery so it is invoked automatically when relevant.

## Requirements

- **Node 18+** (the CLI uses built-in `fetch`; zero npm dependencies)
- macOS, Linux, or Windows under WSL / Git Bash
- A BLEND account with API keys — the skill walks you through obtaining them on first use

## Using it

Once installed, the agent picks up the skill via its frontmatter triggers (translate / proofread / order human translation through BLEND, get a quote, etc.). On first use it runs an auth check and, if needed, walks the user through onboarding.

> **Onboarding note:** BLEND does not issue API keys through the API. A user gets their first `public_key` + `secret_key` from the web dashboard (**Profile → API Keys**, with email verification). The skill opens that page and stores the keys the user pastes back — it cannot mint them automatically.

For the step-by-step contract the skill follows, see [`skills/blend/SKILL.md`](skills/blend/SKILL.md).

## CLI (used by the skill)

```
blend auth status | login --public <k> --secret <k> | reset
blend account                      # smoke test + profile/credits
blend balance                      # pending balance
blend quote --words <n> --source <l> --target <l>   # price + time estimate (POST /calc)
blend resource text "<text>"       # → resource_uuid
blend resource file --name <n> --content-file <path>
blend project create --type translation --source <l> --target <l> --sources <uuid> [--expertise <slug>]
blend project list
```

Auth precedence: `BLEND_PUBLIC_KEY`/`BLEND_SECRET_KEY` (+`BLEND_BASE`) env vars, then `~/.blend/credentials.json`.

## Local development

Copy `env.example` to `env.local`, fill in your keys, and `source env.local`. To target a non-production instance set `BLEND_DEFAULT_BASE`/`BLEND_DEFAULT_WEB`. If that instance serves a **self-signed certificate**, trust it via `NODE_EXTRA_CA_CERTS` (see `env.example`) — otherwise Node's `fetch` fails with `fetch failed (SELF_SIGNED_CERT_IN_CHAIN)`. `env.local` and `*.pem` are gitignored.

## Status

Interfaces, onboarding flow, and CLI surface may change without notice.

## Repo layout

```
skills/blend/
├── SKILL.md          # the skill the agent loads
└── tools/
    ├── blend         # sh wrapper
    └── blend.mjs     # single-file, zero-dep CLI over the BLEND API v2
```
