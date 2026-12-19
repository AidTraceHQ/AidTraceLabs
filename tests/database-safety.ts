const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1']);

function parseDatabaseUrl(value: string, name: string): URL {
  try {
    const url = new URL(value);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error();
    return url;
  } catch {
    throw new Error(`${name} must be a valid PostgreSQL URL.`);
  }
}

function normalizedHost(hostname: string): string {
  const host = hostname.toLowerCase().replace(/-pooler(?=\.)/, '');
  return loopbackHosts.has(host) ? 'localhost' : host;
}

function sameDatabase(left: URL, right: URL): boolean {
  return (
    normalizedHost(left.hostname) === normalizedHost(right.hostname) &&
    (left.port || '5432') === (right.port || '5432') &&
    left.pathname === right.pathname
  );
}

export function validateTestDatabaseEnvironment(environment: NodeJS.ProcessEnv): void {
  const testUrl = environment.TEST_DATABASE_URL;
  if (!testUrl) return;

  if (environment.TEST_DATABASE_BRANCH !== 'test') {
    throw new Error(
      'TEST_DATABASE_BRANCH must be set to "test" when TEST_DATABASE_URL is configured.',
    );
  }
  if (
    !environment.DATABASE_URL ||
    !environment.TEST_DATABASE_URL_UNPOOLED ||
    !environment.PRODUCTION_DATABASE_HOST
  ) {
    throw new Error(
      'Runtime, test-direct, and production-host settings must be configured before running DB tests.',
    );
  }

  const test = parseDatabaseUrl(testUrl, 'TEST_DATABASE_URL');
  const testDirect = parseDatabaseUrl(
    environment.TEST_DATABASE_URL_UNPOOLED,
    'TEST_DATABASE_URL_UNPOOLED',
  );
  const runtime = parseDatabaseUrl(environment.DATABASE_URL, 'DATABASE_URL');
  const productionHost = normalizedHost(environment.PRODUCTION_DATABASE_HOST);
  if (productionHost.includes('://') || /[/:@\s]/.test(productionHost)) {
    throw new Error('PRODUCTION_DATABASE_HOST must be a hostname, not a URL.');
  }
  if (
    normalizedHost(test.hostname) === productionHost ||
    normalizedHost(testDirect.hostname) === productionHost
  ) {
    throw new Error('TEST_DATABASE_URL points at the production database; refusing to run tests.');
  }
  if (
    !loopbackHosts.has(test.hostname.toLowerCase()) ||
    !loopbackHosts.has(testDirect.hostname.toLowerCase())
  ) {
    throw new Error('Database tests may only connect to a local TEST_DATABASE_URL.');
  }
  if (!sameDatabase(test, testDirect)) {
    throw new Error(
      'TEST_DATABASE_URL and TEST_DATABASE_URL_UNPOOLED must target the same database.',
    );
  }
  if (sameDatabase(test, runtime) || sameDatabase(testDirect, runtime)) {
    throw new Error(
      'TEST_DATABASE_URL points at the application DATABASE_URL; refusing to run tests.',
    );
  }
}
