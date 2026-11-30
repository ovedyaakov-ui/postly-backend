// ============================================================
// BACKGROUND SUGGESTIONS
// ============================================================
//
// The "הצעות לרקע" button. gpt-4o looks at the photo and returns 4 short
// Hebrew scene suggestions that fit the product. The user taps one and the
// app sends it to /change-background as userPrompt (the existing
// "custom description" path) - /change-background itself is unchanged.
//
// Kept in its own file so it can be tested directly with
// test-suggestions.js, without starting the server or signing in.
//
// v3 (29.11.2026): the prompt asks for COMMERCIAL scenes (dramatic light +
// a living detail that can move in the video), because generic rooms in plain
// daylight gave flat videos. Only buildSuggestionsPrompt changed.
// v3b (29.11.2026): DETAILED variant for comparison - 15 to 25 words, adds colors and depth.
// MAX_SUGGESTION_LENGTH 120 -> 200 (the server has no length limit on userPrompt).
// v3c (29.11.2026): no other products in the scene; when fewer than 2 suggestions are usable,
// the error now shows the start of gpt-4o's raw answer, so the cause can be seen in the log.
// v3d (29.11.2026, debug): the error also shows message.refusal (gpt-4o puts a refusal there, with empty content).
// v3e (29.11.2026):
//   - a system message that states the task (background ideas for product advertising photos);
//   - a refusal is told apart from a temporary error: it is retried once at once with the SAME request
//     (no wording tricks, no bypass); temporary errors (429 / 5xx / network) keep the backoff;
//   - general rules for any product: category, buyer, price level, light, colors, depth, a living detail;
//     no other products, no props from another world, no settings below the item's level, no tobacco;
//   - optional `stats` object (attempts, refusals, temporaryErrors, ms) for tests. The server does not pass it.
// v3k (30.11.2026, reviewer-approved after the model study): the SAME v3e prompt, on gpt-6.2-sol.
//   - model from env SUGGESTIONS_MODEL, default "gpt-6.2-sol". ROLLBACK without a code change: set
//     SUGGESTIONS_MODEL=gpt-4o in Render -> exactly the v3e request (temperature 0.9, max_tokens 600).
//   - gpt-6.x request (official docs): reasoning_effort "low", no temperature (removed when reasoning effort is
//     not none), max_completion_tokens 4000 (reasoning + answer).
// v3k2 (30.11.2026, reviewer fixes to the integration code only; model, prompt and suggestions unchanged):
//   - exactly 4: only an answer with 4 usable suggestions is a success (also on the gpt-4o rollback path).
//     2-3 usable -> another attempt if time allows; otherwise an error (never a 2-3 result).
//   - total time limit 45 s (env SUGGESTIONS_TOTAL_BUDGET_MS), counted from the start of the call, including the
//     image resize, all attempts and all waits. Each attempt is aborted at min(30 s, time left)
//     (env SUGGESTIONS_ATTEMPT_TIMEOUT_MS). No attempt starts and no wait happens with less than 2 s left.
//   - an explicit refusal by the model (message.refusal) ends the request at once, with no automatic retry.
//   - "no credits" (OpenAI 429 insufficient_quota) is not retried and is logged clearly.
//   - temporary errors (429 rate limit, 5xx, network, timeout) are retried within the time limit.
//   - exports and argument names are the same as before, so index.js and the app need no change.
// ============================================================

import fetch from "node-fetch";
import sharp from "sharp";

const DEFAULT_MODEL = "gpt-6.2-sol";
const SYSTEM_MESSAGE =
  "You help small business owners in the PostlyAI app. Your only task is to suggest background scenes for advertising photos of the product shown. You do not need to identify brands or people.";

function envNumber(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// gpt-4o / gpt-4.x keep the exact v3e parameters; newer reasoning models get the documented ones.
export function buildRequestOptions(model) {
  if (/^gpt-4/.test(model)) return { max_tokens: 600, temperature: 0.9 };
  return { max_completion_tokens: 4000, reasoning_effort: "low" };
}

const SUGGESTIONS_COUNT = 4;
const MAX_SUGGESTION_LENGTH = 200;

export function buildSuggestionsPrompt(description, category) {
  return `You are the creative director of a high-end advertising studio. Your scenes are used for product commercials and short video ads (Reels / TikTok).
Look at this photo${description ? ` (the item: ${description})` : ""}${
    category ? ` (category: ${category})` : ""
  }.

Suggest exactly ${SUGGESTIONS_COUNT} backgrounds for a COMMERCIAL hero shot of the item itself - the kind of scene that stops a viewer scrolling.

First, silently work out from the photo: the product category, who buys it (target audience), its price level (budget / mid / premium / luxury), and the feeling that sells it (luxury, energy, freshness, comfort, romance, power, fun...).

Every suggestion MUST contain all five:
1. A real surface the item can stand on, suited to it (marble, wet stone, dark wood, velvet, glass, sand, concrete, linen...).
2. A specific place with a mood that sells THIS item to THIS buyer.
3. Dramatic, specific light (candlelight, golden sunset, city lights at night, a spotlight beam in haze, neon glow, morning sun through leaves...). Never plain daylight in an ordinary room.
4. One or two LIVING details that can move gently in a short video: a candle flame, rising steam or mist, drifting smoke or dust in a light beam, water drops, leaves or petals in a breeze, blurred city lights, waves, sparks, bubbles.
5. Color mood and depth: the main colors of the scene and what is softly blurred far behind the item.

Rules:
- The ITEM is the hero. Ignore any person in the photo and never add people.
- The ${SUGGESTIONS_COUNT} suggestions are ${SUGGESTIONS_COUNT} different worlds and moods (for example: dramatic night, golden outdoor nature, warm cozy lifestyle, bold energetic) adapted to THIS item - not variations of the same place.
- Match the item's price level: a premium or luxury item never gets a cheap, dirty, broken or run-down setting; a casual item does not need a palace.
- Props are optional, at most two, and must belong to the item's own world (for example: coffee - beans or steam; skincare - water drops or leaves; sports - chalk dust or a gym spotlight; food - fresh ingredients; jewelry - velvet or soft sparkle; tech - clean light lines).
- Never put other products, bottles, jars, boxes, packages or logos in the scene. Nothing that hides or competes with the item.
- Forbidden: empty or generic rooms in ordinary daylight, supermarket shelves, price tags, signs, text, plain studio backdrops, tobacco or cigars, weapons.
- Do not mention the item itself.
- Write each suggestion in natural, simple Hebrew, 15 to 25 words: surface, place, light, the living detail, colors and what is blurred far behind.
  Example style (for other items, do not copy): "על שיש שחור מבריק בבר לילי יוקרתי, שני נרות דולקים, גווני זהב וענבר, ואורות עיר מטושטשים בחלון הגדול מאחור"
  "על סלע רטוב ומבריק ליד מפל ביער, אדים עולים מהמים, אור שמש ראשון חודר בין העצים, גווני ירוק עמוק וזהב"

Return JSON only: { "suggestions": ["...", "...", "...", "..."] }`;
}

// A suggestion must be written in Hebrew: at least 70% of its letters are
// Hebrew letters. A few Latin letters are allowed (e.g. "LED").
export function isHebrewSuggestion(text) {
  const hebrew = (text.match(/[\u05D0-\u05EA]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  return hebrew >= 3 && hebrew / (hebrew + latin) >= 0.7;
}

export function cleanSuggestions(raw) {
  if (!Array.isArray(raw)) return [];

  const seen = new Set();
  const result = [];

  for (const item of raw) {
    if (typeof item !== "string") continue;

    const text = item.replace(/\s+/g, " ").trim().slice(0, MAX_SUGGESTION_LENGTH);
    if (text.length < 4 || seen.has(text)) continue;
    if (!isHebrewSuggestion(text)) continue;

    seen.add(text);
    result.push(text);

    if (result.length === SUGGESTIONS_COUNT) break;
  }

  return result;
}

/**
 * Returns exactly 4 Hebrew background suggestions.
 * Throws if OpenAI fails, refuses, runs out of time or does not return 4 usable suggestions,
 * so the caller can show an error instead of an empty list.
 */
export async function generateBackgroundSuggestions(
  imageBuffer,
  {
    description = "",
    category = "",
    apiKey = process.env.OPENAI_API_KEY,
    maxRetries = 3,
    stats = null,
    model = (process.env.SUGGESTIONS_MODEL || DEFAULT_MODEL).trim(),
    attemptTimeoutMs = envNumber("SUGGESTIONS_ATTEMPT_TIMEOUT_MS", 30000),
    totalBudgetMs = envNumber("SUGGESTIONS_TOTAL_BUDGET_MS", 45000),
  } = {}
) {
  const st = stats || {};
  st.attempts = 0;
  st.refusals = 0;
  st.temporaryErrors = 0;
  st.firstAttemptOk = false;
  st.model = model;
  const t0 = Date.now();
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is missing");
  }

  const MIN_LEFT_MS = 2000;
  const timeLeft = () => totalBudgetMs - (Date.now() - t0);

  const smallBuffer = await sharp(imageBuffer)
    .resize(512, 512, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();

  const body = {
    model,
    ...buildRequestOptions(model),
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content: SYSTEM_MESSAGE,
      },
      {
        role: "user",
        content: [
          { type: "text", text: buildSuggestionsPrompt(description, category) },
          {
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${smallBuffer.toString("base64")}` },
          },
        ],
      },
    ],
  };

  let lastError = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (timeLeft() < MIN_LEFT_MS) {
      lastError = new Error(
        `background suggestions: time limit of ${totalBudgetMs} ms reached${lastError ? ` (last error: ${lastError.message})` : ""}`
      );
      console.log(`Background suggestions: time limit reached (${Date.now() - t0} ms), no more attempts`);
      break;
    }
    st.attempts = attempt;
    let temporary = false;
    const limit = Math.min(attemptTimeoutMs, timeLeft());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    try {
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text();
        lastError = new Error(`OpenAI ${response.status}: ${text.slice(0, 200)}`);

        if (response.status === 429 && /insufficient_quota|no credits/i.test(text)) {
          console.log("Background suggestions: OpenAI account has NO CREDITS - add credits in the OpenAI billing page");
          break; // a retry cannot help
        }
        temporary = response.status === 429 || response.status >= 500;
        if (!temporary) break;
        st.temporaryErrors++;
      } else {
        const data = await response.json();
        const message = data?.choices?.[0]?.message || {};
        const refusal = String(message.refusal || "").replace(/\s+/g, " ").slice(0, 200);
        if (refusal) {
          // an explicit refusal by the model: end the request, no automatic retry
          st.refusals++;
          lastError = new Error(`model refused: ${refusal}`);
          console.log("Background suggestions: the model refused, no retry:", refusal);
          break;
        }
        const raw = message.content || "";
        let parsed = {};
        try {
          parsed = JSON.parse(raw || "{}");
        } catch (e) {
          parsed = {};
        }
        const suggestions = cleanSuggestions(parsed.suggestions);

        if (suggestions.length === SUGGESTIONS_COUNT) {
          st.firstAttemptOk = attempt === 1;
          st.ms = Date.now() - t0;
          return suggestions;
        }
        const finish = data?.choices?.[0]?.finish_reason || "-";
        lastError = new Error(
          `only ${suggestions.length} usable suggestions returned (finish: ${finish}; raw: ${raw.replace(/\s+/g, " ").slice(0, 300)})`
        );
      }
    } catch (err) {
      lastError = err && err.name === "AbortError" ? new Error(`OpenAI timeout after ${limit} ms`) : err;
      temporary = true; // network error or timeout
      st.temporaryErrors++;
    } finally {
      clearTimeout(timer);
    }

    console.log(`Background suggestions attempt ${attempt}/${maxRetries} (${model}) failed:`, lastError.message);

    if (attempt < maxRetries) {
      const wait = Math.min(1000 * attempt, Math.max(0, timeLeft() - MIN_LEFT_MS));
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  st.ms = Date.now() - t0;
  throw lastError || new Error("background suggestions failed");
}
