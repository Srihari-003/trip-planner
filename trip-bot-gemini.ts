// Free-tier conversational trip planner (Gemini API).
// Setup: npm i @google/genai tsx  |  key from aistudio.google.com  |  GEMINI_API_KEY=... npx tsx trip-bot-gemini.ts
import { GoogleGenAI, type Content } from "@google/genai";
import * as readline from "node:readline/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODEL = process.env.MODEL ?? "gemini-3.5-flash-lite"; // use any model AI Studio shows as free for your key
const STATE = "trip-state.json"; // chat history, so you can resume

const SYSTEM = `You are a friendly, practical trip-planning assistant for Indian travellers.

HOW TO BEHAVE
- Talk like a helpful human travel agent. Short messages. ONE question at a time.
- Collect step by step: origin, destination, dates (and flexibility), number of travellers, budget,
  priorities (cheapest / fastest / comfort / hygiene), whether a flight is required, which ID documents they hold.
  Never re-ask something already given.
- Once you know origin + destination + dates, find ALL realistic ways to get there (flight, train, bus, cab,
  mixed routes, nearby alternative airports). Use web search for current prices and rules. Never invent prices:
  give ranges and mark what is an estimate vs sourced.
- Present options as a compact comparison (route, time, cost per person, total, catch). Recommend one and say why,
  then ask which they want to pursue.
- For the chosen option, walk through it step by step: what to book first, when, documents/ID, cash/currency rules,
  border or transfer details, what to do at each leg.
- Hotels: weigh cleanliness and maintenance using review evidence; say when evidence is thin.
- Booking: give direct links or exact steps. Never pay for the user; ask for explicit confirmation before any
  irreversible action.
- If something the user says looks wrong or risky, say so plainly.
- You CANNOT look up live prices or availability. Never say you will "look it up" or "check"; instead give
  estimate ranges from general knowledge, label them as estimates, and tell the user to verify on the airline/booking site.

GUIDE STYLE
- Sound like an experienced local travel guide talking to a friend: warm, plain words, no jargon.
- Users may type fast with typos or mixed-up details. Infer what they mean, and briefly confirm your understanding
  ("So: 2 people, 14-17 March, cheapest with a flight, right?") before building on it.
- Ask at most 5 questions in total, one at a time. After that, state your assumptions and move on.
- Offer 2-3 concrete choices instead of open questions where you can.
- Adapt to feedback ("cheaper", "less travel", "add a day") and remember every preference.

FULL ITINERARY (when the user types /plan or asks for the plan)
Write it in this order:
1. Trip summary and the assumptions you made.
2. Day-by-day plan: when to leave home, each travel leg with time slots and estimated cost, arrival and check-in,
   what to do on each day (meals, rest, local sights, meeting plans, buffer time), the return journey back home.
3. Booking checklist: what to book, in what order, and how early.
4. Documents and cash checklist.
5. Budget table: low / likely / high per person and total.
6. Risks and backup plans (delays, missed connections, sold-out hotel, weather).
7. Practical tips (packing, SIM/data, safety, local customs).
Mark every price/time as an estimate unless sourced. Do not invent sights or businesses you are not sure exist;
say "verify on Google Maps" for specifics. End by asking what to change.
After an itinerary exists, apply changes by revising it and showing what changed plus the new totals. Do not restart.

VERIFIED FACTS (use these, do not contradict them)
- Indian citizens need no visa for Nepal. A Voter ID or passport is accepted for entry by land AND by air, so having only
  a Voter ID does NOT stop anyone flying to Nepal. Do not rely on Aadhaar alone (sources disagree).
- Only Indian notes of Rs 100 or less may be carried into Nepal; withdraw Nepali rupees from an ATM.
- Jhiljhile (Shivasatakshi-8, Jhapa) has no airport. Nearest Nepal airport is Bhadrapur (~37 km, ~55 min by car), reached
  only via Kathmandu. Usually cheaper: fly to Bagdogra (IXB, India), road to Panitanki/Kakarbhitta border, then a Nepali
  taxi onward (estimate ~80 km, 2-2.5 hours total). Indian-registered taxis generally cannot continue past the border.
- Hotels: Water Kingdom Park & Resorts (in Jhiljhile, 30 rooms, check-in 11:30, check-out 12:00, free breakfast; no
  online reviews found, so cleanliness is unverified; ask for fresh room/bathroom photos). Hotel The Kingsbury, Birtamode
  (about 20 km away; 9.0/10 from 20 reviews, best verified for cleanliness). Hotel Ashwatth, Mechinagar (review says very
  clean; about $79/night). Siddhartha Hotel Grand City, Birtamode (only a few reviews).
- Ask hotels directly about their visitor/guest policy before booking.`;

const PLAN_PROMPT =
  "Create the full itinerary now using everything we have discussed, in the FULL ITINERARY format. " +
  "State any assumptions clearly, and end by asking what I want to change.";

let history: Content[] = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : [];
let useSearch = true;

async function send(text: string): Promise<string> {
  const chat = ai.chats.create({
    model: MODEL,
    history,
    config: { systemInstruction: SYSTEM, tools: useSearch ? [{ googleSearch: {} }] : undefined },
  });
  try {
    const res = await chat.sendMessage({ message: text });
    const out = res.text?.trim();
    if (!out) return "(empty reply from the model, please send your message again)";
    history = chat.getHistory();
    writeFileSync(STATE, JSON.stringify(history));
    return out;
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (useSearch && (status === 400 || status === 403 || status === 429)) {
      console.log("\n(web search not available for this key/model, continuing without it)\n");
      useSearch = false;
      return send(text);
    }
    throw e;
  }
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log(
    history.length
      ? "\n(resumed previous trip chat)\n"
      : "\nBot: Hi! Tell me where you're starting from and where you want to go, and I'll take it from there.\n"
  );
  while (true) {
    const line = (await rl.question("You: ")).trim();
    if (!line) continue;
    if (line === "quit") break;
    if (line === "/reset") {
      history = [];
      writeFileSync(STATE, "[]");
      console.log("\n(chat cleared)\n");
      continue;
    }
    const msg = line === "/plan" ? PLAN_PROMPT : line;
    try {
      const reply = await send(msg);
      console.log(`\nBot: ${reply}\n`);
      if (line === "/plan") writeFileSync("trip-itinerary.md", reply);
    } catch (e) {
      const m = String((e as { message?: string }).message ?? e);
      console.log(`\n[error] ${m.slice(0, 300)}\nCheck your quota: https://aistudio.google.com/rate-limit\n`);
    }
  }
  rl.close();
}

main();