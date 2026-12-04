/*!
 * Copyright (c) 2026 Joel Mangin. MIT License.
 */
// Decide which findings a run can stand behind.
//
// Two things make a finding untrustworthy before anyone reads it, and neither
// is a judgement about the finding's content:
//
//   1. It sits outside the change. A diff review that reports on lines the
//      diff never touched is reviewing the repository, not the pull request.
//      The prompt asks for findings in or caused by the change, but a model
//      does not always comply, and a finding forty lines from the nearest edit
//      costs a reviewer the same attention as one on the edited line.
//
//   2. The lens could not have held its input. crosscheck tells a lens to read
//      every file in scope completely. When the prompt plus those files exceed
//      what the model can attend to, the lens is reviewing a truncated or
//      half-read view and reporting on it with full confidence. That output
//      looks exactly like a careful review, which is what makes it dangerous.
//
// Neither is silently dropped. Each is either set apart under its own heading
// or removed with a count, by the caller's policy.
//
// Pure: sizes and ranges are passed in. No IO.

// A rough characters-per-token ratio. Real tokenizers differ by model and code
// is denser than prose, so this undercounts some languages and overcounts
// others. It is used to decide whether a job is near a limit, where a 15%
// error does not change the answer; it is not a billing figure.
export const CHARS_PER_TOKEN = 3.5;

// Room the model needs for its own reply and, for an agentic CLI, the tool
// calls that read the files. A job that fits its input exactly has nowhere to
// put the review.
export const DEFAULT_OUTPUT_RESERVE = 8000;

export const OUTSIDE_CHANGE_POLICIES = ['label', 'drop', 'keep'];
export const CONTEXT_POLICIES = ['caveat', 'skip', 'fail'];

export function estimateTokens(chars) {
  return Math.ceil(Math.max(0, Number(chars) || 0) / CHARS_PER_TOKEN);
}

// A per-lens setting may be one value for every lens or a map with a
// `default`, the same shape `exec` already takes, so a team that routes a
// cheap lens to a small model can declare that model's smaller window too.
export function resolvePerLens(value, lensName) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value[lensName] ?? value.default ?? null;
  }
  return value ?? null;
}

// jobs: [{lens, prompt, files}]; fileChars: {path: characterCount}.
// Returns one entry per job. `window` is null when none was declared, which
// means the fit was not checked, not that it passed.
export function checkFit(jobs, {
  fileChars = {},
  contextWindow = null,
  outputReserve = DEFAULT_OUTPUT_RESERVE
} = {}) {
  return (jobs ?? []).map(job => {
    const chars = String(job.prompt ?? '').length +
      (job.files ?? []).reduce((sum, f) => sum + (fileChars[f] ?? 0), 0);
    const needed = estimateTokens(chars) + outputReserve;
    const window = resolvePerLens(contextWindow, job.lens);
    return {
      lens: job.lens,
      needed,
      window: window == null ? null : Number(window),
      fits: window == null ? null : needed <= Number(window)
    };
  });
}

// Whether a finding is about the change. `rangesByFile` holds the lines the
// diff actually changed; `slack` is how far from a changed line a finding may
// sit and still count, because a defect an edit introduces is often reported
// at the declaration or guard just above it.
export function inChange(finding, rangesByFile, slack = 0) {
  const ranges = rangesByFile?.[finding.file];
  if (!ranges?.length) {
    return false;
  }
  // A merged finding carries every line its members cited; any one of them
  // inside the change is enough, since lenses anchor one defect a few lines
  // apart.
  const lines = finding.lines?.length ? finding.lines : [finding.line];
  return lines.some(line => ranges.some(([start, end]) =>
    line >= start - slack && line <= end + slack));
}

// Split merged findings into the ones a run reports normally and the ones it
// sets apart. `rangesByFile` null means this was not a diff review, so there is
// no change to be outside of.
//
// A finding is low-context only when EVERY lens that reported it overflowed:
// agreement from a lens that held its whole input stands on its own.
export function partitionFindings(findings, {
  rangesByFile = null,
  slack = 0,
  lowContextLenses = []
} = {}) {
  const lowContext = new Set(lowContextLenses);
  const kept = [];
  const outsideChange = [];
  const overflowed = [];
  for (const finding of findings ?? []) {
    if (rangesByFile && !inChange(finding, rangesByFile, slack)) {
      outsideChange.push(finding);
      continue;
    }
    if (lowContext.size && (finding.lenses ?? []).length &&
        finding.lenses.every(l => lowContext.has(l))) {
      overflowed.push(finding);
      continue;
    }
    kept.push(finding);
  }
  return { findings: kept, outsideChange, lowContext: overflowed };
}
