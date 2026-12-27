import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dist-electron/**',
      '**/app-bundle/**',
      '**/release/**',
      'data/**',
      '.agent-office/**',
      'apps/web/public/**',
      'apps/server/a/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'warn',
    },
    rules: {
      // Existing code uses `any` at JSON / CLI protocol boundaries; tracked as debt, not a blocker.
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
        },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    files: [
      'apps/server/**/*.{ts,js,mjs,cjs}',
      'apps/desktop/**/*.{ts,js,mjs,cjs}',
      'packages/orchestrator-mcp/**/*.{ts,js,mjs,cjs}',
      'integrations/**/*.{ts,js,mjs,cjs}',
      'tests/**/*.{js,mjs,cjs}',
      '*.{js,mjs,cjs}',
    ],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    files: ['tests/**/*.{js,mjs,cjs}'],
    rules: {
      // Tests load compiled CommonJS server output through createRequire.
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    files: ['tests/e2e/*.mjs', 'tests/desktop/*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    ...reactHooks.configs.flat['recommended-latest'],
    languageOptions: {
      globals: { ...globals.browser },
    },
    rules: {
      ...reactHooks.configs.flat['recommended-latest'].rules,
      // React Compiler advisory; existing data-loading effects reset state synchronously by design.
      'react-hooks/set-state-in-effect': 'warn',
    },
  },
);
