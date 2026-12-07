# Security architecture

Implementation format: Vaultflare protocol 1. Status: experimental; no independent security review.
The protocol label `VaultFlare` is case-sensitive.

## Two independent layers

Cloudflare Access controls who can reach the hostname. The Worker verifies `Cf-Access-Jwt-Assertion` using `jose`, a configured HTTPS team issuer and application audience, an RS256 allowlist, required expiration/issued-at/subject claims, not-before enforcement, and five seconds of clock tolerance. It accepts human application identities (`type=app`) and maps the verified issuer and subject to an owner. No client-supplied owner or email header authorizes SQL. JWKS keys have a bounded cache and refresh on an unknown key ID; verification failures deny access.

The vault encryption secret is independent of Access. The master password never reaches the server. All static assets also pass through the Worker middleware; production configuration requires Worker-first asset routing and disables workers.dev and preview URLs. Access policy on the whole custom hostname remains mandatory. An Access login redirect is detected without following it and locks the UI, as do explicit 401/403 responses. Periodic sync and the inactivity lock limit exposure, but immediate Access revocation of an already unlocked, disconnected browser is not guaranteed.

## Cryptographic format

The client uses `hash-wasm` Argon2id, backed by WASM, with fixed v19 parameters: memory 65,536 KiB, three iterations, four lanes, a random 16-byte salt, and 32-byte output. Exact UTF-8 bytes are used; passwords are not implicitly normalized or truncated. New master passwords require at least 14 characters and all password inputs are bounded to 1,024 UTF-8 bytes. The library is an existing implementation tested against an Argon2 reference vector; this is not a claim that VaultFlare or the dependency has received an independent audit. Mobile memory/performance compatibility needs physical-device testing.

A random 32-byte vault key is generated with `crypto.getRandomValues`. A non-extractable AES-256-GCM CryptoKey stays in a dedicated browser worker. Raw key buffers used for wrapping/import are overwritten in `finally` blocks; KDF buffers and decrypted byte buffers are overwritten where practical. Strings and engine/WASM memory cannot be guaranteed erased by JavaScript.

An envelope contains `algorithm`, a base64url-encoded 12-byte random nonce, and base64url ciphertext with a 16-byte GCM tag appended. Every encryption generates a fresh nonce, including retries. Random nonce collision probability is nonzero; the personal-use limits are intentionally small, and this format is not intended for unlimited high-volume encryption under one key.

Authenticated data is UTF-8 JSON of these ordered arrays:

- Master wrapper: `["VaultFlare",1,"master-wrapper",vaultId,kdf]`.
- Recovery wrapper: `["VaultFlare",1,"recovery-wrapper",vaultId]`.
- Item: `["VaultFlare",1,"item",vaultId,itemId,itemVersion]`.
- Backup: `["VaultFlare",1,"backup",vaultId,bundle]`.

Zod parsing fixes object key order and validates versions, algorithms, encodings, sizes, and the one permitted KDF profile. A new profile or format needs a migration and compatibility tests. The app does not read legacy PBKDF2 formats.

The recovery secret is an independent random 32-byte value displayed as base64url. HKDF-SHA-256 derives an AES wrapping key using the UTF-8 vault ID as salt and `["VaultFlare",1,"recovery-KEK"]` as info. Recovery wraps the same vault key under a separate nonce and authenticated purpose. It is neither a password reset token nor something the server can use to decrypt.

## Rotation, backup, and synchronization

Master-password changes locally unwrap with current credentials, create and verify a new master wrapper with fresh salt/nonce, and atomically replace the wrapper bundle using its expected version. Recovery replacement similarly updates the complete bundle with expected-version protection. No item re-encryption is needed. Concurrent rotations conflict rather than overwriting each other.

Backups encrypt an entire snapshot and manifest with the vault key, a fresh nonce, and backup-specific authenticated data, which includes its credential bundle. This intentionally uses the existing AEAD primitive and purpose separation; it does not invent a custom cipher. Changing public wrappers, truncating ciphertext, or modifying the encrypted manifest fails authentication. Import checks unique IDs, format bounds, and all item authentication before returning plaintext for additive re-encryption into destination IDs and key context. The export captures the wrappers valid at export time; old exports retain their old credentials.

Item mutations use atomic SQL predicates for the authenticated owner, exact vault ID, expected item version, and expected wrapping version. A successful create starts at version one; updates and deletes increment it. Deletes set ciphertext to NULL and preserve the ID/version tombstone. Deleted IDs cannot be re-created or edited. Triggers advance the vault revision only on accepted mutations and wrapping changes. Initialization inserts vault and wrappers in one D1 batch; uniqueness constraints prevent two vaults for one owner.

Sync reads metadata, then pages of 25 rows. Each page observes the current vault revision and its ordered items in a single SQL statement. A changed revision aborts the snapshot and triggers a bounded retry. A snapshot reflects an observed consistent revision, not a guarantee that no write occurred after the final page. Conflict UI retains drafts and offers either loading the latest record or explicitly creating a separate copy.

Each setup/unlock session pins an authenticated principal fingerprint before showing its credential gate. API requests retain that fingerprint; a different Access account requires clearing keys and loading a fresh locked gate. The crypto worker binds its non-extractable key to the vault ID and recognized wrapping bundles, including bundles it locally generated after checking key continuity. Unexpected identity, vault, or wrapping changes fail closed even for empty or tombstone-only snapshots. Foreground transitions mask decrypted content until the pinned session is revalidated.

A successful mutation and a successful subsequent refresh are different outcomes. Unknown writes retain their exact encrypted request for explicit version-checked retry and reconciliation; a rejection of a later retry does not erase an earlier unknown outcome. Credential changes report committed, uncertain, or superseded status explicitly. Inactivity is checked both by timers and after asynchronous completions, including pending unlocks, using elapsed wall and monotonic time rather than treating completion as user activity.

Pending save and import receipts retain encrypted payloads, not plaintext drafts. They are scoped to the authenticated principal and vault, survive an in-page lock, and are lost if the page reloads. A newer record can make the outcome of an earlier write unknowable. In that case, check the receipt and review the current record; loading a newer conflicting entry ends the earlier save check without asserting that the save succeeded or failed.

## Browser and API defenses

- Sensitive content is rendered as React text or form values. Imported notes do not become HTML; website fields permit only HTTP(S). There are no external icon lookups or third-party runtime scripts.
- CSP restricts resources to the same origin, disallows inline scripts/styles and framing, and allows `wasm-unsafe-eval` specifically for WASM crypto. It does not permit general `unsafe-eval`.
- API responses and application assets use `no-store`. The online-only service worker stores nothing and removes origin caches on activation. No decrypted vault or key goes to localStorage, sessionStorage, IndexedDB, or CacheStorage. Theme preference is the sole localStorage setting.
- Lock terminates the crypto worker, invalidates pending task generations, clears decrypted state/search/forms/generator output, and attempts clipboard clearing. Timers plus visibility/focus checks handle suspension. Other open tabs have independent sessions and inactivity timers.
- Mutations require the exact Origin and JSON content type. Cross-site fetch metadata is rejected. There is no credentialed cross-origin API access. Requests are streamed with a 32 KB bound rather than trusting Content-Length.
- A D1 counter limits each authenticated owner to 90 API requests per fixed minute by default. It is not isolate-local and does not log tokens. Its writes consume D1 quota. There is no server master-password verification endpoint to rate limit, and server limits cannot prevent offline guessing.
- The Worker returns generic operational failures without logging request bodies, secrets, JWTs, or decrypted data. Vaultflare does not record application audit events. Operators must review metadata retention in Cloudflare and their identity provider.

## Limits of the security claim

Storage-only compromise should expose ciphertext and metadata, not plaintext, subject to master-password strength and cryptographic implementation correctness. A malicious application update, XSS, browser extension, device compromise, or compromised CI can steal secrets while unlocked. Non-extractable keys cannot stop same-origin code from requesting decryption. Cloudflare serves executable code and therefore remains inside the trusted code-delivery boundary.

AEAD does not prove freshness, prevent server omission, or hide traffic patterns, counts, owner linkage, lengths, and operational versions. Tombstones are not client-authenticated proof of deletion. A malicious authenticated session can corrupt its own vault even without decrypting it. Access account takeover therefore remains a data-integrity and availability threat.

Rewrapping does not revoke stolen keys or old wrapper copies. There is no full compromise-rekey workflow, trusted external anti-rollback checkpoint, or hardware-backed key storage. Clipboard clearing may fail or leave copies in OS history. Losing both master and recovery credentials permanently loses the vault even if ciphertext backups survive.
