# Attach evidence diagnostics implementation plan

> **For agentic workers:** Use `superpowers:subagent-driven-development` and `superpowers:test-driven-development`. Work through the task steps in order.

**Goal:** Keep the original error and the available first-frame evidence visible in CI when either target test fails.

**Architecture:** A shared test-support module collects both CLI results at stream close and formats failure messages. The 20B scenario snapshots existing observations at its F0 timeout, before cleanup, and retains the summary in the existing result and artifacts. One new test file exercises the recording and reporting paths through controlled failures.

**Tech stack:** Node.js 22/24, ESM, TypeScript test scenarios, `node:test`, c8.

## Global constraints

- Work in the #315 worktree. The accepted reference is `docs/superpowers/specs/2026-12-06-issue-315-attach-evidence-design.md`.
- Implementation scope is `test/` and `test-support/`. Preserve the existing assertions, scenario arguments and timeouts, teardown, first-error batch stop, test selection, CI, and coverage thresholds.
- The D2 snapshot uses only existing witnesses and runs only on the exact F0 wait timeout. Preserve the same exception object and indicate absent or incomplete evidence. Log size limits apply to encoded UTF-8 bytes.
- Keep existing diagnostic labels and success output. The new test file is process-class by its 20B scenario import. Use tabs and English code comments.
- Record command, exit code and relevant TAP or coverage evidence. Local implementation is delivered as a working-tree diff. Local commits, push, and PR are subject to maintainer authorization.

### Task 1: Deliver scenario evidence through both test entry points (A1–A4)

**Files**

- Create `test-support/attach-evidence-diagnostics.mjs` and `test/attach-evidence-diagnostics.test.mjs`.
- Modify `test/pty-attach-timing.test.mjs`, `test/pty-attach-20b.test.mjs`, and `test-support/pty-attach-20b-scenario.ts`.

**Interfaces**

- `collectScenarioResult(child)` resolves `{ code, signal, parsed, stderr }` after the child and its stdio close. Malformed or absent final JSON yields `parsed: null`. A spawn error rejects with the same error.
- `describeDelayedBFailure(result)` and `describeD2Failure(result)` return the failure messages passed to the existing strict exit-code assertions.
- Export `waitForD2SeedCommit(wait, label, collectEvidence, saveEvidence)`, `summarizeD2SeedTimeout(input)`, and `collectD2SeedTimeoutEvidence(input)` from the 20B scenario. The wait accepts the original zero-argument async wait closure. Collection and saving are synchronous. Pure aggregation accepts file-read states and content plus the existing transport records, observer records, and the same F0 predicate used by the wait. The I/O wrapper supplies file-read states and bounded content.

- [ ] **Write the controlled-failure and wiring tests first.** For A1, pass a result with stderr `warning`, an exit of 1, and an error stack beginning `Error: timed out waiting for: delayed-B baseline`. Assert the encoded log value decodes back to the original short error and verify the exit code and stderr. Cover `parsed: null`, missing trials, whitespace-only error, a signal, and overlong text with emoji and control characters. Check the escaped value including truncation marker uses at most 2048 bytes and keeps the first error line. For A4, connect the actual collector to an `EventEmitter` and `PassThrough` stdout/stderr. Feed `'{"trials":'`, emit `exit`, feed the remaining JSON, assert the promise is still pending, then emit `close`. Check the full payload, retained stderr, asynchronous spawn rejection identity, and signal plus invalid JSON. Run a real `process.execPath` child for each formatter with a controlled stderr line and final JSON, using `process.exitCode = 1` for flush. The test should assert the original diagnostic for 21A and both the original failure and snapshot for D2. Verify static wiring in both `runCli` bodies and the two exit-code failure branches, using `testCaseBody` for the targeted tests.
- [ ] **Write the D2 evidence tests (A2/A3).** Use F0 producer writes and flushes correlated by write index, a flush for F1, and parallel `ui-` and `frame-reporter` socket records. Verify the input with a mismatched write index does not claim F0 flushed. Use frame and non-frame observer records and the exact predicate for matching F0 supplied by the existing caller. Assert the observed counters and absence states using literal expected values. In owned temporary directories exercise missing files, inaccessible/nonregular inputs, mixed valid and malformed JSONL, and files over 64 KiB with markers placed both before and after the limit. Test the I/O result for reading the relevant prefix and retaining `partial` evidence. Verify the diagnostic cap and oversized fallback with a constructed payload. Pass `new Error('timed out waiting for: D iteration 4 F0 commit')` into the wait seam and assert original error identity, diagnostic snapshot on the right timeout only, and the fixed unavailable state if collecting throws. Test success and an unrelated rejected wait. For formatter fallback use `parsed: null`, missing trials, missing iterations, and an iteration without a snapshot. All must retain the existing failure information and stderr. Use small anchored guards for the real wait wrapper and its placement before cleanup, and individually check the returned record, `summary.json`, and `iterations.jsonl` assignments.
- [ ] **Run RED.** Run `node --test --test-reporter=tap test/attach-evidence-diagnostics.test.mjs` on a supported Node version. Capture the initial assertion failures from static wiring and missing APIs. Use dynamic imports inside tests or assertion-checked API lookups so absence in one area does not suppress all other test cases. Verify distinct regressions, especially that parsing at `exit` fails the event-order test and direct access through missing JSON fails the fallback test.
- [ ] **Implement the two CLI paths.** In the new module, call `setEncoding('utf8')` on the two supplied pipes, attach the collectors immediately, and use one-shot `error` and `close` listeners. Retain the existing last nonempty line parse behavior. For delayed-B, render the existing failure label along with `trial.error`, exit code and signal, if any, plus the 400-character stderr tail. Emit the error value as JSON-escaped text. Use code-point boundaries and measure the resulting encoded value including quotes and marker. For D2, preserve the summary fields (`iterationsRun`, `infrastructureErrors`, `complianceFailures`, and `error`) and 500-character stderr tail. Read the first snapshot from the `iterations` array when available, append its JSON when it is at most 2048 bytes, and replace an oversize snapshot with a fixed status record. Format both messages only inside the `r.code !== 0` branch. In both tests `runCli` passes its already-spawned child to the same collector, preserving the original temp cleanup callback. Verify the success assertions following both exit-code checks are untouched.
- [ ] **Implement and wire the D2 snapshot.** In `runDSingle`, capture the exact existing F0 wait label and predicate once. Keep the 10000 ms wait and use the same predicate for the observer count. Invoke the wrapper around that wait alone. On the exact `Error.message`, attempt collection and assign the summary using the provided save callback before rethrow. Ensure failures in the diagnostic path cannot replace the original exception. For file reads use `openSync`/`fstatSync`/`readSync`/`closeSync` within a thin boundary, with at most a 65536-byte read per regular file. Report missing, unreadable, partial or successful reads explicitly. Preserve complete JSONL records even if a line was truncated or malformed. The runner reader checks the first nonempty F0 literal in the retained prefix. The pure summary scans UI-selected transport records and aggregates observation counts without retaining payloads. Add the field to the three specified records only when collected or when the timeout collection returned an unavailable marker. Keep other scenario result shapes unchanged.
- [ ] **Run GREEN and self-review.** Run the same focused file, then `node --test --test-reporter=tap test/test-partition.test.mjs`. Review `git diff --check` and the complete task diff. Record the RED and GREEN evidence, changes and any outstanding issue in the task report.

### Task 2: Verify the affected scenarios and repository checks (A5)

**Files**

- Task 1 implementation and tests. Put verification logs in the plan's ignored worktree ledger directory.

- [ ] **Run both named tests serially on Node 22 and 24.** For each runtime set `PATH` to its bin directory first and clear inherited `NODE_OPTIONS`, `NODE_TEST_CONTEXT` and `NODE_V8_COVERAGE`. Run separately:

```bash
node --test --test-reporter=tap --test-concurrency=1 --test-name-pattern='^step 20B D2:' test/pty-attach-20b.test.mjs
node --test --test-reporter=tap --test-concurrency=1 --test-name-pattern='^step 21A delayed-B CONTRACT:' test/pty-attach-timing.test.mjs
```

  Expect one executed test per invocation, 30 D2 iterations and delayed-B publication at the frame boundary, with no added failure output. Run the new diagnostic test file on both runtimes too.
- [ ] **Run the same named cases under c8 on Node 22 and 24.** Prefix each previous command with the installed `c8 --no-check-coverage --reports-dir "$evidence_dir/report" --temp-directory "$evidence_dir/v8"`. Use a fresh `evidence_dir` beneath the plan ledger for each case. Inspect V8 files for the intended scenario and `runner/pty-runner.mjs` to confirm instrumentation and use TAP to determine the test verdict. Focused threshold bypass is command-local.
- [ ] **Run `npm run verify` and record results.** Use the worktree and report the Node version, exit status, completed stages, and any test failures. Identify whether a remaining failure reproduces an existing signature, and whether it now carries the approved diagnostics. If the chained command stops early, report remaining stages separately from passed stages. Record elapsed time and review the test diff against A1–A5 before presenting the local results.
