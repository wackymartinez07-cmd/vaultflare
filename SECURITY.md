# Security policy

Vaultflare is experimental, is not a hosted service, and has not undergone independent security review. Use synthetic data only.

Use **Report a vulnerability** on the repository's [Security Advisories page](https://github.com/wackymartinez07-cmd/vaultflare/security/advisories/new). A useful report includes the tested commit or version, affected component, expected and observed behavior, and reproduction steps with synthetic data. Do not include real credentials, recovery keys, decrypted vaults, session tokens, or reports about third-party deployments in public issues.

If a credential is exposed, revoke it at the service that issued it. Removing it from a file does not revoke it. See the [threat model](docs/threat-model.md) and [security architecture](docs/security.md) for what the project does and does not protect.
