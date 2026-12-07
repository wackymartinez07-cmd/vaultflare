# Deployment readiness checklist

A passing local or hosted source check does not validate a deployed hostname or Access policy. Vaultflare is experimental; do not use it for real credentials without an independent security review.

- [ ] Keep separate staging and production hostnames, Access applications, D1 databases, and scoped credentials.
- [ ] Verify that anonymous clients cannot load either assets or API endpoints. Check the custom hostname and any old workers.dev, preview, or alternate routes.
- [ ] Verify admission for the intended identity and deny unintended identities. Check owner-only policy and explicit identity provider settings.
- [ ] Exercise concurrent updates, deletes, and credential rotation. Confirm conflicts preserve drafts instead of overwriting accepted writes.
- [ ] Use synthetic data to verify ciphertext-only D1 payloads, no plaintext browser persistence, restrictive CSP, and minimal platform and application logging.
- [ ] Restore an encrypted backup into a fresh vault with both supported credential types. Test malformed imports, and rehearse schema-compatible rollback.
- [ ] Test Argon2 memory and timing on devices that will use the vault, plus suspension, lock, clipboard, and Access session expiration. Confirm real Worker and D1 resource use against your plan limits.
- [ ] Record the exact verified commit, deployment and migration IDs, date, and outcome outside the public repository. Review the [threat model](threat-model.md) before deciding whether to proceed.
