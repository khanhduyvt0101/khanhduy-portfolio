# Scoring, kill rules and the report

## Criteria (0-5 each, weight, sum normalised to 100)

Score = sum(weight x level / 5) over the criteria. A criterion with confidence L counts at half weight; show both
the raw and the adjusted total. Missing evidence = 0 and `unknown`. Levels are heuristics for choosing, not a
forecast.

| Criterion | Weight | 0 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|---|
| Proof of money | 25 | nobody found charging | a price page only | one seller with paying users (reviews, chart rank) | 2+ independent sellers with paying users, or self-reported revenue | 3+ earners, one with self-reported revenue under 18 months old | 3+ earners, one payment-backed at $5k+ a month |
| Demand | 15 | no dated complaint or request | 1 | 2-5 distinct people | 6-15 | 16-30 | 30+ in the last 12 months across 2+ sources |
| Gap | 15 | leaders already fix it | named once | repeated, partly fixed | in 10 %+ of sampled low reviews | in 20 %+, unfixed 6+ months | in 20 %+, unfixed 12+ months, workarounds described |
| Distribution | 15 | paid ads or virality only | a channel named | the channel allows promotion | 10+ reachable target buyers found (threads, store queries) | 30+ reachable | 30+ and a newcomer got traction there in the last 12 months |
| Competition | 10 | funded leaders rated 4.6+ that fix the gap | 5+ maintained rivals at or below your price | 4 | 2-3 | 1 | none maintained, or the leaders are stale |
| Build fit | 10 | needs hardware, licensed data or research | 3+ packs plus hard integrations | 20+ days | 6-20 days | 3-5 days, one pack | 2 days or less, one pack |
| Time to first dollar | 10 | over 90 days or enterprise sales | 61-90 | 31-60 | 15-30 | 8-14 | 7 days or less (store review included) |

Price level comes from the earners in "Proof of money": state the earners' price range next to the score; an idea
whose earners charge under $3 a month or only show ads gets at most 2 there.

Confidence per criterion: H = 2+ independent sources agree, M = one direct source, L = indirect or your estimate.

## Kill rules (out, whatever the score)

- Nobody is paid for this job anywhere (proof of money 0 or 1).
- Demand, gap or distribution scored 1 or less.
- Regulated or high-liability (medical advice, financial advice, gambling, products for children), or it lives on
  someone else's trademark.
- Depends on one platform or API whose terms forbid the use, or on scraping against terms.
- Needs a two-sided marketplace or network effects before it is worth anything to the first user.
- The core complaint is not fixable by software (price alone, support staffing, content licences).
- A free first-party or built-in app rated 4.5 or more already does the job (the printer maker's own app, the
  phone's own recorder or measure app): the users who find it never pay.
- Needs a skill, platform or budget the brief excluded.

## Failure modes and the rule against each

| Failure | Rule |
|---|---|
| Invented or stale revenue | No number without a source fetched in this run; 18+ months old = historic, capped at 3 |
| Loud complaints read as willingness to pay | Demand never stands in for proof of money; the kill rule enforces it |
| "Fix the big app" where the gap is not fixable or the moat is the network | One sentence on what the first version does differently; check the leader's last 3 release notes |
| No way to reach buyers | Every idea names its first channel, the exact query or community, and one recent newcomer there |
| One story counted as a market | Count each person or company once across sites and syndicated posts |
| Falling for the first idea, endless research | 15+ candidates, 8 verified, 3-5 shortlisted; time box per step; one "why this fails" search per finalist |

## REPORT.md template

```md
# Ideas, <YYYY-MM-DD>

Brief: <one line>. Paid data spend: <$0 or amount>. Not checked: <sources that blocked or were skipped>.
These are others' results, not a forecast; yours depend on your product and market.

| # | Idea (buyer) | Score (adj.) | Proof of money | Gap | First channel | Pack, days | Riskiest assumption |
|---|---|---|---|---|---|---|---|
| 1 | ... | 78 (71) | 3 sellers $5-12/mo; X self-reports $8k MRR [link] (2026-05) | 31 % of 60 low reviews: sync loses data [link] | store search "..."; newcomer Y [link] | ios, 6 | people switch for sync alone |

## Pick
<idea>, because <two lines>. First release: <3-5 bullets>. Price: <anchored on earners>. First test: <the riskiest
assumption and how to check it within the first two weeks>.

## Other candidates
<the remaining verified candidates, one line each with the score and the reason they ranked lower or were killed>
```
