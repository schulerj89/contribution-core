// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/playwright-report/**',
      'bench/results/**',
      // Generated Pages bundle: built app output plus a copy of site/.
      'dist-pages/**',
      '**/test-results/**',
    ],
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
    // `serve-pages.mjs` is a static server; the others shell out to git/pnpm.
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
  {
    // The benchmark driver: a Node script that also contains browser code, in
    // the `page.evaluate()` callbacks Playwright serializes and runs inside
    // Chromium. Both sets of globals are genuinely in scope here, in different
    // frames of the same file.
    files: ['bench/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        AbortSignal: 'readonly',
        setTimeout: 'readonly',
        // Evaluated in the page, not in Node.
        window: 'readonly',
        navigator: 'readonly',
        document: 'readonly',
      },
    },
    rules: { 'no-console': 'off' },
  },
);
