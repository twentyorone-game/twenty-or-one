# Twenty or One

A daily math card game. Everyone gets the same four number cards and three operators. You build one equation that uses every card exactly once, then call **High** (closest to 20) or **Low** (closest to 1). Your score depends on how close you got and on how crowded your side was: most people call Low, so a good High answer is usually worth more.

It's a solo, once-a-day take on the Equation Hi-Lo game from a Netflix competition show, without the betting.

> **How this was made:** I came up with the idea, the house rules and the design direction, and I tested and played it. The code in this repo (the simulator, the web game and the backend) was written by Claude, Anthropic's AI assistant, from my instructions. Commits made by Claude are marked with a `Co-Authored-By: Claude` line.

## What's here

| Path | What it is |
|---|---|
| `web/` | The game: one HTML file, no build step. Hosted on GitHub Pages. |
| `supabase/` | Backend: a Postgres table and one edge function that deals the daily hand and scores answers. |
| `sim.py` | Monte Carlo simulator and solver used to tune the rules. |

## Rules

1. Everyone gets the same hand each day: four number cards and three operators.
2. Use every card once to make one equation. `×` and `÷` are worked out before `+` and `−`.
3. Call **High** (aim for 20) or **Low** (aim for 1). Closer scores more.
4. Most people call Low because it's usually easier, so a good High answer often scores more.

Example: cards `9 7 4 2` with `+ − ÷`. Low: `9 ÷ (7 + 4 − 2) = 1`, exact. High: `9 + 7 − 2 ÷ 4 = 15.5`, 4.5 off.

- **Normal** mode allows parentheses. **Hard** mode doesn't (the original game). They're scored on separate tables.
- A is 1 and K is 0. A **Q** swaps `−` for `×`. A **J** adds `√`, which can go on one number.
- There's no time limit. Your time is shown with your result.
- **Score** = 100 × (70% accuracy + 30% of your side beaten) × crowd bonus. Accuracy is full marks for the best possible answer and drops as $1 / (1 + 2 \cdot \text{extra distance})$. The crowd bonus is 0.5 ÷ the share of the table on your side, clamped to 0.4–5. A best-possible answer on an evenly split table scores about 100.

## How the backend keeps it fair

- **The hand is secret until you start.** Each day's hand comes from an HMAC of a server-side secret, so it can't be worked out from the public code.
- **The clock runs on the server.** Your time starts when the server deals to you, and reloading doesn't reset it. There's no deadline; the time is only shown.
- **One answer per player per day**, enforced by a unique key in the database and a conditional update.
- **Answers are scored on the server.** The client only sends which cards it used, in what order, and where the parentheses go. The server checks every card and operator is used exactly once, that parentheses balance and are only used in normal mode (the mode is fixed when the hand starts), and computes the value itself.
- **The database is locked.** Row-level security is on with no policies, so the public can't read or write the table directly. Only the edge function (service role) can.
- **No accounts, minimal data.** Players are a random ID stored in the browser. The server only stores salted hashes of that ID and of the IP address.
- **Abuse limits.** There's a cap on new players per network per day, a 4 KB request limit, and requests are only accepted from the site's own origin.

There are limits to this. Someone can still create many player IDs from different networks, and there's no captcha. If that becomes a problem, add Cloudflare Turnstile to the start request.

## Setup

1. Create a free project at [supabase.com](https://supabase.com).
2. Install the [Supabase CLI](https://supabase.com/docs/guides/cli), then link the project:
   ```bash
   supabase login
   supabase link --project-ref YOUR_PROJECT_REF
   supabase db push
   ```
   Without the CLI, paste each file in `supabase/migrations/` into the dashboard's SQL editor, oldest first.
3. (Optional) Set secrets. With none set, the function derives its game secret and hash pepper from the project's service role key and allows requests from the GitHub Pages site.
   ```bash
   supabase secrets set ALLOWED_ORIGINS=https://YOUR_SITE GAME_SECRET=$(openssl rand -hex 32) HASH_PEPPER=$(openssl rand -hex 32)
   ```
   Also optional: `MAX_STARTS_PER_IP` (default 200) and `PAD_TABLE_TO` (default 50; early in the day the table is padded with simulated players up to this size).
4. Deploy the function:
   ```bash
   supabase functions deploy game --no-verify-jwt
   ```
5. Put the function URL in `web/config.js`:
   ```js
   window.TWENTY_CONFIG = { api: "https://YOUR_PROJECT_REF.supabase.co/functions/v1/game" };
   ```
   and push. GitHub Actions deploys `web/` to Pages.

With `api` left empty, the daily game runs offline against a simulated crowd. Set `goatcounter` in the same file to turn on [GoatCounter](https://www.goatcounter.com) visitor counts.

## Development

```bash
# backend tests (Node 22+)
node --experimental-strip-types --test supabase/tests/handler.test.ts

# simulator
python3 sim.py sim --players 4
python3 sim.py solve 7 3 5 2 --special Q
```
