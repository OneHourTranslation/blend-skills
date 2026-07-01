---
name: blend
description: "Create and manage BLEND (getblend.com) translation projects via the BLEND API v2. Use to order professional human translation, proofreading, or transcription of text and documents on the user's behalf. TRIGGER when the user wants to translate or proofread text/documents through BLEND / OneHourTranslation, get a translation quote, place a human-translation order, or check their BLEND projects/credits. SKIP when the user only wants machine translation with no human, is asking general questions about BLEND with no action, or wants a different translation provider."
---

# BLEND API Skill — Create Translation Projects

## What You Are Doing

BLEND (getblend.com) is a professional human-translation platform. With this skill you act on the user's behalf to:

1. Make sure the user has BLEND API keys (one-time, human-assisted onboarding)
2. Upload the content they want translated (a **resource**)
3. Optionally estimate the **cost** and check their **credit balance**
4. **Create a project** (translation / proofreading / transcription), which is charged against their credits
5. Report the project id and how to track it

You do **not** translate anything yourself — human linguists do the work inside BLEND. Your job is to orchestrate the order correctly.

---

## The CLI

This skill ships a `blend` CLI under `tools/`. Every step below uses it. The CLI owns authentication, the request wire format, the `{status, results, errors}` response envelope, and error handling — you only pick the verb.

> **Platform:** macOS, Linux, or Windows via WSL/Git Bash. Requires **Node 18+** (uses built-in `fetch`). No npm install needed — zero dependencies.

```bash
tools/blend <group> <verb> [args...]      # sh wrapper
node tools/blend.mjs <group> <verb> ...   # explicit
```

Output is JSON on stdout; progress/errors on stderr. **Exit codes:** `0` ok, `1` user error, `2` API error, `4` no credentials, `5` insufficient credits.

Run `tools/blend --help` for the full verb list.

---

## Setup

### Step 0 — Auth status (every run)

```bash
tools/blend auth status
```

Parse `state` from the JSON and respond with **exactly** the script below for that state — do not paraphrase, do not stack branches into one message, do not add a preamble.

| `state` | Say this, then act |
|---|---|
| `ready` | (Say nothing.) Continue silently to Step 1. |
| `needs_onboarding` **with** `openedBrowser: true` | "Opened the BLEND dashboard in your browser. Go to **Profile → API Keys**, apply for keys (you'll verify by email), then paste your **public key** and **secret key** here." Stop and wait. |
| `needs_onboarding` **without** `openedBrowser: true` | "You need BLEND API keys. Open this, go to **Profile → API Keys**, apply (email verification), then paste your **public key** and **secret key** here:" then the `onboardingUrl` value on its own line. Stop and wait. |
| `server_unreachable` | If `reason` mentions a certificate/TLS error (e.g. `SELF_SIGNED_CERT`): "The instance at `<base>` uses a self-signed certificate. Trust it with `export NODE_EXTRA_CA_CERTS=/path/to/cert.pem` (see `env.example`), then retry." Otherwise: "The BLEND API at `<base>` isn't responding — check your network and https://app.getblend.com status." Stop. |

> **Why onboarding is human-assisted:** BLEND does **not** issue API keys through the API. A user obtains their first `public_key` + `secret_key` only from the web dashboard (apply → email verification). The agent cannot mint them — it can only open the page and store what the user pastes back.

### Onboarding (only when `state === "needs_onboarding"`)

When the user pastes both keys, save them:

```bash
tools/blend auth login --public "<public_key>" --secret "<secret_key>"
```

This writes `~/.blend/credentials.json` (mode `0600`). Pass `--base <URL>` only for a non-production instance. Run `tools/blend auth status` again — `state` should be `ready`.

To rotate keys or switch instance: `tools/blend auth reset`, then redo onboarding.

### Auth precedence

First match wins:
1. `BLEND_PUBLIC_KEY` + `BLEND_SECRET_KEY` (and optional `BLEND_BASE`) env vars — for scripted/CI runs.
2. `~/.blend/credentials.json` — what `auth login` writes.

### Smoke-test

```bash
tools/blend account
```

- A profile object (with credits) → you're good. Continue.
- HTTP `401` / api error about keys → keys are wrong or revoked. `tools/blend auth reset` and redo onboarding.

### Non-production instances (self-signed TLS)

Pointing at a staging/local instance (via `BLEND_BASE` / `BLEND_DEFAULT_BASE`) that serves a **self-signed certificate**? Node's `fetch` rejects it and calls fail with `fetch failed (SELF_SIGNED_CERT_IN_CHAIN)`. Trust that one cert without weakening TLS globally:

```bash
echo | openssl s_client -connect <host>:443 -servername <host> 2>/dev/null | openssl x509 > dev-cert.pem
export NODE_EXTRA_CA_CERTS="$PWD/dev-cert.pem"
```

See `env.example` for a ready-made template. Production (`app.getblend.com`) needs none of this.

---

## Step 1 — Gather the order details

Before creating anything, make sure you have, from the user:

- **What to translate** — the text, or a file's path/content.
- **Source language** and **target language** — BLEND language codes (e.g. `en-us`, `es-es`, `de-de`, `fr-fr`). See the [language codes table](https://www.onehourtranslation.com/translation/api-documentation-v2/language-codes). If unsure, ask the user rather than guessing.
- **Service type** — `translation` (default), `proof-general`, `proof-translated`, or `transcription`.
- *(optional)* **expertise** domain (a slug like `legal-certificate` / `medical`; omit for general), a project **name**, **notes** for the linguist, a **callback_url**.

---

## Step 2 — Upload the resource

Text:

```bash
tools/blend resource text "The text to translate."
# → results: ["<resource_uuid>"]
```

A file (text-based; uses file_name + file_content, no multipart):

```bash
tools/blend resource file --name report.txt --content-file ./report.txt
# → results: { resource_uuid: "<uuid>" }   (or ["<uuid>"])
```

Capture the **resource UUID** — you pass it to `project create` as `sources`. Multiple resources → comma-separated.

---

## Step 3 (recommended) — Estimate cost and check credits

Project creation is charged immediately and there is **no separate confirm step**. To avoid a surprise (or an `insufficient_credits` failure), estimate first:

```bash
tools/blend quote --words 350 --source en-us --target de-de
# optional: --project-type translation (default) | proofreading | transcription
#           --expertise <slug>  ·  --proofreading  ·  --expedite
```

Read the price from `price_quote.SUMMARY_COST.credits` and the current balance from `payment_information.userCredits.credits` (turnaround is `payment_information.timeEstimation`, in seconds). If credits are short, tell the user to top up **before** Step 4 — don't create a project you know will fail.

> Under the hood this is `POST /calc`, whose `type` field is the *calc kind* (`project`), **not** the service — the CLI sets `type`/`name` for you. For raw control: `tools/blend quote --data '<json>'`.

---

## Step 4 — Create the project

```bash
tools/blend project create \
  --type translation \
  --source en-us --target de-de \
  --sources "<resource_uuid>" \
  --name "My translation"
# → results: { project_id, wordcount, credits }
```

Full control (any extra params) via a JSON body instead of flags:

```bash
tools/blend project create --type translation --data '{
  "source_language": "en-us",
  "target_language": "es-es",
  "sources": "<resource_uuid>",
  "name": "My translation",
  "callback_url": "https://example.com/blend-callback"
}'
```

> **Expertise (optional):** `--expertise` takes a **slug**, not a number — and **never `0`** (the API rejects `0`/empty with `request validation failed: expertise`). Omit it for general translation (the default). Common slugs: `legal-certificate`, `medical`, `software-it`, `technical-engineering`, `scientific-academic`, `marketing-consumer-media`, `business-finance`, `patents`, `cv`, `tourism`, `gaming-video-games`, `certificates-translation`, `automotive-aerospace`.

**Handling the result:**

| Outcome | What to do |
|---|---|
| `{ project_id, wordcount, credits }` | Success. Tell the user: project created, the id, word count, and credits charged. |
| Exit code `5` / `{ error: "insufficient_credits" }` (HTTP 412) | The account didn't have enough credits. Report the shortfall and tell the user to top up, then retry — **do not loop retrying.** |
| Other API error (exit `2`) | Surface the message; common causes are a bad language code, an unknown resource UUID, or a missing required field. |

Service (`--type`) values: `translation`, `proof-general`, `proof-translated`, `transcription`. Expertise is a **slug** (see the list above); language codes and callback behavior are in the [BLEND API v2 docs](https://www.onehourtranslation.com/translation/api-documentation-v2/language-codes).

---

## Step 5 — Track projects

```bash
tools/blend project list --size 20
```

Report the new `project_id` to the user and point them to the BLEND dashboard to follow progress and download the delivered translation.

---

## Complete Flow Summary

```
1. tools/blend auth status                          → ready / needs_onboarding / server_unreachable
   (if needs_onboarding: user applies in dashboard, pastes keys)
   tools/blend auth login --public <k> --secret <k>
2. tools/blend account                              → smoke test (profile + credits)
3. tools/blend resource text "<text>"               → resource_uuid
   (or) tools/blend resource file --name f --content-file path
4. tools/blend quote --words <n> --source <l> --target <l>  → price vs credits  (recommended)
5. tools/blend project create --type translation \
       --source <l> --target <l> --sources <uuid>   → { project_id, wordcount, credits }
6. tools/blend project list                          → track
```

---

## Notes / Limits (first cut)

- **Wire format:** the CLI sends form-encoded params and injects `public_key`/`secret_key` automatically. You never construct auth yourself.
- **Languages/expertise:** codes are not validated client-side. A wrong language code surfaces as an API error in Step 4 — prefer asking the user over guessing. **Expertise is a slug** (e.g. `medical`), never a number; omit for general.
- **File upload:** the `resource file` verb sends text content via `file_content`. True binary multipart upload is not in this first cut.
- **Status:** interfaces and onboarding flow may change. Confirm the exact "Profile → API Keys" path in the dashboard if it has moved.
