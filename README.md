# agent-calling

Lets AI agents make real phone calls as part of any request. "Get me a table at Luigi's on Friday" becomes a call,
a conversation, and a result with a transcript. It is built for any agent that speaks MCP or can make web requests,
such as Instinct, Muse or Claude.

Status: new. The automated tests pass against stand-ins for the phone and voice services, but it has not yet been
proven on live calls or with each of these agents. It is an independent project, not affiliated with any of them.

```
your agent --MCP or HTTPS--> your Cloudflare Worker --dials--> Telnyx or Twilio --> the phone
                                       |                            |
                                       +--------- live audio -------+
                                       |
                                 Gemini Live (listens, thinks, speaks)
```

## What it costs

| Part | Price (checked December 2026) |
|---|---|
| Cloudflare Workers | $0 on the free plan |
| Gemini Live | $0 on the free tier. Paid: about $0.02 a minute |
| Telnyx | about $0.0105 a minute, plus $1 a month for a number |
| Twilio, instead of Telnyx | about $0.0184 a minute, plus $1.15 a month |

Fifty 3-minute calls a month come to about $2.60 on Telnyx.

- On Gemini's free tier, Google may use what is said on calls to improve its products. Turn on billing for the key
  to stop that.
- A new Telnyx account gets $5 of credit but can only call the mobile number you verified. That is enough to
  try this on yourself. Calling anyone else needs the Paid level, and Telnyx reviews you before granting it.
  Telnyx allows 10 calls an hour and 100 a day at that level, and says it may add its own "automated call" notice
  to machine-made speech.
- Twilio's free trial blocks live audio, so a Twilio account must be upgraded first.

## Set up

You need Node 22 or newer and three accounts:

1. **Cloudflare**, free: <https://dash.cloudflare.com/sign-up>
2. **Google AI Studio**, free: create a key at <https://aistudio.google.com/apikey>
3. **Telnyx**: <https://portal.telnyx.com>. Verify your mobile, buy one US number, and create an API key.

Then:

```bash
git clone https://github.com/niravjaiswal/agent-calling
cd agent-calling
npm install
npm run setup
npm run call -- +1YOURMOBILE "Ask how my day is going, then say goodbye"
```

`setup` checks the keys, creates what it needs in Telnyx with a $5 daily spending limit, deploys the Worker, and
prints what to send your agent. Run it again any time to change something.

## Connect your agent

**With MCP.** Add `https://<your worker>/mcp` as a remote server (streamable HTTP). With OAuth, the agent sends you
to a page on your Worker, where you enter the access key that `setup` printed. Agents that take a header instead
use `Authorization: Bearer <access key>`.

**Without MCP.** Save the access key in your agent's password store as "agent-calling key", then send:

> You can make phone calls for me. Read `https://<your worker>/agent.md` and follow it whenever a request needs a
> call. The access key is saved as "agent-calling key".

**Instinct** publishes no instructions for adding a server. Other vendors report that asking it in a message works,
so try this, and fall back to the way without MCP, keeping the key in Instinct's Vault:

> Add this MCP server: `https://<your worker>/mcp` (streamable HTTP with OAuth). Use it whenever a request needs a phone call.

Anyone with the access key can make calls on your account. `npm run setup -- --new-key` replaces it and signs out
every agent.

## What it does on a call

- It says it is an AI assistant calling for you and that it is taking notes.
- It works through phone menus, waits on hold, and stops talking when interrupted.
- It leaves a voicemail only if the agent gave it a message.
- It only states facts the agent passed on. It won't give card, bank or ID numbers, or agree to costs outside the task.

## Limits you can change

In `wrangler.jsonc`, followed by `npm run deploy`:

| Setting | Default | |
|---|---|---|
| `MAX_CALL_MINUTES` | 10 | Longest call |
| `DAILY_CALL_LIMIT` | 20 | Calls in any 24 hours |
| `ALLOWED_PREFIXES` | `+1` | `+1` means the US and Canada. `+1,+44` adds the UK |
| `GEMINI_VOICE` | `Kore` | Any Gemini voice |
| `GEMINI_MODEL` | `gemini-4-live` | Any Live API model |

Emergency, premium-rate and Caribbean `+1` numbers are always refused. At most two calls run at once, and a
repeated request does not ring anyone twice. Call records are deleted after 30 days.

## Before you call people

US law treats AI voices as artificial voices. Calls to someone's mobile or home generally need their consent first,
and some states require consent to record a conversation. This server keeps a transcript and no audio. Use it for calls you
would make yourself, not for sales or bulk calling. This is not legal advice.

## If something goes wrong

| What you see | Why |
|---|---|
| `Telnyx refused the request (403)` | The account can only call your verified number until it is upgraded |
| `The voice model refused the connection` | Wrong Gemini key, or the free tier's limit is reached. Nobody was called |
| `failed`, "User location is not supported" | Cloudflare ran the Worker outside Gemini's regions. Deploy again under a new `name` |
| Anything else | `npx wrangler tail` shows live logs |

## Development

`npm test` runs the Worker locally against stand-ins for Gemini, Telnyx and Twilio. No keys are needed and nobody is called.

## License

[MIT](LICENSE)
