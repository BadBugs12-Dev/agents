import type {
  AuthRequest,
  OAuthHelpers
} from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";

interface Env {
  OAUTH_PROVIDER: OAuthHelpers;
  OAUTH_KV: KVNamespace;
  BRIDGE_PASSWORD: string;
}

const app = new Hono<{ Bindings: Env }>();

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    };
    return entities[character] || character;
  });
}

async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right))
  ]);
  const a = new Uint8Array(leftHash);
  const b = new Uint8Array(rightHash);
  let difference = 0;
  for (let index = 0; index < a.length; index++) {
    difference |= a[index] ^ b[index];
  }
  return difference === 0;
}

function securityHeaders(headers: Headers): Headers {
  headers.set("Cache-Control", "no-store");
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
  );
  return headers;
}

app.get("/authorize", async (c) => {
  if (!c.env.BRIDGE_PASSWORD) {
    return c.text("The bridge owner has not configured BRIDGE_PASSWORD yet.", 503);
  }

  let oauthReqInfo: AuthRequest;
  try {
    oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  } catch {
    return c.text("Invalid OAuth authorization request.", 400);
  }

  const clientInfo = await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId);
  if (!clientInfo) return c.text("Invalid OAuth client.", 400);

  const nonce = crypto.randomUUID();
  await c.env.OAUTH_KV.put(
    `authorize:${nonce}`,
    JSON.stringify(oauthReqInfo),
    { expirationTtl: 600 }
  );

  const clientName = escapeHtml(clientInfo.clientName || "ChatGPT");
  const clientId = escapeHtml(clientInfo.clientId);
  const requestedScopes = escapeHtml(oauthReqInfo.scope.join(", ") || "none");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize ChatGPT to Claude</title>
<style>
body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 20px;line-height:1.5;color:#171717}
main{border:1px solid #ddd;border-radius:14px;padding:28px}
input{box-sizing:border-box;width:100%;padding:12px;border:1px solid #aaa;border-radius:8px;margin:8px 0 16px}
button{padding:12px 18px;border:0;border-radius:8px;background:#171717;color:#fff;font-weight:600;cursor:pointer}
small{color:#555;overflow-wrap:anywhere}
</style>
</head>
<body><main>
<h1>Authorize ChatGPT to Claude</h1>
<p><strong>${clientName}</strong> is requesting permission to use the Claude bridge.</p>
<p><small>Client ID: ${clientId}<br>Requested scopes: ${requestedScopes}</small></p>
<p>Enter the bridge password set by the account owner to approve this connection.</p>
<form method="POST" action="/authorize">
<input type="hidden" name="nonce" value="${nonce}">
<label for="password">Bridge password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Approve connection</button>
</form>
</main></body></html>`;

  const headers = securityHeaders(new Headers());
  headers.append(
    "Set-Cookie",
    `mcp_auth_nonce=${nonce}; HttpOnly; Secure; SameSite=Lax; Path=/authorize; Max-Age=600`
  );
  return new Response(html, { headers: { ...Object.fromEntries(headers), "content-type": "text/html; charset=utf-8" } });
});

app.post("/authorize", async (c) => {
  if (!c.env.BRIDGE_PASSWORD) {
    return c.text("The bridge owner has not configured BRIDGE_PASSWORD yet.", 503);
  }

  const ip = c.req.header("CF-Connecting-IP") || "unknown";
  const rateKey = `authorize-fail:${ip}`;
  const attempts = Number((await c.env.OAUTH_KV.get(rateKey)) || "0");
  if (attempts >= 8) {
    return c.text("Too many failed attempts. Try again in 15 minutes.", 429);
  }

  const form = await c.req.formData();
  const nonce = form.get("nonce");
  const password = form.get("password");
  const cookie = c.req.header("Cookie") || "";
  const cookieNonce = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("mcp_auth_nonce="))
    ?.slice("mcp_auth_nonce=".length);

  if (
    typeof nonce !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(nonce) ||
    cookieNonce !== nonce ||
    typeof password !== "string" ||
    password.length < 1 ||
    password.length > 256
  ) {
    return c.text("Invalid or expired authorization request.", 400);
  }

  const stored = await c.env.OAUTH_KV.get(`authorize:${nonce}`);
  if (!stored) return c.text("Authorization request expired. Return to ChatGPT and try again.", 400);

  if (!(await constantTimeEqual(password, c.env.BRIDGE_PASSWORD))) {
    await c.env.OAUTH_KV.put(rateKey, String(attempts + 1), { expirationTtl: 900 });
    return c.text("Incorrect bridge password.", 401);
  }

  await c.env.OAUTH_KV.delete(`authorize:${nonce}`);
  await c.env.OAUTH_KV.delete(rateKey);

  let oauthReqInfo: AuthRequest;
  try {
    oauthReqInfo = JSON.parse(stored) as AuthRequest;
  } catch {
    return c.text("Stored authorization request is invalid.", 400);
  }

  const client = await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId);
  if (!client) return c.text("OAuth client is no longer registered.", 400);

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: oauthReqInfo,
    userId: "velst-owner",
    metadata: {
      label: "Claude bridge access",
      clientName: client.clientName || "ChatGPT"
    },
    scope: oauthReqInfo.scope,
    props: { username: "Velst owner" }
  });

  const headers = new Headers({ Location: redirectTo });
  headers.append("Set-Cookie", "mcp_auth_nonce=; HttpOnly; Secure; SameSite=Lax; Path=/authorize; Max-Age=0");
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers });
});

app.get("/", (c) =>
  c.html(`<!doctype html><html><head><meta charset="utf-8"><title>Claude MCP Bridge</title></head>
<body><h1>Claude MCP Bridge</h1><p>OAuth-protected MCP endpoint: <code>/mcp</code></p><p>Authorization: <code>/authorize</code></p></body></html>`)
);

export { app as AuthHandler };
