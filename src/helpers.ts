import type { Config } from "@opencode-ai/sdk/v2";

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export function jsonResponse(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: CORS });
}

export function errorResponse(error: unknown, status = 500): Response {
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : "Unknown error";
  return jsonResponse({ error: message }, status);
}

export const getConfig = (env: Env): Config => ({
  provider: {
    anthropic: {
      options: {
        apiKey: env.ANTHROPIC_API_KEY,
      },
    },
  },
});

/**
 * Extract the sandbox ID from the subdomain.
 * Returns null for bare domains or localhost.
 */
export function getSandboxIdFromHost(hostname: string): string | null {
  const host = hostname.split(":")[0];
  if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0") {
    return null;
  }
  const parts = host.split(".");
  if (parts.length < 3) return null;
  return parts[0];
}
