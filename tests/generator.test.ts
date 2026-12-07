import { describe, expect, it, vi } from 'vitest';
import { generatePassword, type GeneratorOptions } from '../src/generator';
const options: GeneratorOptions = {
  length: 24,
  uppercase: true,
  lowercase: true,
  numbers: true,
  symbols: true,
};
describe('secure generator', () => {
  it('meets length and selected character constraints', () => {
    for (let i = 0; i < 50; i++) {
      const password = generatePassword(options);
      expect(password).toHaveLength(24);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[0-9]/);
      expect(password).toMatch(/[^A-Za-z0-9]/);
    }
  });
  it('allows a single alphabet and rejects invalid configuration', () => {
    expect(
      generatePassword({ ...options, uppercase: false, lowercase: false, symbols: false }),
    ).toMatch(/^\d{24}$/);
    expect(() =>
      generatePassword({
        ...options,
        uppercase: false,
        lowercase: false,
        symbols: false,
        numbers: false,
      }),
    ).toThrow();
    for (const length of [0, 7, 129, 8.5, NaN])
      expect(() => generatePassword({ ...options, length })).toThrow();
  });
  it('rejects out-of-range random bytes rather than applying biased modulo', () => {
    let calls = 0;
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation((value) => {
      (value as Uint8Array)[0] = calls++ === 0 ? 255 : 2;
      return value;
    });
    try {
      expect(
        generatePassword({
          ...options,
          length: 8,
          uppercase: false,
          lowercase: false,
          symbols: false,
        }),
      ).toBe('22222222');
      expect(calls).toBe(9);
    } finally {
      spy.mockRestore();
    }
  });
});
