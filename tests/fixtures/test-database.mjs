const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
const reservedPorts = new Set(["5432", "55432", "55433"]);

export function requireTestDatabaseUrl({ variable = "TEST_DATABASE_URL", maintenance = true, env = process.env } = {}) {
  const url = URL.parse(env[variable] ?? "");
  const database = maintenance ? "/postgres" : "/<test-database>";
  if (!url || !["postgresql:", "postgres:"].includes(url.protocol) || !loopbackHosts.has(url.hostname) ||
      !url.port || url.port === "0" || reservedPorts.has(url.port) || url.search || url.hash ||
      (maintenance ? url.pathname !== database : !/^\/[a-z][a-z0-9_]*$/i.test(url.pathname))) {
    throw new Error(`Set ${variable} to a disposable loopback PostgreSQL ${database} database on an explicit test port (other than 5432, 55432, or 55433), without URL options.`);
  }
  return url;
}
