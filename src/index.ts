import { AuthorizationError, CimdFetchError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./env";
import { HOW_TO_USE } from "./mcp";

export { Phone } from "./phone";

const SCOPE = "calls";

const phone = (env: Env) =>
  // Placed in North America, near the carriers, and where Gemini's API is offered.
  env.PHONE.get(env.PHONE.idFromName("phone"), { locationHint: "enam" });

async function isAccessKey(env: Env, candidate: string): Promise<boolean> {
  if (!env.ACCESS_KEY) return false;
  const digest = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return crypto.subtle.timingSafeEqual(await digest(candidate), await digest(env.ACCESS_KEY));
}

/** Ties sign-ins to the current access key, so that replacing the key also ends them. */
async function keyMark(env: Env): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`sign-in:${env.ACCESS_KEY}`));
  return Buffer.from(digest).toString("hex");
}

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle"));
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      if (!(await isAccessKey(env, String(form.get("key") ?? "").trim()))) {
        return new Response("That access key is not right. Go back and try again.", { status: 403 });
      }
      const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: "owner",
        metadata: {},
        scope: [SCOPE],
        props: { key: await keyMark(env) },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    const parsed = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(parsed);
    const consent = await oauth.beginConsent(parsed);
    consent.headers.set("Content-Type", "text/html; charset=utf-8");
    const name = escape(details.clientName);
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Let ${name} make calls</title>
<style>body{font:17px/1.5 system-ui;max-width:26rem;margin:12vh auto;padding:0 1.25rem}input,button{font:inherit;padding:.6rem;border-radius:.4rem;border:1px solid #888}input{width:100%;box-sizing:border-box;margin:.3rem 0 1rem}</style>
<h1>Let ${name} make phone calls for you?</h1>
<p>${
        details.clientDomain
          ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
          : "This app registered itself, so its name is not verified."
      } Access goes to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? "<p><strong>This gives access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>" : ""}
<form method="post"><input type="hidden" name="handle" value="${escape(consent.handle)}">
<label>Access key<input name="key" type="password" autocomplete="current-password" autofocus></label>
<button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></form></html>`,
      { headers: consent.headers },
    );
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return new Response(error.description, { status: 400 });
    if (error instanceof CimdFetchError) return new Response("This app could not be verified.", { status: 400 });
    throw error;
  }
}

/** Instructions for agents that work over plain HTTPS. It holds no secret, so it is public. */
const agentGuide = (origin: string) => `# Phone calls

${HOW_TO_USE}

You are using this over plain HTTPS, so the tools above are these requests. Send the header
\`Authorization: Bearer <access key>\` with each one.

| Tool | Request |
|---|---|
| make_call | \`POST ${origin}/api/calls\` with a JSON body |
| get_call | \`GET ${origin}/api/calls/<call_id>?wait=25\` |
| hang_up | \`POST ${origin}/api/calls/<call_id>/hangup\` |
| list_calls | \`GET ${origin}/api/calls\` |

Body of make_call: \`to\` (with country code) and \`goal\` are required. \`context\`, \`callee_name\`,
\`voicemail_message\`, \`language\` and \`max_minutes\` are optional.

\`\`\`bash
curl -s -X POST ${origin}/api/calls -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "to": "+17345550123",
  "callee_name": "Luigi'"'"'s Trattoria",
  "goal": "Book a table for 2 on Friday at 7pm. Any time from 6:30 to 8:30 is fine.",
  "context": "The booking is under the name Sam."
}'
\`\`\`

An error comes back as \`{"error": "..."}\` and says what to change.
`;

const provider = (origin: string) =>
  new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: {
      async fetch(request: Request, env: Env, ctx: ExecutionContext) {
        if ((ctx.props as { key?: string }).key !== (await keyMark(env))) {
          return new Response("The access key was replaced. Sign in again.", {
            status: 401,
            headers: {
              "www-authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            },
          });
        }
        return phone(env).fetch(request);
      },
    },
    defaultHandler: {
      async fetch(request: Request, env: Env) {
        const { pathname } = new URL(request.url);
        if (pathname === "/authorize") return authorize(request, env);
        if (pathname === "/agent.md") {
          return new Response(agentGuide(origin), { headers: { "content-type": "text/markdown; charset=utf-8" } });
        }
        if (pathname === "/") return new Response("agent-calling is running. Agents: read /agent.md\n");
        return new Response("Not found", { status: 404 });
      },
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    refreshTokenIdleTTL: 90 * 86_400,
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
    // The access key itself also works as a bearer token, for agents that only take a header.
    resolveExternalToken: async ({ token, env }) =>
      (await isAccessKey(env, token)) ? { props: { key: await keyMark(env) }, audience: `${origin}/mcp` } : null,
  });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { origin, pathname } = new URL(request.url);
    if (pathname.startsWith("/carrier/")) return phone(env).fetch(request); // Checked there, per call.
    if (pathname === "/api/calls" || pathname.startsWith("/api/calls/")) {
      const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? "";
      if (!(await isAccessKey(env, token))) {
        return Response.json({ error: "Send the header Authorization: Bearer <access key>." }, { status: 401 });
      }
      return phone(env).fetch(request);
    }
    return provider(origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
