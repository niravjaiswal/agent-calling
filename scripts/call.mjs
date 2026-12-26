// Makes one call from the terminal: npm run call -- +17345550123 "What to achieve" ["Facts it may use"]
import { readFileSync } from "node:fs";

const env = Object.fromEntries(
  readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), JSON.parse(l.slice(l.indexOf("=") + 1))]),
);
const [to, goal, context] = process.argv.slice(2);
if (!to || !goal) {
  console.error('Usage: npm run call -- +17345550123 "What to achieve" ["Facts it may use"]');
  process.exit(1);
}

const request = async (path, body) => {
  const response = await fetch(`${env.URL}/api/calls${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${env.ACCESS_KEY}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const result = await response.json();
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  return result;
};

let call = await request("", { to, goal, context });
while (["dialing", "in_progress"].includes(call.status)) {
  console.log(`${call.status}...`);
  call = await request(`/${call.call_id}?wait=25`);
}
console.log(JSON.stringify(call, null, 2));
