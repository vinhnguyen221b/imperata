# Changelog

What each version of the kit changes. The version is in `kit.json`; `imperata-kit.mjs` records it in each project it installs.

- **Kit 1.1.1 (2026-11-29):** the documents in the list of gate decisions open from it. An owner looked back at a run with three passed gates and could open only the record: `feature-spec.md`, `technical-plan.md+design.md` and `delivery.md+test-report.md+review.md` were plain text, though the approval card had linked each of them while the gate waited. On the board, each document a gate decision names is now a link to it as it is now, found as the approval card finds it, else among the run's artifacts, else under its name in the run folder. A name found nowhere, or one with a path in it, stays text. `board.md` is unchanged.

- **Kit 1.1.0 (2026-11-28):** the run board keeps the decisions on human gates after a gate has passed. An owner looked on the board for what they had approved and found nothing to open: the approval card is offered only while a gate waits, and a passed step showed only who passed it and when. The Decisions tab of a run, and its `board.md`, now list under "Gate decisions" every approval and every request for changes on record, oldest first, with the version of the documents, the owner's comment, who decided and when, and the record. An approval whose documents changed since says so. A reply the Orchestrator has not recorded yet is not listed.

- **Kit 1.0.0 (2026-11-27):** the first public release. It holds:
  - an Orchestrator agent and six specialists (Business Analyst, UX Designer, Architect, Developer, QA Engineer, Code Reviewer) for Claude Code and for GitHub Copilot, with the same roles, rules and commands in both layers; every specialist starts from the rules for every agent and the project profile, and in a repository with both layers each layer's rules say which of their lines hold for that tool only;
  - a run manifest with its schema, templates for every artifact of a run, and a gate validator that holds each stage to its evidence;
  - the full track with three human gates, the light track with two, and bug runs that show the defect with a failing test before a fix is planned;
  - two approval modes, `local-record` and `pull-request`, and a CI example for the second;
  - a test lock and a test calibration, so that the tests a run is accepted on are the ones QA wrote and do test the change;
  - the run board (`scripts/render-run-board.mjs`) and its local server, which saves the owner's decisions verbatim and can start an auto-run session after each one;
  - permission rules and hooks for Claude Code, and an installer (`imperata-kit.mjs`) that installs, checks and updates the kit in a project without touching what the project changed;
  - a release workflow (`.github/workflows/release.yml`) that tests each tagged version and publishes an archive of the tagged commit with its `SHA256SUMS` and an attestation of the build; `SECURITY.md` says how to verify a release.
