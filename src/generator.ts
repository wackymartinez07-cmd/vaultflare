export type GeneratorOptions = {
  length: number;
  uppercase: boolean;
  lowercase: boolean;
  numbers: boolean;
  symbols: boolean;
};
const alphabets = {
  uppercase: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  lowercase: 'abcdefghijklmnopqrstuvwxyz',
  numbers: '0123456789',
  symbols: '!@#$%^&*()-_=+[]{};:,.?',
};
function index(max: number): number {
  const limit = Math.floor(256 / max) * max;
  const byte = new Uint8Array(1);
  do {
    crypto.getRandomValues(byte);
  } while (byte[0] >= limit);
  return byte[0] % max;
}
export function generatePassword(options: GeneratorOptions): string {
  if (!Number.isInteger(options.length) || options.length < 8 || options.length > 128)
    throw new Error('Length must be 8–128');
  const selected = Object.entries(alphabets)
    .filter(([name]) => options[name as keyof typeof alphabets])
    .map(([, value]) => value);
  if (!selected.length) throw new Error('Select a character group');
  const pool = selected.join('');
  // Uniform rejection sampling over the complete valid-password space.
  // No modulo bias, forced-position pattern, or predictable shuffle.
  for (;;) {
    const password = Array.from({ length: options.length }, () => pool[index(pool.length)]).join(
      '',
    );
    if (selected.every((group) => [...password].some((char) => group.includes(char))))
      return password;
  }
}
