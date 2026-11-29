import { defineConfig } from 'drizzle-kit';

// Generation/checking is offline. No credentials and no automatic schema push.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/infrastructure/database/schema.ts',
  out: './drizzle',
  strict: true,
  verbose: false,
});
