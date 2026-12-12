import { parseIntoClientConfig } from "pg-connection-string";

/**
 * @param {string | undefined} connectionString
 * @param {boolean} verifyTls
 * @param {Record<string, string>} [requiredParameters]
 */
export function postgresConnectionOptions(connectionString, verifyTls, requiredParameters = {}) {
  if (!connectionString) return { ssl: verifyTls ? { rejectUnauthorized: true } : undefined };
  if (!verifyTls && !Object.keys(requiredParameters).length) return { connectionString };

  try {
    const url = new URL(connectionString);
    for (const [name, value] of Object.entries(requiredParameters)) url.searchParams.set(name, value);
    if (!verifyTls) return { connectionString: url.href };

    // Preserve URI certificate files while preventing node-postgres from reapplying conflicting SSL options.
    url.searchParams.set("sslmode", "verify-full");
    const config = parseIntoClientConfig(url.href);
    delete config.connectionString;
    const certificates = typeof config.ssl === "object" ? config.ssl : undefined;
    return { ...config, ssl: { ...certificates, rejectUnauthorized: true } };
  } catch {
    throw new Error("The PostgreSQL connection URL or TLS certificate configuration is invalid.");
  }
}
