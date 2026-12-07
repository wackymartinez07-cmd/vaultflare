import { inspect } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

export type ToolchainLoader = () => Promise<unknown>;
export type ToolchainReporter = (message: string) => void;

function redactEnvironmentValues(message: string) {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(process.env)) {
    if (!value) continue;
    if (
      value.length >= 4 ||
      /TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE|KEY|COOKIE|NAPI_|NPM_|NODE_|PROXY/i.test(
        name,
      )
    ) {
      values.add(value);
      values.add(JSON.stringify(value).slice(1, -1));
      values.add(inspect(value, { colors: false }).slice(1, -1));
      values.add(encodeURI(value));
      values.add(encodeURIComponent(value));
    }
    if (/PROXY/i.test(name)) {
      try {
        const proxy = new URL(value);
        for (const part of [proxy.username, proxy.password]) {
          if (part) {
            values.add(part);
            values.add(decodeURIComponent(part));
          }
        }
      } catch {
        // Malformed proxy configuration is still redacted as a full value.
      }
    }
  }
  for (const value of [...values].sort((left, right) => right.length - left.length)) {
    message = message.split(value).join('[redacted]');
  }
  return message;
}

// An optional npm native package can be omitted without making npm ci fail.
// Validate installation before any test command, not by retrying failed tests.
export async function checkToolchain(
  load: ToolchainLoader = () => import('rolldown'),
  report: ToolchainReporter = console.error,
) {
  try {
    await load();
    return true;
  } catch (error) {
    report('The installed build/test toolchain could not load. No tests have been started.');
    const compatibilityNames = [
      'NAPI_RS_FORCE_WASI',
      'NAPI_RS_WASI_FLAVOR',
      'NAPI_RS_NATIVE_LIBRARY_PATH',
      'NPM_CONFIG_OMIT',
      'npm_config_omit',
      'NPM_CONFIG_OPTIONAL',
      'npm_config_optional',
      'NPM_CONFIG_CPU',
      'NPM_CONFIG_LIBC',
      'npm_config_cpu',
      'npm_config_libc',
      'NODE_OPTIONS',
      'NODE_USE_ENV_PROXY',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'no_proxy',
    ].filter((name) => process.env[name] !== undefined);
    report(
      `Platform: ${process.platform}/${process.arch}; compatibility variable names: ${compatibilityNames.join(', ') || '(none)'}`,
    );
    if (process.platform === 'linux' && process.arch === 'x64') {
      try {
        createRequire(import.meta.url).resolve('@rolldown/binding-linux-x64-gnu');
        report('The optional Linux x64 GNU native package is present.');
      } catch {
        report('The optional Linux x64 GNU native package is absent.');
      }
    }
    report(redactEnvironmentValues(inspect(error, { depth: 10, colors: false })));
    return false;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = (await checkToolchain()) ? 0 : 1;
}
