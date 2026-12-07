# Changes

Newest first. Each `##` entry becomes the release notes shown by the app's
"Install update" button. Add one with every change to Code.gs / Index.html.

## Email alerts that arrive
- The alerts added in version 29 relied on Google's own email about a failed background check. That never reached you (week 13's empty TE spot sent nothing). Now the app emails you itself through Google, to your own Google address, when it needs you: logged out, a starting spot it can't fill, a player stuck in an IR spot, a safety check stopping a move, or checks failing for hours. That's at most once a day per problem.
- One-time setup, because Google only grants permissions it finds in the code you pasted: open your Apps Script project, replace Code.gs with the latest SleeperAutopilot.gs and save, then choose authorizeEmail in the function menu, click Run and allow. A test email arrives right away.
- The status card shows where alerts go and has a "Send test email" button. Without the permission, the old route (Google's failure email) is still tried.

## Smarter fill-ins
- In week 13, Colston Loveland (your only TE in SG Bears) was out, and the TE spot scored 0. The autopilot would only drop a bench player outside the top 100 for the rest of the season to fill it, and nobody qualified, not even Jayden Daniels, who was out too and only plays behind Jordan Love.
- Now a starting spot that would otherwise score nothing gets a free agent by dropping the bench player whose loss costs your lineups the fewest points over the remaining weeks (free agents count as the fallback), as long as that's less than the fill-in scores this week. Players who rarely start for you, such as a backup QB in a 1-QB league, a fifth RB or a player out himself, cost little. A player you'll need in the coming weeks costs a lot. On Sunday morning this would have picked up AJ Barner (TE) for Cam Skattebo, who was out and is your fifth RB.

## Five follow-ups
- Make room: when a player must come off IR and your roster is full (Sleeper then refuses every claim and pickup), the IR warning in the app has a "Make room" button. It drops your least valuable player (or the returning player himself, if he's worth the least) and moves him back. After Sleeper has accepted that once, the autopilot does it by itself, but only when the player it drops is outside the top 100 for the rest of the season. Otherwise it emails you.
- Safe mode: if FantasyPros' rankings can't be loaded at all, the autopilot no longer stops. Using only Sleeper (injury news, game times, its projections), it replaces every starter who can't play (out, doubtful, on bye) whose game hasn't started, and fills empty spots, with the bench player projected highest. Nothing else changes until the rankings are back. If it lasts over 6 hours, you get an email.
- Superflex: when fewer of your QBs play this week than you have QB and superflex spots, a non-QB plays superflex. If a healthy free-agent QB ranks clearly better there (10+ spots), he's picked up for the week, for a bench player who is easy to replace.
- A second claims check: claims still go in at 17:00 your time on Tuesday. A second check at 03:00 adds claims for news since then (a starter ruled out Tuesday night), planned around the claims already pending, which it never repeats.
- Automatic updates (switch on the status card, off unless you turn it on): new versions install by themselves at a quiet time, never within 3 hours of a kickoff or while games are under way. If the background check fails within 6 hours of an automatic update, the update is removed again (back to the version you pasted) and that version isn't installed automatically again.

## Covering the gaps
An independent review of every situation in a fantasy week turned up these. Each is now fixed and has a test.
- The autopilot tells you when it needs you. That covers being logged out, a player stuck in an IR spot with a full roster (Sleeper then refuses every claim and pickup), a safety check stopping a move, a starting spot that will score nothing with no fix, and checks failing for hours. The background check then ends with an error, at most once a day, and Google emails you a "Summary of failures for Google Apps Script" with what to do. No new permission is needed.
- A short refusal of your Sleeper login no longer stops the autopilot. Before, two refused requests 1.5 seconds apart logged you out until you logged in again. Background checks now retry for 3 hours first.
- Your league's final week: only that week counts. Any bench player not needed that week may be dropped to fill a starting spot, and there are no rest-of-season upgrades. Before, the championship could have a spot scoring nothing to protect a bench player's future value.
- One-week fill-ins are healthy players when one is available, not questionable ones. A questionable fill-in needed a backup of his own, which meant two pickups for one spot.
- A pickup Sleeper refuses twice in a week isn't tried again; the next best player is.
- A late waiver run: the autopilot looks again every 30 minutes until the run shows up, instead of waiting until the evening to start free agency.
- Top rolling waiver priority: a kicker or defense fill-in comes from free agency after waivers, not from a claim that would spend your priority.
- A player stuck in an IR spot is still only reported, now by email too. Dropping a player to make room needs a Sleeper action we haven't verified yet.

## Late backups
- A questionable starter now keeps a backup who can still come in once his inactives are out (90 minutes before kickoff). If everyone on your bench plays earlier, and would already be locked by then, the lineup keeps a starter with a later game on the bench and starts a bench player in his place. It only does this when the swap costs at most about a point. If the questionable starter is ruled out, the backup comes in; if he plays, almost nothing is lost. Example from week 11 in Wolfpack: Rico Dowdle (RB28, 1pm game) starts instead of Braelon Allen (RB27, 4:05pm), so Allen can replace Bhayshul Tuten (questionable, 4:25pm).
- The free-agent plan and the safety check now count a player as a backup only if his game hasn't started when the starter's inactives come out, and they judge backups on the lineup the autopilot actually sets. So no backup is picked up when the bench already covers the starter.

## Starters kept, spots filled
Fixes what happened to SG Bears' TE spot in week 10. On Thursday the autopilot swapped Hunter Henry (questionable, starting) for T.J. Hockenson (also questionable) for a small long-term gain. Hockenson was ruled out, and nothing filled TE because no bench player was "cheap enough".
- One of this week's starters is no longer dropped, before his game, for a player with an injury designation or no game this week. The move waits until after the starter's game. A healthy player who plays this week can still replace him if he's no worse this week.
- A starting spot that would score nothing is now filled from free agency, if need be by dropping your least valuable bench player outside the top 100 rest of season. That can include a player just picked up who can't play this week himself. On Sunday morning this would have brought Henry back for Hockenson.
- An injured player is only kept for an open IR spot if your league lets his status into IR. In both your leagues only players listed as IR are allowed, so a player who is "Out" can now be dropped.
- The safety check enforces the starter rule on every plan.

## Empty spots filled at once
- When a waiver claim or free-agent pickup drops a player who was in your starting lineup, the autopilot now fills that spot at its next check, instead of waiting until 30 hours before the next kickoff. If a later check fails, the autopilot still has a day of chances to fix the lineup before the game. Other lineup changes still wait for the 30-hour window, so they use the latest rankings and injury news.

## Backup QBs
- In a league that starts one QB, a QB is no longer picked up for a player at another position unless he would clearly start. A backup QB only plays in your starter's bye week (that week is covered by a one-week pickup), but he was valued at his overall ranking, as if he started. A check of about 2,000 plans in 340 real Sleeper leagues found this in 1 of 5 upgrades in 1-QB leagues. For example, Geno Smith for Alvin Kamara on a team that starts Josh Allen. Superflex leagues are unchanged.
- The safety check enforces this on every plan.

## Sensible depth
- An injured free agent no longer gets past the "no 4th QB" rule. In superflex, a 3rd QB is worth having, but past that an extra QB only replaces a QB. An injured QB on your roster used to not count, so the app suggested Deshaun Watson (Out, concussion) as a 4th QB while Kyler Murray is out, dropping Rico Dowdle. An injured pickup now counts everyone at his position. A healthy backup QB while one is out is still added (now: Daniel Jones for Rico Dowdle, who is on bye this week). The same applies to TEs past two.
- The free-agent plan no longer says an upgrade "waits until after his game" when it would never happen anyway.
- The safety check enforces the depth rule on every plan before anything is sent.

## This week first
- No move makes this week's lineup weaker while its games are still ahead. A rest-of-season upgrade that would drop a player who helps your lineup this week now waits until after his game, and the free-agent plan says so. Before, the app could drop a starter for a better long-term player who doesn't help this week (it suggested dropping Dylan Sampson, your RB2 this week, for Deebo Samuel).
- The safety check now also enforces this, and that a questionable starter never loses his backup, on every plan before anything is sent. The README lists everything the autopilot guarantees.
- Fixed from an independent review of real game-week situations:
  - IR spots follow your league's IR eligibility settings. A player who comes back from IR as Doubtful or Out (not allowed in your leagues) blocks every claim and pickup on Sleeper; the app now moves him back, or says exactly whom to drop, and holds claims until then.
  - Players in an open trade offer are never dropped by a pickup or claim.
  - FantasyPros down no longer stops the autopilot: it uses the last good rankings (up to 6 hours), and a kicker or defense page failing only leaves those spots as they are. A check that fails outright is now written to Activity.
  - A game with no kickoff time yet (postponed, rescheduled) is no longer treated as a bye.
  - A pickup or claim Sleeper keeps refusing is written to Activity once instead of every 30 minutes.
  - A single refused request from Sleeper is retried once before you're logged out.
  - Keeper and dynasty leagues never cut a stashed player missing from the redraft rankings, or one on IR.
- Fixed from a second review of those fixes:
  - Claims held for a player who must come off IR now wait instead of being skipped for the week, and go out as soon as he's off IR. This is reported even with Auto lineup off.
  - If your open trade offers can't be read, nobody is dropped until they can.
  - A kicker or defense ranking page that stays down is tried once per check (it could slow a check past Google's time limit), and the pickup plans keep working.
  - "No weaker lineup this week" also holds if an earlier claim in the plan is lost to another team.

## Backups and kickoff checks
- A questionable starter whose spot nobody on your roster could take if he's ruled out now gets a backup from free agency ahead of time, in the daytime: into an open roster spot first, otherwise for an easy-to-replace bench player. Only players whose game hasn't started by the time his inactives come out count as backups. It's part of "Cover byes and injuries", shows in the free-agent plan as "backup" and is picked up by the autopilot when auto claims are on.
- With autopilot on, there are now three extra checks before each kickoff (75, 50 and 30 minutes before), right after Sleeper marks the inactives, and the injury news is never more than 15 minutes old then. A starter ruled out late at night is swapped for his backup without anyone staying up.
- The better player still starts while he's only questionable; the backup comes in if he's ruled out.

## IR spots
- Players Sleeper lists as IR now move into an open IR spot by themselves (with Auto lineup on), so they stop taking a roster spot and a pickup can use it. Without autopilot, the league tab shows a Move to IR button. Players who are only Out stay where they are.
- The waiver and free-agent plans never drop an injured player (IR, Out, PUP or suspended) while an IR spot is open: he can go there instead. Before, a star headed to IR could be suggested as the drop.
- A healthy player still sitting in an IR spot goes back to the roster when there's room, because Sleeper blocks claims and pickups until he's off IR. If the roster is full, the league tab says so.
- The lineup card lists who is in your IR spots.

## Pending claims listed
- The waiver plan now lists each claim already pending on Sleeper (sent from the app or from sleeper.com): who you add, who you drop and, in FAAB leagues, your bid. Before, it only said how many there were.

## Calmer look
- Green now only marks what matters: the main button, your side of the matchup, the selected tab and your win chance. Your opponent's bars are grey, and "nothing to do" messages are a quiet line with a check instead of a green box.
- Easier to read in light mode: a darker green and darker grey text, so all text is clearly readable against its background.
- Line icons instead of emoji and symbols (lock, star, check, warning), so they look the same on every phone, and a flat bolt as the logo.
- Totals, points and positions use a fixed-width font so the digits line up, and the win bar has a midfield line at 50%.
- Even spacing, lighter type, sentence-case section titles and hover states on buttons. Nothing about what the app does has changed.

## Superflex QBs from projections
- In the superflex spot, how much a QB counts against a RB/WR/TE is now worked out each week from Sleeper's projections in your league's scoring (so 6-point passing TDs count), instead of a fixed boost. FantasyPros still decides which QB is better.
- The "Lean towards a 2nd QB" slider is gone: there's nothing to tune. If projections can't be loaded, the old fixed boost is used.

## Injury badges
- Players now show Sleeper's injury status as a badge, like on Sleeper: Q (questionable), D (doubtful), O / IR / SUS (out), and BYE. They appear in the lineup, the bench, both sides of the matchup, the waiver and free-agent lists, trade ideas and open offers.
- Tap a badge (or hover on a computer) to see the injury, e.g. "Questionable (Ankle)".

## League tabs, matchup projections, trade finder
- Each league has its own tab, and Activity (the history) has one too, so the page is much shorter. A dot on a tab means that league needs you.
- This week's matchup at the top of each league: every player's projected points for you and your opponent, the totals and your chance of winning, for the lineups as set or the best ones. During games it shows live points plus what's still to come, refreshing every 2 minutes while the page is open.
- Trade finder: Find trades checks every team for trades where both lineups get better for the rest of the season and yours gets better by more, with Offer on Sleeper to send one. Nothing is ever sent without your tap, and starred players are never offered.
- Open trade offers (sent and received) are listed with what they're worth to you.

## Safety checks
- Every plan is now checked against plain safety rules before anything changes. If a plan breaks one (that would be a bug), nothing happens in that league, automatically or with the buttons, and the league card says why.
- Fixed: a free-agent upgrade could choose to drop a player whose game had already started, which Sleeper doesn't allow.
- The free-agent and waiver plans now make their moves one at a time on the roster as it will be, so they no longer get in each other's way. No move leaves this week's lineup with a spot nobody can play in, swaps one empty spot for a harder one to fill (like the only QB who plays for a flex), or relies on another claim winning (including claims already pending on Sleeper).
- Claims still pending after the waiver run only go through next week, so they no longer hide (or invent) an empty spot this week.
- An upgrade that also fills an empty starting spot does both jobs (no second fill-in for the same spot). Fill-ins get first pick of the cheap bench players, and a player just picked up is never dropped for a one-week fill-in.
- A kicker or defense on bye who isn't top-12 is swapped for the fill-in instead of dropping a bench player. A top one already covered for his bye gets a better streamer in place of the cover, never a third kicker. A kicker who plays is never joined by a worse one just because a roster spot is open.
- Fixed: claims already pending on Sleeper (made on sleeper.com or by the app) could block a needed fill-in or show a false safety alarm after submitting.
- "Submit claims now" no longer reports a changed plan when free-agent pickups are also on screen.
- If Sleeper can't say who is still on waivers, no claims are planned, since they could be for free agents.
- If sending a claim fails, the autopilot tries again on its next check instead of giving up for the week.
- Position minimums count the claims already pending, and with a high rolling waiver priority an open roster spot no longer invites a marginal claim.
- The phone alerts card is gone.
- Behind the scenes, every update is now tested on simulated whole weeks and hundreds of random leagues, and a daily check runs the safety rules on your real leagues. An independent review's findings are kept as tests.

## Waiver plan after the waiver run
- After Wednesday's waiver run, players nobody claimed are free agents, so upgrades to them now show up under "Free agents now" (Add now, or the autopilot with auto claims on) instead of as claims that wouldn't process until next week. The waiver plan only lists players who are actually on waivers.
- Players on a bye week count as free agents until the week's first game, like on Sleeper.
- A player you picked up in the last 7 days needs twice the usual gain to be dropped again, so a fresh pickup isn't dropped the next day.
- A spare kicker/defense shows its real rest-of-season rank instead of "#999".
- The waiver plan and the free-agent plan never drop the same player, and free-agent upgrades count toward "Upgrades per week".

## Free-agent pickups
- After Wednesday's waiver run, starters who can't play (byes, injuries, kickers and defenses) are covered with free agents right away, without spending waiver priority.
- The autopilot does this in leagues with "Auto waiver claims and free agents" on; otherwise the league card shows the pickups with an "Add now" button (and an alert, if alerts are on).
- Only real free agents are picked up: not on a roster, not just dropped, and their game hasn't started. Pickups work exactly like sleeper.com's Add button.
- With a high rolling waiver priority, kicker/defense matchup swaps now come from free agency after waivers instead of being skipped.

## Phone alerts, bye-week fill-ins, smarter lineups
- Phone alerts (optional, through the free ntfy app): when something needs you, when the autopilot changes something, and when an update is out. In suggestions-only mode they tell you what to change.
- When a starter at any position is on bye or out and your bench can't fill in, the waiver plan picks up a one-week fill-in (until now only kickers and defenses got one).
- Tap ☆ next to a player to keep him: the waiver plan will never drop him.
- 6-point passing TDs (both your leagues) now count: QBs get a bigger superflex lean and higher waiver values.
- Rolling waivers (Wolfpack): with a high priority, upgrades must gain twice as much, and kicker/defense matchup swaps are skipped so the priority isn't wasted.
- Of two close starters, the later game goes in the flex, so a late scratch can still be swapped; a Questionable player needs to rank clearly better than a healthy one.
- Lighter on Sleeper: quiet checks download nothing, and the player list is fetched every 6 hours plus once after each game's inactives are announced.
- The buttons wait for a running background check, so two saves never overlap.

## Safety fixes from a full review
- If Sleeper's player list fails to download, the app keeps using its last copy, and it never takes a player out of your lineup without putting someone in.
- "Check lineups now" no longer changes anything in suggestions-only mode; it only tells you what it would change.
- "Submit claims now" sends exactly the claims on screen. If the plan changed since the page loaded, nothing is sent and you see the new plan.
- Waiver plans no longer drop the same player twice, treat a pending no-drop claim's roster spot as free, or let an injured pickup replace a healthy player you need.
- If your pending claims can't be read, no claims are submitted (they could repeat yours); the autopilot tries again later.
- Leagues with Monday waivers get their claims on Sunday evening instead of almost a week late.
- Failed checks now show as errors under "Last check" and are logged once, and a problem in one league no longer stops the other.
- Smaller fixes: no false bye warnings for defensive (IDP) players, text you're typing survives the update check, toggles update the page right away, and updates come from main once the app is merged there.

## Waiver fixes: weekly limit, kicker byes
- Claims already pending on Sleeper now count toward your weekly limit, so no surprise extra suggestions.
- When your top kicker/defense is on bye, it adds a one-week replacement by dropping an easy-to-replace bench player instead of leaving the spot empty.
- After the bye, the spare kicker/defense is the first player dropped for the next pickup.

## Lineups actually save
- "Apply now" (and the autopilot) now save the lineup for the right week: Sleeper keeps one lineup per week, and the old call only covered the league's current week, which lags a day behind. Sleeper quietly ignored it.
- After saving, the app checks what Sleeper stored and shows an error if it didn't take.
- No more pointless slot swaps (e.g. two RBs trading the RB and flex spots).

## Smarter waiver claims
- Won't drop a top-12 kicker or defense just to stream one week (e.g. during his bye).
- Won't stack extra QBs/TEs beyond useful depth at the cost of other positions; a 4th QB can only replace a QB.
- Injured (Out/IR) players no longer count toward position minimums, so it keeps enough healthy starters.

## Fix garbled "On a computer" steps
- Google cut off everything after "//" in the sleeper.com links, which scrambled the connect steps (and would have broken your profile picture). Links are now written so nothing gets cut.

## Updates without Google's script API
- "Install update" now stores the new version inside the app, so it no longer needs Google's Apps Script API, a Cloud project or extra permissions.
- If an installed update ever fails to load, the app runs the version you pasted and offers to remove the update.

## Connect via sleeper.com first
- Fixes "Invalid argument …/user/\"…\"": the user id copied from sleeper.com comes wrapped in quotes.
- The app now opens on "Connect via sleeper.com", since Sleeper blocks password logins from other sites with a captcha.
- Checks which Google permissions you actually granted (Google's screen has a checkbox for each) and shows an "Approve in Google" button for any that are missing.

## Easier "connect via sleeper.com"
- When Sleeper asks for a captcha, a "Connect via sleeper.com" button appears right under the message.
- Clearer phone steps, and a copy-paste console line for computers.
- If an update can't install, the message links straight to your script editor and quotes Google's reason.

## Install updates from the app
- New "Install update" button: future versions install from GitHub with one tap, no more pasting.
- The app shows which version it is running.

## Log in from your browser
- The login goes straight from your browser to Sleeper, which fixes "unable to confirm you're human".
- Clearer message when Sleeper wants a captcha, plus a phone-friendly sleeper.com fallback.

## First version
- Dashboard with Sleeper login, autopilot lineups and waiver claims.
