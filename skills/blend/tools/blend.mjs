#!/usr/bin/env node
// blend — thin CLI over the BLEND (getblend.com) API v2. Single-file ESM, no deps.
//
// Auth: BLEND_PUBLIC_KEY/BLEND_SECRET_KEY (+BLEND_BASE) env vars first,
//       then ~/.blend/credentials.json.  Keys are sent as request PARAMS
//       (public_key/secret_key), NOT a header — that's what api2 expects.
// Wire format: api2 reads form params (Zend getParams()), so writes go out as
//       application/x-www-form-urlencoded, and reads put params on the query string.
// Envelope: api2 wraps every response as { status:{code,msg,request_uuid}, results, errors }.
//       req() checks status.code / errors / HTTP status, then returns `results`.
// Output: JSON on stdout, progress on stderr.
// Exit:   0 ok, 1 user error, 2 API error, 4 no credentials, 5 insufficient credits.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const CONFIG_PATH = process.env.BLEND_CONFIG || path.join(os.homedir(), '.blend', 'credentials.json');
const DEFAULT_BASE = process.env.BLEND_DEFAULT_BASE || 'https://app.getblend.com/api/2';
const DEFAULT_WEB = process.env.BLEND_DEFAULT_WEB || 'https://app.getblend.com';

// ---------- credentials ----------

function loadCreds() {
  if (process.env.BLEND_PUBLIC_KEY && process.env.BLEND_SECRET_KEY) {
    return {
      publicKey: process.env.BLEND_PUBLIC_KEY,
      secretKey: process.env.BLEND_SECRET_KEY,
      base: process.env.BLEND_BASE || DEFAULT_BASE,
      source: 'env',
    };
  }
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const j = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      const d = j.default || {};
      if (d.public_key && d.secret_key) {
        return { publicKey: d.public_key, secretKey: d.secret_key, base: d.base || DEFAULT_BASE, source: 'file' };
      }
    } catch {}
  }
  return null;
}

function saveCreds(publicKey, secretKey, base) {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    CONFIG_PATH,
    JSON.stringify({ default: { public_key: publicKey, secret_key: secretKey, base } }, null, 2),
    { mode: 0o600 }
  );
}

function resetCreds() {
  if (fs.existsSync(CONFIG_PATH)) fs.unlinkSync(CONFIG_PATH);
}

// ---------- HTTP ----------

// Build a flat string map of params; drop undefined/null, stringify the rest.
function cleanParams(params) {
  const out = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : String(v);
  }
  return out;
}

async function req(method, pth, params = {}) {
  const creds = loadCreds();
  if (!creds) die('No credentials. Run `blend auth status` to onboard.', 4);

  const all = cleanParams({ ...params, public_key: creds.publicKey, secret_key: creds.secretKey });
  const base = creds.base.replace(/\/$/, '');
  let url = base + pth;
  const opts = { method };

  if (method === 'GET' || method === 'DELETE') {
    const qs = new URLSearchParams(all).toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  } else {
    opts.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    opts.body = new URLSearchParams(all).toString();
  }

  const res = await fetch(url, opts);
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }

  // BLEND insufficient-credits is HTTP 412.
  if (res.status === 412) {
    const e = new Error('insufficient_credits');
    e.kind = 'insufficient_credits';
    e.status = 412;
    e.body = data;
    throw e;
  }

  const env = data && typeof data === 'object' ? data : null;
  const statusCode = env?.status?.code;
  const errors = env?.errors;
  const apiFailed =
    (statusCode !== undefined && statusCode !== 0) ||
    (Array.isArray(errors) && errors.length > 0);

  if (!res.ok || apiFailed) {
    const e = new Error(`API error ${method} ${pth}`);
    e.status = res.status;
    e.body = data;
    e.apiCode = statusCode;
    throw e;
  }

  // Unwrap the envelope when present.
  return env && 'results' in env ? env.results : data;
}

// Returns null if the base responded (any HTTP status counts as reachable),
// or the thrown error itself (network failure, TLS/cert rejection, or timeout).
// NOTE: do NOT swallow the rejection — the old `.catch(()=>{})` made this
// always return "reachable", so `server_unreachable` could never fire.
async function probeBase(base) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2500);
  try {
    await fetch(base, { signal: ctrl.signal });
    return null;
  } catch (e) {
    return e;
  } finally {
    clearTimeout(t);
  }
}

// Pull the most useful string out of a fetch/TLS error (fetch hides the real
// reason in e.cause; e.message is just "fetch failed").
function causeOf(e) {
  return e?.cause?.code || e?.cause?.message || e?.code || e?.message || String(e);
}
function isTlsError(s) {
  return /CERT|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|\bTLS\b/i.test(String(s));
}

// ---------- arg parsing ----------

function parseArgs(argv) {
  const args = { _: [], opts: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        args.opts[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) { args.opts[a.slice(2)] = next; i++; }
        else { args.opts[a.slice(2)] = true; }
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

// Read a JSON body from --data '<json>' | --data @file | stdin (for full-control calls).
async function readBody(opts) {
  if (opts.data && opts.data !== true) {
    const v = opts.data;
    if (v.startsWith('@')) return JSON.parse(fs.readFileSync(v.slice(1), 'utf8'));
    return JSON.parse(v);
  }
  if (process.stdin.isTTY) return null;
  let chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const t = Buffer.concat(chunks).toString('utf8').trim();
  return t ? JSON.parse(t) : null;
}

function opt(args, name) {
  const v = args.opts[name];
  return v === true || v === undefined ? undefined : v;
}

// ---------- output / errors ----------

function out(obj) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); }
function err(msg) { process.stderr.write(msg + '\n'); }
function die(msg, code = 1) { err(msg); process.exit(code); }

// ---------- browser ----------

function openBrowser(url) {
  let cmd, args;
  if (process.platform === 'darwin') { cmd = 'open'; args = [url]; }
  else if (process.platform === 'win32') { cmd = 'cmd.exe'; args = ['/c', 'start', '', url]; }
  else { cmd = 'xdg-open'; args = [url]; }
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref(); return true; }
  catch { return false; }
}

// ---------- commands ----------

const PROJECT_TYPES = {
  translation: '/projects/translation',
  'proof-general': '/projects/proof-general',
  'proof-translated': '/projects/proof-translated',
  transcription: '/projects/transcription',
};

const commands = {
  auth: {
    async status() {
      const creds = loadCreds();
      const base = creds?.base || DEFAULT_BASE;
      const probeErr = await probeBase(base); // null = reachable, else the error
      if (probeErr) {
        const cause = causeOf(probeErr);
        out({
          state: 'server_unreachable',
          base,
          reason: cause,
          message: isTlsError(cause)
            ? `TLS verification failed for ${base} (${cause}). If this is a self-signed dev instance, trust its certificate via NODE_EXTRA_CA_CERTS — see env.example.`
            : `BLEND API at ${base} is not responding (${cause}).`,
        });
        return;
      }
      if (!creds) {
        let openedBrowser = false;
        if (!process.env.BLEND_NO_OPEN && !process.env.CI && !process.env.SSH_CONNECTION) {
          openedBrowser = openBrowser(DEFAULT_WEB);
        }
        out({
          state: 'needs_onboarding',
          base,
          onboardingUrl: DEFAULT_WEB,
          openedBrowser,
        });
        return;
      }
      out({
        state: 'ready',
        base: creds.base,
        source: creds.source,
        publicKeyPreview: creds.publicKey.slice(0, 8) + '...',
      });
    },
    async login(args) {
      const publicKey = opt(args, 'public') || args._[0];
      const secretKey = opt(args, 'secret') || args._[1];
      if (!publicKey || !secretKey) die('Usage: blend auth login --public <key> --secret <key> [--base URL]');
      const base = opt(args, 'base') || DEFAULT_BASE;
      saveCreds(publicKey, secretKey, base);
      out({ saved: CONFIG_PATH, base });
    },
    async reset() {
      resetCreds();
      out({ reset: true, path: CONFIG_PATH });
    },
  },

  // Smoke test + profile. `blend account`
  account: {
    async _default() {
      out(await req('GET', '/account'));
    },
  },

  // `blend balance`
  balance: {
    async _default() {
      out(await req('GET', '/dashboard/balance'));
    },
  },

  // Price + time estimate for a project, via POST /calc.
  //   blend quote --words 350 --source en-us --target de-de [--project-type translation]
  //               [--expertise <id>] [--proofreading] [--expedite]
  //   (or) blend quote --data '<json>'   for full /calc control
  // NOTE: /calc's `type` field is the *calc kind* (budget|category|project), NOT the
  //       service — the service goes in `project_type`. `name=calc` returns the quote
  //       (vs `cart`). We default to type=project (uses real language codes + expertise).
  quote: {
    async _default(args) {
      let body = await readBody(args.opts);
      if (body) {
        // Raw pass-through, but backfill the two fields raw callers always trip on.
        if (body.name === undefined) body.name = 'calc';
        if (body.type === undefined) body.type = 'project';
      } else {
        const words = opt(args, 'words') ?? opt(args, 'wordcount');
        const source = opt(args, 'source');
        const target = opt(args, 'target') ?? opt(args, 'targets');
        if (!words || !source || !target) {
          die("Usage: blend quote --words <n> --source <lang> --target <lang> [--project-type translation] [--expertise <id>] [--proofreading] [--expedite]\n   (or) blend quote --data '<json>'  for full /calc control");
        }
        body = {
          name: 'calc',
          type: 'project',
          wordCount: words,
          source_language: source,
          target_languages: target,
          project_type: opt(args, 'project-type') || 'translation',
        };
        const expertise = opt(args, 'expertise');
        if (expertise !== undefined && expertise !== '0' && expertise !== 'none') body.expertise = expertise;
        if (args.opts.proofreading) body.needProofreading = 'true';
        if (args.opts.expedite) body.needExpedite = 'true';
      }
      out(await req('POST', '/calc', body));
    },
  },

  resource: {
    // `blend resource text "<text>"`  or  --text "<...>"
    async text(args) {
      const text = opt(args, 'text') || args._[0];
      if (!text) die('Usage: blend resource text "<text>"');
      out(await req('POST', '/resources/text', { text }));
    },
    // `blend resource file --name a.txt --content "..."`  or  --content-file <path>
    // Uses file_name + file_content (text path; no multipart needed).
    async file(args) {
      const fileName = opt(args, 'name');
      let content = opt(args, 'content');
      const contentFile = opt(args, 'content-file');
      if (!fileName) die('Usage: blend resource file --name <name> (--content "<text>" | --content-file <path>)');
      if (content === undefined && contentFile) content = fs.readFileSync(contentFile, 'utf8');
      if (content === undefined) die('Provide --content or --content-file.');
      out(await req('POST', '/resources/file', { file_name: fileName, file_content: content }));
    },
  },

  project: {
    // `blend project create --type translation --source en-us --target es-es --sources <uuid[,uuid]> [--name ..] [--expertise ..] [--notes ..] [--callback ..]`
    // Or full control: `blend project create --type translation --data @body.json`
    async create(args) {
      const type = opt(args, 'type') || 'translation';
      const pth = PROJECT_TYPES[type];
      if (!pth) die(`Unknown --type "${type}". One of: ${Object.keys(PROJECT_TYPES).join(', ')}`);

      let body = await readBody(args.opts);
      if (!body) {
        body = {
          source_language: opt(args, 'source'),
          target_language: opt(args, 'target'),
          sources: opt(args, 'sources'),
          name: opt(args, 'name'),
          expertise: opt(args, 'expertise'),
          notes: opt(args, 'notes'),
          callback_url: opt(args, 'callback'),
        };
      }
      // `expertise` here is a SLUG (e.g. "legal-certificate", "medical", "cv"), not a
      // numeric id. GENERAL = omit the field; the API rejects "0"/"" as invalid
      // ("request validation failed: expertise"), so normalize those away.
      if (body.expertise === undefined || ['', '0', 0, 'none', 'general'].includes(body.expertise)) {
        delete body.expertise;
      }
      if (!body.sources) die('Missing --sources (comma-separated resource UUIDs from `blend resource ...`).');
      if (type !== 'transcription' && (!body.source_language || !body.target_language)) {
        die('Missing --source / --target language codes.');
      }
      out(await req('POST', pth, body));
    },
    async list(args) {
      const size = opt(args, 'size') || 50;
      out(await req('GET', '/account/projects', { size }));
    },
  },
};

// ---------- help ----------

function printHelp() {
  process.stdout.write(`blend — BLEND (getblend.com) API v2 CLI

Auth:
  blend auth status                              Detect onboarding state; open dashboard if no keys
  blend auth login --public <k> --secret <k>     Save keys to ~/.blend/credentials.json [--base URL]
  blend auth reset                               Delete saved credentials

Account:
  blend account                                  Smoke test + your profile/credits (GET /account)
  blend balance                                  Pending balance (GET /dashboard/balance)
  blend quote --words <n> --source <l> --target <l> [--project-type translation]
        [--expertise <slug>] [--proofreading] [--expedite]
                                                 Price + time estimate (POST /calc)
                                                 (or) --data '<json>' for full /calc control

Resources (the content to translate):
  blend resource text "<text>"                   → { resource_uuid }
  blend resource file --name <n> --content "<text>"
  blend resource file --name <n> --content-file <path>

Projects:
  blend project create --type translation \\
        --source <lang> --target <lang> \\
        --sources <uuid[,uuid]> [--name X --expertise <slug> --notes Z --callback URL]
                                                 → { project_id, wordcount, credits }
        types: translation | proof-general | proof-translated | transcription
        expertise is a SLUG (e.g. medical, legal-certificate); omit for general (never 0)
        (or pass a full body with --data @body.json / --data '<json>')
  blend project list [--size N]                  Your projects (GET /account/projects)

Auth precedence: BLEND_PUBLIC_KEY/BLEND_SECRET_KEY (+BLEND_BASE) env vars, then ~/.blend/credentials.json.
Exit codes: 0 ok, 1 user error, 2 API error, 4 no credentials, 5 insufficient credits.
`);
}

// ---------- entrypoint ----------

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    printHelp();
    return;
  }
  const [group, verb, ...rest] = argv;
  const groupCmds = commands[group];
  if (!groupCmds) die(`Unknown command: ${group}. Run \`blend --help\`.`);

  let handler, restArgv;
  if (groupCmds._default && (verb === undefined || verb.startsWith('--'))) {
    handler = groupCmds._default;
    restArgv = verb !== undefined ? [verb, ...rest] : rest;
  } else {
    handler = groupCmds[verb];
    if (!handler) die(`Unknown verb: ${group} ${verb ?? ''}. Run \`blend --help\`.`);
    restArgv = rest;
  }

  const args = parseArgs(restArgv);
  try {
    await handler(args);
  } catch (e) {
    if (e.kind === 'insufficient_credits') {
      const bal = e.body?.errors?.[0] ?? e.body?.status?.msg ?? 'insufficient credits';
      err('Insufficient credits to create this project.');
      out({ error: 'insufficient_credits', message: 'insufficient credits to fulfill your request - action required', detail: bal, body: e.body });
      process.exit(5);
    }
    if (e.status) {
      err(`HTTP ${e.status}${e.apiCode !== undefined ? ` (api code ${e.apiCode})` : ''} error:`);
      err(typeof e.body === 'string' ? e.body : JSON.stringify(e.body, null, 2));
      process.exit(2);
    }
    // Network/TLS failures from fetch() land here — fetch's own message is just
    // "fetch failed", so reveal the real cause (e.cause) and hint on TLS issues.
    const cause = e.cause ? causeOf(e) : null;
    err(cause && cause !== e.message ? `Error: ${e.message} (${cause})` : `Error: ${e.message}`);
    if (isTlsError(cause || e.message)) {
      err('This looks like a TLS certificate problem. For a self-signed dev instance (e.g. dev.oht.local),');
      err('trust its certificate by pointing Node at it:');
      err('  export NODE_EXTRA_CA_CERTS=/absolute/path/to/dev-cert.pem   (see env.example)');
    }
    process.exit(1);
  }
}

main();
