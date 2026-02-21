/**
 * OpenCode Sandbox Manager
 *
 * This entire file is a Cloudflare Worker. Workers are stateless functions that
 * run across Cloudflare's global network — every request is handled by the
 * nearest data center with no servers to manage. A Worker receives an HTTP
 * request, does some work, and returns a response.
 *
 * This Worker acts as a router and orchestrator. It doesn't run containers
 * itself — it delegates to Sandbox instances (Durable Objects backed by
 * containers) for stateful, long-running work like running OpenCode or
 * executing shell commands.
 *
 * Routing is subdomain-based. The first subdomain label is the sandbox ID:
 *   <id>.<DOMAIN>/create          -> POST: start OpenCode server
 *   <id>.<DOMAIN>/run             -> POST { command }: execStream, returns SSE
 *   <id>.<DOMAIN>/gitClone        -> POST { repo, dir? }: clone a repo
 *   <id>.<DOMAIN>/snapshot        -> POST: create backup
 *   <id>.<DOMAIN>/restore/:id     -> POST: restore backup
 *   <id>.<DOMAIN>/destroy         -> POST: stop and destroy the sandbox
 *   <id>.<DOMAIN>/*               -> proxy to OpenCode web UI
 *
 * Bare domain serves the static frontend. DOMAIN is set in wrangler.jsonc vars.
 */
import { type DirectoryBackup, getSandbox } from "@cloudflare/sandbox";
import {
  createOpencodeServer,
  proxyToOpencode,
} from "@cloudflare/sandbox/opencode";
import {
  CORS,
  errorResponse,
  getConfig,
  getSandboxIdFromHost,
  jsonResponse,
} from "./helpers";

export { Sandbox } from "@cloudflare/sandbox";

interface BackupMetadata {
  id: string;
  dir: string;
  name: string | null;
  sizeBytes: number;
  ttl: number;
  createdAt: string;
}

// The default export is the Worker's entry point. Cloudflare invokes the
// fetch() handler for every incoming HTTP request. It receives:
//   request — the incoming HTTP request
//   env     — bindings declared in wrangler.jsonc (R2 buckets, secrets, etc.)
//   ctx     — execution context with waitUntil()
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    // Simple helper method to check the subdomain
    const sandboxId = getSandboxIdFromHost(url.hostname);

    // Bare domain — serve static frontend using the ASSETS binding
    if (!sandboxId) {
      return env.ASSETS.fetch(request);
    }

    // getSandbox resolves a sandbox ID to a specific Sandbox instance.
    // Each unique ID maps to exactly one container — IE: "my-sandbox" always routes
    // to the same sandbox regardless of which Cloudflare data center handles the request.
    // The Sandbox binding is declared in wrangler.jsonc and available on env.
    const sandbox = getSandbox(env.Sandbox, sandboxId, {
      sleepAfter: "5m",
    });

    // POST /create — start the OpenCode server and return its URL
    if (request.method === "POST" && url.pathname === "/create") {
      return handleCreate(sandbox, env, sandboxId);
    }

    // POST /run — execute a command via execStream, return SSE
    if (request.method === "POST" && url.pathname === "/run") {
      return handleRun(request, sandbox);
    }

    // POST /gitClone — clone a git repo
    if (request.method === "POST" && url.pathname === "/gitClone") {
      return handleGitClone(request, sandbox);
    }

    // POST /snapshot — create a backup
    if (request.method === "POST" && url.pathname === "/snapshot") {
      return handleSnapshot(request, sandbox, env);
    }

    // POST /restore/:snapshotId — restore a backup
    const restoreMatch = url.pathname.match(/^\/restore\/([^/]+)$/);
    if (request.method === "POST" && restoreMatch) {
      return handleRestore(sandbox, env, restoreMatch[1]);
    }

    // POST /destroy — stop the container and free resources
    if (request.method === "POST" && url.pathname === "/destroy") {
      return handleDestroy(sandbox);
    }

    // Everything else: proxy to the OpenCode web UI
    const server = await createOpencodeServer(sandbox, {
      directory: "/workspace",
      config: getConfig(env),
    });
    return proxyToOpencode(request, sandbox, server);
  },
};

// ─── Create ────────────────────────────────────────────────────────

async function handleCreate(
  sandbox: ReturnType<typeof getSandbox>,
  env: Env,
  sandboxId: string,
): Promise<Response> {
  try {
    const server = await createOpencodeServer(sandbox, {
      directory: "/home/user/agents",
      config: getConfig(env),
    });
    return jsonResponse({
      sandboxId,
      opencode: `https://${sandboxId}.${env.DOMAIN}/`,
      port: server.port,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

// ─── Run (execStream → SSE) ────────────────────────────────────────

async function handleRun(
  request: Request,
  sandbox: ReturnType<typeof getSandbox>,
): Promise<Response> {
  let body: { command?: string };
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400);
  }

  const command = body.command?.trim();
  if (!command) {
    return errorResponse("Missing command", 400);
  }

  try {
    const stream = await sandbox.execStream(command);
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...CORS,
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

// ─── Git Clone ─────────────────────────────────────────────────────

async function handleGitClone(
  request: Request,
  sandbox: ReturnType<typeof getSandbox>,
): Promise<Response> {
  let body: { repo?: string; dir?: string };
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400);
  }

  const repo = body.repo?.trim();
  if (!repo) {
    return errorResponse("Missing repo", 400);
  }

  const dir = body.dir?.trim() || "/workspace";

  try {
    const result = await sandbox.exec(`git clone --depth 1 ${repo} ${dir}`);
    return jsonResponse({
      success: result.success,
      dir,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

// ─── Snapshot ──────────────────────────────────────────────────────

async function handleSnapshot(
  request: Request,
  sandbox: ReturnType<typeof getSandbox>,
  env: Env,
): Promise<Response> {
  let body: { dir?: string } = {};
  try {
    body = await request.json();
  } catch {
    // no body is fine — use defaults
  }

  const dir = body.dir?.trim() || "/workspace";

  try {
    const backup = await sandbox.createBackup({
      dir,
      name: `snapshot-${Date.now()}`,
      ttl: 24 * 60 * 60,
    });
    return jsonResponse({ id: backup.id, dir: backup.dir });
  } catch (error) {
    return errorResponse(error);
  }
}

// ─── Restore ───────────────────────────────────────────────────────

async function handleRestore(
  sandbox: ReturnType<typeof getSandbox>,
  env: Env,
  snapshotId: string,
): Promise<Response> {
  try {
    const metaKey = `backups/${snapshotId}/meta.json`;
    const metaObj = await env.BACKUP_BUCKET.get(metaKey);
    if (!metaObj) {
      return errorResponse("Snapshot not found", 404);
    }

    const meta = await metaObj.json<BackupMetadata>();
    const backup: DirectoryBackup = { id: meta.id, dir: meta.dir };
    const result = await sandbox.restoreBackup(backup);

    return jsonResponse({
      success: result.success,
      id: result.id,
      dir: result.dir,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

// ─── Destroy ───────────────────────────────────────────────────────

async function handleDestroy(
  sandbox: ReturnType<typeof getSandbox>,
): Promise<Response> {
  try {
    await sandbox.destroy();
    return jsonResponse({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}
