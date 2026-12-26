import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Phone } from "./phone";

export interface Env {
  PHONE: DurableObjectNamespace<Phone>;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;

  /** The one secret that lets an agent (or you, on the consent page) use this server. */
  ACCESS_KEY: string;
  /** Who the assistant says it is calling for. */
  OWNER_NAME: string;

  GEMINI_API_KEY: string;
  GEMINI_MODEL: string;
  GEMINI_VOICE: string;

  // Set one carrier. Telnyx wins if both are present.
  TELNYX_API_KEY?: string;
  TELNYX_CONNECTION_ID?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  FROM_NUMBER: string;

  MAX_CALL_MINUTES: string;
  DAILY_CALL_LIMIT: string;
  ALLOWED_PREFIXES: string;

  // Only the tests set these, to point at stand-in servers.
  GEMINI_WS_URL?: string;
  TELNYX_API_URL?: string;
  TWILIO_API_URL?: string;
}
