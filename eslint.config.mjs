import js from '@eslint/js';
import eslintPluginPrettier from 'eslint-plugin-prettier/recommended';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';
import nextPlugin from '@next/eslint-plugin-next';

export default tseslint.config(
  // Depth-independent on purpose. Flat-config `ignores` are resolved relative to this
  // file's directory, so bare "dist"/".next" would only match <repo root>/dist and leave
  // each workspace's own compiled output lintable.
  {
    ignores: [
      '**/dist/**',
      '**/build/**',
      '**/.next/**',
      '**/out/**',
      '**/coverage/**',
      '**/next-env.d.ts',
      // electron-builder's output (apps/desktop/release/) — staged node_modules, a copied
      // Node runtime, and whatever installed-extension bundles a packaged test run
      // downloaded. All generated, none of it hand-written. `.gitignore` already excludes
      // it from commits, but ESLint's flat config doesn't read .gitignore on its own.
      '**/release/**',
      // The packaging step's staged copy of the app, with the minified OCR engine in it.
      '**/staging/**',
      '**/staging-*/**',
      'apps/desktop/release-plan-validation/**',
      'apps/desktop/.node-runtime-cache/**',
      // Runtime data downloaded by the server (installed extensions, Suwayomi/FlareSolverr
      // engines, local models, backups) — third-party runtime artifacts, not repo source.
      '**/data/installed-extensions/**',
      'apps/server/data/**',
      // The OCR engine and its model, copied out of node_modules by
      // apps/web/scripts/copy-ocr-assets.mjs: minified third-party code, gitignored.
      'apps/web/public/ocr/**',
    ],
  },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      // Version 7's recommended set adds the React Compiler rules, which this code wasn't
      // written against. These two are what version 5 recommended.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
  // Next's lint rules, scoped to apps/web because only it is a Next app. Registering the
  // plugin is also what lets `@next/next/...` disable comments there resolve to known rules.
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    plugins: { '@next/next': nextPlugin },
    // Without this the plugin looks for a pages/ directory at the repo root and warns
    // that it cannot find one. apps/web is the Next project, and it is App Router only.
    settings: { next: { rootDir: 'apps/web' } },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
      // Pages Router only — there is no pages/ directory to validate links against.
      '@next/next/no-html-link-for-pages': 'off',
    },
  },
  {
    files: ['apps/web/src/**/*.tsx'],
    rules: {
      // A <button> with no type submits any form around it.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "JSXOpeningElement[name.name='button']:not(:has(JSXAttribute[name.name='type'])):not(:has(JSXSpreadAttribute))",
          message: 'Give <button> an explicit type.',
        },
      ],
    },
  },
  // react-refresh/only-export-components asks a file to export components and nothing
  // else. Two places in this app cannot satisfy that, and neither is a defect:
  //
  // - App Router route files. `metadata`, `viewport` and `generateMetadata` are exports
  //   Next.js requires next to the default component; there is nowhere else to put them.
  // - components/ui/** is vendored shadcn/ui, where a component ships alongside its
  //   `cva` variants by design. Rewriting generated files to satisfy a dev-server hint
  //   would just be undone by the next `npx shadcn add`.
  {
    files: ['apps/web/src/app/**/*.tsx', 'apps/web/src/components/ui/**/*.tsx'],
    rules: { 'react-refresh/only-export-components': 'off' },
  },
  eslintPluginPrettier,
);
