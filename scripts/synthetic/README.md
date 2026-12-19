# Staging leaderboard

Run `pnpm --filter @tokenburnmarket/synthetic staging` from the repository root
to preview all 60 days offline. This command needs no configuration and writes
no state. The amounts in [staging-costs.json](./staging-costs.json) are integer
cents for six models. They average $6,218.56 per day from December 17, 2026
through February 15, 2027. Use `--start-day=YYYY-MM-DD` to shift the series.
The daemon scales each day's turn sizes to the day's figure, so the posted
usage keeps the mix's own cost per token: about $0.47 per million tokens,
inside the $0.35 to $0.81 every builder on the board posts apart from the
feed's own whale figure.

## Before enabling uploads

Use a separate staging database. Apply the schema migrations with
`pnpm --filter @tokenburnmarket/web db:migrate` against that database.
Enable `TBM_STAGING_ENABLED=1` on the web server and set a dedicated random
`TBM_STAGING_SECRET` of at least 32 characters in both environments.
Vercel production deployments disable this route.

Set `TBM_STAGING_SERVER` in the daemon environment to the staging origin.
Use HTTPS, or HTTP on localhost for development. The client refuses the public
site and redirects. It reads no Device credentials. The normal daemon and its
background launcher are separate from this test.

## When ready to post

Adding `--run` to the preview command starts the staging daemon and authorizes
uploads. With `--run --once`, it processes due dates once and exits.
`--dry-run` always selects the offline preview.

The daemon schedules one daily fixture at 00:07 UTC. It catches up on startup
inside Token Burn Market's 15-minute windows starting at 00:00, 06:00, 12:00
and 18:00 UTC. Outside a window, or after a failure, it waits until seven
minutes into the next window. With `--once` it exits instead of waiting.
The daemon exits after the final date.
Each date has one row in `staging_costs`. Replaying a date replaces that row.
Changing the start day does not remove previously posted dates.

Only the World cost leaderboard includes the **Synthetic test** row.
The endpoint `POST /api/staging/costs` stores no Usage, receipts, token counts,
or credits. These fixtures never enter market settlement. Disable the staging
flag to hide the row and reject further posts.
