# Streak'd

Daily games, played in groups. Log nine games once a day. Keep the streak alive. Crown a monthly champion.

## What it does

| Game | What you enter |
| --- | --- |
| Wordle | Guesses, 1-6, or X |
| Connections | Mistakes, 0-4 |
| Worldle | Guesses, 1-5, or X |
| Globle | Guesses, no limit |
| Flagle | Guesses, 1-6, or X |
| Chainle | Points, 0-5000 |
| Angle | Guesses for part 1 and part 2, 1-4 each, or X |
| Krillion | Total score, 0-700 |
| Rooted | Points, no maximum |

Each result scores 0 to 10 points. Wordle pays 10 for 1 guess. It pays 2 for 6 guesses. A fail pays 0.

Streaks count consecutive days. Today still counts. The group timezone sets the day boundary.

Each month has a board. Total points decide the champion. Ties break on perfect scores, then average, then who reached the total first.

One entry syncs everywhere. Log a result once. It lands in every group that plays that game.

Groups can add custom games. A group needs at least two games on. Custom games carry no points.

Friends work without a shared group. Claim a username. Usernames are 3 to 20 characters. Lowercase letters, numbers, and underscore only. Add friends by username. Compare today, streaks, and month points. Only accepted friends see each other.

Invite codes work for 7 days. Anyone with a code can join.

## What it does not do

Custom games earn no points. Friend comparison uses the UTC date. Group timezones do not apply there. Password reset needs SMTP. Without it, reset is unavailable.

## How it works

| Part | Stack | Job |
| --- | --- | --- |
| packages/core | TypeScript | Game registry, validators, scoring, streaks, championships |
| apps/api | Fastify, Mongoose, Node 22 | REST API, auth, groups, friends |
| apps/web | React, Vite | Single page app |

Access tokens last 15 minutes. Refresh tokens last 30 days. Reset links last 1 hour. Each reset link works once.

## Run it

```sh
cp .env.example .env
npm install
npm test
docker compose up -d --build
```

Fill in MONGO_PASSWORD, MONGODB_URI, and JWT_SECRET first. JWT_SECRET needs at least 32 random chars. The API answers at http://localhost:4000/health. The web app answers at http://localhost:8080.

Without Docker, run MongoDB, point MONGODB_URI at it, then run `npm run dev:api` and `npm run dev -w @streakd/web`. The web app runs at http://localhost:5173.

## Deploy

The frontend is GitHub Pages. `.github/workflows/pages.yml` builds it on push to main. VITE_API_URL is baked in at build time.

The API is Render. `render.yaml` is the blueprint. It runs Docker on Node 22. The health check is `/health`.

The database is MongoDB. Indexes are created on startup. There are no migrations. There are no seeds.

Live site: https://streakd.huzaim.ca

## Results

| Suite | Tests | Pass |
| --- | --- | --- |
| packages/core | 8 | 8 |
| apps/api | 19 | 19 |

27 tests pass. The API suites are sync, signup, security fixes, and friends.

## Limitations

The API sleeps after 15 idle minutes on the free tier. First load waits for it to wake. The frontend is static. It cannot run the API. A cross-site setup needs COOKIE_SECURE=true, COOKIE_SAMESITE=none, and CORS_ORIGINS set to the exact frontend origin.

## Layout

```
packages/core       game registry, validators, scoring, streaks, championships
apps/api            Fastify + Mongoose REST API
apps/web            React + Vite SPA
render.yaml         Render blueprint for the API
docker-compose.yml  local MongoDB, API, web
```

## Safety

Never commit `.env`. Never commit a real SIGNUP_CODE. Set SIGNUP_CODE to gate signup behind an invite code. Leave it unset for open registration. Reset tokens are hashed. The forgot endpoint answers the same whether or not the email exists.
