# Readiness, replay, delivery and remote diagnostics

- For a task explicitly limited to read-only workflow readiness, inspect current
  state and existing receipts, then report any still-required future gates. Do not
  run dependency installation, builds, full test suites, pack or clean-room smoke
  merely to answer that readiness question. Execute validation
  when the current task requests it. A status question alone does not cancel work
  that is already authorized and in progress. For requested validation, resolve
  and freeze the final source, including version metadata, locks, generated assets
  and changelog before running gates. A later edit invalidates the affected receipt;
  never propose a post-merge version bump that publishes a different tree. Record later
  version drift separately, and reuse completed gates whose source, configuration
  and inputs still match. Read their logs for counts or summaries. Keep mandatory
  checks inside the repository's composite commands; avoid rerunning a whole
  suite merely to extract a number already present in its result.
- For a requested production or real-Agent replay, preserve the original evidence
  identity/type, task directory, current library context and normal adapter policy.
  Use `queue replay --event ID --plan` and then the explicitly requested `--run`
  against the original event; do not re-import it as a file/Source or invent an
  observation. A cold library or a forced adapter is a separate stress profile,
  appropriate only when that is the intended question. Label those conditions and
  do not substitute their result for normal-environment acceptance. Replay makes
  fresh model calls and preserves the original queue/coverage state. Inspect its
  per-window attempts: `complete` proves the run reached the end from its requested
  offset; `full_record_complete` also requires coverage from zero in this run.
  `traex_complete` additionally requires observed fresh TraeX calls across that
  complete record. A successful suffix or fallback never certifies a complete
  original-record TraeX run.
- When verifying a release's background processing, compare real queue snapshots and
  completed native-call receipts after installation; distinguish compiled events
  from independently reviewed no-change decisions. Check structural, semantic and
  deep reports separately. Use `doctor --semantic --fresh` / `doctor --deep --fresh`
  for authorized new native audits. Their page coverage is bounded and explicit;
  never describe one batch or an older green report as a full-library model audit.
  An input-budget failure must shrink the complete batch, never remove evidence
  or relax its deterministic checks. Keep a recovered model error distinct from
  a still-failing audit and from unfinished backlog.
- Bind live readiness evidence to the current object and source revision. A
  historical MR's merged/passed review is a completed outcome, not proof that a
  new commit needs no review or bypass. Check current protection and the target
  MR/SHA. A historical branch is a scoped precedent; resolve the current task's
  target branch and applicable procedure before applying it to a later change.
  Separate configured obligations from observed outcomes. Zero approvals or a
  passed review on a previously bypassed MR does not mean a new MR requires zero
  approvals. Inspect the actual rule definitions, current target and source SHA;
  a completed result summary cannot erase a configured gate.

- Bind an environment prerequisite to the entry point that will perform the
  operation. A shell default or installed package label is not proof of the
  runtime actually used by a managed launcher. For Business Wiki, read the JSON subcommand `version`
  or `status` from the machine launcher and inspect `runtime.node_version` and
  `runtime.node_executable` before declaring a Node prerequisite missing. Source
  builds must separately check the interpreter used by their build commands.
  Resolve the execution-path association from live evidence and relevant records
  before proposing an upgrade or asking the user to supply an environment again.
  Over SSH, execute the same owned launcher directly; avoid nested escaped paths:
  `ssh HOST 'exec "$HOME/.config/business-wiki-oss/bin/business-wiki-oss" version'`.
  If PATH lookup fails, it does not establish that this managed entry point failed.
  Read the actual launcher result before describing an environment blocker.
  A remote shell often starts in the home directory, outside every registered
  workspace. In an owner diagnostic session run `business-wiki-oss instances` through
  that machine launcher, select the matching `workspace_root`, then pass it with
  `--registered-cwd` to `status` or queries. A cwd-selection failure is not absence
  of an installed instance. Do not initialize a replacement or ask for registration
  before checking the existing association. Respect a managed multi-user frontend's
  approved association interface rather than reading another user's registry.

## Runtime checks

Read `agent`, `status`, `context status` and the active UI service identity from
the intended installation. Check the configured policy, observed adapter, last
successful invocation, pending attempts, and time of the next retry separately.
A model alias is not proof of an upstream model or billing. A fixed TraeX policy
keeps failed work pending, including image reads. Do not force a fallback to
make a check pass. Preserve the library's other frontend and scheduler choices.

Compare scan completion with outstanding page reviews and segment progress.
A first pass can reach the end with individual pages still awaiting evidence.
Check last publication, oldest pending item and successful review counts.
