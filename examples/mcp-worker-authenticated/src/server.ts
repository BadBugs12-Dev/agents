import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { AuthHandler } from "./auth-handler";

interface AppEnv extends Env {
  ANTHROPIC_API_KEY: string;
  BRIDGE_PASSWORD: string;
  ANTHROPIC_MODEL?: string;
}

function createServer() {
  const server = new McpServer({
    name: "ChatGPT to Claude",
    version: "1.0.0"
  });

  server.registerTool(
    "ask_claude",
    {
      description:
        "Send a question to Anthropic Claude and return Claude's response. Use this when the user explicitly asks to ask Claude or wants an independent Claude opinion.",
      inputSchema: {
        question: z.string().min(1).max(20000).describe("The exact question to send to Claude.")
      }
    },
    async ({ question }) => {
      const appEnv = env as unknown as AppEnv;

      if (!appEnv.ANTHROPIC_API_KEY) {
        return {
          isError: true,
          content: [{ type: "text", text: "Claude is not configured yet: the ANTHROPIC_API_KEY secret is missing." }]
        };
      }

      let response: Response;
      try {
        response = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": appEnv.ANTHROPIC_API_KEY,
            "anthropic-version": "2023-06-01"
          },
          body: JSON.stringify({
            model: appEnv.ANTHROPIC_MODEL || "claude-sonnet-5-5",
            max_tokens: 3072,
            system:
              "You are Claude, answering a question relayed from a user through an MCP connection. Answer the question directly and honestly. Do not claim to be ChatGPT. If uncertain, say so. The user wants your actual answer, not a summary of what another assistant might say.",
            messages: [{ role: "user", content: question }]
          }),
          signal: AbortSignal.timeout(60000)
        });
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Could not reach the Claude API. Check the Worker network request and try again." }]
        };
      }

      const payload = (await response.json().catch(() => ({}))) as {
        content?: Array<{ type?: string; text?: string }>;
        error?: { message?: string };
      };

      if (!response.ok) {
        const message = payload.error?.message || `Anthropic API returned HTTP ${response.status}.`;
        return {
          isError: true,
          content: [{ type: "text", text: `Claude API error: ${message}` }]
        };
      }

      const answer = (payload.content || [])
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n\n")
        .trim();

      if (!answer) {
        return {
          isError: true,
          content: [{ type: "text", text: "Claude returned no text response." }]
        };
      }

      return {
        content: [{ type: "text", text: answer }]
      };
    }
  );

  server.registerTool(
    "whoami",
    {
      description: "Check which ChatGPT client is authorized to use this Claude bridge."
    },
    async (context) => {
      const auth = getMcpAuthContext();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                username: auth?.props?.username,
                clientId: context.http?.authInfo?.clientId,
                scopes: context.http?.authInfo?.scopes
              },
              null,
              2
            )
          }
        ]
      };
    }
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer);

const oauthProvider = new OAuthProvider<Env>({
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  apiRoute: "/mcp",
  apiHandler: {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      return mcpHandler(request, env, ctx);
    }
  },
  defaultHandler: {
    async fetch(request: Request, env: Env, ctx: ExecutionContext) {
      return AuthHandler.fetch(
        request,
        env as unknown as Record<string, unknown>,
        ctx
      );
    }
  },
  resourceMetadata: { resource: env.MCP_RESOURCE }
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const origin = new URL(request.url).origin;
    if (origin !== new URL(env.MCP_RESOURCE).origin) {
      return new Response(
        `MCP_RESOURCE is ${env.MCP_RESOURCE}, but this Worker is served from ${origin}. Update MCP_RESOURCE to ${origin}/mcp and redeploy.`,
        { status: 500 }
      );
    }
    return oauthProvider.fetch(request, env, ctx);
  }
} satisfies ExportedHandler<Env>;
