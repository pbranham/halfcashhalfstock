import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // public/ is source the server serves, not Vite's copy-as-is assets.
  publicDir: false,
  resolve: {
    // The browser modules import each other by URL path ('/constants.js'),
    // which the server serves from public/; tests resolve them the same way.
    alias: [
      {
        find: /^\/([\w-]+\.js)$/,
        replacement: `${fileURLToPath(new URL('./public/', import.meta.url))}$1`,
      },
    ],
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    coverage: {
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
    },
    clearMocks: true,
    restoreMocks: true,
  },
});
