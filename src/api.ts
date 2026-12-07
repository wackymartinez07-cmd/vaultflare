import {
  MAX_ITEMS,
  PAGE_SIZE,
  SESSION_HEADER,
  metadataSchema,
  pageSchema,
  sessionSchema,
  type Metadata,
  type Session,
  type Snapshot,
} from '../shared/protocol';

const HTTP_DATES = [
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/,
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/,
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: [1-9]|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/,
];

function validHttpDate(value: string): boolean {
  const format = HTTP_DATES.findIndex((pattern) => pattern.test(value));
  if (format < 0) return false;
  let parsed: number;
  if (format === 1) {
    // RFC 850 uses a rolling 50-year future cutoff, not Date.parse's fixed pivot.
    const cutoff = new Date();
    const cutoffYear = cutoff.getUTCFullYear() + 50;
    cutoff.setUTCFullYear(cutoffYear);
    const legacy = value.slice(value.indexOf(', ') + 2);
    const year = cutoffYear - (cutoffYear % 100) + Number(legacy.slice(7, 9));
    const prefix = `${value.slice(0, 3)}, ${legacy.slice(0, 2)} ${legacy.slice(3, 6)} `;
    const suffix = legacy.slice(9);
    parsed = Date.parse(`${prefix}${year}${suffix}`);
    if (parsed > cutoff.getTime()) parsed = Date.parse(`${prefix}${year - 100}${suffix}`);
  } else {
    // HTTP asctime is UTC even though the wire format omits a timezone.
    parsed = Date.parse(format === 2 ? `${value} GMT` : value);
  }
  if (!Number.isFinite(parsed)) return false;
  const date = new Date(parsed);
  const canonical = date.toUTCString();
  if (format === 0) return value === canonical;
  const day = canonical.slice(5, 7);
  const month = canonical.slice(8, 11);
  const year = canonical.slice(12, 16);
  const time = canonical.slice(17, 25);
  if (format === 1) {
    const weekday = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][
      date.getUTCDay()
    ];
    return value === `${weekday}, ${day}-${month}-${year.slice(-2)} ${time} GMT`;
  }
  return value === `${canonical.slice(0, 3)} ${month} ${day.replace(/^0/, ' ')} ${time} ${year}`;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export class VaultChangedError extends Error {
  constructor() {
    super('The authenticated vault changed. Unlock the current vault again.');
  }
}

// A failed transport or server error may have occurred after a write committed.
export function writeOutcomeUnknown(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status === 408 || error.status >= 500;
}

async function fetchApi<T>(
  path: string,
  session: Session | null,
  input?: unknown,
  method = 'PUT',
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: input === undefined ? 'GET' : method,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'manual',
    signal,
    headers: {
      ...(session ? { [SESSION_HEADER]: session.identity } : {}),
      ...(input === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
  // Access sends a login redirect when its session expires. Do not follow it or
  // confuse it with a temporary network error while retaining an unlocked UI.
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw new ApiError(401, 'Your authenticated session ended. Reload to sign in.');
  }
  if (!response.ok) {
    const retryAfter = response.status === 429 ? response.headers.get('Retry-After') : null;
    const retrySeconds =
      retryAfter !== null && /^\d+$/.test(retryAfter) ? retryAfter.replace(/^0+(?=\d)/, '') : null;
    const retryDate = retryAfter !== null && validHttpDate(retryAfter) ? retryAfter : null;
    const message =
      response.status === 409
        ? 'A newer change exists. Your draft is preserved. Sync and review before saving again.'
        : response.status === 401
          ? 'Your authenticated session ended. Reload to sign in.'
          : response.status === 403
            ? 'Your authenticated session or vault changed. Unlock again.'
            : response.status === 429
              ? retrySeconds !== null
                ? `Too many requests. Wait ${retrySeconds} seconds before trying again.`
                : retryDate
                  ? `Too many requests. Retry after ${retryDate}.`
                  : 'Too many requests. Wait before trying again.'
              : 'The request failed. Your draft is preserved; check its status before retrying.';
    throw new ApiError(response.status, message);
  }
  // For a mutation, receiving a success status proves commit even if the
  // response body is later truncated or cannot be parsed. Callers do not need it.
  if (input !== undefined) return undefined as T;
  return response.json() as Promise<T>;
}

export async function bootstrap(): Promise<Session> {
  return sessionSchema.parse(await fetchApi<unknown>('/session', null));
}

export async function request<T>(
  session: Session,
  path: string,
  input?: unknown,
  method = 'PUT',
  signal?: AbortSignal,
): Promise<T> {
  return fetchApi<T>(path, session, input, method, signal);
}

export async function metadata(session: Session, signal?: AbortSignal): Promise<Metadata | null> {
  const result = await request<unknown>(session, '/vault', undefined, 'PUT', signal);
  return result === null ? null : metadataSchema.parse(result);
}

export async function snapshot(
  session: Session,
  vaultId: string,
  check: () => void,
  signal?: AbortSignal,
): Promise<Snapshot> {
  for (let attempt = 0; attempt < 3; attempt++) {
    check();
    const current = await metadata(session, signal);
    check();
    if (!current || current.id !== vaultId) throw new VaultChangedError();
    const items: Snapshot['items'] = [];
    let after = '';
    try {
      for (;;) {
        check();
        const page = pageSchema.parse(
          await request(
            session,
            `/vault/items?vaultId=${encodeURIComponent(vaultId)}&revision=${current.revision}&after=${encodeURIComponent(after)}`,
            undefined,
            'PUT',
            signal,
          ),
        );
        check();
        if (page.revision !== current.revision || page.items.some((item) => item.id <= after))
          throw new Error('Invalid sync page');
        items.push(...page.items);
        if (new Set(items.map((item) => item.id)).size !== items.length || items.length > MAX_ITEMS)
          throw new Error('Vault exceeds supported capacity');
        if (page.items.length < PAGE_SIZE) return { metadata: current, items };
        after = page.items.at(-1)!.id;
      }
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409 || attempt === 2) throw error;
    }
  }
  throw new Error('Vault changed during sync; retry');
}
