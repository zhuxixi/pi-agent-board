# Changelog

All notable changes to this project are documented here, generated from
conventional commits by `scripts/release_helper.mjs`. Entries are
forward-only: they begin with the first release after this file landed —
for earlier history, see the git log and the pull-request list.

## [0.17.0] - 2026-12-31

### Features

- **board**: add Phase 1 read-only per-task time metrics in peek and evidence (#390)

### Fixes

- **attach**: open links on click under pi fullscreen TUI (#389)
- decode JSON-line sockets and chunked text streams with stateful UTF-8 decoder (#387)
- **dashboard**: make help overlay scrollable on short terminals (#386)
- **dashboard**: guard demote position anchor with navEpoch against poll race (#385)

[0.17.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.16.0...v0.17.0

## [0.16.0] - 2026-12-30

### Features

- **remote**: remove unused worktree launch option from Start session dialog (#380)

### Fixes

- **filter**: restore historical state aliases and fail closed on unknown s: tokens (#383)
- **attach**: clear regular-mode selection highlight after copy-on-release (#381)
- **attach**: replace production frame-witness gate with local sync readiness (#378)
- **remote**: support holding (h) and marking done (d) on host-unified remote sessions (#371)
- **runtime**: protect detached hosts with active external editors from warm-host eviction (#369)
- **attach**: detect Pi 1.11+ external editor handoff via ?2004l (#368)
- **bg**: guard active foreground turns from duplicate PTY host launch (#365)
- **attach**: settle external-output sessions past proof and resize gates (#364)

### Changes

- add board-release skill and commit CI green triage plan (#382)
- expose attach-entry-22 diagnostics and skip clean 200ms A4 under c8 (issue #325) (#375)
- route .real frame-witness harnesses through openSocket (issue #311) (#374)
- fix marker-failure race, restore legacy quarantine, and stream phase output (issue #372) (#373)

[0.16.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.15.0...v0.16.0

## [0.15.0] - 2026-12-23

### Features

- **dashboard**: default Start session to Local, remember last target, and cache remote launch context (#352)
- **dashboard**: put target first and sync remote host cwd/model/thinking in launch dialog (#348)
- **remote**: add host launch context, directory browse, and direct-cwd/model create (#347)
- **remote**: mark remote groups/rows clearly and speed up remote attach (#345)
- **remote**: host-native bundle mode, systemd templates, and deployment runbook (#336)
- **remote**: host-unified control, dynamic repoPath worktrees, and local picker (#335)
- **remote**: add host-unified read projection, SSE sync, and cold-wake attach (issue #332) (#333)
- **remote**: host Pi sessions on a remote workstation (issue #314) (#327)

### Fixes

- **attach**: allow synchronized-frame Kitty graphics APC and iTerm2 images in frame-witness scanner (#361)
- **attach**: reconnect lost frame-witness reporter with backoff and log loss diagnostics (#359)
- **attach**: prevent resize-intent race, regular-mode zero-diff deadlock, and geometryRevision desync (#358)
- **locks/startup**: reclaim dead non-Linux leases immediately and short-circuit hosted-child status (#355)
- **dashboard**: show host-unified remote cwd and group by full remote path (#350)
- **remote**: clear stale on idle SSE reconnect and fix NaNd age (#344)
- **remote**: avoid >256 archived session 503 and align host-unified client (#341)
- **attach**: preserve OSC 8 hyperlinks across snapshot redraw (#339)
- **remote**: keep host-native runners free of pi-coding-agent imports (#337)
- **remote**: harden client timeouts, mutation eviction, API recovery exit, and retention (issue #314) (#331)
- **attach**: do not arm legacy jiggle while attachMode is undecided (issue #267) (#329)
- **state**: reject stale foreground projections so a finished session leaves RUNNING (issue #320) (#326)
- **attach**: decode the attach socket with a stateful UTF-8 decoder (issue #321) (#323)
- **attach**: keep overflowed snapshots off screen (issue #316) (#317)
- **attach**: gate commits on the frame's render geometry (#313)
- **host**: make the terminal-host replace gate identity-aware (#302)

### Performance

- **runtime/store**: reuse extension service, index session files, and cache hot I/O (#356)

### Changes

- **attach**: fix 21A delayed-B covered-snapshot and undecided drain races (issue #315) (#330)
- extend the D2 timeout evidence with snapshot, host witness and policy facts (issue #315) (#328)
- retain attach failure evidence in CI (issue #315) (#318)
- serialize the process phase in the suite runner (issue #306) (#310)
- skip B/Q real-time budgets under coverage instrumentation (issue #305) (#309)

[0.15.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.14.0...v0.15.0

## [0.14.0] - 2026-11-24

### Features

- **dashboard**: keep the cursor in place for d+y and batch done (issue #254)
- **dashboard**: keep the cursor in place when h demotes a row (issue #254)
- **core**: add neighborAfterRemoval for keeping the board slot (issue #254)
- greeting-aware title generation (issue #295) (#298)
- **attach**: show PR/MR beside session name (#292)
- **attach**: Alt+H detaches — vim-style third escape (issue #266) (#269)
- **dashboard**: search PR references by number (#271)
- **dashboard**: add persistent section folding (#234)

### Fixes

- **dashboard**: refresh before applying the demote anchor guard (issue #254)
- **dashboard**: skip the done anchor when the cursor moved during the round-trip (issue #254)
- **dashboard**: debounce the hold anchor prewarm and skip stale anchors (issue #254)
- mirror the compaction window from live pi sessions (#299)
- **attach**: satisfy resize intent from snapshot-carried and live evidence (issue #294) (#296)
- **dashboard**: settle pi's fullscreen selection highlight after copy-on-release (issue #258) (#293)
- **test**: drain stdout for the six console.log harness exits (issue #273) (#291)
- cap-floor downgrade for trailing-unsafe attach lockout (#289)
- leave model/thinking to session restore on host restart (#287)
- attach UI recovery budget and safe reevaluation (#285)
- frame-witness candidate termination delivery (#282)
- show external editor output in modern attach (#281)
- **paths**: cap POSIX control socket suffix to 8-hex hash to avoid AF_UNIX EINVAL on long $HOME (#277)
- **test**: drain stdout before exiting test-support harnesses (issue #270) (#274)
- preserve Kitty images in PTY scrollback (#227)
- **cwd**: search the full ranked history in the launch picker (issue #262) (#272)
- restore complete-frame readiness with idle downgrade (#265)
- **attach**: roll back the complete-frame readiness gate (#263)
- accelerate attach complete-frame readiness (#261)
- **runner**: stop the legacy pty-runner from unlinking a replaced endpoint (issue #257) (#260)

### Performance

- **kitty**: zero-copy passthrough and cheaper commits (issue #268) (#275)

### Changes

- quarantine the legacy marker-failure case (issue #95) (#300)
- **dashboard**: cover board-order batch anchoring and the completed gate (issue #254)
- implementation plan for the cursor position fix (issue #254)
- spec for keeping the board cursor in place on demote (issue #254)
- **dashboard**: keep dashboard-fold deterministic across second boundaries (issue #279) (#290)
- remove process files accidentally merged with #282 (#283)

[0.14.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.13.1...v0.14.0

## [0.13.1] - 2026-10-28

### Fixes

- **attach**: clear the fullscreen selection highlight after copy-on-release (issue #172) (#251)
- **coordinator**: self-supervise the endpoint and restore the #70 cleanup gate (issue #255) (#256)

### Changes

- **ui**: align SELECT hints, help overlay and ! wording with the handler (issue #252) (#253)
- sync key hints with the implemented bindings — peek footer, README ! rows, multi-select table (issue #245) (#249)

[0.13.1]: https://github.com/zhuxixi/pi-agent-board/compare/v0.13.0...v0.13.1

## [0.13.0] - 2026-10-26

### Features

- **ui**: vim-style j/k/l board keys — j/k navigate, l attaches (issue #229) (#237)
- **ui**: paint the selected board row with selectedBg (issue #231) (#233)

### Fixes

- **coordinator**: verify lease identity before signalling (issue #239) (#247)
- **dashboard**: keep selected rows visible beside scroll markers (#226)
- **attach**: render cells that only carry a background (#235)
- **coordinator**: root-vanished self-exit and suite leak gate (issue #241) (#244)
- **host**: unify process identity tokens and produce them on win32 (issue #238) (#243)
- **host**: keep warm hosts alive while a background workflow run is active (issue #230) (#242)
- **host**: corroborate unverified process identity to unstick pid-reuse recovery (issue #217) (#240)
- **lease**: reclaim stale coordinator leases by heartbeat instead of pid liveness (issue #224) (#236)
- keep foreground rows monotonic across out-of-order state writes (#228)
- recognize ask_user_question and questionnaire-shaped tools as pending questions (#223)

[0.13.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.12.1...v0.13.0

## [0.12.1] - 2026-10-20

### Fixes

- **release**: collapse repeated trailing PR refs in CHANGELOG entries (#218)
- **attach**: keep the Alt modifier on the forwarded wheel report (#216)
- **attach**: stop the reply guard swallowing kitty/modifyOtherKeys PageDown (#215)

### Changes

- **attach**: tidy the mouse-enable helper placement and comment indent (#209)

[0.12.1]: https://github.com/zhuxixi/pi-agent-board/compare/v0.12.0...v0.12.1

## [0.12.0] - 2026-10-19

### Features

- **attach**: ctrl+x in-place delete confirm — archive from the attach view (#193)

### Fixes

- **attach**: re-assert the fullscreen mouse mode when the attach view opens (#208) (#208)
- **attach**: stop spending wheel notches on snapshot-hydration scrollback (#206)
- **attach**: decode the X10 mouse release code as release (#200) (#200)
- **attach**: classify a motion-less legacy drag by screen geometry (#202)
- **attach**: dispatch mixed input reads per segment and pass terminal reports through (issue #189) (#196)
- **attach**: forward the fullscreen wheel whenever the local viewport cannot move (#199)
- **attach**: stop terminal reply fragments leaking into the attached child's input (#194)
- **attach**: forward the fullscreen wheel to alternate-screen children (#190)
- **attach**: scroll the fullscreen wheel in the attach viewport (#183)

### Changes

- **attach**: gate the alt-wheel scenario on the child's first frame (#204)
- accept-registration race — echo-probe waits, flake postmortems, load-independent repro (#192) (#192)
- **attach**: keep the A5 burst inside the snapshot frame window and pin the window contract (#191)

[0.12.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.11.1...v0.12.0

## [0.11.1] - 2026-10-13

### Fixes

- **attach**: defer color-scheme reports until child input is ready (#180)

[0.11.1]: https://github.com/zhuxixi/pi-agent-board/compare/v0.11.0...v0.11.1

## [0.11.0] - 2026-10-12

### Features

- **attach**: mirror pi's fullscreen selection into X11 PRIMARY + paste-source override (#177)

[0.11.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.10.2...v0.11.0

## [0.10.2] - 2026-10-10

### Fixes

- **attach**: stop writing outer-terminal mouse mode in fullscreen TUI (#173)
- **attach**: middle-click paste via handleMouse under pi >=1.0 fullscreen TUI (#171)
- **attach**: deliver terminal color scheme at settle via feature-detected probe API (#166)
- **attach**: prevent startup background replies from echoing in the PTY (#165) (#165)

[0.10.2]: https://github.com/zhuxixi/pi-agent-board/compare/v0.10.1...v0.10.2

## [0.10.1] - 2026-10-01

### Fixes

- **attach**: prevent stale hyperlink IDs from leaking across cells (#158)

[0.10.1]: https://github.com/zhuxixi/pi-agent-board/compare/v0.10.0...v0.10.1

## [0.10.0] - 2026-10-01

### Features

- **ui**: x then y confirms session deletion (issue #150) (#152)
- 8th semantic state holding + manual-fence lift on interactive input (issue #145) (#151)

### Fixes

- **ci**: read the dispatch recovery tag from inputs, not the ref name (issue #154) (#156)
- job-runner boot-window stop loss + dead-run reconcile convergence (issue #153) (#155)
- **attach**: answer the color-scheme query client-side for attached sessions (issue #148) (#149)

### Changes

- probe knob guard uses the production-default floor, not a jitter-prone absolute bound (issue #95) (#159)
- flake postmortems, budget audit gate, ladder knobs (issue #95 F3-F4) (#157)

[0.10.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.9.0...v0.10.0

## [0.9.0] - 2026-09-25

### Features

- **attach**: forward terminal queries to the real terminal — automatic theme works in attach sessions (issue #128) (#138)
- **attach**: unconditional Ctrl+\ detach key, terminal-independent (issue #126) (#137)

### Fixes

- **runner**: probes leave attachedClients at hello (issue #130) (#142)
- browse-mode Tab completes and drills down directories in cwd picker (issue #127) (#141)

### Changes

- **release**: orchestrate releases and publish from CI (#144)
- control-reconcile flaky assertions — windowed recorder + invariant realignment (issue #140) (#143)
- **attach**: scope A5 mid-stream seq assertion to post-snapshot window (issue #132) (#139)

[0.9.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.8.0...v0.9.0

## [0.8.0] - 2026-09-23

### Features

- **attach**: detach gate reads only editor_state — delete buffer heuristics (issue #91 phase 6, D1) (#135)
- control command lifecycle — staged acks, durable journal, reconcile, generation token (issue #91 phase 5, D4) (#134)
- switch attach to snapshot+subscribe with legacy fallback (issue #91 phase 4, D2 closure) (#122)
- canonical terminal model and capture-and-subscribe protocol (issue #91 phase 3, D2+D5) (#117)
- reader-side revision consistency, beat bootstrap, and paired-revision invariant (issue #91, D3 arc closure) (#111)

### Fixes

- **attach**: editor-shaped ← detach anchor + restore the editor-state reporter endpoint (issue #103) (#119)
- **paths**: normalize root before hashing the win32 coordinator pipe name (issue #124) (#125)
- **locks**: reclaim Windows lease orphans on publish-rename EPERM (issue #114) (#123)
- **attach**: stop painting the PTY cursor block when the child hides it (issue #102) (#120)
- **attach**: learn TUI frame cognition in terminal chain states (issue #106) (#118)
- **host**: reclaim orphaned host-meta locks and add contention diagnostics (issue #112) (#116)
- foreground preview read-your-writes cache for coordinator write races (issue #113) (#115)

### Changes

- move the A11 perf gate out of coverage instrumentation (issue #121) (#133)

[0.8.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.7.0...v0.8.0

## [0.7.0] - 2026-09-10

### Features

- runtime cursor desync detect + rate-limited heal (issue #11) (#105)
- detached View State Coordinator as single writer for state/status (issue #91, phase 1+2a) (#104)

### Fixes

- **coordinator**: protocol version gate replaces stale coordinators on extension updates (issue #108) (#109)

### Changes

- route all remaining state writes through the View State Coordinator (issue #91, phase 2b) (#107)

[0.7.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.6.2...v0.7.0

## [0.6.2] - 2026-09-09

### Fixes

- **host**: claim role no longer blocks terminal host replacement (#99) (#100)

[0.6.2]: https://github.com/zhuxixi/pi-agent-board/compare/v0.6.1...v0.6.2

## [0.6.1] - 2026-09-08

### Fixes

- add an unconditional Ctrl+Left detach chord to the attach surface (issue #89) (#97)
- force full-clear repaint on dashboard mount and content shrink (issue #88) (#96)
- fail host launch fast on a provably stale defaultModel + exit attribution (issue #90) (#94)
- finalize provably-dead legacy hosts in attach resolver and self-heal (issue #87) (#93)
- swallow async spawn errors in detached runner launches (issue #86) (#92)

[0.6.1]: https://github.com/zhuxixi/pi-agent-board/compare/v0.6.0...v0.6.1

## [0.6.0] - 2026-09-07

### Features

- conventional-commit driven CHANGELOG via release_helper.mjs (issue #64) (#83)

### Fixes

- pty host stacking and control.sock cross-deletion via per-instance ownership protocol (issue #70) (#84)
- guard mention fallback against placeholders, code spans, and pr-context (issue #61) (#82)
- truncate never splits surrogate pairs or emits lone surrogates (issue #39) (#81)
- extract evidence outputPreview from AgentToolResult content (issue #41) (#77)
- reclaim idle warm PTY hosts via periodic sweep + lifecycle cleanup (issue #75) (#76)
- narrow code-refs PR back-link extraction by evidence context (issue #65) (#73)

### Performance

- use cached PTY probe on the reconcile drain path (issue #13) (#79)

### Changes

- Windows WezTerm IME needs a visible hardware cursor (issue #38) (#80)
- poll markCompleted to success instead of racing the persist window (issue #63) (#78)

[0.6.0]: https://github.com/zhuxixi/pi-agent-board/compare/v0.5.2...v0.6.0
