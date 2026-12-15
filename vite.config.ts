import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defineConfig } from 'vite';

const require = createRequire(import.meta.url);
const tscBin = join(
  dirname(require.resolve('typescript/package.json')),
  'bin/tsc',
);

export default defineConfig(({ mode }) => ({
  build: {
    target: 'es2023',
    lib: {
      entry: 'src/index.ts',
      formats: ['es'],
      fileName: () => 'index.js',
    },
    rolldownOptions: {
      external: ['ws'],
      output: { minify: { mangle: false, compress: true, codegen: true } },
    },
  },
  plugins: [
    {
      name: 'prepare-package',
      generateBundle(_, bundle) {
        const entry = bundle['index.js'];
        if (mode === 'analyze' && entry?.type === 'chunk') {
          console.table(
            Object.entries(entry.modules).map(([module, info]) => ({
              module,
              renderedLength: info.renderedLength,
            })),
          );
        }
      },
      writeBundle() {
        execFileSync(
          process.execPath,
          [tscBin, '--noEmit', 'false', '--emitDeclarationOnly'],
          { stdio: 'inherit' },
        );
        copyFileSync('README.md', 'dist/README.md');
        execFileSync(
          process.execPath,
          ['scripts/release/write-dist-package.mjs'],
          { stdio: 'inherit' },
        );
      },
    },
  ],
}));
