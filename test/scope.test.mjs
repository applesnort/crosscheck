/*!
 * Copyright (c) 2026 Joel Mangin. MIT License.
 */
// Which findings a run can stand behind: inside the change, and from a lens
// whose input fit its model.
//
// Run: node --test

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CHARS_PER_TOKEN, DEFAULT_OUTPUT_RESERVE, checkFit, estimateTokens, inChange,
  partitionFindings, resolvePerLens
} from '../lib/scope.mjs';
import { buildLensPrompt } from '../lib/prompt.mjs';
import { buildComment } from '../lib/comment.mjs';
import { toSarif } from '../lib/sarif.mjs';
import { validateConfig } from '../lib/config.mjs';

const finding = (over = {}) => ({
  file: 'a.js', line: 50, severity: 'BLOCK', issue: 'x', fix: null,
  lenses: ['check'], consensus: false, consensusScore: 1, ...over
});

// --- the change ---

test('a finding on a changed line is in the change', () => {
  assert.equal(inChange(finding(), { 'a.js': [[50, 50]] }), true);
});

test('a finding far from every changed line is not', () => {
  assert.equal(inChange(finding({ line: 1 }), { 'a.js': [[50, 50]] }, 20), false);
});

test('slack admits a finding anchored just above the edit', () => {
  const ranges = { 'a.js': [[50, 50]] };
  assert.equal(inChange(finding({ line: 45 }), ranges, 5), true);
  assert.equal(inChange(finding({ line: 44 }), ranges, 5), false);
});

test('a finding in a file the diff never touched is outside the change', () => {
  assert.equal(inChange(finding({ file: 'b.js' }), { 'a.js': [[1, 99]] }, 20),
    false);
});

test('a merged finding counts as in the change if any member line is', () => {
  // Lenses anchor one defect a few lines apart; the merge keeps the earliest.
  const merged = finding({ line: 10, lines: [10, 49] });
  assert.equal(inChange(merged, { 'a.js': [[50, 50]] }, 1), true);
});

// --- fitting the model ---

test('estimates round up and never go negative', () => {
  assert.equal(estimateTokens(0), 0);
  assert.equal(estimateTokens(-5), 0);
  assert.equal(estimateTokens(1), 1);
  assert.equal(estimateTokens(CHARS_PER_TOKEN * 10), 10);
});

test('a job needs its prompt, its files, and room to answer', () => {
  const [fit] = checkFit(
    [{ lens: 'check', prompt: 'p'.repeat(350), files: ['a.js'] }],
    { fileChars: { 'a.js': 3500 } });
  assert.equal(fit.needed, 100 + 1000 + DEFAULT_OUTPUT_RESERVE);
});

test('no declared window means the fit was not checked, not that it passed', () => {
  const [fit] = checkFit([{ lens: 'check', prompt: 'p', files: [] }]);
  assert.equal(fit.window, null);
  assert.equal(fit.fits, null);
});

test('a job over the window does not fit', () => {
  const jobs = [{ lens: 'check', prompt: 'p', files: ['big.js'] }];
  const fileChars = { 'big.js': 400_000 };
  assert.equal(checkFit(jobs, { fileChars, contextWindow: 32_000 })[0].fits,
    false);
  assert.equal(checkFit(jobs, { fileChars, contextWindow: 200_000 })[0].fits,
    true);
});

test('the window may be a per-lens map, like exec', () => {
  const window = { default: 200_000, ux: 8_000 };
  assert.equal(resolvePerLens(window, 'ux'), 8_000);
  assert.equal(resolvePerLens(window, 'check'), 200_000);
  assert.equal(resolvePerLens(32_000, 'check'), 32_000);
  assert.equal(resolvePerLens({ ux: 1 }, 'check'), null);
});

// --- partitioning ---

test('findings split three ways, and none is lost', () => {
  const all = [
    finding({ line: 50 }),
    finding({ line: 1 }),
    finding({ line: 51, lenses: ['ux'] })
  ];
  const parts = partitionFindings(all, {
    rangesByFile: { 'a.js': [[50, 51]] }, lowContextLenses: ['ux']
  });
  assert.equal(parts.findings.length, 1);
  assert.equal(parts.outsideChange.length, 1);
  assert.equal(parts.lowContext.length, 1);
});

test('agreement from a lens that fit keeps a finding counted', () => {
  const parts = partitionFindings(
    [finding({ lenses: ['check', 'ux'], consensus: true })],
    { lowContextLenses: ['ux'] });
  assert.equal(parts.findings.length, 1);
  assert.equal(parts.lowContext.length, 0);
});

test('without a diff there is no change to be outside of', () => {
  const parts = partitionFindings([finding({ line: 1 })]);
  assert.equal(parts.findings.length, 1);
  assert.equal(parts.outsideChange.length, 0);
});

// --- the prompt ---

test('the prompt lists the lines that changed, not the context band', () => {
  const p = buildLensPrompt({ name: 'check' }, ['a.js'], {
    definition: 'x', rangesByFile: { 'a.js': [[50, 50]] }, contextLines: 20
  });
  assert.match(p, /- a\.js {2}\(changed lines: 50\)/);
  assert.doesNotMatch(p, /30-70/,
    'a one-line edit must not reach the model as a forty-one-line one');
  assert.match(p, /more than 20 lines from every changed line/);
});

// --- config ---

test('context-window accepts a number or a map of them', () => {
  assert.deepEqual(validateConfig({ 'context-window': 32000 }).problems, []);
  assert.deepEqual(
    validateConfig({ 'context-window': { default: 200000, ux: 8000 } }).problems,
    []);
  assert.equal(validateConfig({ 'context-window': '32k' }).problems.length, 1);
  assert.equal(
    validateConfig({ 'context-window': { ux: 0 } }).problems.length, 1);
});

test('the policies reject a value they do not know', () => {
  assert.deepEqual(validateConfig({
    'context-policy': 'skip', 'outside-change': 'drop'
  }).problems, []);
  assert.match(validateConfig({ 'context-policy': 'ignore' }).problems[0],
    /caveat, skip, fail/);
  assert.match(validateConfig({ 'outside-change': 'hide' }).problems[0],
    /label, drop, keep/);
});

// --- disclosure ---

const SET_APART = {
  outsideChange: [finding({ line: 1, severity: 'FIX', issue: 'old naming' })],
  lowContext: [finding({ lenses: ['ux'], issue: 'truncated view claim' })],
  droppedOutside: 0,
  overflow: [{ lens: 'ux', needed: 40000, window: 32000, policy: 'caveat' }]
};

test('the comment warns up front and folds set-apart findings away', () => {
  const body = buildComment({
    merged: { findings: [], incomplete: [], unparsed: [] }, setApart: SET_APART
  });
  assert.match(body, /Not a full review/);
  assert.ok(body.indexOf('Not a full review') < body.indexOf('No findings'),
    '"No findings" from an overflowed lens must not be read first');
  assert.match(body, /Outside the change: 1 finding\(s\), not counted/);
  assert.match(body, /Low context: 1 finding\(s\), not counted/);
  assert.match(body, /ux needed ~40000 tokens/);
});

test('SARIF carries set-apart findings as notes, with the reason', () => {
  const sarif = toSarif(
    { findings: [], incomplete: [], unparsed: [] }, { setApart: SET_APART });
  const results = sarif.runs[0].results;
  assert.equal(results.length, 2);
  assert.ok(results.every(r => r.level === 'note'),
    'a BLOCK set apart must not fail a code-scanning gate');
  assert.deepEqual(results.map(r => r.properties.caveat),
    ['outside-change', 'low-context']);
  const notes = sarif.runs[0].invocations[0].toolExecutionNotifications;
  assert.ok(notes.some(n => n.descriptor.id === 'crosscheck/contextOverflow'));
  assert.equal(sarif.runs[0].invocations[0].executionSuccessful, true);
});

test('a lens skipped for overflow fails the invocation', () => {
  const sarif = toSarif({ findings: [], incomplete: [], unparsed: [] }, {
    setApart: { ...SET_APART, overflow: [{ ...SET_APART.overflow[0], policy: 'skip' }] }
  });
  assert.equal(sarif.runs[0].invocations[0].executionSuccessful, false);
});
