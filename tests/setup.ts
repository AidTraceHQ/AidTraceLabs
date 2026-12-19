import { config } from 'dotenv';
import { validateTestDatabaseEnvironment } from './database-safety.js';

config({ path: ['.env.local', '.env'] });

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
validateTestDatabaseEnvironment(process.env);
if (testDatabaseUrl) {
  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.DATABASE_URL_UNPOOLED = process.env.TEST_DATABASE_URL_UNPOOLED;
} else {
  process.env.DATABASE_URL = 'postgresql://localhost:1/aidtrace_test';
  process.env.DATABASE_URL_UNPOOLED = process.env.DATABASE_URL;
}

process.env.SESSION_SECRET = 'vitest-session-secret-with-at-least-thirty-two-bytes';
process.env.PSEUDONYM_SECRET = 'vitest-pseudonym-secret-with-at-least-thirty-two-bytes';
process.env.PUBLIC_READ_RATE_LIMIT_MAX = '10000';
process.env.API_RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.TRUST_PROXY_HOPS = '0';
process.env.PUBLIC_APP_ORIGIN = 'http://localhost:5173';
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:5173';
process.env.DEFAULT_STELLAR_NETWORK = 'testnet';
process.env.HORIZON_TESTNET_URL = 'https://horizon-testnet.stellar.org';
process.env.HORIZON_MAINNET_URL = 'https://horizon.stellar.org';
