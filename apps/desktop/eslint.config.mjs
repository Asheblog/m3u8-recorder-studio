// @ts-check
/**
 * Package-local ESLint flat config for `@m3u8-studio/desktop`.
 *
 * The root `eslint.config.mjs` already ignores `**\/dist/**` and
 * `**\/release/**`, but this package additionally generates `web-dist/` — a
 * byte-for-byte copy of the built Vite renderer (`apps/web/dist`). Linting
 * minified vendor bundles produces thousands of meaningless errors, so it is
 * excluded here rather than in the shared root config.
 *
 * `eslint .` picks this file up because it is the nearest config to the linted
 * files.
 */
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'web-dist/**',
      'release/**',
      'node_modules/**',
      'coverage/**',
      '**/*.d.ts',
      // CommonJS build/smoke scripts are plain Node, not part of the TS project.
      'scripts/**/*.cjs',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,mts,cts}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      'no-console': 'off',
      eqeqeq: ['error', 'smart'],
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
  },
);
