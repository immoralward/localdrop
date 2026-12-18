export interface ServerConfig {
  host: string;
  port: number;
  sessionTtlMs: number;
  cleanupIntervalMs: number;
  maxSessions: number;
  maxPayloadBytes: number;
  rateLimitWindowMs: number;
  rateLimitMaxMessages: number;
  rateLimitMaxLookups: number;
  allowedOrigins: string[];
  tlsCertPath?: string;
  tlsKeyPath?: string;
  staticDir?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = Number.parseInt(env.PORT ?? '8787', 10);
  const sessionTtlMs = Number.parseInt(env.SESSION_TTL_MS ?? String(15 * 60 * 1000), 10);
  const cleanupIntervalMs = Number.parseInt(env.CLEANUP_INTERVAL_MS ?? '30000', 10);
  const maxSessions = Number.parseInt(env.MAX_SESSIONS ?? '2000', 10);
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    host: env.HOST ?? '0.0.0.0',
    port: Number.isFinite(port) && port > 0 ? port : 8787,
    sessionTtlMs: Number.isFinite(sessionTtlMs) && sessionTtlMs >= 5000 ? sessionTtlMs : 900_000,
    cleanupIntervalMs:
      Number.isFinite(cleanupIntervalMs) && cleanupIntervalMs >= 1000 ? cleanupIntervalMs : 30_000,
    maxSessions: Number.isFinite(maxSessions) && maxSessions >= 10 ? maxSessions : 2000,
    maxPayloadBytes: 256 * 1024, // 256 KiB: SDP + ICE only, never file data
    rateLimitWindowMs: 10_000,
    rateLimitMaxMessages: 160, // generous for ICE candidate bursts
    rateLimitMaxLookups: 15, // strict brute-force protection for 6-char manual codes
    allowedOrigins,
    tlsCertPath: env.TLS_CERT_PATH || undefined,
    tlsKeyPath: env.TLS_KEY_PATH || undefined,
    staticDir: env.STATIC_DIR || undefined,
  };
}
