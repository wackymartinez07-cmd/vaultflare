import { z } from 'zod';

// Vault clients run under a strict CSP; do not probe or use JavaScript eval.
z.config({ jitless: true });

export const PROTOCOL = 1;
export const MAX_ITEMS = 1000; // Includes tombstones; compaction requires a future sync epoch.
export const PAGE_SIZE = 25;
export const idSchema = z.uuid();
export const revisionSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1);
export const base64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/)
    .refine((value) => {
      if (value.length % 4 === 1) return false;
      if (value.length % 4 === 2) return /[AQgw]$/.test(value);
      if (value.length % 4 === 3) return /[AEIMQUYcgkosw048]$/.test(value);
      return true;
    }, 'Noncanonical base64url');

// A session identifies the verified Access principal, not the Access token itself.
export const SESSION_HEADER = 'X-Vaultflare-Session';
export const sessionSchema = z.object({ identity: base64url(43).length(43) }).strict();
export type Session = z.infer<typeof sessionSchema>;
export const envelopeSchema = z
  .object({
    algorithm: z.literal('AES-256-GCM'),
    nonce: base64url(16).length(16),
    ciphertext: base64url(22000).min(22),
  })
  .strict();
export type Envelope = z.infer<typeof envelopeSchema>;

// Exactly one supported profile: untrusted metadata cannot allocate arbitrary memory.
export const kdfSchema = z
  .object({
    algorithm: z.literal('Argon2id'),
    version: z.literal(19),
    memoryKiB: z.literal(65536),
    iterations: z.literal(3),
    parallelism: z.literal(4),
    salt: base64url(22).length(22),
  })
  .strict();
const keyEnvelopeSchema = envelopeSchema.extend({ ciphertext: base64url(64).length(64) });
export const masterWrappingSchema = z.object({ kdf: kdfSchema, data: keyEnvelopeSchema }).strict();
export const bundleSchema = z
  .object({
    protocol: z.literal(PROTOCOL),
    master: masterWrappingSchema,
    recovery: z.object({ algorithm: z.literal('HKDF-SHA-256'), data: keyEnvelopeSchema }).strict(),
  })
  .strict();
export type Bundle = z.infer<typeof bundleSchema>;
export const entrySchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    username: z.string().max(500),
    password: z.string().max(2000),
    url: z
      .string()
      .max(2000)
      .refine((v) => {
        if (!v) return true;
        try {
          return ['https:', 'http:'].includes(new URL(v).protocol);
        } catch {
          return false;
        }
      }, 'Use an http or https URL'),
    notes: z.string().max(5000),
    folder: z.string().max(100),
    favorite: z.boolean(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 16000,
    'Entry must fit within 16 KB when encoded',
  );
export type Entry = z.infer<typeof entrySchema>;
export const recordSchema = z
  .object({
    id: idSchema,
    version: revisionSchema.refine((v) => v >= 1),
    data: envelopeSchema.nullable(),
  })
  .strict();
export type EncryptedRecord = z.infer<typeof recordSchema>;
export const metadataSchema = z
  .object({
    id: idSchema,
    revision: revisionSchema,
    wrappingVersion: revisionSchema.refine((v) => v >= 1),
    bundle: bundleSchema,
  })
  .strict();
export type Metadata = z.infer<typeof metadataSchema>;
export const snapshotSchema = z
  .object({ metadata: metadataSchema, items: z.array(recordSchema).max(MAX_ITEMS) })
  .strict();
export type Snapshot = z.infer<typeof snapshotSchema>;
export const pageSchema = z
  .object({ revision: revisionSchema, items: z.array(recordSchema).max(PAGE_SIZE) })
  .strict();
export const pageQuerySchema = z
  .object({
    vaultId: idSchema,
    revision: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,15})$/)
      .transform(Number)
      .pipe(revisionSchema),
    after: z.union([z.literal(''), idSchema]).default(''),
  })
  .strict();
export const initializeSchema = z.object({ id: idSchema, bundle: bundleSchema }).strict();
export const mutateSchema = z
  .object({
    vaultId: idSchema,
    expectedVersion: revisionSchema,
    expectedWrappingVersion: revisionSchema.refine((v) => v >= 1),
    data: envelopeSchema.nullable(),
  })
  .strict();
export const rotateSchema = z
  .object({ vaultId: idSchema, expectedVersion: revisionSchema, bundle: bundleSchema })
  .strict();
