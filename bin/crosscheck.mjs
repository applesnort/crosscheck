#!/usr/bin/env node
/*!
 * Copyright (c) 2026 Joel Mangin. MIT License.
 */
// crosscheck — run a review panel, or merge output a panel already produced.
//
// `run` dispatches the lenses and reports. The other commands take lens output
// that already exists and do the deterministic half: parse, merge, dedupe, score
// consensus, apply a baseline, emit.
//
// crosscheck never talks to a model itself. `run --exec` names a command that
// receives one lens prompt on stdin and returns findings on stdout, so any agent
// CLI or wrapper works.
//
// For the commands below other than `run`, input is JSON on stdin or via --in:
//   [{"lens": "check", "output": "lib/a.js:41 — BLOCK — issue — fix"},
//    {"lens": "ux", "output": null}]        <- null means the lens died
//
// Usage:
//   crosscheck run <path...|--diff|--staged|--since <ref>>
//                                --exec '<command>'  [--lenses dir] [--only a,b]
//                                [--skip x,y] [--concurrency N] [--out run.json]
//                                [--sarif f] [--baseline b] [--mixed] [--dry-run]
//   crosscheck init              [--force]   scaffold config, lenses, workflow
//   crosscheck lenses            [--lenses dir,dir] [--no-builtin]
//   crosscheck report            [--in run.json] [--baseline b.json]
//   crosscheck sarif             [--in run.json] [--baseline b.json] [--out x.sarif]
//   crosscheck baseline          [--in run.json] --out baseline.json
//   crosscheck overlap           [--in run.json] [--out overlap.json]
//   crosscheck calibrate         [--in run.json] --expected expected.json
//
// Options: --overlap <file>  independence data from `overlap` (report/sarif)
//          --lenses <dir>    lens directory (routing + SARIF rule metadata)
//          --max-dispatches N  cap lens runs; dropped lenses are named, never
//                            silently omitted. crosscheck cannot see tokens or
//                            money (--exec is any command), so dispatches are
//                            the only unit it can honestly cap.
//          --comment-file <f>  write a pull-request summary comment
//          --outside-change label|drop|keep  findings on lines a diff review
//                            did not change: set apart (default), removed
//                            with a count, or reported normally
//          --context-window N  the model's usable window in tokens. A lens
//                            whose prompt and files need more is handled by
//                            --context-policy caveat|skip|fail (default
//                            caveat: its findings are set apart, not counted)
//          --no-cache        do not read or write .crosscheck/cache
//          --cache-dir <dir> relocate the cache
//          --config <file>   config file (default: nearest .crosscheckrc.json,
//                            searching upward and stopping at a repo root)
//
// Settings may live in .crosscheckrc.json so a team shares one panel definition
// instead of a shell alias nobody else can see. Command-line flags win over it.
//   {"exec": "claude -p", "concurrency": 2, "skip": ["ux"]}
//
// `run` dispatches the lenses itself. crosscheck never talks to a model: --exec
// names a command that receives one lens prompt on stdin and returns findings on
// stdout, so any agent CLI works. Examples:
//   crosscheck run lib/ --exec 'claude -p'
//   crosscheck run lib/ --exec 'llm -m gpt-4o'
//   crosscheck run lib/ --exec 'my-wrapper --json' --concurrency 2
// Use --dry-run to print the roster and prompts without spawning anything.

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatScore, score } from '../lib/calibrate.mjs';
import { findConfig, mergeConfig, validateConfig } from '../lib/config.mjs';
import { parseFrontmatter, resolveLensSet } from '../lib/lenses.mjs';
import {
  applyVerdicts, countsBySeverity, lensOverlap, mergeFindings, panelVerdict
} from '../lib/merge.mjs';
import { filterAgainstBaseline, staleBaselineEntries, toBaseline }
  from '../lib/baseline.mjs';
import { parseReports } from '../lib/parse.mjs';
import {
  planRun, promptsFor, resolveExec, runPanel, verifyFindings
} from '../lib/run.mjs';
import { cacheKey, createCache } from '../lib/cache.mjs';
import { buildComment } from '../lib/comment.mjs';
import { toSarifJson } from '../lib/sarif.mjs';
import {
  CONTEXT_POLICIES, OUTSIDE_CHANGE_POLICIES, checkFit, partitionFindings
} from '../lib/scope.mjs';
import { diffCommand, targetFromDiff } from '../lib/target.mjs';

function fail(message) {
  process.stderr.write(`crosscheck: ${message}\n`);
  process.exit(2);
}

// --diff is boolean rather than taking an optional ref: `run --diff src/` would
// otherwise be ambiguous about whether src/ is a ref or a path. Use --since <ref>
// to compare against something.
const BOOLEAN_FLAGS = new Set([
  'dry-run', 'mixed', 'no-builtin', 'staged', 'verify', 'no-verify', 'diff',
  'no-cache', 'force'
]);

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      options[key] = true;
      continue;
    }
    const value = rest[i + 1];
    if (value == null || value.startsWith('--')) {
      fail(`--${key} requires a value`);
    }
    options[key] = value;
    i += 1;
  }
  return { command, options, positional };
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function loadRun(options) {
  const raw = options.in ? readFileSync(options.in, 'utf8') : readStdin();
  if (!raw.trim()) {
    fail('no input — pass --in <file> or pipe lens output JSON on stdin');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(`input is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(parsed)) {
    fail('input must be an array of {lens, output} objects');
  }
  return parsed;
}

function loadJson(path) {
  return path ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function loadLensMeta(dir) {
  if (!dir) {
    return {};
  }
  const meta = {};
  for (const lens of loadLenses(dir)) {
    meta[lens.name] = lens;
  }
  return meta;
}

// fileURLToPath, not `.pathname`: a URL path is not a filesystem path. It keeps
// percent-escapes, so any install directory containing a space resolves to
// nothing, and on Windows it carries a leading slash before the drive letter.
const BUILTIN_LENS_DIR = resolve(
  fileURLToPath(new URL('../lenses/', import.meta.url)));

// Lens sources, in increasing precedence: the packaged lenses, then ./lenses or
// .crosscheck/lenses if present, then anything named by --lenses. Layering
// rather than replacing means adding one lens costs one file instead of forking
// all of them and losing upstream changes.
function lensSources(option, { includeBuiltin = true } = {}) {
  const dirs = [];
  if (includeBuiltin) {
    dirs.push(BUILTIN_LENS_DIR);
  }
  for (const local of ['lenses', '.crosscheck/lenses']) {
    const path = resolve(local);
    if (existsSync(path) && path !== resolve(BUILTIN_LENS_DIR)) {
      dirs.push(path);
    }
  }
  const explicit = Array.isArray(option)
    ? option
    : (option ? String(option).split(',').map(d => d.trim()).filter(Boolean) : []);
  for (const dir of explicit) {
    const path = resolve(dir);
    if (!existsSync(path)) {
      fail(`no such lens directory: ${dir}`);
    }
    dirs.push(path);
  }
  if (dirs.length === 0) {
    fail('no lens directories to load (--no-builtin with no --lenses?)');
  }
  // The same directory can arrive twice — ./lenses is auto-detected, and running
  // from that project also names it via --lenses. Loading it twice makes every
  // lens in it shadow itself, which reads as a configuration mistake that is not
  // one. Keep the last occurrence, so an explicit --lenses still wins on order.
  const seen = new Map();
  for (const dir of dirs) {
    seen.set(dir, true);
  }
  const uniqueDirs = [...seen.keys()];
  const sources = uniqueDirs.map(dir => ({ origin: dir, lenses: loadLenses(dir) }));
  if (sources.every(source => source.lenses.length === 0)) {
    fail(`no usable lens definitions found in: ${uniqueDirs.join(', ')}`);
  }
  return sources;
}

// Documentation files that live alongside lenses and are not lens attempts.
const NOT_A_LENS = /^(README|CONTRIBUTING|NOTES)\.md$/i;

// Returns whatever lenses the directory holds, possibly none. A source with no
// lenses is normal once sources layer — a project's own directory may hold only a
// README while the packaged lenses do the work. Failing here would make an empty
// local directory fatal; the combined set is what has to be non-empty, and
// lensSources checks that.
function loadLenses(dir) {
  const files = readdirSync(dir).filter(f => f.endsWith('.md'));
  const lenses = [];
  for (const file of files) {
    if (NOT_A_LENS.test(file)) {
      continue;
    }
    const path = join(dir, file);
    const text = readFileSync(path, 'utf8');
    const meta = parseFrontmatter(text);
    if (!meta?.name) {
      // Named, because a lens silently ignored for a malformed header is a
      // coverage hole that looks like a working roster.
      process.stderr.write(
        `crosscheck: ignoring ${file} — no frontmatter with a name\n`);
      continue;
    }
    lenses.push({ ...meta, definition: text, definitionPath: path });
  }
  return lenses;
}

// Report one separator whatever the platform uses. git diff already speaks `/`,
// so without this a path-mode run on Windows routed, cached, and reported
// differently from the same run under --diff. Split on the platform separator
// rather than replacing every backslash: on POSIX a backslash is a legal
// character in a filename, and rewriting it would corrupt a real path.
const toPosix = path => sep === '/' ? path : path.split(sep).join('/');

// Expand the positional targets into a concrete file list. Directories are walked;
// everything is reported relative to cwd so paths in findings match what the user
// typed.
function collectFiles(targets) {
  const out = [];
  const walk = path => {
    const stat = statSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) {
        if (entry === 'node_modules' || entry.startsWith('.')) {
          continue;
        }
        walk(join(path, entry));
      }
      return;
    }
    // Relative when the target is under cwd, absolute when it is not: a
    // ../../../ chain is harder to read than the full path, and the model has
    // to resolve whatever we print.
    const rel = relative(process.cwd(), path);
    out.push(toPosix(!rel || rel.startsWith('..') ? path : rel));
  };
  for (const target of targets) {
    if (!existsSync(target)) {
      fail(`no such path: ${target}`);
    }
    walk(target);
  }
  if (out.length === 0) {
    fail('the target expanded to zero files');
  }
  return out.sort();
}

// Spawn the user's command with the prompt on stdin. crosscheck stays agnostic
// about which model or framework produced the text.
// Run git and return stdout. A failure here is fatal: a diff-scoped review that
// silently falls back to reviewing everything would cost far more than intended.
function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.error) {
    fail(`could not run git: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`git ${args.join(' ')} failed: ${String(result.stderr).trim()}`);
  }
  return result.stdout;
}

// A preflight command lets a project impose its own gate — data classification,
// a clean worktree, a branch policy — without crosscheck knowing what the rule
// is. Non-zero aborts before any model is called.
function runPreflight(commandLine) {
  process.stderr.write(`crosscheck: preflight ${commandLine}\n`);
  const result = spawnSync(commandLine, { shell: true, encoding: 'utf8' });
  if (result.error) {
    fail(`preflight could not run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    process.stderr.write(String(result.stdout ?? ''));
    process.stderr.write(String(result.stderr ?? ''));
    fail(`preflight failed (exit ${result.status}); nothing was dispatched`);
  }
}

// A disk-backed cache under .crosscheck/cache. Disabled entirely by --no-cache,
// in which case nothing is read or written.
function buildCache(options) {
  if (options['no-cache']) {
    return createCache();
  }
  const dir = resolve(options['cache-dir'] ?? '.crosscheck/cache');
  return createCache({
    read: key => {
      const path = join(dir, `${key}.json`);
      if (!existsSync(path)) {
        return null;
      }
      try {
        return JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        // A corrupt entry is a miss, not a crash: the run should proceed and
        // simply pay for that lens again.
        return null;
      }
    },
    write: (key, entry) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${key}.json`), JSON.stringify(entry, null, 2));
    }
  });
}

function execCommand(commandLine) {
  return ({ prompt }) => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(commandLine, {
      shell: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', rejectPromise);
    child.on('close', code => resolvePromise({ stdout, stderr, code }));
    child.stdin.on('error', rejectPromise);
    child.stdin.end(prompt);
  });
}

function buildMerged(options) {
  const reports = parseReports(loadRun(options));
  const overlap = loadJson(options.overlap) ?? undefined;
  const merged = mergeFindings(reports, { overlap });
  const baseline = loadJson(options.baseline);
  if (!baseline) {
    return { merged, reports, suppressed: [], stale: [] };
  }
  const { findings, suppressed } =
    filterAgainstBaseline(merged.findings, baseline);
  const stale = staleBaselineEntries(baseline, merged.findings);
  return {
    merged: { ...merged, findings }, reports, suppressed, stale
  };
}

// Findings the run reports but does not stand behind, each under a heading that
// says why. They are listed after the main findings and never reach the
// verdict: a panel that blocks a merge over a line the change never touched,
// or over a file its model could not hold, is the panel that stops being read.
function setApartSection(out, title, why, findings) {
  if (!findings.length) {
    return;
  }
  out.push('', `## ${title} (${findings.length}) — not counted`, why);
  for (const f of findings) {
    out.push(`- [${f.severity}; ${f.lenses.join(', ')}] ${f.file}:${f.line} — ` +
      f.issue + (f.fix ? ` — ${f.fix}` : ''));
  }
}

function report({ merged, suppressed, stale, refuted = [], setApart = null }) {
  const counts = countsBySeverity(merged.findings);
  const out = [];
  out.push('# Crosscheck report');
  if (merged.incomplete.length) {
    out.push('', `**Did not complete: ${merged.incomplete.join(', ')}** — ` +
      'their coverage is missing from this report.');
  }
  if (suppressed.length) {
    out.push('', `Suppressed by baseline: ${suppressed.length}.`);
  }
  if (stale.length) {
    out.push('', `Baseline entries no longer reported: ${stale.length} — ` +
      'either fixed, or a lens stopped running.');
  }
  // Always stated, including zero: a finding that vanished without a count is
  // indistinguishable from one that was never found.
  out.push('', `Refuted in verification: ${refuted.length}.`);
  if (merged.unparsed.length) {
    out.push('', `Unparsed lens lines: ${merged.unparsed.length} ` +
      `(${[...new Set(merged.unparsed.map(u => u.lens))].join(', ')}).`);
  }
  for (const severity of ['BLOCK', 'FIX', 'CONSIDER']) {
    const group = merged.findings.filter(f => f.severity === severity);
    out.push('', `## ${severity} (${group.length})`);
    if (group.length === 0) {
      out.push('None.');
      continue;
    }
    for (const f of group) {
      const who = f.consensus
        ? `CONSENSUS ${f.consensusScore}: ${f.lenses.join(', ')}`
        : f.lenses.join(', ');
      // More reports than lenses means nearby similar findings were collapsed;
      // say so and give the lines, or the entry understates what was reported.
      const collapsed = f.occurrences > f.lenses.length
        ? ` (${f.occurrences} reports across lines ${f.lines.join(', ')})`
        : '';
      out.push(`- [${who}] ${f.file}:${f.line}${collapsed} — ${f.issue}` +
        (f.fix ? ` — ${f.fix}` : ''));
    }
  }
  if (setApart) {
    for (const o of setApart.overflow) {
      out.push('', `**${o.lens} needed ~${o.needed} tokens; its context window ` +
        `is ${o.window}.** ` + (o.policy === 'skip'
        ? 'It was not run, and its coverage is missing from this report.'
        : 'Its findings are listed under Low context.'));
    }
    setApartSection(out, 'Outside the change',
      'On lines this diff did not change. Usually a pre-existing issue, or a ' +
      'finding anchored on the wrong line.', setApart.outsideChange);
    setApartSection(out, 'Low context',
      'From a lens whose prompt and files exceeded its model\'s context ' +
      'window. It may have reviewed a truncated view.', setApart.lowContext);
    if (setApart.droppedOutside) {
      out.push('', `Outside the change, removed: ${setApart.droppedOutside}.`);
    }
  }
  out.push('', '## Panel verdict',
    `${panelVerdict(counts)} — ${counts.BLOCK} block, ${counts.FIX} fix, ` +
    `${counts.CONSIDER} consider; ` +
    `${merged.findings.filter(f => f.consensus).length} consensus.` +
    // "Ship" from a panel whose lenses could not hold their input is a claim
    // about a review that did not happen.
    ((setApart?.overflow ?? []).length
      ? ` Not a full review: ${setApart.overflow.map(o => o.lens).join(', ')} ` +
        'exceeded the context window.'
      : ''));
  return out.join('\n') + '\n';
}

function write(options, text) {
  if (options.out) {
    writeFileSync(options.out, text);
    process.stderr.write(`crosscheck: wrote ${options.out}\n`);
  } else {
    process.stdout.write(text);
  }
}

// Load the nearest config file, stopping at a repo root so a stray file in a
// parent directory cannot silently reshape the run. The path is always
// reported: a run configured by a file the user forgot about is the sort of
// invisible behaviour this tool rejects everywhere else.
function loadConfig(explicitPath) {
  const path = explicitPath ?? findConfig(process.cwd(), {
    exists: p => existsSync(p),
    isRoot: dir => existsSync(join(dir, '.git'))
  });
  if (!path) {
    return { config: {}, path: null };
  }
  if (!existsSync(path)) {
    fail(`no such config file: ${path}`);
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`${path} is not valid JSON: ${error.message}`);
  }
  const { config, problems } = validateConfig(raw, path);
  if (problems.length) {
    for (const problem of problems) {
      process.stderr.write(`crosscheck: ${problem}\n`);
    }
    fail('fix the config file, or pass --config to point elsewhere');
  }
  return { config, path };
}

const INIT_CONFIG = `{
  "// exec": "any command that takes a lens prompt on stdin and returns findings",
  "exec": "claude -p",
  "concurrency": 2,
  "// context": "how far from a changed line a finding may sit and still count",
  "context": 20,
  "// context-window": "tokens your model can really use; lenses that need more are caveated",
  "context-window": 200000
}
`;

const INIT_LENS_README = `# Project lenses

Markdown files here are added to the packaged lenses. A file whose \`name\`
matches a packaged lens overrides it, and the override is printed on every run.

Run \`crosscheck lenses\` to see what resolved and where each lens came from.

A lens needs five frontmatter keys and a body:

    ---
    name: house-rules
    summary: conventions this team actually enforces
    when: [**/*.{js,mjs}]
    owns: violations of our written conventions
    not-owns: correctness, security, architecture, usability
    ---

    # Lens: house-rules

    ...what to look for...

    Findings only, one per line: \`file:line — SEVERITY — issue — fix\`.
    SEVERITY is BLOCK, FIX, or CONSIDER. Reply exactly \`NO FINDINGS\` if none.

Nothing in this directory is published or uploaded by crosscheck. It is read off
disk at dispatch and goes nowhere else, so a lens here can encode conventions,
domain detail, or house rules that would make no sense upstream.
`;

const INIT_WORKFLOW = `name: crosscheck

on:
  pull_request:

permissions:
  contents: read
  # Required to upload SARIF to code scanning.
  security-events: write
  # Required to post the summary comment.
  pull-requests: write

concurrency:
  group: crosscheck-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          # crosscheck reviews a diff, so it needs the base commit too.
          fetch-depth: 0

      - uses: actions/setup-node@v4
        with:
          node-version: '22.x'

      # EDIT THIS STEP. crosscheck never talks to a model, so whatever your
      # \`exec\` command names has to exist on the runner. Nothing here is
      # installed for you, and a missing command fails every lens with ENOENT.
      #
      #   Claude Code:  npm i -g @anthropic-ai/claude-code   (exec: claude -p)
      #   llm:          pipx install llm                     (exec: llm -m ...)
      #   your own:     whatever installs it
      - name: Install the model CLI
        run: npm i -g @anthropic-ai/claude-code

      - name: Review the change
        env:
          # Whatever your exec command needs to authenticate. crosscheck reads no
          # credentials of its own.
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
        run: |
          npx @applesnort/crosscheck run \\
            --since origin/\${{ github.base_ref }} \\
            --sarif crosscheck.sarif \\
            --comment-file comment.md

      - name: Upload SARIF
        if: always() && hashFiles('crosscheck.sarif') != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: crosscheck.sarif

      - name: Post or update the summary comment
        if: always() && hashFiles('comment.md') != ''
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          # Edit our previous comment rather than stacking a new one.
          id=$(gh api "repos/\${{ github.repository }}/issues/\${{ github.event.number }}/comments" \\
                 --jq '[.[] | select(.body | contains("<!-- crosscheck:report -->"))] | last | .id // empty')
          if [ -n "$id" ]; then
            gh api --method PATCH "repos/\${{ github.repository }}/issues/comments/$id" \\
              -F body=@comment.md
          else
            gh api --method POST "repos/\${{ github.repository }}/issues/\${{ github.event.number }}/comments" \\
              -F body=@comment.md
          fi
`;

// Scaffold, without overwriting anything. A tool that silently replaces a config
// someone tuned is worse than one that refuses.
function initCommand(options) {
  const force = Boolean(options.force);
  const targets = [
    { path: '.crosscheckrc.json', content: INIT_CONFIG },
    { path: '.crosscheck/lenses/README.md', content: INIT_LENS_README },
    { path: '.github/workflows/crosscheck.yml', content: INIT_WORKFLOW }
  ];
  const written = [];
  const kept = [];
  for (const { path, content } of targets) {
    const full = resolve(path);
    if (existsSync(full) && !force) {
      kept.push(path);
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    written.push(path);
  }
  const out = [];
  if (written.length) {
    out.push('Created:', ...written.map(p => `  ${p}`));
  }
  if (kept.length) {
    out.push('Left alone (already present; --force overwrites):',
      ...kept.map(p => `  ${p}`));
  }
  out.push('',
    'Next: set "exec" in .crosscheckrc.json to the command that runs your model,',
    'then try a dry run:',
    '',
    '  crosscheck run --diff --dry-run',
    '');
  process.stdout.write(out.join('\n'));
}

async function runCommand(cliOptions, positional) {
  const { config, path: configPath } = loadConfig(cliOptions.config);
  const options = mergeConfig(config, cliOptions);
  if (configPath) {
    process.stderr.write(`crosscheck: config ${configPath}\n`);
  }
  if (options.preflight) {
    runPreflight(options.preflight);
  }
  const diffMode = options.staged || options.since != null ||
    options.diff != null;
  if (positional.length === 0 && !diffMode) {
    fail('run needs a path to audit, or --diff / --staged / --since <ref>');
  }

  // Resolve the target first: a bad path or an empty diff is the more
  // fundamental error, and reporting a missing flag instead sends the user after
  // the wrong problem.
  let files;
  let rangesByFile = null;
  if (diffMode) {
    const cmd = diffCommand({
      diff: options.diff, staged: options.staged, since: options.since
    });
    process.stderr.write(`crosscheck: git ${cmd.join(' ')}\n`);
    const target = targetFromDiff(git(cmd));
    if (target.files.length === 0) {
      process.stderr.write(
        'crosscheck: the diff contains no reviewable changes — nothing to do\n');
      return;
    }
    files = target.files;
    // The lines that actually changed. `context` used to widen these before
    // they were printed as "changed lines", so a one-line edit reached the
    // model as a forty-one-line one and it reviewed all of it. The band is now
    // stated separately, and used afterwards to tell findings about the change
    // from findings about the file.
    rangesByFile = target.rangesByFile;
  } else {
    files = collectFiles(positional);
  }
  if (!options.exec && !options['dry-run']) {
    fail("run needs --exec '<command>' (or --dry-run to see the prompts)");
  }
  const sources = lensSources(options.lenses,
    { includeBuiltin: !options['no-builtin'] });
  const { lenses, shadowed } = resolveLensSet(sources);
  const lensDir = sources.at(-1).origin;
  for (const s of shadowed) {
    process.stderr.write(
      `crosscheck: lens "${s.name}" from ${s.winner} overrides ${s.shadowedFrom}\n`);
  }
  // mergeConfig has already normalised these to arrays from either source.
  const overrides = { only: options.only, skip: options.skip };
  const planned = planRun(lenses, files, overrides);
  const { skipped, unmatched } = planned;
  let roster = planned.roster;

  process.stderr.write(
    `crosscheck: ${files.length} file(s), ${lenses.length} lens(es) from ` +
    `${sources.length} source(s)\n` +
    `  roster:  ${roster.map(l => l.name).join(', ') || '(none)'}\n` +
    (skipped.length
      ? skipped.map(s => `  skipped: ${s.lens} — ${s.reason}`).join('\n') + '\n'
      : '') +
    (unmatched.length
      ? `  UNREVIEWED: ${unmatched.length} file(s) matched no lens in the ` +
        `roster — ${unmatched.slice(0, 5).join(', ')}` +
        (unmatched.length > 5 ? `, +${unmatched.length - 5} more` : '') + '\n'
      : ''));

  if (roster.length === 0) {
    fail('no lens matched the target; nothing to run');
  }

  const contextLines = Number(options.context ?? 20);
  const promptOptions = {
    mixedCorpus: Boolean(options.mixed),
    rangesByFile,
    contextLines: rangesByFile ? contextLines : null
  };

  // Whether each lens's input fits the model that will run it. Checked before
  // dispatch so a lens that cannot hold its input costs nothing under `skip`.
  const outsidePolicy = options['outside-change'] ?? 'label';
  const contextPolicy = options['context-policy'] ?? 'caveat';
  if (!OUTSIDE_CHANGE_POLICIES.includes(outsidePolicy)) {
    fail(`--outside-change must be one of ${OUTSIDE_CHANGE_POLICIES.join(', ')}`);
  }
  if (!CONTEXT_POLICIES.includes(contextPolicy)) {
    fail(`--context-policy must be one of ${CONTEXT_POLICIES.join(', ')}`);
  }
  let contextWindow = options['context-window'] ?? null;
  if (typeof contextWindow === 'string') {
    contextWindow = Number(contextWindow);
    if (!Number.isInteger(contextWindow) || contextWindow < 1) {
      fail('--context-window must be a positive integer (tokens)');
    }
  }
  const fileChars = Object.fromEntries(files.map(f =>
    [f, existsSync(f) ? statSync(f).size : 0]));
  const fit = checkFit(promptsFor(roster, promptOptions),
    { fileChars, contextWindow });
  const kTokens = n => `~${Math.round(n / 1000)}k`;
  process.stderr.write('  context (est. tokens): ' + fit.map(f =>
    `${f.lens} ${kTokens(f.needed)}` +
    (f.window == null ? '' : f.fits ? ' ok' : ` > ${kTokens(f.window)} window`))
    .join(', ') +
    (contextWindow == null
      ? ' — set context-window to check these against your model'
      : '') + '\n');
  const overflow = fit.filter(f => f.fits === false)
    .map(f => ({ ...f, policy: contextPolicy }));
  if (overflow.length && contextPolicy === 'fail') {
    fail(`${overflow.map(o => o.lens).join(', ')} would not fit the context ` +
      'window; nothing was dispatched');
  }
  if (overflow.length && contextPolicy === 'skip') {
    const tooBig = new Set(overflow.map(o => o.lens));
    roster = roster.filter(l => !tooBig.has(l.name));
    const covered = new Set(roster.flatMap(l => l.files));
    const holes = files.filter(f => !covered.has(f) && !unmatched.includes(f));
    for (const o of overflow) {
      process.stderr.write(`  NOT RUN: ${o.lens} needs ${kTokens(o.needed)} ` +
        `tokens, context-window is ${kTokens(o.window)}\n`);
    }
    if (holes.length) {
      process.stderr.write(`  UNREVIEWED: ${holes.length} more file(s) only ` +
        `those lenses covered — ${holes.slice(0, 5).join(', ')}\n`);
    }
    if (roster.length === 0) {
      fail('no lens fits the context window; nothing to run');
    }
  }
  const lowContextLenses = contextPolicy === 'caveat'
    ? overflow.map(o => o.lens) : [];

  if (options['dry-run']) {
    for (const job of promptsFor(roster, promptOptions)) {
      process.stdout.write(
        `\n===== ${job.lens} (${job.files.length} file(s)) =====\n${job.prompt}\n`);
    }
    return;
  }

  // Each lens may run under its own command, so dispatch resolves per lens
  // rather than sharing one executor.
  const byLens = new Map(roster.map(l => [l.name, l]));
  const dispatch = async ({ prompt, lens, files }) => {
    // A verifier runs as `verify:<lens>`, under the command of the lens whose
    // finding it checks.
    const commandLine = resolveExec(
      byLens.get(lens.replace(/^verify:/, '')), options.exec);
    if (!commandLine) {
      throw new Error(
        `no exec for lens "${lens}" — set exec, or an exec map entry for it`);
    }
    return execCommand(commandLine)({ prompt, lens, files });
  };

  const cache = buildCache(options);
  const { reports, failures, dropped, cacheStats } = await runPanel({
    roster,
    skipped,
    exec: dispatch,
    concurrency: Number(options.concurrency ?? 4),
    promptOptions,
    cache: cache.enabled ? cache : null,
    cacheKeyFor: cache.enabled
      ? job => cacheKey({
        lens: job.lens,
        definition: byLens.get(job.lens)?.definition,
        files: job.files.map(path => ({
          path,
          content: existsSync(path) ? readFileSync(path, 'utf8') : ''
        })),
        promptOptions
      })
      : null,
    maxDispatches: options['max-dispatches'] == null
      ? null : Number(options['max-dispatches']),
    onLensStart: lens => process.stderr.write(`  → ${lens}\n`),
    onLensDone: (lens, r) => process.stderr.write(
      r.ok
        ? `  ✓ ${lens} (${r.findings} finding(s))${r.cached ? ' [cached]' : ''}\n`
        : `  ✗ ${lens} did not complete\n`)
  });

  // Both of these are coverage holes, and this tool states its holes.
  if (dropped.length) {
    process.stderr.write(
      `crosscheck: BUDGET REACHED — ${dropped.length} lens(es) not run: ` +
      `${dropped.map(d => d.lens).join(', ')}\n`);
  }
  if (cacheStats?.hits) {
    process.stderr.write(
      `crosscheck: ${cacheStats.hits} lens(es) served from cache\n`);
  }

  for (const f of failures) {
    process.stderr.write(`crosscheck: ${f.lens} failed — ${f.reason}\n`);
  }

  // The raw lens output is written out whenever asked, so a run can be rescored
  // later without paying for the model again.
  if (options.out) {
    writeFileSync(options.out, JSON.stringify(
      reports.map(r => ({ lens: r.lens, output: r.output ?? null })),
      null, 2) + '\n');
    process.stderr.write(`crosscheck: wrote ${options.out}\n`);
  }

  const overlap = loadJson(options.overlap) ?? undefined;
  let merged = mergeFindings(reports, { overlap });

  // Set apart what the run cannot stand behind before verifying, so no
  // verifier is paid to check a finding that will not be counted.
  const parts = partitionFindings(merged.findings, {
    rangesByFile: outsidePolicy === 'keep' ? null : rangesByFile,
    slack: contextLines,
    lowContextLenses
  });
  merged = { ...merged, findings: parts.findings };
  const setApart = {
    outsideChange: outsidePolicy === 'label' ? parts.outsideChange : [],
    droppedOutside: outsidePolicy === 'drop' ? parts.outsideChange.length : 0,
    lowContext: parts.lowContext,
    overflow
  };
  if (parts.outsideChange.length) {
    process.stderr.write(`crosscheck: ${parts.outsideChange.length} finding(s) ` +
      `outside the change ${outsidePolicy === 'drop' ? 'removed' : 'set apart'}\n`);
  }
  if (parts.lowContext.length) {
    process.stderr.write(`crosscheck: ${parts.lowContext.length} finding(s) ` +
      'from lenses over their context window set apart\n');
  }

  // Verification is on by default for BLOCK findings: false positives cost more
  // than misses, because a panel that cries wolf stops being read at all.
  let refuted = [];
  const verifyWanted = options['no-verify'] ? false : true;
  if (verifyWanted) {
    const candidates = merged.findings.filter(f =>
      options.verify ? true : f.severity === 'BLOCK');
    if (candidates.length > 0) {
      process.stderr.write(
        `crosscheck: verifying ${candidates.length} finding(s)\n`);
      const { verdicts, failures: verifyFailures } = await verifyFindings({
        findings: candidates,
        // Through the lens's own exec, not options.exec: when exec is a
        // per-lens map, options.exec is an object, and every verifier failed
        // to spawn and left its finding standing unverified.
        exec: dispatch,
        concurrency: Number(options.concurrency ?? 4),
        onVerdict: (f, v) => process.stderr.write(
          `  ${v.refuted ? '✗ refuted' : '✓ confirmed'} ${f.file}:${f.line}\n`)
      });
      for (const f of verifyFailures) {
        // A verifier that did not run is not agreement; the finding stands.
        process.stderr.write(
          `crosscheck: verifier failed for ${f.finding} — ${f.reason}; ` +
          'the finding is kept\n');
      }
      const applied = applyVerdicts(merged.findings, verdicts);
      refuted = applied.refuted;
      merged = { ...merged, findings: applied.findings };
      if (refuted.length) {
        process.stderr.write(
          `crosscheck: ${refuted.length} finding(s) refuted and removed\n`);
      }
    }
  }
  let suppressed = [];
  let stale = [];
  const baseline = loadJson(options.baseline);
  if (baseline) {
    const filtered = filterAgainstBaseline(merged.findings, baseline);
    stale = staleBaselineEntries(baseline, merged.findings);
    suppressed = filtered.suppressed;
    merged = { ...merged, findings: filtered.findings };
  }

  process.stdout.write(report({ merged, suppressed, stale, refuted, setApart }));

  if (options['comment-file']) {
    writeFileSync(options['comment-file'], buildComment({
      merged,
      refuted,
      suppressed,
      dropped,
      skipped,
      setApart,
      target: diffMode
        ? `${files.length} changed file(s)`
        : `${files.length} file(s)`,
      sarifPath: options.sarif ?? null
    }));
    process.stderr.write(`crosscheck: wrote ${options['comment-file']}\n`);
  }

  if (options.sarif) {
    writeFileSync(options.sarif, toSarifJson(merged, {
      lensMeta: Object.fromEntries(lenses.map(l => [l.name, l])),
      refuted,
      setApart
    }));
    process.stderr.write(`crosscheck: wrote ${options.sarif}\n`);
  }

  // A panel missing a lens has not produced a full review; say so in the exit
  // code as well as the report.
  if (failures.length > 0) {
    process.exit(1);
  }
}

async function main() {
  const { command, options, positional } = parseArgs(process.argv.slice(2));

  if (!command || command === 'help' || command === '--help') {
    process.stdout.write(readFileSync(new URL(import.meta.url), 'utf8')
      .split('\n').filter(l => l.startsWith('//')).map(l => l.slice(3))
      .join('\n') + '\n');
    return;
  }

  if (command === 'run') {
    await runCommand(options, positional);
    return;
  }

  if (command === 'init') {
    initCommand(options);
    return;
  }

  if (command === 'lenses') {
    const sources = lensSources(options.lenses,
      { includeBuiltin: !options['no-builtin'] });
    const { lenses, shadowed } = resolveLensSet(sources);
    const out = [`${lenses.length} lens(es) from ${sources.length} source(s):`];
    for (const lens of lenses) {
      out.push(`  ${lens.name.padEnd(16)} ${lens.origin}`);
      out.push(`    when: ${(lens.when ?? []).join(', ')}`);
    }
    for (const s of shadowed) {
      out.push(`  override: "${s.name}" from ${s.winner} shadows ${s.shadowedFrom}`);
    }
    process.stdout.write(out.join('\n') + '\n');
    return;
  }

  if (command === 'report') {
    write(options, report(buildMerged(options)));
    return;
  }

  if (command === 'sarif') {
    const { merged } = buildMerged(options);
    write(options, toSarifJson(merged, {
      lensMeta: loadLensMeta(options.lenses)
    }));
    return;
  }

  if (command === 'baseline') {
    const { merged } = buildMerged({ ...options, baseline: undefined });
    if (!options.out) {
      fail('baseline requires --out <file>');
    }
    write({ out: options.out },
      JSON.stringify(toBaseline(merged.findings, {
        note: 'Findings present before this baseline was taken.'
      }), null, 2) + '\n');
    return;
  }

  if (command === 'overlap') {
    const reports = parseReports(loadRun(options));
    write(options, JSON.stringify(lensOverlap(reports), null, 2) + '\n');
    return;
  }

  if (command === 'calibrate') {
    if (!options.expected) {
      fail('calibrate requires --expected <expected.json>');
    }
    const { merged } = buildMerged(options);
    const result = score(merged.findings, loadJson(options.expected));
    process.stdout.write(formatScore(result) + '\n');
    // A panel that missed a planted defect is a failing panel.
    process.exit(result.missed.length > 0 ? 1 : 0);
  }

  fail(`unknown command: ${command}`);
}

await main();
