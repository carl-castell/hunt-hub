import { configDefaults, defineConfig } from 'vitest/config';
import path from 'path';

const alias = { '@': path.resolve('./src') };

export default defineConfig({
  resolve: { alias },
  test: {
    globals: true,
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/tests/**', 'src/db/**', 'src/types/**', 'src/workers/**', 'src/qgis/controller.ts', 'src/index.ts', 'src/app.ts'],
    },
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          globals: true,
          environment: 'node',
          // Unit tests sit next to the code they test (foo.ts + foo.test.ts).
          // src/tests/ holds the suites that need a database or a worker thread.
          include: ['src/**/*.test.ts'],
          exclude: [...configDefaults.exclude, 'src/tests/**'],
          setupFiles: ['src/tests/setup.unit.ts'],
          env: {
            MAIL_PROVIDER: 'local',
            NODE_ENV: 'test',
            DB_PROVIDER: 'local',
            LOCAL_DATABASE_URL: 'postgresql://app:app@localhost:5434/appdb_test',
          },
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'integration',
          globals: true,
          environment: 'node',
          include: ['src/tests/integration/**/*.test.ts'],
          globalSetup: ['src/tests/global-setup.integration.ts'],
          fileParallelism: false,
          env: {
            MAIL_PROVIDER: 'local',
            DB_PROVIDER: 'local',
            LOCAL_DATABASE_URL: 'postgresql://app:app@localhost:5434/appdb_test',
            SKIP_TOTP: 'true',
          },
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'e2e',
          globals: true,
          environment: 'node',
          include: ['src/tests/e2e/**/*.test.ts'],
          globalSetup: ['src/tests/global-setup.integration.ts'],
          fileParallelism: false,
          env: {
            MAIL_PROVIDER: 'local',
            DB_PROVIDER: 'local',
            LOCAL_DATABASE_URL: 'postgresql://app:app@localhost:5434/appdb_test',
          },
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'workers',
          globals: true,
          environment: 'node',
          include: ['src/tests/workers/**/*.test.ts'],
          testTimeout: 15000,
          env: {
            MAIL_PROVIDER: 'local',
            NODE_ENV: 'test',
          },
        },
      },
    ],
  },
});
