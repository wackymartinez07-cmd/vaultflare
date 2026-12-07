PRAGMA foreign_keys = ON;

CREATE TABLE vaults (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0)
) STRICT;

CREATE TABLE vault_key_wrappings (
  vault_id TEXT PRIMARY KEY NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK(version >= 1),
  bundle TEXT NOT NULL CHECK(json_valid(bundle) AND length(bundle) <= 4096)
) STRICT;

CREATE TABLE vault_items (
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version >= 1),
  ciphertext TEXT CHECK(ciphertext IS NULL OR (json_valid(ciphertext) AND length(ciphertext) <= 23000)),
  PRIMARY KEY (vault_id, id)
) STRICT;

-- NULL ciphertext is a retained tombstone. Never recycle its ID/version.
CREATE TRIGGER item_created AFTER INSERT ON vault_items BEGIN
  UPDATE vaults SET revision = revision + 1 WHERE id = NEW.vault_id;
END;
CREATE TRIGGER item_changed AFTER UPDATE ON vault_items BEGIN
  UPDATE vaults SET revision = revision + 1 WHERE id = NEW.vault_id;
END;
CREATE TRIGGER wrapping_changed AFTER UPDATE ON vault_key_wrappings BEGIN
  UPDATE vaults SET revision = revision + 1 WHERE id = NEW.vault_id;
END;

-- One bounded counter per authenticated principal. Not an isolate-local limit.
CREATE TABLE request_limits (
  owner TEXT PRIMARY KEY NOT NULL,
  bucket INTEGER NOT NULL,
  requests INTEGER NOT NULL CHECK(requests >= 1)
) STRICT;
