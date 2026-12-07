import { describe, expect, it, vi } from 'vitest';
import { checkToolchain } from '../scripts/check-toolchain.ts';

describe('CI toolchain readiness', () => {
  it('loads the toolchain once and is silent when ready', async () => {
    const load = vi.fn(async () => ({}));
    const report = vi.fn<(message: string) => void>();
    expect(await checkToolchain(load, report)).toBe(true);
    expect(load).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it('preserves nested native-load causes without retrying the loader or starting tests', async () => {
    const cause = new Error('The required platform binding is absent');
    const failure = new Error('Fallback binding unavailable', { cause });
    const load = vi.fn(async () => {
      throw failure;
    });
    const report = vi.fn<(message: string) => void>();
    expect(await checkToolchain(load, report)).toBe(false);
    expect(load).toHaveBeenCalledOnce();
    const diagnostics = report.mock.calls.map(([message]) => message).join('\n');
    expect(diagnostics).toContain('No tests have been started');
    expect(diagnostics).toContain('Fallback binding unavailable');
    expect(diagnostics).toContain('The required platform binding is absent');
  });

  it('reports compatibility-variable names without exposing their values', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://private-user:private-password@proxy.invalid');
    const report = vi.fn<(message: string) => void>();
    try {
      expect(
        await checkToolchain(async () => {
          throw new Error('binding absent');
        }, report),
      ).toBe(false);
      const diagnostics = report.mock.calls.map(([message]) => message).join('\n');
      expect(diagnostics).toContain('HTTPS_PROXY');
      expect(diagnostics).not.toContain('private-user');
      expect(diagnostics).not.toContain('private-password');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('redacts configuration values and proxy credentials inside nested loader errors', async () => {
    const flavor = 'private-wasi-flavor-value';
    vi.stubEnv('NAPI_RS_WASI_FLAVOR', flavor);
    vi.stubEnv('HTTPS_PROXY', 'http://private-user:private-password@proxy.invalid');
    const report = vi.fn<(message: string) => void>();
    try {
      const load = async () => {
        throw new Error(`Unsupported WASI flavor "${flavor}"`, {
          cause: new Error('Native lookup failed for private-user with private-password'),
        });
      };
      expect(await checkToolchain(load, report)).toBe(false);
      const diagnostics = report.mock.calls.map(([message]) => message).join('\n');
      expect(diagnostics).toContain('Unsupported WASI flavor');
      expect(diagnostics).toContain('Native lookup failed');
      expect(diagnostics).toContain('[redacted]');
      for (const value of [flavor, 'private-user', 'private-password']) {
        expect(diagnostics).not.toContain(value);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
