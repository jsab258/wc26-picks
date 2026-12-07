# Sleeper Autopilot web app (Google Apps Script)

A dashboard you log in to with your Sleeper account. It sets your lineups and
waiver claims from FantasyPros consensus rankings (ECR), following each
league's own rules.

It runs inside **your own Google account** as an Apps Script web app:
- Only your Google login can open the page.
- Your Sleeper session is kept in your private script storage. Your password
  is never saved.
- It checks every 30 minutes, even when your computer is off.

## Setup (once, about 3 minutes, on a computer)

1. Open [script.new](https://script.new) to create a new Apps Script project.
   Name it *Sleeper Autopilot*.
2. Open `Code.gs` and replace it with
   [`dist/SleeperAutopilot.gs`](dist/SleeperAutopilot.gs) (use the **Raw**
   button, then select all and copy). Save.
3. Click **Deploy → New deployment**, then the gear icon → **Web app**:
   - *Execute as*: **Me**
   - *Who has access*: **Only myself**
   - Click **Deploy**.
4. Authorise it. Google warns *"Google hasn't verified this app"* because you
   just wrote it yourself. Click **Advanced → Go to Sleeper Autopilot**. Then
   tick **Select all**, because every permission has its own checkbox and an
   unticked one isn't granted, and click **Continue**. It asks for:
   - **Connect to an external service:** Sleeper, FantasyPros, GitHub.
   - **Run when you are not present:** the 30-minute checks.
   - **Send email as you** and **see your email address:** alerts to your
     own Google address when the autopilot needs you.
5. Open the **Web app URL** it shows. Bookmark it, or add it to your phone's
   home screen. Then connect your Sleeper account. Log in on sleeper.com
   itself, where Sleeper shows its captcha, and copy your session over:
   - **Computer:** one line in the browser console.
   - **Phone:** a small helper bookmark.

   The steps are on that screen. Sleeper blocks password logins from other
   sites with a captcha that only works on sleeper.com, so the app's
   password form (*Log in with password instead*) rarely gets through.

It starts in **suggestions only** mode. Look over the plan, then flip the
switch to turn the autopilot on. In suggestions-only mode nothing changes on
Sleeper unless you tap **Apply now** or **Submit claims now**; **Check lineups
now** only reports what it would change.

`appsscript.json` is optional: Google works out the same permissions from the
code.

### Email alerts (once, if you set the app up before version 32)

Google only grants the permissions it finds in the code you pasted, and an
installed update can't add one. To let the app email you:
1. Open your Apps Script project and replace `Code.gs` with the latest
   [`dist/SleeperAutopilot.gs`](dist/SleeperAutopilot.gs). Save.
   If your project also shows an `appsscript.json` (Project Settings → *Show
   "appsscript.json"*), replace it with [`appsscript.json`](appsscript.json).
2. In the editor's function menu choose **authorizeEmail**, click **Run**, and
   allow (tick **Select all**). A test email arrives right away.

The app's status card shows the address and has a **Send test email** button.

### Updates

When a newer version is on GitHub, the app shows **Update available** with
the release notes. Tap **Install update**, then reload, and that's it. No
redeploying, no extra Google permissions.
- **How it works:** the app stores the new version in its private script
  storage and loads it on top of the code you pasted, on every run (page,
  buttons, 30-minute checks).
- **Where updates come from:** this repo's `main` branch once it has the app
  (the development branch until then), and only when you tap the button.
- **If something goes wrong:** if an installed update fails to load, the app
  runs the pasted version and offers **Remove the update**.
- **Pasting a version by hand:** the pasted code always wins over a stored
  update. Paste the new `SleeperAutopilot.gs`, save, then
  **Deploy → Manage deployments → ✏️ → Version: New version → Deploy**.

## What you see

- **Status:** autopilot on/off, the last background check and what it did.
- **A tab per league** (a dot marks one that needs you), and an **Activity** tab.
- **Each league:** detected rules (PPR/half/standard, 1QB/superflex/2QB,
  FAAB, TE premium, 6-pt pass TD), plus:
  - this week's matchup: every player's projected points for you and your
    opponent, both totals and your chance of winning, for the lineups as set
    or the best ones. During games it shows live points plus the projection
    for the time left, refreshing every 2 minutes while the page is open;
  - injury badges as on Sleeper (Q, D, O, IR, BYE) on every player; tap one
    for the injury;
  - this week's best lineup, with injured or bye starters flagged and new
    starters marked **IN**, and an **Apply now** button;
  - the waiver plan (add / drop / FAAB bid) with **Submit claims now**;
  - after Wednesday's waiver run, the free agents to pick up now, with
    **Add now**;
  - a star next to each player: tap it to never let the waiver plan drop him
    (or trade him);
  - trade ideas with every other team (**Find trades**), and **Offer on
    Sleeper** to send one;
  - settings: auto lineup, auto claims and free agents, K/DEF streaming,
    bye/injury fill-ins, upgrades per week, minimum upgrade.
- **Safety check:** if a plan ever breaks one of the app's safety rules (a bug),
  the league card says so in red and nothing in that league is changed until it's fixed.
- **Activity:** every change the autopilot or you made, any errors, and the
  background check schedule.

## How it decides

- **Lineups:** an exact assignment over the league's slots, using the weekly
  ECR list for its scoring. In superflex it uses FantasyPros' superflex list,
  plus a QB lean for the SUPER_FLEX spot worked out each week from Sleeper's
  projections in the league's scoring: QBs are matched with the RB/WR/TE
  projected for the same points, and the typical gap in rank (QBs ranked
  10-60) is how many spots better a QB counts. ECR still orders the QBs.
  Without projections it falls back to a fixed 10 spots (20 with 6-point
  passing TDs).
  - It never starts players who are Out, on IR, Doubtful or on bye.
  - It never moves a player whose game has started.
  - A Questionable player has to rank 2 spots better than a healthy one.
  - Of two close starters, the later game goes in the flex, so he can still
    be swapped for almost anyone if he's ruled out late.
- **IR spots:** players Sleeper lists as IR move into an open IR spot, so they
  stop taking a roster spot (with Auto lineup on; otherwise the league tab
  shows a Move to IR button). Players who are only Out stay put. A healthy
  player still in an IR spot goes back to the roster when there's room,
  since Sleeper blocks claims and pickups until he's off IR.
- **Waivers:** rest-of-season ECR, with QBs re-valued for superflex and 2QB
  and for 6-point passing TDs.
  - It keeps your best starters, position minimums and starred players, and
    never drops an injured player (IR, Out, PUP, suspended) while an IR spot
    is open: he can go there instead.
  - When a starter can't play this week and the bench can't fill in, it
    picks up a one-week fill-in, giving up an easy-to-replace bench player.
  - A questionable starter whose spot nobody could take if he's ruled out
    (counting only players whose game hasn't started by then) gets a backup
    from free agency ahead of time, in the daytime: an open roster spot first,
    otherwise an easy-to-replace bench player. If he's ruled out, the lineup
    check swaps the backup in. Part of "Cover byes and injuries".
  - With rolling waivers, a high priority is only spent on a clear upgrade or
    a fill-in, not on a kicker/defense matchup swap.
  - After the waiver run, upgrades to free agents and starters who can't
    play (byes, injuries, kickers and defenses) are handled with free agents
    right away, which costs no waiver priority; the waiver plan then only
    lists players who are on waivers. Only true free agents count, as on
    Sleeper: not on a roster, not just dropped, and their game not started
    (bye-week players until the week's first game). Pickups work like
    sleeper.com's Add button.
  - A player picked up in the last 7 days needs twice the usual gain to be
    dropped again.
  - FAAB bids scale with player value.
  - Claims go in the evening before your waiver day: for your leagues,
    Tuesday from 16:00 UTC, ahead of Sleeper's Wednesday ~07:10 UTC run. They are
    never repeated.
- **Matchup projections:** Sleeper's own weekly projections, scored with
  the league's scoring settings (so 6-point passing TDs count), and Sleeper's
  live points. The win chance assumes a typical weekly swing that shrinks as
  the games are played.
- **Trades:** each player is worth rough points per game from the same
  rest-of-season values the waiver plan uses. A trade's worth to a team is how
  much it raises that team's best lineup in every remaining week (bye weeks
  included, the best free agent filling any gap, playoff weeks counting half).
  The finder tries one-for-one, two-for-one and one-for-two trades with every
  team and keeps those where both teams gain and you gain more. Starred players
  are never offered, it never takes you over the roster limit, and it marks
  teams in a playoff spot and your opponent this week. Offers go out only when
  you tap the button, the way sleeper.com sends them; the autopilot never trades.
- **Background checks:** every 30 minutes, but they only do something when
  games are less than 30 hours away or claims are due; otherwise they don't
  download anything. With autopilot on there are three extra checks before
  each kickoff (75, 50 and 30 minutes before), right after the inactives are
  announced about 90 minutes before the games. Sleeper's player list (injury
  news) refreshes every 6 hours, and is never more than 15 minutes old from
  the inactives until kickoff, so a starter ruled out is swapped for his
  backup at any hour. Lineups are set from 30 hours before the next kickoff,
  except that a starting spot left empty (a waiver claim or pickup dropped the
  player in it) is filled at the first check after the move.

## What the autopilot guarantees

Every plan is checked against these rules right before anything is sent to
Sleeper (the safety check, `checkPlans_`), separately from the code that made
the plan. A plan that breaks one is never carried out, by the autopilot or the
buttons, and the league tab says why. The random-league and whole-week tests
check the same rules on thousands of simulated leagues.

- **Sleeper's rules:** no claim for a free agent or pickup of a player on
  waivers, nobody added twice or dropped twice, no player dropped after his
  game started, roster size and IR spots respected, only players listed as IR
  go into IR spots. A player in an IR spot whose status the league no longer
  allows there (its "IR eligibility" settings) is moved back, or flagged with
  exactly whom to drop, and no claims or pickups are sent until then, since
  Sleeper refuses them.
- **Your choices:** starred players and players in an open trade offer are
  never dropped, the weekly upgrade limit holds, a player just picked up needs
  twice the usual gain to be dropped. In keeper and dynasty leagues, a player
  missing from the redraft rankings (a stashed rookie) or on IR is never cut.
- **Sensible depth:** past useful depth at QB (starting QBs + 1, e.g. a 4th QB
  in superflex) and TE (starting TEs + 1), a pickup only replaces a player at
  his own position. Injured players count toward that depth when the pickup is
  injured too, so a hurt QB is never added as a 4th QB. At a position whose
  bench never plays (QB in a league without a superflex spot), a pickup for a
  player at another position must clearly beat the starter he'd replace.
- **This week first:** no move leaves a starting spot this week with nobody who
  can play in it, and no move makes this week's lineup weaker while its games
  are still ahead (a rest-of-season upgrade that would waits until the player
  it drops has played). One of this week's starters only goes, before his
  game, for a player with no injury designation who plays this week. A
  starting spot that would score nothing is filled from free agency, if need
  be by dropping the bench player whose loss costs your lineups the fewest
  points over the remaining weeks, as long as that's less than the fill-in
  scores this week. A backup QB in a 1-QB league, or a player out himself,
  usually costs little.
- **Injuries:** nobody who is out, doubtful or on bye starts while a healthy
  player could; an injured player who could go into an open IR spot (by the
  league's IR eligibility) is never dropped;
  a questionable starter never loses the backup he has. A backup is someone
  whose game hasn't started when the starter's inactives come out (90 minutes
  before kickoff). If nobody on the bench qualifies, the lineup keeps a starter
  with a later game on the bench and starts a bench player in his place, as
  long as that costs at most 12 ranking spots (about a point).
- **Lineups:** valid for the league's slots, and no player whose game started
  is moved in or out.

When the autopilot needs you, it tells you by email. That covers being logged
out, a player stuck in an IR spot with a full roster, a safety check stopping
a move, a starting spot that will score nothing with no fix, and checks failing
for over 3 hours. The background check then ends with an error, at most once a
day while the problem lasts, and Google emails you a "Summary of failures for
Google Apps Script" with what to do. That needs no extra permission. If
Sleeper refuses your login during a background check, the autopilot keeps it
and retries for 3 hours before treating the session as expired, so a short
outage on Sleeper's side doesn't stop the autopilot.

If a player must come off IR while the roster is full (Sleeper then refuses
every claim and pickup), the IR warning has a "Make room" button. After
Sleeper has accepted one such drop, the autopilot makes room by itself, but
only when the player it drops is outside the top 100.

If FantasyPros' rankings can't be loaded, the autopilot runs in safe mode from
Sleeper's data alone. It replaces starters who can't play and fills empty
spots, and makes no other change.

Automatic updates are a switch on the status card, off by default. Updates
install at a quiet time, never within 3 hours of a kickoff, and are removed
again if the background check fails within 6 hours.

In the league's last week (the final), only that week counts: any bench player
not needed that week may be dropped to fill a starting spot, and there are no
rest-of-season upgrades.

When something outside the app fails, it degrades instead of stopping:
FantasyPros down uses the last good rankings (up to 6 hours); a kicker or
defense ranking page down leaves those spots as they are and still sets the
rest; a game with no kickoff time yet still counts as a game; a single refused
request from Sleeper is retried before the session counts as expired. A check
that fails outright, a pickup Sleeper keeps refusing, or a player stuck in an
IR spot is written to Activity once (not every 30 minutes) and keeps being
retried.

What it can't promise: a player who gets hurt or barely plays after his game
starts; a late scratch that Sleeper doesn't mark before kickoff; an outage
longer than the saved copies; the experts' rankings being wrong.

## Caveats

- Logging in and saving changes use Sleeper's **private** web API, the same
  calls sleeper.com makes. It's unofficial: it can break without notice, and
  automated use may go against Sleeper's terms.
- If Sleeper ever rejects the saved session, the app forgets it, logs it once
  and shows the login again. Nothing changes on Sleeper until you log back
  in.
- Sleeper puts a captcha in front of password logins. The app never tries to
  get around that. You log in on sleeper.com and bring the session over
  instead.

## Development

```
node --test fantasy/apps-script/test/*.test.js      # offline tests
node fantasy/apps-script/dev/bundle.js              # rebuild dist/ after editing Code.gs / Index.html
DEMO_USER_ID=<sleeper user id> node fantasy/apps-script/dev/server.js [--fake-update]
node fantasy/apps-script/dev/canary.js              # plan the leagues from live data, writing nothing
node fantasy/apps-script/dev/audit.js               # plan as ~2,000 owners in real leagues, flag odd moves (~15 min)
```

To ship a change:
1. Edit `Code.gs` / `Index.html`.
2. Add an entry at the top of `CHANGES.md`. Those are the release notes, and
   the entry count is the version number.
3. Run the bundler, commit and push.

The app then offers the update once the change is in `main`. GitHub runs the
tests and the bundle check on every push
(`.github/workflows/sleeper-autopilot-tests.yml`), so a stale `dist/` file
shows up as a failed check.

How bugs are kept out:
- **Safety rules** (`checkPlans_` in `Code.gs`): plain rules every plan must
  pass, checked separately from the planning code (no claim for a free agent,
  no player dropped twice, no starred or just-picked-up player dropped for a
  small gain, nothing that breaks Sleeper's rules, no internal values on screen,
  roster size and weekly limit respected, no move that leaves this week's lineup
  with a spot nobody can play in, a sensible lineup). A plan that breaks one is
  never carried out, by the autopilot or the buttons.
- **Week simulation** (`test/simulation.test.js`, `test/world.js`): a fake
  Sleeper league that runs the real app every 30 minutes for whole weeks (claims,
  the waiver run, free agency, kickoffs, byes, injury news, inactives, rivals
  taking players), enforcing Sleeper's rules on every write and checking the
  plans and the lineup at every kickoff. It also checks hundreds of random leagues
  at random moments of the week, and a control run proves it notices problems.
  `test/fuzz.test.js` adds hundreds of random leagues with claims pending on
  Sleeper, starred players, fresh pickups, open roster spots and Sunday locks
  (`FUZZ_N=4000` for more). New features get covered here before they ship.
- **Independent review**: before a bigger change ships, a reviewer that didn't
  write it hunts for bugs with runnable repros. Every confirmed finding becomes a
  test in `test/plans.test.js` (built on the small configurable league in
  `test/fixture.js`), checked to fail on the code before the fix:
  `GAS_CODE=<old Code.gs> node --test test/plans.test.js` runs the tests (and the
  simulation) against another copy of `Code.gs`.
- **Real-league audit** (`dev/audit.js`): the tests above catch moves that are
  unsafe, not moves that are bad. The audit plans as several owners in each of
  about 340 real Sleeper leagues (found through your league-mates) and flags
  moves the real managers would disagree with. Examples: dropping a player
  rostered in far more leagues than the pickup, an injured upgrade, or a QB
  added for a non-QB in a 1-QB league. Roster rates come from real managers,
  not from the rankings the planner uses, so they're an independent check.
  Flags are leads: look at each pattern before changing code. Run it after any
  change to how players are valued, and every few weeks. It found the
  backup-QB bug in 1 of 5 upgrades in 1-QB leagues.
- **Daily canary** (`.github/workflows/sleeper-autopilot-canary.yml`): plans your
  real leagues from live data every day, writing nothing, and applies the safety
  rules. A failure (a bug, or FantasyPros or Sleeper changing something) fails
  the run, and GitHub emails you.

The preview server at http://localhost:8080 runs `Code.gs` on Apps Script
stand-ins (`dev/gas-stub.js`). It reads real data but fakes logins and never
sends writes: log in with password `demo` and code `1234`. Even the page's
own browser-side Sleeper calls are rerouted to local fakes, so the preview
can't send a real login.
