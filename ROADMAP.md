# Roadmap

The project focuses on useful, verifiable CLI and MCP access to Studio. This roadmap sets priorities rather than delivery dates or a promise of complete equivalence with another backend.

## Public project maintenance

- Keep installation, configuration, examples and release packages reproducible.
- Expand platform validation of private JSON credential storage, POSIX permissions, Windows ACLs and real browser sign-in.
- Keep dependency updates, security reports and compatibility regressions actionable through the contribution workflow.

## Capability maintenance

- Investigate complete preparation, submission and result handling for requested Studio workflows.
- Add Studio capabilities using the existing command conventions.
- Validate artifacts and requested effects instead of treating accepted parameters or task status as a finished result.

User-facing behavior belongs in the usage and command guides. Internal comparisons and evidence are kept locally under `.golutra/docs` and are not part of the release package.

## Reliability

- Preserve account and request identity across login, cancellation, retries and restarts.
- Improve artifact validation and recovery without replaying unknown paid operations.
- Keep external runtime availability and local processing requirements explicit.

To propose a capability, explain the user outcome, relevant website behavior, input constraints and a way to verify the result. See [Contributing](CONTRIBUTING.md) and [Support](SUPPORT.md).
