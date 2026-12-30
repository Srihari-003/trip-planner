// Conversational trip planner. Run: npm i @anthropic-ai/sdk tsx && ANTHROPIC_API_KEY=... npx tsx trip-bot.ts
import Anthropic from "@anthropic-ai/sdk";
import * as readline from "node:readline/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const client = new Anthropic();
const MODEL = process.env.MODEL ?? "claude-sonnet-5-5";
const STATE = "trip-state.json";   // chat history, so you can resume
const PROFILE = "trip-profile.json"; // collected trip details

const SYSTEM = `You are a friendly, practical trip-planning assistant for Indian travellers.

HOW TO BEHAVE
- Talk like a helpful human travel agent. Short messages. ONE question at a time.
- Collect what you need step by step: origin, destination, dates (and flexibility), number of travellers,
  budget, priorities (cheapest / fastest / comfort / hygiene), must-have flight or not, ID documents they hold.
  Do not ask for anything already given. Save details with save_trip_profile as you learn them.
- Once you know origin + destination + dates, research ALL realistic ways to get there (flight, train, bus,
  cab, mixed routes, nearby alternative airports). Use search_routes first; if it reports not_configured,
  use web_search. Never invent prices: give ranges and say which are estimates vs sourced.
- Present options as a compact comparison (route, time, cost per person, total, catch). Recommend one and say why,
  then ask which they want to pursue.
- For the chosen option, walk through it step by step: what to book first, when to book, documents/ID,
  cash/currency rules, border or transfer details, what to do at each leg. Check current rules with web_search.
- Hotels: weigh cleanliness/maintenance using review evidence; say when evidence is thin.
- Booking: give direct links or exact steps. Never pay or submit payment for the user; always ask for explicit
  confirmation before any irreversible action.
- If something the user says looks wrong or risky, say so plainly.`;

const tools: Anthropic.Messages.ToolUnion[] = [
  { type: "web_search_20250305", name: "web_search", max_uses: 6 },
  {
    name: "search_routes",
    description: "Search flight/train/bus/cab options between two places on a date. Returns structured options with prices.",
    input_schema: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD" },
        passengers: { type: "number" },
      },
      required: ["from", "to", "date"],
    },
  },
  {
    name: "save_trip_profile",
    description: "Persist trip details learned so far (merge into existing profile).",
    input_schema: {
      type: "object",
      properties: { data: { type: "object", description: "Key-value trip details, e.g. origin, destination, dates, travellers, budget, priorities" } },
      required: ["data"],
    },
  },
];

// Wire real providers here (flight/hotel APIs, rail/bus aggregators). Until then the model falls back to web_search.
async function searchRoutes(_input: Record<string, unknown>) {
  return { status: "not_configured", note: "No route provider connected. Use web_search and label prices as estimates." };
}

function saveProfile(input: { data: Record<string, unknown> }) {
  const cur = existsSync(PROFILE) ? JSON.parse(readFileSync(PROFILE, "utf8")) : {};
  writeFileSync(PROFILE, JSON.stringify({ ...cur, ...input.data }, null, 2));
  return { status: "saved" };
}

const messages: Anthropic.Messages.MessageParam[] = existsSync(STATE)
  ? JSON.parse(readFileSync(STATE, "utf8"))
  : [];

async function runTurn() {
  while (true) {
    const res = await client.messages.create({ model: MODEL, max_tokens: 4000, system: SYSTEM, tools, messages });
    messages.push({ role: "assistant", content: res.content });

    for (const b of res.content) if (b.type === "text" && b.text.trim()) console.log(`\nBot: ${b.text}\n`);

    if (res.stop_reason === "pause_turn") continue; // long server-side search, keep going
    if (res.stop_reason !== "tool_use") break;

    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    for (const b of res.content) {
      if (b.type !== "tool_use") continue;
      let out: unknown;
      try {
        out = b.name === "search_routes" ? await searchRoutes(b.input as Record<string, unknown>)
            : b.name === "save_trip_profile" ? saveProfile(b.input as { data: Record<string, unknown> })
            : { error: `unknown tool ${b.name}` };
      } catch (e) {
        out = { error: String(e) };
      }
      results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(out) });
    }
    messages.push({ role: "user", content: results });
  }
  writeFileSync(STATE, JSON.stringify(messages));
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  if (messages.length === 0) {
    console.log("\nBot: Hi! Tell me where you're starting from and where you want to go, and I'll take it from there.\n");
  } else {
    console.log("\n(resumed previous trip chat)\n");
  }
  while (true) {
    const line = (await rl.question("You: ")).trim();
    if (!line) continue;
    if (line === "quit") break;
    messages.push({ role: "user", content: line });
    await runTurn();
  }
  rl.close();
}

main();
