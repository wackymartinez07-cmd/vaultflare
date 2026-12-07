# Dependency decisions

Direct dependencies are pinned to exact versions, with resolved dependencies and integrity values in the lockfile. Use `npm ci --ignore-scripts --include=dev --include=optional` and check that the native build toolchain loads. Audit results are time-specific and do not prove software safety.

`hash-wasm` supplies Argon2id and its BLAKE2b dependency as WebAssembly. The app uses Web Crypto for AES-GCM and HKDF. `jose` verifies Access tokens; Hono routes the API; Zod validates the protocol. React, React DOM, and Scheduler support the UI. See the [redistribution notices](../public/LICENSES.txt) for the bundled code and upstream WASM attribution.

Existing overrides constrain `undici`, `sharp`, `cross-spawn`, `minimatch`, and `ws` in the development graph. Review them when upgrading the affected tools; remove an override only when the upstream graph resolves to a compatible patched version. Keep the lockfile, audit, crypto vectors, API/D1, and browser checks together when reviewing an upgrade.
