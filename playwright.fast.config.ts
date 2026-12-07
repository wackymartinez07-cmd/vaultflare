import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

const desktopProject = baseConfig.projects?.find((project) => project.name === 'desktop-chromium');
if (!desktopProject)
  throw new Error('The desktop-chromium project is missing from playwright.config.ts');

// Use a single config object: defineConfig's multi-config merge retains unmatched projects.
export default defineConfig({
  ...baseConfig,
  testDir: './tests/browser-fast',
  projects: [desktopProject],
});
