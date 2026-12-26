// Asks for your keys, checks them, deploys the Worker, and prints what to paste into your agent.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const FILE = ".dev.vars"; // Git-ignored. Kept so that you can run this again without retyping.
const saved = existsSync(FILE)
  ? Object.fromEntries(readFileSync(FILE, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), JSON.parse(l.slice(l.indexOf("=") + 1))]))
  : {};

const terminal = createInterface({ input: process.stdin, output: process.stdout });
const ask = async (question, fallback) =>
  (await terminal.question(`${question}${fallback ? " [Enter keeps the saved one]" : ""}: `)).trim() || fallback || ask(question);

async function api(name, url, init = {}) {
  const response = await fetch(url, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${name} answered ${response.status}: ${JSON.stringify(data.errors ?? data.error ?? data)}`);
  return data;
}

async function gemini() {
  console.log("\nVoice: get a free Gemini key at https://aistudio.google.com/apikey");
  const key = await ask("Gemini API key", saved.GEMINI_API_KEY);
  await api("Google", "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { headers: { "x-goog-api-key": key } });
  return { GEMINI_API_KEY: key };
}

async function telnyx() {
  console.log("\nTelnyx: buy one number at https://portal.telnyx.com, then create a key under API Keys.");
  const key = await ask("Telnyx API key", saved.TELNYX_API_KEY);
  const call = (path, body) =>
    api("Telnyx", `https://api.telnyx.com/v2${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });

  const numbers = (await call("/phone_numbers?filter[status]=active")).data;
  if (!numbers.length) throw new Error("This Telnyx account has no active number yet. Buy one, then run setup again.");
  const from = numbers[0].phone_number;

  const name = "agent-calling";
  const profiles = (await call("/outbound_voice_profiles?page[size]=250")).data;
  const profile =
    profiles.find((p) => p.name === name) ??
    profiles[0] ??
    (await call("/outbound_voice_profiles", {
      name,
      whitelisted_destinations: ["US", "CA"],
      daily_spend_limit: "5.00",
      daily_spend_limit_enabled: true,
    })).data;
  const apps = (await call("/call_control_applications?page[size]=250")).data;
  const app =
    apps.find((a) => a.application_name === name) ??
    (
      await call("/call_control_applications", {
        application_name: name,
        webhook_event_url: "https://example.com/unused", // Every call sets its own.
        webhook_api_version: "2",
        outbound: { outbound_voice_profile_id: profile.id },
      })
    ).data;
  console.log(`Calls will come from ${from}.`);
  return { TELNYX_API_KEY: key, TELNYX_CONNECTION_ID: String(app.id), FROM_NUMBER: from };
}

async function twilio() {
  console.log("\nTwilio: the free trial blocks live audio, so the account must be upgraded.");
  const sid = await ask("Account SID", saved.TWILIO_ACCOUNT_SID);
  const token = await ask("Auth token", saved.TWILIO_AUTH_TOKEN);
  const headers = { authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}` };
  const base = `https://api.twilio.com/2010-04-01/Accounts/${sid}`;
  if ((await api("Twilio", `${base}.json`, { headers })).type === "Trial") {
    throw new Error("This is a trial account. Upgrade it, then run setup again.");
  }
  const numbers = (await api("Twilio", `${base}/IncomingPhoneNumbers.json`, { headers })).incoming_phone_numbers;
  const from = numbers[0]?.phone_number ?? (await ask("No Twilio number found. Verified caller ID to call from (+1...)"));
  console.log(`Calls will come from ${from}.`);
  return { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, FROM_NUMBER: from };
}

function wrangler(args, options = {}) {
  const result = spawnSync("npx", ["wrangler", ...args], { stdio: ["inherit", "pipe", "inherit"], encoding: "utf8", shell: process.platform === "win32", ...options });
  process.stdout.write(result.stdout ?? "");
  if (result.status !== 0) throw new Error(`wrangler ${args[0]} failed.`);
  return result.stdout;
}

try {
  const owner = await ask("Your name, as the caller should say it", saved.OWNER_NAME);
  const voice = await gemini();
  const choice = await ask("\nPhone carrier: 1 for Telnyx (cheaper), 2 for Twilio", saved.TWILIO_ACCOUNT_SID ? "2" : saved.TELNYX_API_KEY ? "1" : undefined);
  const carrier = choice === "2" ? await twilio() : await telnyx();
  const secrets = {
    ACCESS_KEY: process.argv.includes("--new-key") || !saved.ACCESS_KEY ? randomBytes(32).toString("base64url") : saved.ACCESS_KEY,
    OWNER_NAME: owner,
    ...voice,
    ...carrier,
  };
  writeFileSync(FILE, Object.entries(secrets).map(([k, v]) => `${k}=${JSON.stringify(v)}\n`).join(""), { mode: 0o600 });

  console.log("\nDeploying to Cloudflare. A browser window opens if you are not signed in.");
  const file = ".secrets.json";
  writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
  let output;
  try {
    output = wrangler(["deploy", "--secrets-file", file]);
  } finally {
    rmSync(file, { force: true });
  }
  const url = output.match(/https:\/\/[^\s]+\.workers\.dev/)?.[0];
  if (!url) throw new Error("The Worker is deployed, but Wrangler did not print its address. Find it in the Cloudflare dashboard.");
  writeFileSync(FILE, `${readFileSync(FILE, "utf8")}URL=${JSON.stringify(url)}\n`, { mode: 0o600 });

  console.log(`
Done. First, let it call you:

  npm run call -- <your mobile number> "Ask how my day is going, then say goodbye"

Then connect your agent. Try the first way, and use the second if it can't add a server.

1. Add the server in your agent's settings, or send it this message. When a page opens, enter the access key there:

   Add this MCP server: ${url}/mcp (streamable HTTP with OAuth). Use it whenever a request needs a phone call.

   Access key: ${secrets.ACCESS_KEY}

2. Or save the access key in your agent's password store as "agent-calling key", then send:

   You can make phone calls for me. Read ${url}/agent.md and follow it whenever a request needs a call. The access key is saved as "agent-calling key".

Anyone with the access key can make calls on your account. \`npm run setup -- --new-key\` replaces it.`);
} catch (error) {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
} finally {
  terminal.close();
}
