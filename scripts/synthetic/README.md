# Staging leaderboard

Run `pnpm --filter @tokenburnmarket/synthetic staging` from the repository root
to preview the current schedule offline. This command needs no configuration and writes
no state. The amounts in [staging-costs.json](./staging-costs.json) are integer
cents for six models. Use `--start-day=YYYY-MM-DD` to shift the series.

## How the Device daemon uses the schedule

The separate `daemon` command reads the schedule on each sync. Its default
window covers today and the previous eight UTC dates. For each new day it
uses the file's exact cents for each model. Device jitter affects simulated
usage and leaves the scheduled costs unchanged.

For dates still in the schedule, the daemon replays previously uploaded
rows from `sent.json` unchanged, even if the file or jitter has changed.
It skips dates through `skipThrough` and avoids reconstructing missing rows
on or before `lastSyncDay`. Only a successful upload replaces the saved window.

From `scripts/synthetic`, run `node --import ./resolve-hooks.mjs probe-posted.ts`
with `PROBE_NOW` set to the UTC timestamp of interest to compare the prepared
payload with the schedule offline. The probe reads the local Device and
upload state and lists any differences by model.

## Regenerating the schedule

From `scripts/synthetic`, preview the proposed replacement with
`node scripts/generate-staging-costs.mjs --dry-run --totals`. Use `--print`
for JSON on stdout or `--out=PATH` to save a separate file. Without these
options the writer replaces the schedule after validating it.

The writer keeps dates before `--from` and replaces the rest through `--to`
(inclusive, 60 days by default). It starts after the latest posted date in
`TBM_STATE_DIR` across `daemon.json`, `sent.json`, and the saved `skipThrough`
date. It rejects earlier starts. Without upload history it appends by default.

`--cents` (alias `--avg-cents`) sets the exact daily average for the new days.
It defaults to the existing average rounded to whole cents. Each model gets
its share of the existing schedule's total, subject to rounding and a minimum
of one cent per model per day. The writer rejects a result that exceeds the
per-model limit.

`--jitter` sets the maximum deviation of each new day's total from that
average. With `--cents=101432 --jitter=0.13`, every new day falls between
$882.46 and $1,146.18 and the average is exactly $1,014.32. The writer rounds
the limits inward to whole cents. Use `--jitter=0` for equal daily totals.
Omitting the flag uses the daemon's saved jitter or 0.12 if unset.

All dates start with the same baseline message count. Daily activity and
`--spike` still influence which days cost more, within the jitter limits.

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
