// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/playwright-report/**', 'bench/results/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // Layering is enforced structurally by scripts/check-boundaries.mjs; this
    // rule catches the same mistake earlier, in the editor.
    files: ['packages/core/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'window', message: 'core is platform-neutral (docs/ARCHITECTURE.md §1)' },
        { name: 'document', message: 'core is platform-neutral (docs/ARCHITECTURE.md §1)' },
        { name: 'fetch', message: 'core performs no I/O (docs/ARCHITECTURE.md §1)' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.name='Date'][property.name='now']",
          message: 'core owns no clock — pass timestamps in so apply() stays pure.',
        },
        {
          selector: "MemberExpression[object.name='Math'][property.name='random']",
          message: 'core owns no randomness — ids are minted by the caller so replay is deterministic.',
        },
      ],
    },
  },
  {
    // Node scripts. Declared explicitly rather than pulling in `globals`, to
    // keep the boundary checker runnable with zero dependencies.
    files: ['scripts/**/*.mjs', '**/*.config.ts', '**/*.config.js'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        URL: 'readonly',
        __dirname: 'readonly',
      },
    },
    rules: { 'no-console': 'off' },
  },
);
