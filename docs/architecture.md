# How Demand Desk works

Two independent loops, running on different clocks for different reasons, over a
shared pile of daily snapshots. Nothing depends on a machine at home being awake.

## The two loops

**The watch** hunts individual listings. It runs every hour, because grails sell
in hours and a listing found the next morning is a listing someone else bought.
It reads marketplaces, decides whether anything crossed a rule, posts to Slack,
and writes a small state file. It never touches the statistics.

**The capture** builds market statistics. It runs three times a day and is
idempotent, so extra runs re-derive the day rather than appending to it. It
pulls every source, diffs inventory to infer what sold, computes the series,
raises alerts, sends the digest, and commits a permanent snapshot.

The split exists because the two jobs have opposite shapes. The watch must be
fast, narrow and frequent. The capture is slow, broad and cumulative, and its
value comes from having 51 days of history rather than from being current to the
minute.

## What drives the clocks

GitHub's cron is best effort. Measured over 96 hours it fired an hourly schedule
every 3.3 hours on average, worst gap 7h49m, about 7.5 runs a day instead of 24.

So the hourly cadence is driven from outside, by a Google Apps Script timer that
calls GitHub's dispatches API with `event_type: watch-now`. Verified on
2026-09-22: dispatches landed at 21:56:56, 22:56:56 and 23:56:56 UTC, holding to
the second. The repository cron stays configured as a floor in case the external
caller stops. See `docs/apps-script/demand-desk.gs`.

Since 2026-12-15 the same timer also drives the capture, once per UTC day, with
`event_type: capture-now`. The capture had three cron slots at the time, and they
were measured over the 59 days to that date and found late rather than absent:
median 3h41m past the slot, p90 6h28m, worst 9h52m, with 13% landing inside an
hour and 58% more than three hours out. Volume was close to right, 175 runs
against 177 slots due, and no date
is missing from `data/snapshots` across 133 consecutive days. The failure mode is
therefore not a lost day but a thin margin: on 2026-12-14 the 14:17 and 21:17 slots
were both dropped and the capture sat 19 hours stale, one coin flip from a gap.

The capture is dispatched at or after 08:00 UTC rather than at exactly 08:00. The
hourly trigger lands at :56, three minutes from the hour boundary, so an exact-hour
test would lose a whole day to one drifting execution. A stored date, written only
once GitHub has accepted the dispatch, gates it to once per UTC day instead, which
also means a rejected dispatch is retried the next hour. That logic is covered by
`test/scheduler.test.mjs`, which loads the Apps Script source and runs it against a
fake clock, because the script itself runs in Google where CI cannot reach it.

That lever was pulled on 2026-12-16, the day the first unattended dispatch landed
(run 49758462170, created 08:56:59 UTC, one second after the same tick's watch
dispatch, green in 7m27s). The 08:17 and 14:17 slots came out; 21:17 stays.

The morning of the trim showed what the extra slots were still costing. Four
captures ran: scheduled at 03:42 and 06:59, dispatched at 08:56, then the 08:17
slot arriving at 09:29, 72 minutes late and 33 minutes after the day had already
been captured, to re-scrape 72 pages of myGemma and 215 of Rebag (5 retries on
the first and 13 on the second, 35s and 85s of backoff waits, for a snapshot that
already existed) and commit another 50k lines of export churn. The 14:17
slot had still not fired by 16:11. Actions minutes are not the cost on a public
repository; the repeated scraping of two sites that already make us back off is.

One slot stays because the dispatcher is a single external dependency. Nothing
inside this repository can report that captures have stopped: a capture is what
runs `derive` and `notify`, so when captures stop the alerts that would say so
stop with them, and a cron cannot report that cron is broken. The failure would
surface only as a dashboard quietly going stale. A cron floor at least makes that
case self-correcting. 21:17 is the one kept because
it sits twelve hours from the 08:56 dispatch, so wherever in the day the
dispatcher stops, the wait for the backstop is bounded rather than landing on top
of a capture that has just run. A dispatched capture and a late cron firing on
the same day still means the day is captured twice, which is harmless: the
snapshot is one file per date, overwritten.

### The heartbeat

The floor keeps captures happening; it does not tell anybody when they stop. That
needs a check outside GitHub Actions, and since 2026-12-24 the Apps Script timer
carries one, because it was already the only thing running outside.

Once an hour it reads `data/index.json` from the deployed dashboard and compares
the newest date there against today. Deliberately the deployed site rather than
the GitHub API: the question worth asking is whether the thing Eli looks at is
standing still, and the site answers it one layer further out, catching both a
capture that stopped and a capture that still runs while the Pages deploy fails.
It needs no token either, so the heartbeat cannot be taken down by the credential
whose health it partly exists to report on.

The threshold is more than one day behind, not any staleness. For the first nine
hours of every UTC day today's snapshot legitimately does not exist yet, because
the dispatch lands at 08:56, so alerting on "today is missing" would fire every
morning. Yesterday missing as well has never happened in 143 days.

Three silences are deliberate, and all three are pinned by tests. An unreachable
or unparseable dashboard says nothing, because a Pages outage is not evidence that
the capture stopped. The alert is suppressed to one per UTC day, keyed on the date
it was sent rather than a flag, so a continuing outage reports each morning rather
than each hour and the stored date doubles as the record that a recovery is still
owed. And a Slack post that fails leaves the day unmarked, so the next hour retries
instead of recording an alert nobody received; the same applies when
`SLACK_WEBHOOK_URL` is missing, which is the state a fresh install is in.

It posts through the project's own webhook, the one the capture already uses, so
the message arrives under the app's name in the same channel. A Slack connector
would authenticate as Eli and arrive as a DM from himself, which is what these
alerts were asked not to be.

Two manual functions exist because the two halves fail separately.
`heartbeatNow()` reports what the dashboard says and whether `SLACK_WEBHOOK_URL`
is set, all to the Executions log, sending nothing. `heartbeatTestPost()` forces
one message into Slack carrying that same reading, which is the only way to
confirm delivery actually works without waiting for a real outage. It is labelled
as a test in the message itself, and it deliberately leaves `LAST_HEARTBEAT_ALERT`
untouched in both directions: writing it would suppress a genuine alert for the
rest of the day and clearing it would swallow a recovery that was owed, so a test
of the plumbing would quietly disable the plumbing.

`test/scheduler.test.mjs` covers it by loading the Apps Script source and driving
it an hour at a time against a fake clock, a fake dashboard and a fake webhook.
Six mutations were run against the heartbeat and all six were caught, including
one that initially survived: an unsorted index test whose two dates sat on the
same side of the threshold, so it passed whether the code took the newest date or
the last one. Four more were run against the test post, covering both directions
of the marker it must not write, a message that reads as a real outage, and
giving up when the dashboard cannot be read. All four were caught.

## Sources

| Source | What it gives | How |
| --- | --- | --- |
| Fashionphile | Price distribution, inventory, and the SKU set | Public Algolia index, price facet read as a histogram so percentiles are exact over the whole population rather than a sample |
| Fashionphile diff | Sell-through, days to sell, departure prices | Yesterday's live SKUs minus today's. Resale is one-of-one, so a SKU that vanishes has left the market |
| eBay | Active listing counts, and every watch candidate | Browse API. Marketplace Insights, which carries sold prices, was requested and refused |
| myGemma, Rebag | A second and third price distribution and SKU set | Public Shopify products.json, crawled one brand collection at a time |
| Google Trends | Relative search interest | DataForSEO |
| Google Ads | Monthly search volume | DataForSEO, refreshed weekly because each call is paid and the figure is a monthly average |
| Mirror | Live buyer requests with counts | `mirrorconcierge.com` public API. The only demand-side signal here; everything else measures supply, price or curiosity |

The Fashionphile diff is the closest thing to a transaction feed obtainable
without private data, and it is why the tool can say how long something takes to
sell rather than only what it costs.

### What we know about the eBay Browse API

Collected here because it is the one source whose quirks have cost real rework,
and because some of it was measured elsewhere rather than here.

**A listing can vanish from search while it is still for sale.** This is why an
eBay departure needs absence on two consecutive runs and then a direct item
lookup before anything is said, rather than a single check. We reached that by
rework; the comp tool measured it directly on 2026-12-24, taking 2 listings that
had dropped out of its overnight search and finding both still for sale on a
`get_item_by_legacy_id` call. Two of two is a small sample and the conclusion does
not rest on it, but it points the same way from the other end.

The inverse bites too, and nothing here relies on it: a listing reappearing in
search is not evidence that it ever left. Two searches a day apart can
manufacture a departure and a relisting that never happened, which is the reason
the rule is absence twice AND a confirm, not either one alone.

**Sold prices are not available.** Browse cannot tell a sale from a withdrawal.
Marketplace Insights carries the real thing and was requested and refused, so
every eBay departure is reported as no longer listed and never as sold.

**Quota, measured by the comp tool and not by this repository:** 5,000 Browse
calls a day, read from eBay's own `rate_limit` API on 2026-12-24. Nothing here
has ever approached that: the daily capture asks for `limit=1` per brand purely
to read `total` and the floor price, and the watch runs seven queries at
`limit=100`. Across 143 snapshots to 2026-12-24 the eBay source reported `ok` on
all 140 that carried it, the other three being 2026-08-04 to 2026-08-06, before the
source was wired, with no per-brand error ever recorded.

**Unverified, recorded so nobody measures it twice by accident:** offset paging
is believed to stop working somewhere around 10,000 results. That figure comes
from the comp tool's recollection of eBay's documentation, not from a
measurement; its price bands each returned under 3,000 results, so it never
reached the ceiling it was avoiding. This repository cannot confirm it either way
because it never passes `offset` at all. If it ever matters, page past it on
purpose rather than trusting this paragraph.

## What gets computed

Nine series, each tracked per brand: listings, tracked-segment listings, median
price, 90th percentile price, sell-through, days to sell, eBay listings, Trends
interest and search volume.

Baselines are median and MAD rather than mean and standard deviation. On
2026-08-10 a corrupted capture returned 41 Chanel listings instead of 7,326 with
`status: ok` and no error, which inflated the standard deviation by up to 8x and
silently suppressed real breakouts for weeks afterward. A median baseline barely
notices one bad day. A capture that collapses more than 50% now also fails
outright rather than being recorded.

Alerts are deliberately hard to trigger, because noise is what makes a dashboard
stop being read. A move needs z >= 2, at least 4% of change, and a level worth
reading at all. When most brands in one series move together it is collapsed
into a single line naming it as probably an artifact, since ten brands do not
independently decide the same thing on the same day.

Sell-through is stated per 24h. The gap between captures swings between 14h and
28h with cron drift, and a 14h window landing in overnight US hours once made
sell-through look like it had collapsed 75% across ten brands at once.

## Where output goes

- **Slack**, three channels by purpose: watch events, statistical alerts, and the
  daily digest with a fuller Monday edition. Every line carries a cooldown key,
  so a condition that persists is not re-sent daily.
- **The site**, at `demand.byraph.com`, behind the hub's sign-on. Reached from
  the hub card or the switcher; Slack links point at
  `internal.byraph.com/go/demand` so they follow the address rather than naming
  it. The listings browser is the home page, since browsing what the watches
  hold is the thing actually done daily; it reads watch state straight from
  raw.githubusercontent so it is current without a rebuild. The statistics
  dashboard lives at `/dashboard.html`, and `/listings.html` redirects to the
  root for links made before the swap.

  It moved off `byraph-demand.netlify.app` on 2026-12-10 for the reason the
  other tools moved, that the hub's session cookie stays out of cross-site
  heuristics on a shared domain, and for one of its own: the switcher shows a
  limited row only when it can read the hub's `byraph_tools` cookie, which is
  written on `Domain=byraph.com` and is therefore unreadable from a netlify.app
  address. Both the netlify.app and GitHub Pages addresses still serve.
- **The repository**, which is the permanent record: one snapshot per day, CSV
  exports per series, and a ZIP of the whole dataset.

## What is wired, and what is not

Wired end to end: Fashionphile, myGemma, Rebag, eBay, Trends, search volume,
Mirror, the hourly watch, Slack, the site, the external scheduler.

StockX was dropped on 2026-10-13. It was bot-blocked on 12 of its last 16 days,
and the one number it gave was already excluded from alerting because it reports
the cheapest object carrying a brand name rather than a bag. It was also the only
reason the project had a dependency at all: removing it removed Playwright, the
Chromium apt install that destroyed a day of capture on 2026-09-09, and with them
the last piece of the pipeline that needed anything beyond Node and fetch.

Not yet closed: The RealReal and Grailed. Both sit behind bot protection
(PerimeterX and Cloudflare), so they cannot be polled. Instead saved searches on
each site watch on our behalf and email the results, and a reader will parse that
mail inside Apps Script so the mail credential never leaves Google. The searches
exist and delivery has been checked; the parser waits on a real alert email to be
written against. See `docs/saved-searches.md` and `docs/email-alerts.md`.

Also absent by design so far: target prices. The watch can say a listing exists
and matches, not that it is cheap. That is the largest remaining gap between this
being a notifier and being a buying tool.
