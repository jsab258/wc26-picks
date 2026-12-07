/**
 * Sleeper Autopilot: sets Sleeper lineups and waiver claims from FantasyPros
 * Expert Consensus Rankings (ECR), following each league's own rules.
 *
 * Runs as a Google Apps Script web app inside your own Google account:
 *  - the dashboard (Index.html) is deployed with access "Only myself",
 *  - your Sleeper session token is kept in your private UserProperties
 *    (your password is never stored),
 *  - a 30-minute time trigger (tick) runs the autopilot.
 *
 * Sleeper reads use the public REST API. Logging in and saving changes use
 * the private GraphQL endpoint Sleeper's own web app calls: unofficial, may
 * change without notice, and automated use may conflict with Sleeper's terms.
 *
 * Functions ending in "_" are private; the others are called by the UI.
 */

var SLEEPER_REST = 'https://api.sleeper.app/v1';
var SLEEPER_GQL = 'https://api.sleeper.app/graphql';
var SLEEPER_API = 'https://api.sleeper.com';  // projections and live game scores (read-only, no login)
var FP_BASE = 'https://www.fantasypros.com/nfl/rankings/';
var DP_IDS_URL = 'https://raw.githubusercontent.com/dynastyprocess/data/master/files/db_playerids.csv';

var FP = {
  OP: { PPR: 'ppr-superflex', HALF: 'half-point-ppr-superflex', STD: 'superflex' },
  FLEX: { PPR: 'ppr-flex', HALF: 'half-point-ppr-flex', STD: 'flex' },
  QB: 'qb', K: 'k', DST: 'dst',
  ROS: { PPR: 'ros-ppr-overall', HALF: 'ros-half-point-ppr-overall', STD: 'ros-overall' },
  ROS_K: 'ros-k', ROS_DST: 'ros-dst',
};

var DEFAULTS = {
  auto_lineup: true,         // autopilot sets this league's lineup
  auto_waivers: false,       // autopilot submits waiver claims (Tuesday evening)
  bench_statuses: ['Out', 'IR', 'PUP', 'Sus', 'Doubtful', 'NA', 'DNR', 'COV'],
  max_claims: 2,
  min_gain: 20,              // pickup must beat the dropped player by this many ROS spots
  faab_tiers: [[30, 0.25], [60, 0.15], [100, 0.08], [150, 0.04]],
  stream_k_def: true,
  stream_margin: 6,
  cover_byes: true,          // one-week pickup when a starter can't play and the bench can't fill in
  never_drop: [],
  min_roster: {},
};

var SLOT_ELIGIBILITY = {
  QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], K: ['K'], DEF: ['DEF'],
  FLEX: ['RB', 'WR', 'TE'], WRRB_FLEX: ['WR', 'RB'], REC_FLEX: ['WR', 'TE'],
  SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'],
};
var NON_STARTING = ['BN', 'IR', 'TAXI'];
var SKILL = ['QB', 'RB', 'WR', 'TE'];
var EMPTY = '0';
var UNRANKED = 999;      // player missing from the ECR list
var UNAVAILABLE = 5000;  // bye / injured: only start him if there is nobody else
var SPARE_MIN = 150;     // ROS value past which a bench player is easy to replace
var LAST_RESORT_MIN = 100;  // ...and past which he may go to fill a spot that would score nothing (if the
                            // season model can't be built; making room for an IR player by itself)
var LATE_FLEX = 0.4;     // flex slots: up to this many ECR spots for a later kickoff (keeps a swap open)
var QUESTIONABLE = 2;    // a Questionable player must rank this many spots better than a healthy one
var INACTIVES = 90 * 60; // NFL inactives come out this many seconds before kickoff
var LATE_PASS = 10 * 3600;  // the second claims check, this long after the claim window opens (02:00 UTC)
var SF_STREAM_MARGIN = 10;  // ECR spots a free-agent QB must beat the non-QB in the superflex spot by
var BACKUP_SWAP = 12;    // ECR spots a lineup may give up to keep a late backup for a questionable starter
// SUPER_FLEX without projections (Sleeper's didn't load): a QB counts this many ECR spots better,
// plus TD6_QB_LEAN more with 6-pt passing TDs (ECR assumes 4). With projections, see superflexLean_.
var SF_QB_LEAN = 10, TD6_QB_LEAN = 10;
var TD6_QB_VALUE = 0.85; // ...and QB waiver values count this much of their ECR rank (lower is better)
// Trade finder: a rest-of-season value v (an ECR-like rank) is worth roughly TOP - SLOPE * ln(v) points a
// game (never below FLOOR); kickers and defenses use their position rank.
var PPG_TOP = 24, PPG_SLOPE = 2.6, PPG_FLOOR = 4;
var KD_TOP = 9, KD_SLOPE = 1.1, KD_FLOOR = 3;
var INELIGIBLE = 1e9;
var EMPTY_COST = 1e6;
var TEAM_ALIASES = { JAC: 'JAX', WSH: 'WAS', LVR: 'LV', OAK: 'LV', LA: 'LAR', STL: 'LAR', SD: 'LAC' };

// ===================================================================
// Web app + UI API
// ===================================================================

function doGet() {
  // The single-file build (dist/SleeperAutopilot.gs) carries the page as UI_HTML.
  var page = typeof UI_HTML !== 'undefined' ? HtmlService.createHtmlOutput(UI_HTML)
                                            : HtmlService.createHtmlOutputFromFile('Index');
  return page.setTitle('Sleeper Autopilot').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** Everything the UI needs that doesn't require hitting Sleeper/FantasyPros. */
function getState() {
  var token = token_();
  var claims = token ? jwtClaims_(token) : {};
  return {
    connected: !!token,
    user: getJson_('user', null),
    mode: settings_().mode,
    tokenExpires: claims.exp || null,
    lastTick: getJson_('lastTick', null),
    autopilotScheduled: hasTrigger_(),
    log: getJson_('log', []),
    build: buildInfo_(),
    update: { installed: !!RUNNING_INSTALLED_, error: LOAD_ERROR_ || null,
              pasted: PASTED_BUILD_ ? PASTED_BUILD_.title : null },
    permissions: missingScopes_(CORE_SCOPES),
    alerts: alertsView_(),
    autoUpdate: settings_().autoUpdate,
    email: { address: ownerAddress_() || null, last: getJson_('last_email', null) },
    now: Date.now(),
  };
}

/** Live plan for every league (nothing is changed on Sleeper). */
function getDashboard() {
  var token = requireToken_();
  var ctx = new Ctx_(token);
  var s = settings_();
  var user = getJson_('user', {});
  var leagues = myLeagues_(ctx, user.user_id).map(function (data) {
    var cfg = leagueCfg_(s, data.league_id);
    try {
      var lg = new League_(ctx, data, user.user_id, cfg);
      var res = lg.evaluate({ lineup: true, waivers: true, freeAgents: true });
      if (lg.roster && data.status === 'in_season') res.matchup = matchupOrError_(lg);
      return res;
    } catch (e) {
      if (e.expired) throw e;
      // One league failing to load (e.g. Sleeper erroring on its rosters) mustn't hide the others.
      return { id: data.league_id, name: data.name || data.league_id, flags: [], slots: [], settings: cfg,
               notes: ["Couldn't load this league: " + (e.message || e)], lineup: null, waivers: null,
               status: data.status };
    }
  });
  return { state: getState(), week: ctx.state.week, season: ctx.state.league_season, leagues: leagues };
}

/** UI: install new versions by themselves, at a quiet time (no game soon or under way). */
function setAutoUpdate(on) {
  var s = settings_();
  s.autoUpdate = !!on;
  putJson_('settings', s);
  log_({ level: 'info', title: on ? 'Updates install automatically' : 'Updates install when you tap Install update' });
  return getState();
}

function setMode(mode) {
  var s = settings_();
  s.mode = mode === 'auto' ? 'auto' : 'suggest';
  putJson_('settings', s);
  deleteJson_('idle_until');
  ensureTrigger_();
  if (s.mode !== 'auto') scheduleKickoffChecks_(null, Date.now() / 1000);
  log_({ level: 'info', title: s.mode === 'auto' ? 'Autopilot turned on' : 'Autopilot paused (suggestions only)' });
  return getState();
}

function saveLeagueSettings(leagueId, patch) {
  var s = settings_();
  var cur = s.leagues[leagueId] || {};
  Object.keys(patch || {}).forEach(function (k) {
    if (k in DEFAULTS) cur[k] = patch[k];
  });
  s.leagues[leagueId] = cur;
  putJson_('settings', s);
  deleteJson_('idle_until');
  return leagueCfg_(s, leagueId);
}

function applyLineup(leagueId) {
  return withLock_(function () {
    return withLeague_(leagueId, function (lg) {
      var res = lg.evaluate({ lineup: true });
      if (!blocked_(res)) lg.applyLineup(res, 'manual');
      return res;
    });
  });
}

/**
 * Submit the claims the page showed: ``shown`` is [[add id, drop id, bid], ...]. The plan
 * is made again first, and if it changed in the meantime (new rankings, a player got
 * picked up) nothing is sent and the page shows the new plan to check instead.
 */
function submitClaims(leagueId, shown) {
  if (!shown) throw new Error('Reload the page and try again.');
  return withLock_(function () {
    return withLeague_(leagueId, function (lg) {
      var res = lg.evaluate({ freeAgents: true, waivers: true });  // as on the page: claims come after free agents
      var w = res.waivers;
      if (w && !w.error && claimKeys_(w.claims) !== shown.map(function (c) { return c.join('|'); }).join(',')) {
        w.changed = true;
        return res;
      }
      if (!blocked_(res)) lg.applyClaims(res, 'manual');
      return res;
    });
  });
}

/** UI: drop the player the page named to make room for someone who must come off IR. */
function makeRoom(leagueId, dropId) {
  return withLock_(function () {
    return withLeague_(leagueId, function (lg) {
      var r = lg.planReserve();
      var lead = r.stuck.filter(function (p) { return r.stuckLocked.indexOf(p) < 0; })[0];
      if (!lead || r.makeRoom !== dropId) throw new Error('The roster changed. Reload the page and try again.');
      return { lines: lg.makeRoom_(dropId, lead, 'manual') };
    });
  });
}

/** Make the IR change the page showed: players listed as IR in, healthy players back to the roster. */
function updateReserve(leagueId) {
  return withLock_(function () {
    return withLeague_(leagueId, function (lg) {
      var res = lg.evaluate({ reserve: true });
      if (!blocked_(res)) lg.applyReserve(res, 'manual');
      return res;
    });
  });
}

/** Pick up the free agents the page showed (same check as submitClaims). */
function addFreeAgents(leagueId, shown) {
  if (!shown) throw new Error('Reload the page and try again.');
  return withLock_(function () {
    return withLeague_(leagueId, function (lg) {
      var res = lg.evaluate({ freeAgents: true });
      var f = res.freeAgents;
      if (f && !f.error && !f.waiting && claimKeys_(f.claims) !== shown.map(function (c) { return c.join('|'); }).join(',')) {
        f.changed = true;
        return res;
      }
      if (!blocked_(res)) lg.applyFreeAgents(res, 'manual');
      return res;
    });
  });
}

/** Just this week's matchups: the page refreshes them every couple of minutes while games are on. */
function getMatchups() {
  var token = requireToken_();
  var ctx = new Ctx_(token);
  var s = settings_();
  var user = getJson_('user', {});
  return myLeagues_(ctx, user.user_id).filter(function (d) { return d.status === 'in_season'; }).map(function (data) {
    try {
      var lg = new League_(ctx, data, user.user_id, leagueCfg_(s, data.league_id));
      return { id: data.league_id, matchup: lg.roster ? matchupOrError_(lg) : null };
    } catch (e) {
      if (e.expired) throw e;
      return { id: data.league_id, matchup: { error: String(e.message || e) } };  // the other leagues still refresh
    }
  });
}

function matchupOrError_(lg) {
  try {
    return lg.matchup();
  } catch (e) {
    if (e.expired) throw e;
    return { error: String(e.message || e) };
  }
}

/** Trade ideas for one league, plus the offers already open on Sleeper. Nothing is sent. */
function findTrades(leagueId, opts) {
  return withLeague_(leagueId, function (lg) { return lg.findTrades(opts || {}); });
}

/**
 * Send one trade offer on Sleeper: ``offer`` is {rosterId, give: [ids], get: [ids]} as the page
 * showed it. Checked against the fresh rosters first; never sent by the autopilot.
 */
function proposeTrade(leagueId, offer) {
  if (!offer || !offer.give || !offer.get) throw new Error('Reload the page and try again.');
  return withLock_(function () {
    return withLeague_(leagueId, function (lg) { return lg.proposeTrade(offer); });
  });
}

/** A plan that fails the safety check is never carried out (the page shows why). */
function blocked_(res) {
  return !!(res.safety && res.safety.length);
}

function claimKeys_(claims) {
  return claims.map(function (c) {
    return [c.add.id, c.drop ? c.drop.id : null, c.bid === undefined ? null : c.bid].join('|');
  }).join(',');
}

/**
 * Check lineups right now, ignoring the 30-hour window. They're only saved when the
 * autopilot is on; in suggestions-only mode this just reports what it would change.
 */
function runNow() {
  withLock_(function () { autopilot_({ force: true }); });
  return getState();
}

/** One writer at a time: the buttons wait for a background check that's running. */
function withLock_(fn) {
  var lock = LockService.getUserLock();
  if (!lock.tryLock(30000)) throw new Error('The autopilot is busy right now. Try again in a minute.');
  try { return fn(); } finally { lock.releaseLock(); }
}

// ---- phone alerts ---------------------------------------------------------
// Push notifications through ntfy (https://ntfy.sh): free, no account, and it only
// needs the "connect to an external service" permission the app already has.
var NTFY_URL = 'https://ntfy.sh';

function alertsView_() {
  var a = settings_().alerts;
  return { on: !!a.topic, topic: a.topic || null, changes: a.changes !== false };
}

/** UI: turn alerts on (creates a private random topic), off, or choose whether changes are sent too. */
function saveAlerts(patch) {
  patch = patch || {};
  var s = settings_(), a = s.alerts;
  if (patch.on === true && !a.topic) a.topic = 'sleeper-autopilot-' + Utilities.getUuid().replace(/-/g, '').slice(0, 20);
  if (patch.on === false) a = {};
  if ('changes' in patch && a.topic) a.changes = !!patch.changes;
  s.alerts = a;
  putJson_('settings', s);
  deleteJson_('idle_until');
  return getState();
}

function testAlert() {
  var a = settings_().alerts;
  if (!a.topic) throw new Error('Turn alerts on first.');
  var r = sendAlert_(a.topic, { title: 'Sleeper Autopilot', message: 'Test alert: alerts reach this phone.',
                               tags: ['white_check_mark'] });
  if (r.code !== 200) throw new Error('ntfy refused the alert (HTTP ' + r.code + ').');
  return true;
}

function sendAlert_(topic, n) {
  return fetch_(NTFY_URL, { retries: 1, payload: { topic: topic, title: n.title, message: n.message,
                                                   priority: n.priority || 3, tags: n.tags || [],
                                                   click: appUrl_() || undefined } });
}

var ALERT_KINDS = {
  action: { priority: 4, tags: ['warning'] },         // needs you: always sent
  change: { priority: 3, tags: ['white_check_mark'] },  // the autopilot did something: optional
  info: { priority: 2, tags: ['arrow_up'] },            // e.g. a new version: always sent, quietly
};

/** Send a phone alert if they're on. With ``key``, the same alert goes out only once. */
function notify_(kind, title, message, key) {
  var a = settings_().alerts;
  if (!a.topic || (kind === 'change' && a.changes === false)) return;
  if (key) {
    var sent = getJson_('alerts_sent', {});
    if (sent[key]) return;
    sent[key] = Date.now();
    putJson_('alerts_sent', pruneDone_(sent));
  }
  try {
    sendAlert_(a.topic, { title: title, message: message, priority: ALERT_KINDS[kind].priority,
                          tags: ALERT_KINDS[kind].tags });
  } catch (e) { /* alerts are best effort */ }
}

/** Once a day, with alerts on: tell the phone when a new version is out. */
function checkUpdateDaily_() {
  if (!settings_().alerts.topic) return;
  var last = getJson_('update_checked', 0);
  if (Date.now() - last < 20 * 3600 * 1000) return;
  putJson_('update_checked', Date.now());
  try {
    var u = checkForUpdate();
    if (u.available) {
      notify_('info', 'Update available: ' + u.latest.title, 'Open Sleeper Autopilot and tap Install update.',
              'update:' + u.latest.id);
    }
  } catch (e) { /* try again tomorrow */ }
}

// ---- login ----------------------------------------------------------

var Q_LOGIN = 'query login($e: String!, $p: String!, $c: String) {' +
  ' login(email_or_phone_or_username: $e, password: $p, captcha: $c) { token } }';
var Q_LOGIN_CONTEXT = 'query login_context_by_email_or_phone_or_username($e: String!) {' +
  ' login_context_by_email_or_phone_or_username(email_or_phone_or_username: $e) }';
var M_SEND_CODE = 'mutation create_verification_code($e: String!, $c: String) {' +
  ' create_verification_code(email_or_phone: $e, captcha: $c) }';

function login(identifier, password) {
  identifier = String(identifier || '').trim();
  if (!identifier || !password) throw new Error('Enter your Sleeper email (or username) and password.');
  var data;
  try {
    data = gql_(Q_LOGIN, { e: identifier, p: String(password) });
  } catch (err) {
    if ((err.codes || []).indexOf('code_verification_required') >= 0) {
      gql_(M_SEND_CODE, { e: identifier });
      CacheService.getUserCache().put('pending_login', identifier, 900);
      var ctx = loginContext_(identifier) || {};
      return { needsCode: true, sentTo: ctx.masked_email || ctx.masked_phone || 'your email' };
    }
    if (/human|captcha/i.test(err.message)) throw new Error(CAPTCHA_MSG);
    throw new Error('Sleeper refused the login: ' + err.message);
  }
  if (!data || !data.login || !data.login.token) {
    throw new Error("Sleeper didn't accept that email/username and password.");
  }
  return finishLogin_(data.login.token, identifier);
}

function verifyCode(code) {
  var identifier = CacheService.getUserCache().get('pending_login');
  if (!identifier) throw new Error('The code request expired. Please log in again.');
  var data = gql_(Q_LOGIN, { e: identifier, p: String(code || '').trim() });
  if (!data || !data.login || !data.login.token) throw new Error("That code didn't work. Check the latest email from Sleeper.");
  return finishLogin_(data.login.token, identifier);
}

var CAPTCHA_MSG = 'Sleeper wants a captcha before it lets this login through (via Google). ' +
  'Connect via sleeper.com instead.';

/**
 * Save a Sleeper session obtained in the browser: either the page logged in
 * directly with Sleeper, or you pasted what the sleeper.com bookmarklet copied
 * ({"token": ..., "user_id": ...} or just the token).
 */
function connectWithToken(token, username, userId) {
  token = String(token || '').trim();
  if (token.charAt(0) === '{') {
    try {
      var o = JSON.parse(token);
      token = o.token || '';
      userId = userId || o.user_id;
    } catch (e) { /* fall through to the format check */ }
  }
  // sleeper.com keeps these JSON-encoded, so they can arrive wrapped in quotes.
  token = token.replace(/^"+|"+$/g, '');
  userId = String(userId || '').replace(/\D/g, '') || null;
  if (token.split('.').length !== 3) throw new Error("That doesn't look like a Sleeper login. Copy it again.");
  return finishLogin_(token, username, userId);
}

function logout() {
  store_().deleteProperty('token');
  log_({ level: 'info', title: 'Disconnected from Sleeper' });
  return getState();
}

function finishLogin_(token, identifier, userId) {
  var user = null;
  userId = userId || jwtClaims_(token).user_id;
  if (userId) user = sleeper_('/user/' + userId);
  if (!user && identifier && identifier.indexOf('@') < 0) user = sleeper_('/user/' + identifier);  // username
  if (!user && identifier) {
    var ctx = loginContext_(identifier);
    if (ctx && ctx.user_id) user = sleeper_('/user/' + ctx.user_id);
  }
  if (!user) throw new Error('Logged in, but could not work out which Sleeper user this is.');
  // Prove the token is accepted before saving it.
  var leagues = sleeper_('/user/' + user.user_id + '/leagues/nfl/' + sleeper_('/state/nfl').league_season) || [];
  if (leagues.length) {
    try {
      pendingWaivers_(token, leagues[0].league_id);
    } catch (e) {
      throw new Error(e.expired ? "Sleeper didn't accept that login. Please try again."
                                : 'Sleeper accepted the login but blocked this app from using it: ' + e.message);
    }
  }
  store_().setProperty('token', token);
  deleteJson_('idle_until');
  putJson_('user', { user_id: user.user_id, display_name: user.display_name, avatar: user.avatar });
  ensureTrigger_();
  log_({ level: 'info', title: 'Connected to Sleeper as ' + user.display_name });
  return getState();
}

function loginContext_(identifier) {
  try {
    return gql_(Q_LOGIN_CONTEXT, { e: identifier }).login_context_by_email_or_phone_or_username;
  } catch (e) {
    return null;
  }
}

// ===================================================================
// Autopilot (time trigger)
// ===================================================================

function tick() {
  var lock = LockService.getUserLock();
  if (!lock.tryLock(5000)) return;
  var alert = null;
  BACKGROUND_ = true;
  AUTH_OK_ = false;
  try {
    checkUpdateDaily_();
    autopilot_({ force: false });
  } catch (e) {
    // The whole check failed (e.g. FantasyPros or Sleeper down with no saved copy): say so once.
    var msg = String(e.message || e);
    recordTick_('error', msg);
    if (!getJson_('tick_crash_since', 0)) putJson_('tick_crash_since', Date.now());
    try { rollBackAutoUpdate_(msg); } catch (e2) { /* never in the way */ }
    if (getJson_('tick_crash', null) !== msg) {
      putJson_('tick_crash', msg);
      log_({ level: 'error', title: 'The background check failed', lines: [msg, 'It tries again every 30 minutes.'] });
      notify_('action', 'Background check failed', msg);
    }
  } finally {
    BACKGROUND_ = false;
    try { alert = ownerAlert_(); } catch (e) { /* never in the way of the check */ }
    lock.releaseLock();
  }
  if (!alert) return;
  // An email to your own Google address. Without that permission (an older paste of the code), the check
  // ends with an error instead, which makes Google email you a failure summary (once a day at most).
  try {
    emailOwner_('Sleeper Autopilot needs you', alert.replace(/^Sleeper Autopilot needs you: /, '') + '\n\n' + appUrl_());
    return;
  } catch (e) { /* no email permission: Google's failure email below */ }
  throw new Error(alert);
}

/** Your own Google address (the account the app runs as), or '' without that permission. */
function ownerAddress_() {
  try { return Session.getEffectiveUser().getEmail() || ''; } catch (e) { return ''; }
}

/** Email yourself through Google. Throws without the permission (see sendTestEmail). */
function emailOwner_(subject, body) {
  var to = ownerAddress_();
  if (!to) throw new Error(EMAIL_SETUP_MSG);
  MailApp.sendEmail(to, subject, body);
  putJson_('last_email', { at: Date.now(), subject: subject });
  log_({ level: 'info', title: 'Emailed you: ' + subject });
  return to;
}

var EMAIL_SETUP_MSG = "The app can't email you yet. Once: open your Apps Script project, replace Code.gs with the " +
  'latest SleeperAutopilot.gs and save, then choose authorizeEmail in the function menu, click Run and allow ' +
  '(tick Select all). It sends you a test email right away.';

/** UI: send yourself a test email, so you know alerts arrive. */
function sendTestEmail() {
  var to = emailOwner_('Sleeper Autopilot: test email', 'If you can read this, the autopilot can reach you. It emails ' +
    'you only when it needs you (logged out, a starting spot it cannot fill, a player stuck in an IR spot, ' +
    'a safety check stopping a move, checks failing for hours), at most once a day per problem.');
  return { to: to, state: getState() };
}

/** Run once from the Apps Script editor: Google asks for the email permission, then a test email goes out. */
function authorizeEmail() {
  return sendTestEmail().to;
}

/** Keys of tick problems that only you can fix (the autopilot can't work around them). */
var OWNER_PROBLEM = /:(ir-stuck|ir-back|waivers-ir|waivers-safety|fa-safety|lineup-safety|save|hole)$/;

/** What the autopilot needs from you, once a day while it lasts, or null. */
function ownerAlert_() {
  if (settings_().mode !== 'auto') return null;
  var problems = [];
  if (!token_()) problems.push('You are logged out of Sleeper, so the autopilot has stopped. Open the app and log in.');
  var owner = getJson_('owner_problems', {});
  Object.keys(owner).forEach(function (k) { problems.push(owner[k]); });
  var fpDown = getJson_('fp_down_since', 0);
  if (fpDown && Date.now() - fpDown > 6 * 3600 * 1000) {
    problems.push("FantasyPros' rankings have been unreachable for over 6 hours: the autopilot only replaces starters " +
                  "who can't play (safe mode), and makes no claims or pickups.");
  }
  var crash = getJson_('tick_crash_since', 0);
  if (crash && Date.now() - crash > 3 * 3600 * 1000) {
    problems.push('The background check has been failing for over 3 hours: ' + getJson_('tick_crash', ''));
  }
  if (!problems.length) return null;
  var key = new Date().toISOString().slice(0, 10) + '|' + problems.join('|');
  if (getJson_('owner_alerted', '') === key) return null;
  putJson_('owner_alerted', key);
  return 'Sleeper Autopilot needs you: ' + problems.join(' ') + ' (Details in the app.)';
}

function autopilot_(opts) {
  var token = token_();
  if (!token) return;
  var s = settings_();
  var auto = s.mode === 'auto';  // only then does anything get saved to Sleeper
  var alerting = !!s.alerts.topic && !opts.force;  // in suggestions-only mode, alerts say what to do
  if (!auto && !opts.force && !alerting) {
    recordTick_('idle', 'Suggestions only: autopilot is paused.');
    return;
  }
  // Nothing can need doing before this (no games within 30h, no waiver window): skip all downloads.
  if (!opts.force && Date.now() / 1000 < getJson_('idle_until', 0)) {
    recordTick_('ok', 'No games in the next 30h; nothing to do.');
    return;
  }
  var ctx, schedule;
  try {
    ctx = new Ctx_(token);
    schedule = ctx.ranks(FP.OP.PPR);
  } catch (e) {
    if (e.expired) throw e;
    // No rankings (FantasyPros down, no saved copy): still bench starters who can't play.
    try { safeMode_(token, auto, String(e.message || e)); } catch (e2) { if (e2.expired) throw e2; throw e; }
    return;
  }
  var user = getJson_('user', {});
  var nextKick = nextKickoff_(schedule, ctx.now);
  if (auto) {
    try {
      scheduleKickoffChecks_(nextKick, ctx.now);
    } catch (e) {
      log_({ level: 'warn', title: "Couldn't schedule the checks before kickoff", lines: [String(e.message || e)] });
    }
  }
  var lineupWindow = opts.force || (schedule.week === Number(ctx.state.week) && nextKick &&
                                    nextKick - ctx.now <= 30 * 3600);
  var done = getJson_('waivers_done', {});
  var summary = [], failed = false, wake = nextKick ? nextKick - 30 * 3600 : ctx.now + 3 * 3600;
  // A problem that persists is logged (and sent to the phone) once, not on every 30-minute check.
  var seen = getJson_('tick_errors', {}), errors = {}, owner = {};
  var fail = function (key, league, title, msg, logged) {
    failed = true;
    errors[key] = msg;
    if (OWNER_PROBLEM.test(key)) owner[key] = league + ': ' + title + '. ' + msg;
    if (seen[key] === msg) return;
    if (!logged) log_({ level: 'error', league: league, title: title, lines: [msg] });
    notify_('action', league + ': ' + title.toLowerCase(), msg);
  };
  try {
    myLeagues_(ctx, user.user_id).forEach(function (data) {
      var name = data.name || data.league_id;
      try {
        var cfg = leagueCfg_(s, data.league_id);
        var lg = new League_(ctx, data, user.user_id, cfg);
        if (!lg.roster || data.status !== 'in_season') return;
        // IR first: a player moved there frees a roster spot for the pickups and claims below. Moving
        // players needs Auto lineup; a player who must come off IR is reported either way.
        if (auto) {
          var rres = lg.evaluate({ reserve: true }), rv = rres.reserve;
          if (rv && rv.error) {
            summary.push(name + ": couldn't check IR");
            fail(lg.id + ':ir', name, 'IR check failed', rv.error);
          } else if (rv && cfg.auto_lineup && (rv.moves.length || rv.back.length)) {
            if (blocked_(rres)) {
              summary.push(name + ': IR change held back by a safety check');
              fail(lg.id + ':ir-safety', name, 'Safety check stopped the IR change', rres.safety.join(' '));
            } else {
              lg.applyReserve(rres, 'autopilot');
              if (rv.applied) {
                summary.push(name + ': IR updated');
                notify_('change', name + ': IR updated', reserveLines_(rv).join('\n'));
              } else {
                summary.push(name + ': updating IR failed');
                fail(lg.id + ':ir-save', name, 'Updating IR failed', rv.applyError, true);
              }
            }
          }
          // Stuck players whose game has started can only come off IR after this week's games (then the
          // autopilot moves them back if there's room); the others need you to make room.
          var stuckNow = rv && rv.stuck ? rv.stuck.filter(function (v) {
            return !rv.stuckLocked.some(function (x) { return x.id === v.id; });
          }) : [];
          if (rv && !rv.error && !cfg.auto_lineup && rv.back.length) {
            var backWho = rv.back.map(function (v) { return v.name; }).join(', ');
            summary.push(name + ': ' + backWho + ' must come off IR');
            fail(lg.id + ':ir-back', name, backWho + ' must come off IR', backWho + " isn't allowed in an IR spot any more, " +
                 'so Sleeper refuses every claim and pickup. Tap "Move back to roster" in the app (or turn on Auto lineup).');
          }
          // Once Sleeper has accepted one drop (from the app's button), the autopilot makes room by itself:
          // the stuck player himself if he's worth the least, else a bench player outside the top 100.
          var roomFor = stuckNow[0], roomDrop = rv && rv.makeRoom;
          var cheap = roomDrop && roomFor && (roomDrop.id === roomFor.id ||
                      (lg.rosValueFn_()(roomDrop.id) || UNRANKED) >= LAST_RESORT_MIN);
          if (cheap && cfg.auto_lineup && cfg.auto_waivers && getJson_('drop_verified', 0) && !blocked_(rres)) {
            try {
              lg.makeRoom_(roomDrop.id, roomFor.id, 'autopilot');
              summary.push(name + ': made room for ' + roomFor.name);
              lg = new League_(ctx, data, user.user_id, cfg);  // fresh roster for the steps below
              stuckNow = [];
            } catch (e) {
              if (e.expired) throw e;
              fail(lg.id + ':ir-room', name, 'Making room failed', String(e.message || e));
            }
          }
          if (stuckNow.length) {
            var who = stuckNow.map(function (v) { return v.name; }).join(', ');
            summary.push(name + ': ' + who + ' must come off IR');
            fail(lg.id + ':ir-stuck', name, who + ' must come off IR', who + " isn't allowed in an IR spot any more and the " +
                 "roster is full, so Sleeper refuses every claim and pickup. " +
                 (rv.makeRoom ? 'Tap "Make room" in the app (it drops ' + rv.makeRoom.name + ', your least valuable player, and ' +
                  'moves ' + stuckNow[0].name + ' back), or do it on Sleeper.' : 'Drop a player on Sleeper, then move him back to the roster.'));
          }
        }
        // After this week's waivers: fill holes with free agents (no waiver priority spent).
        if (cfg.auto_waivers && !opts.force && Number(lg.settings.leg) === Number(ctx.state.week)) {
          var fres = lg.evaluate({ freeAgents: true }), f = fres.freeAgents || {};
          if (f.error) {
            summary.push(name + ": couldn't check free agents");
            fail(lg.id + ':fa', name, 'Free-agent check failed', f.error);
          } else if (blocked_(fres)) {
            summary.push(name + ': free agents held back by a safety check');
            fail(lg.id + ':fa-safety', name, 'Safety check stopped free-agent pickups', fres.safety.join(' '));
          } else if (f.irBlocked) {
            summary.push(name + ': pickups wait until ' + f.irBlocked.join(', ') + ' is off IR');
          } else if (f.claims && f.claims.length && !f.pendingUnknown) {
            if (auto) {
              lg.applyFreeAgents(fres, 'autopilot');
              var added = f.claims.filter(function (c) { return c.submitted; }).length;
              var badFa = f.claims.filter(function (c) { return c.error; });
              summary.push(name + ': ' + added + ' free agent' + (added === 1 ? '' : 's') + ' added' +
                           (badFa.length ? ', ' + badFa.length + ' failed (retrying)' : ''));
              if (added) notify_('change', name + ': free agents picked up', claimLines_(f, false).join('\n'));
              if (badFa.length) {
                fail(lg.id + ':fa-failed', name, 'A free-agent pickup failed', badFa.map(function (c) {
                  return c.add.name + ': ' + c.error;
                }).join(' '));
                var refused = getJson_('fa_refused', {}), weekKey = lg.id + ':' + lg.settings.leg + ':';
                Object.keys(refused).forEach(function (k) {  // only this week's refusals are kept
                  if (k.indexOf(lg.id + ':') === 0 && k.indexOf(weekKey) !== 0) delete refused[k];
                });
                badFa.forEach(function (c) { refused[weekKey + c.add.id] = (refused[weekKey + c.add.id] || 0) + 1; });
                putJson_('fa_refused', refused);
              }
              if (added) lg = new League_(ctx, data, user.user_id, cfg);  // fresh roster for the lineup below
            } else if (alerting) {
              notify_('action', name + ': free agents to add', claimLines_(f, false).join('\n') +
                      '\nOpen Sleeper Autopilot and tap Add now.', 'fa:' + lg.id + ':' + claimKeys_(f.claims));
            }
          }
        }
        // A starting spot left empty (a claim or pickup dropped a starter) is filled at once instead
        // of from 30 hours before kickoff: more chances to fix it if a later check fails.
        var hole = !lineupWindow && auto && cfg.auto_lineup && !lg.settings.best_ball &&
                   schedule.week === Number(ctx.state.week) && lg.lineupHole_();
        if ((lineupWindow || hole) && !lg.settings.best_ball && (cfg.auto_lineup || !auto)) {
          var res = lg.evaluate({ lineup: true }), l = res.lineup || {};
          if (l.error) {
            summary.push(name + ": couldn't check the lineup");
            fail(lg.id + ':lineup', name, 'Lineup check failed', l.error);
          } else if (blocked_(res)) {
            summary.push(name + ': lineup held back by a safety check');
            fail(lg.id + ':lineup-safety', name, 'Safety check stopped the lineup', res.safety.join(' '));
          } else if (l.changes && auto) {
            lg.applyLineup(res, 'autopilot');
            if (l.applied) {
              summary.push(name + ': lineup updated');
              notify_('change', name + ': lineup updated', lineupLines_(l).join('\n'));
            } else {
              summary.push(name + ': saving the lineup failed');
              fail(lg.id + ':save', name, 'Saving the lineup failed', l.applyError, true);
            }
          } else if (l.changes) {
            summary.push(name + ': ' + l.changes + ' lineup change' + (l.changes > 1 ? 's' : '') + ' suggested');
            if (alerting) {
              notify_('action', name + ': lineup changes to make', lineupLines_(l).join('\n') +
                      '\nOpen Sleeper Autopilot and tap Apply now.', 'suggest:' + lg.id + ':' + l.starters.join(','));
            }
          }
          if (alerting && l.warnings) {
            l.warnings.forEach(function (w) {
              notify_('action', name + ": a starter can't play", w, 'warn:' + lg.id + ':' + l.week + ':' + w);
            });
          }
          // Reaches you only once nothing else can fix it: free agency is open (the pickups above found
          // nobody to bring in) or the autopilot may not pick up players.
          if (auto && cfg.auto_lineup && l.warnings && l.warnings.length &&
              (!cfg.auto_waivers || Number(lg.settings.leg) === Number(ctx.state.week))) {
            // Not a failed check (everything that could be done was done), but it needs you.
            summary.push(name + ": a starter can't play and nobody can replace him");
            var holeKey = lg.id + ':hole', holeMsg = l.warnings.join(' ');
            errors[holeKey] = holeMsg;
            owner[holeKey] = name + ": a starting spot will score nothing and the autopilot can't fill it. " + holeMsg;
            if (seen[holeKey] !== holeMsg) log_({ level: 'warn', league: name, title: "A starter can't play", lines: [holeMsg] });
          }
        }
        var win = waiverWindow_(lg, ctx.now);
        if (cfg.auto_waivers) {
          var next = nextWaiverWindow_(lg, ctx.now);
          if (next) wake = Math.min(wake, next);
          // Waivers run the next morning (~03:05 New York time); free agents open up after that.
          var faOpen = next && next - 7 * 86400 + 17 * 3600;
          if (faOpen && faOpen > ctx.now) wake = Math.min(wake, faOpen);
          // Past that and the waiver run not seen yet (it can run late): look again in 30 minutes.
          if (faOpen && faOpen <= ctx.now && ctx.now - faOpen < 6 * 3600 &&
              Number(lg.settings.leg) !== Number(ctx.state.week)) wake = Math.min(wake, ctx.now + 1800);
        }
        // Claims go in at the window's first check; a second check 10 hours later (02:00 UTC, before the
        // run) adds claims for news since then (a starter ruled out Tuesday night), planned around the
        // ones already pending, which it never repeats.
        var winStart = win ? Date.parse(win + 'T16:00:00Z') / 1000 : 0;
        var pass = !win ? null : !done[lg.id + ':' + win] ? lg.id + ':' + win
          : ctx.now >= winStart + LATE_PASS && !done[lg.id + ':' + win + ':late'] ? lg.id + ':' + win + ':late' : null;
        if (cfg.auto_waivers && win && !done[lg.id + ':' + win + ':late']) wake = Math.min(wake, Math.max(ctx.now + 60, winStart + LATE_PASS));
        if (cfg.auto_waivers && !opts.force && pass) {
          var late = /:late$/.test(pass);
          var wres = lg.evaluate({ waivers: true }), w = wres.waivers || {};
          if (w.error || w.pendingUnknown) {
            summary.push(name + ": couldn't plan waiver claims");
            fail(lg.id + ':waivers', name, 'Waiver planning failed', w.error || PENDING_UNKNOWN_MSG);
            return;  // try again on the next tick
          }
          if (w.irBlocked) {  // not done: once he's off IR, the next check in the window plans and sends them
            summary.push(name + ': claims wait until ' + w.irBlocked.join(', ') + ' is off IR');
            fail(lg.id + ':waivers-ir', name, 'Waiver claims are waiting', 'No claims until ' + w.irBlocked.join(', ') +
                 " is off IR: Sleeper refuses them while someone the league doesn't allow there sits in an IR spot.");
            return;
          }
          if (blocked_(wres)) {
            summary.push(name + ': claims held back by a safety check');
            fail(lg.id + ':waivers-safety', name, 'Safety check stopped the waiver claims', wres.safety.join(' '));
            return;
          }
          if (!auto) {
            if (w.claims.length && !late) {
              notify_('action', name + ': waiver claims to make', claimLines_(w, lg.faab).join('\n') +
                      '\nOpen Sleeper Autopilot and tap Submit claims now.', 'claims:' + lg.id + ':' + win);
            }
            return;
          }
          lg.applyClaims(wres, 'autopilot');
          var bad = w.claims.filter(function (c) { return c.error; });
          var sent = w.claims.length - bad.length;
          if (bad.length) {
            // Not marked done: the next check plans again (the claims that went through are pending
            // on Sleeper by then) and retries the rest while the window is open.
            summary.push(name + ': ' + sent + ' claim(s), ' + bad.length + ' failed (retrying)');
            fail(lg.id + ':claims', name, 'Some waiver claims failed', bad.map(function (c) {
              return c.add.name + ': ' + c.error;
            }).join(' '));
            return;
          }
          done[pass] = Date.now();
          putJson_('waivers_done', pruneDone_(done));
          if (!late || w.claims.length) summary.push(name + ': ' + w.claims.length + (late ? ' more' : '') + ' claim(s)');
          if (w.claims.length) notify_('change', name + ': waiver claims submitted', claimLines_(w, lg.faab).join('\n'));
        }
      } catch (e) {
        if (e.expired) throw e;
        summary.push(name + ': error');
        fail(data.league_id + ':league', name, "Couldn't check this league", String(e.message || e));
      }
    });
  } catch (e) {
    if (e.expired) { recordTick_('error', e.authRetry ? e.message : EXPIRED_MSG); return; }
    throw e;
  }
  putJson_('tick_errors', errors);
  putJson_('owner_problems', owner);
  deleteJson_('tick_crash');
  deleteJson_('tick_crash_since');
  deleteJson_('fp_down_since');
  if (!opts.force) {
    try { autoUpdate_(schedule, ctx.now); } catch (e) { log_({ level: 'warn', title: 'Automatic update failed', lines: [String(e.message || e)] }); }
  }
  if (!opts.force && !lineupWindow && !failed) putJson_('idle_until', Math.min(wake, ctx.now + 12 * 3600));
  var idle = !lineupWindow ? 'No games in the next 30h; nothing to do.' : 'Checked lineups: all optimal.';
  recordTick_(failed ? 'error' : 'ok', summary.length ? summary.join(' · ') : idle);
}

function lineupLines_(l) {
  var lines = l.benched.map(function (p) { return 'OUT ' + p.name + (p.why ? ' (' + p.why + ')' : ''); })
    .concat(l.lineup.filter(function (p) { return p.isNew; }).map(function (p) { return 'IN  ' + p.name + ' → ' + p.slot; }));
  return lines.length ? lines : ['Same players, new spots (a later game goes in the flex).'];
}

function reserveLines_(r) {
  return r.moves.map(function (v) { return 'To IR: ' + v.name; })
    .concat(r.back.map(function (v) { return 'Off IR: ' + v.name; }));
}

function claimLines_(w, faab) {
  return w.claims.map(function (c) {
    return (c.error ? 'FAILED ' : '') + '+ ' + c.add.name + (c.drop ? ', drop ' + c.drop.name : '') +
      (faab && c.bid !== null ? ' ($' + c.bid + ')' : '') + (c.error ? ': ' + c.error : '');
  });
}

var OUT_STATUSES = ['Out', 'IR', 'Doubtful', 'Sus', 'PUP', 'NA'];

/**
 * Safe mode, for a check that can't get FantasyPros' rankings: from Sleeper alone (injury statuses,
 * game times and its projections), every starter who can't play (out, doubtful, bye) whose game
 * hasn't started, and every empty spot, gets the bench player projected highest who can. Nothing
 * else changes, and no claims or pickups are made.
 */
function safeMode_(token, auto, why) {
  var state = sleeper_('/state/nfl', true), season = state.league_season, week = Number(state.week);
  var players = playersSlim_(30 * 60), games = gameStates_(season, week);
  var user = getJson_('user', {}), s = settings_(), changed = [];
  var nm = function (p) { return (players[p] || [p])[0]; };
  myLeagues_({ state: state }, user.user_id).forEach(function (data) {
    var cfg = leagueCfg_(s, data.league_id);
    if (!auto || data.status !== 'in_season' || !cfg.auto_lineup || (data.settings || {}).best_ball) return;
    var rosters = sleeper_('/league/' + data.league_id + '/rosters', true) || [];
    var me = rosters.filter(function (r) { return r.owner_id === user.user_id; })[0];
    if (!me) return;
    var slots = starterSlots_(data.roster_positions || []);
    var mm = (sleeper_('/league/' + data.league_id + '/matchups/' + week, true) || [])
      .filter(function (m) { return m.roster_id === me.roster_id; })[0];
    var starters = ((mm && mm.starters && mm.starters.length ? mm.starters : me.starters) || []).slice();
    var proj = {};
    try { proj = projectedPoints_(data.league_id, data.scoring_settings || {}, season, week); } catch (e) { /* ranks by status only */ }
    var off = (me.reserve || []).concat(me.taxi || []);
    var active = (me.players || []).filter(function (p) { return off.indexOf(p) < 0; });
    var game = function (p) {
      var x = players[p];
      return x ? games[normTeam_(x[1] === 'DEF' ? p : x[2])] : null;
    };
    var locked = function (p) { var g = game(p); return !!g && g.status !== 'pre'; };
    var cantPlay = function (p) { return !players[p] || !game(p) || OUT_STATUSES.indexOf(players[p][3]) >= 0; };
    var fits = function (p, slot) {
      var x = players[p];
      return !!x && (x[4] || [x[1]]).some(function (pos) { return SLOT_ELIGIBILITY[slot].indexOf(pos) >= 0; });
    };
    var next = starters.slice(), moved = [];
    slots.forEach(function (slot, i) {
      var p = next[i];
      if (!SLOT_ELIGIBILITY[slot] || (p && p !== EMPTY && (locked(p) || !cantPlay(p)))) return;
      var best = null;
      active.forEach(function (b) {
        if (next.indexOf(b) >= 0 || locked(b) || cantPlay(b) || !fits(b, slot)) return;
        if (!best || (proj[b] || 0) > (proj[best] || 0)) best = b;
      });
      if (!best) return;
      moved.push((p && p !== EMPTY ? 'OUT ' + nm(p) + ' / ' : '') + 'IN ' + nm(best) + ' → ' + slot);
      next[i] = best;
    });
    if (!moved.length) return;
    setStarters_(token, data.league_id, me.roster_id, next, week, data.settings.leg);
    log_({ level: 'change', league: data.name, title: 'Lineup updated in safe mode (autopilot)', lines: moved });
    changed.push(data.name + ': ' + moved.length + ' change' + (moved.length > 1 ? 's' : ''));
  });
  if (!getJson_('fp_down_since', 0)) putJson_('fp_down_since', Date.now());
  recordTick_('error', "Safe mode: FantasyPros' rankings couldn't be loaded (" + why + '), so only starters who can\'t ' +
              'play were replaced' + (changed.length ? ' (' + changed.join(', ') + ')' : ' (none needed)') +
              '. No claims or pickups until the rankings are back.');
}

function nextKickoff_(list, now) {
  var next = null;
  Object.keys(list.teamKickoff).forEach(function (t) {
    var k = list.teamKickoff[t];
    if (k > now && (next === null || k < next)) next = k;
  });
  return next;
}

/** The league's waiver day as a JS weekday (0 = Sunday), or null with daily waivers. */
function waiverDay_(lg) {
  if (lg.settings.daily_waivers) return null;
  var wd = lg.settings.waiver_day_of_week;
  if (wd === undefined || wd === null) wd = 2;  // Sleeper's default, Wednesday
  return (Number(wd) + 1) % 7;  // Sleeper: 0=Mon; JS: 0=Sun
}

/** Claims go in the evening before the league's waiver day (UTC). Returns a window id or null. */
function waiverWindow_(lg, now) {
  var waiverDay = waiverDay_(lg);
  if (waiverDay === null) return null;
  var d = new Date(now * 1000);
  var day = d.getUTCDay(), hour = d.getUTCHours();
  var before = (waiverDay + 6) % 7;
  if ((day === before && hour >= 16) || (day === waiverDay && hour < 5)) {
    var start = new Date(d.getTime() - (day === waiverDay ? 86400000 : 0));
    return start.toISOString().slice(0, 10);
  }
  return null;
}

/** When the next claim window opens (epoch seconds), or null. */
function nextWaiverWindow_(lg, now) {
  var waiverDay = waiverDay_(lg);
  if (waiverDay === null) return null;
  var d = new Date(now * 1000), day0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
  for (var i = 0; i < 8; i++) {
    var t = day0 + i * 86400 + 16 * 3600;
    if (new Date(t * 1000).getUTCDay() === (waiverDay + 6) % 7 && t > now) return t;
  }
  return null;
}

function pruneDone_(done) {
  var cutoff = Date.now() - 21 * 86400000;
  Object.keys(done).forEach(function (k) { if (done[k] < cutoff) delete done[k]; });
  return done;
}

function recordTick_(status, msg) {
  putJson_('lastTick', { ts: Date.now(), status: status, msg: msg });
}

function ensureTrigger_() {
  if (!hasTrigger_()) ScriptApp.newTrigger('tick').timeBased().everyMinutes(30).create();
}

/** The every-30-minutes check (the one-off kickoff checks below run the same function). */
function hasTrigger_() {
  var extra = (getJson_('kickoff_checks', null) || {}).ids || [];
  return ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === 'tick' && extra.indexOf(t.getUniqueId()) < 0;
  });
}

/**
 * Extra checks before the next kickoff (75, 50 and 30 minutes before), right after Sleeper marks
 * the inactives (about 90 minutes before), so a starter ruled out is swapped for his backup in time
 * at any hour. One-off triggers for the next kickoff only (Google allows 20 per script); with no
 * ``nextKick`` they're removed.
 */
function scheduleKickoffChecks_(nextKick, now) {
  var st = getJson_('kickoff_checks', null);
  if (st && st.at === nextKick) return;
  var old = (st && st.ids) || [];
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (old.indexOf(t.getUniqueId()) >= 0) ScriptApp.deleteTrigger(t);
  });
  var ids = [];
  if (nextKick) {
    [75, 50, 30].forEach(function (min) {
      var at = nextKick - min * 60;
      if (at > now + 60) ids.push(ScriptApp.newTrigger('tick').timeBased().at(new Date(at * 1000)).create().getUniqueId());
    });
  }
  if (ids.length || st) putJson_('kickoff_checks', { at: nextKick || null, ids: ids });
}

// ===================================================================
// Self-update from GitHub
// ===================================================================

// The single-file build carries BUILD_INFO (id, version, release notes) and ends
// by calling loadInstalledUpdate_(). Installing an update stores the newer build's
// full text in this user's script storage; every execution (page, button, timer)
// then evaluates it on top of the pasted code, replacing every function. No Google
// API or extra permission is involved, and the pasted code stays as the fallback.
var UPDATE_URLS = [
  'https://raw.githubusercontent.com/jsab258/wc26-picks/main/fantasy/apps-script/dist/SleeperAutopilot.gs',
  'https://raw.githubusercontent.com/jsab258/wc26-picks/ccr-23b89428-f20cvp/fantasy/apps-script/dist/SleeperAutopilot.gs',
];
// No initializers on purpose: the installed code re-declares these while it loads,
// and a "var x = ..." there would reset them mid-load.
var INSTALLING_, PASTED_BUILD_, RUNNING_INSTALLED_, LOAD_ERROR_;
var GLOBAL_ = this;

function buildInfo_() {
  return typeof BUILD_INFO !== 'undefined' ? BUILD_INFO : { id: 'dev', version: 0, title: 'development copy', notes: [] };
}

function readBuildInfo_(text) {
  var m = /\nvar BUILD_INFO = (\{.*\});\n/.exec(text);
  return m ? JSON.parse(m[1]) : { id: 'legacy', version: 0, title: 'older build', notes: [] };
}

/**
 * The build published on GitHub: main's once main has one, the development branch's
 * until then. Main being unreachable is not a reason to fall back to the branch.
 */
function latestBuild_() {
  for (var i = 0; i < UPDATE_URLS.length; i++) {
    var r = fetch_(UPDATE_URLS[i], { retries: 1 });
    if (r.code === 404) continue;
    if (r.code !== 200) return null;
    return { info: readBuildInfo_(r.text), text: r.text };
  }
  return null;
}

/**
 * Runs at the end of the pasted file. An installed update only applies on top of
 * the exact paste it was installed on, so pasting a different build by hand
 * always wins.
 */
function loadInstalledUpdate_() {
  if (INSTALLING_) return;  // this is the installed code itself loading
  PASTED_BUILD_ = buildInfo_();
  var pkg = getJson_('engine', null);
  if (!pkg || pkg.base !== PASTED_BUILD_.id) return;
  INSTALLING_ = true;
  try {
    // Global eval: redefines every function and setting. It parses the whole text
    // before running any of it, so a damaged copy fails without half-loading.
    (0, eval)(pkg.code);
    RUNNING_INSTALLED_ = true;
  } catch (e) {
    LOAD_ERROR_ = String(e.message || e);
  } finally {
    INSTALLING_ = false;
  }
}

// Google's consent screen has a checkbox per permission (granular consent), and an
// unticked one is simply not granted: the script still runs and isn't asked again.
var CORE_SCOPES = ['https://www.googleapis.com/auth/script.external_request',
                   'https://www.googleapis.com/auth/script.scriptapp'];

/** {scopes: [...not granted], url: Google's approval page} or null when all are granted. */
function missingScopes_(scopes) {
  try {
    var mode = ScriptApp.AuthMode.FULL, required = ScriptApp.AuthorizationStatus.REQUIRED;
    var missing = scopes.filter(function (sc) {
      return ScriptApp.getAuthorizationInfo(mode, [sc]).getAuthorizationStatus() === required;
    });
    if (!missing.length) return null;
    return { scopes: missing, url: ScriptApp.getAuthorizationInfo(mode, scopes).getAuthorizationUrl() };
  } catch (e) {
    return null;  // runtime without per-scope checks: nothing we can tell
  }
}

/** UI: is there a newer build than the one running? */
function checkForUpdate() {
  var cur = buildInfo_();
  var latest = latestBuild_();
  if (!latest) return { current: cur, error: "Couldn't reach GitHub to check for updates." };
  var available = latest.info.id !== cur.id && latest.info.version >= cur.version;
  return { current: cur, latest: latest.info, available: available,
           notes: available ? latest.info.notes.slice(0, Math.max(1, latest.info.version - cur.version)) : [] };
}

/** UI: download the newest build and store it; it takes over from the next run on. */
function installUpdate(expectedId) {
  var latest = latestBuild_();
  if (!latest) throw new Error("Couldn't download the update from GitHub.");
  if (expectedId && expectedId !== AUTO_ && latest.info.id !== expectedId) throw new Error('An even newer update just appeared. Check again.');
  var text = latest.text;
  var complete = text.indexOf('function doGet(') >= 0 && text.indexOf('\nvar UI_HTML = ') >= 0 &&
    /\nloadInstalledUpdate_\(\);\n$/.test(text);
  try {
    if (complete) new Function(text);
  } catch (e) {
    complete = false;
  }
  if (!complete) throw new Error('The downloaded update looks incomplete, so it was not installed.');
  putJson_('engine', { base: (PASTED_BUILD_ || buildInfo_()).id, info: latest.info, code: text, at: Date.now() });
  log_({ level: 'info', title: 'Installed update "' + latest.info.title + '"' + (expectedId === AUTO_ ? ' automatically' : '') });
  return { info: latest.info, url: appUrl_() };
}

var AUTO_ = '(automatic)';
var UPDATE_QUIET = 3 * 3600;  // no automatic install this close to a kickoff (or this soon after one)

/**
 * With automatic updates on: at most every 6 hours, at a quiet time, install a newer build. If the
 * background check then fails within 6 hours, the update is removed again (back to the version you
 * pasted, which keeps running) and that build isn't installed automatically again.
 */
function autoUpdate_(schedule, now) {
  if (!settings_().autoUpdate || now - getJson_('auto_update_checked', 0) < 6 * 3600) return;
  var kicks = schedule ? schedule.teamKickoff || {} : {};
  if (Object.keys(kicks).some(function (t) { return kicks[t] > now - 4 * 3600 && kicks[t] < now + UPDATE_QUIET; })) return;
  putJson_('auto_update_checked', now);
  var cur = buildInfo_(), latest = latestBuild_();
  if (!latest || latest.info.id === cur.id || latest.info.version < cur.version) return;
  if (getJson_('update_skip', null) === latest.info.id) return;
  installUpdate(AUTO_);
  putJson_('auto_installed', { id: latest.info.id, title: latest.info.title, at: Date.now() });
}

/** A check failed soon after an automatic update: take the update out again. */
function rollBackAutoUpdate_(msg) {
  var ai = getJson_('auto_installed', null);
  if (!ai || !RUNNING_INSTALLED_ || Date.now() - ai.at > 6 * 3600 * 1000) return;
  deleteJson_('engine');
  deleteJson_('auto_installed');
  putJson_('update_skip', ai.id);
  log_({ level: 'error', title: 'Removed the automatic update "' + ai.title + '"',
         lines: ['The background check failed after it was installed: ' + msg,
                 'The app is back on the version you pasted. Install a newer update from the app when one is out.'] });
}

/** UI: forget the installed update and run the pasted code again. */
function removeUpdate() {
  deleteJson_('engine');
  log_({ level: 'info', title: 'Removed the installed update; back to the pasted version' });
  return getState();
}

/**
 * UI entry point for every server call, so an installed update can add server
 * functions the pasted code never had.
 */
var PUBLIC_API = ['getState', 'getDashboard', 'setMode', 'saveLeagueSettings', 'applyLineup', 'submitClaims', 'updateReserve',
                  'runNow', 'login', 'verifyCode', 'connectWithToken', 'logout', 'checkForUpdate',
                  'installUpdate', 'removeUpdate', 'saveAlerts', 'testAlert', 'addFreeAgents', 'getMatchups',
                  'findTrades', 'proposeTrade', 'setAutoUpdate', 'makeRoom', 'sendTestEmail'];

function call(name, args) {
  if (PUBLIC_API.indexOf(name) < 0 || typeof GLOBAL_[name] !== 'function') throw new Error('Unknown action: ' + name);
  return GLOBAL_[name].apply(null, args || []);
}

function appUrl_() {
  try { return ScriptApp.getService().getUrl(); } catch (e) { return null; }
}

// ===================================================================
// Storage
// ===================================================================

function store_() { return PropertiesService.getUserProperties(); }
function token_() { return store_().getProperty('token'); }

function requireToken_() {
  var t = token_();
  if (!t) throw new Error('Not connected to Sleeper yet.');
  return t;
}

function settings_() {
  var s = getJson_('settings', null) || {};
  return { mode: s.mode || 'suggest', leagues: s.leagues || {}, alerts: s.alerts || {}, autoUpdate: !!s.autoUpdate };
}

function leagueCfg_(s, leagueId) {
  var cfg = {};
  Object.keys(DEFAULTS).forEach(function (k) { cfg[k] = DEFAULTS[k]; });
  var o = s.leagues[leagueId] || {};
  Object.keys(o).forEach(function (k) { if (k in DEFAULTS) cfg[k] = o[k]; });
  return cfg;
}

function log_(entry) {
  var log = getJson_('log', []);
  entry.ts = Date.now();
  log.unshift(entry);
  putJson_('log', log.slice(0, 60));
}

// Property values are capped at 9 KB, so JSON is split across keys.
function getJson_(key, dflt) {
  var p = store_();
  var n = Number(p.getProperty(key + '#n') || 0);
  if (!n) return dflt;
  var s = '';
  if (n === 1) {
    s = p.getProperty(key + '#0') || '';
  } else {
    var all = p.getProperties();  // one call for big values: an installed update spans ~17
    for (var i = 0; i < n; i++) s += all[key + '#' + i] || '';
  }
  try { return JSON.parse(s); } catch (e) { return dflt; }
}

function deleteJson_(key) {
  var p = store_();
  var n = Number(p.getProperty(key + '#n') || 0);
  for (var i = 0; i < n; i++) p.deleteProperty(key + '#' + i);
  p.deleteProperty(key + '#n');
}

function putJson_(key, obj) {
  var p = store_();
  var s = JSON.stringify(obj), size = 6000;
  var n = Math.max(1, Math.ceil(s.length / size));
  var old = Number(p.getProperty(key + '#n') || 0);
  var map = {};
  for (var i = 0; i < n; i++) map[key + '#' + i] = s.substr(i * size, size);
  map[key + '#n'] = String(n);
  p.setProperties(map);
  for (var j = n; j < old; j++) p.deleteProperty(key + '#' + j);
}

// Cache values are capped at 100 KB, so big blobs are split too.
function cacheGet_(key) {
  var c = CacheService.getUserCache();
  var n = Number(c.get(key + '#n') || 0);
  if (!n) return null;
  var keys = [];
  for (var i = 0; i < n; i++) keys.push(key + '#' + i);
  var got = c.getAll(keys), s = '';
  for (var j = 0; j < n; j++) {
    if (got[keys[j]] == null) return null;
    s += got[keys[j]];
  }
  return JSON.parse(s);
}

function cachePut_(key, obj, seconds) {
  var s = JSON.stringify(obj), size = 80000;
  var n = Math.max(1, Math.ceil(s.length / size)), map = {};
  for (var i = 0; i < n; i++) map[key + '#' + i] = s.substr(i * size, size);
  map[key + '#n'] = String(n);
  CacheService.getUserCache().putAll(map, seconds);
}

function cached_(key, seconds, fn) {
  var v = cacheGet_(key);
  if (v !== null) return v;
  v = fn();
  try { cachePut_(key, v, seconds); } catch (e) { /* too big to cache: fine */ }
  return v;
}

/**
 * Like cached_, but refreshed once older than ``maxAgeSec``; if the refresh fails, the
 * older copy (kept up to 6h) is used rather than nothing.
 */
function cachedFresh_(key, maxAgeSec, fn) {
  var hit = cacheGet_(key);
  if (hit && Date.now() / 1000 - hit.at < maxAgeSec) return hit.v;
  var v;
  try {
    v = fn();
  } catch (e) {
    if (hit) return hit.v;
    throw e;
  }
  try { cachePut_(key, { at: Date.now() / 1000, v: v }, 6 * 3600); } catch (e) { /* too big to cache: fine */ }
  return v;
}

// ===================================================================
// HTTP: Sleeper + FantasyPros
// ===================================================================

function fetch_(url, opt) {
  opt = opt || {};
  var params = { method: opt.method || (opt.payload ? 'post' : 'get'), muteHttpExceptions: true,
                 headers: opt.headers || {}, followRedirects: true };
  if (opt.payload) {
    params.contentType = 'application/json';
    params.payload = JSON.stringify(opt.payload);
  }
  var tries = opt.retries || 3, resp, code;
  for (var attempt = 0; attempt < tries; attempt++) {
    resp = UrlFetchApp.fetch(url, params);
    code = resp.getResponseCode();
    if (code < 500) break;
    Utilities.sleep(1500 * (attempt + 1));
  }
  return { code: code, text: resp.getContentText() };
}

/** Sleeper REST. fresh: bypass Sleeper's CDN cache (rosters/lineups can be minutes stale). */
function sleeper_(path, fresh) {
  var r = fetch_(SLEEPER_REST + path + (fresh ? (path.indexOf('?') < 0 ? '?' : '&') + '_=' + Date.now() : ''));
  if (r.code !== 200) throw new Error('Sleeper API ' + path + ' failed (HTTP ' + r.code + ')');
  return JSON.parse(r.text);
}

function gql_(query, variables, token, retries) {
  var send = function () {
    return fetch_(SLEEPER_GQL, { payload: { query: query, variables: variables },
                                 headers: token ? { Authorization: token } : {}, retries: retries });
  };
  var r = send();
  if (token && r.code === 401) {  // a refused request is retried once before the session counts as expired
    Utilities.sleep(1500);
    r = send();
    if (r.code === 401) throw sessionExpired_();
  }
  if (token && !AUTH_OK_) {  // the login works again: forget an earlier refusal
    AUTH_OK_ = true;
    if (getJson_('auth_fail_since', 0)) deleteJson_('auth_fail_since');
  }
  var body;
  try { body = JSON.parse(r.text); } catch (e) { throw new Error('Sleeper returned HTTP ' + r.code); }
  if (body.errors && body.errors.length) {
    var err = new Error(body.errors.map(function (e) { return e.message; }).join('; '));
    err.codes = body.errors.map(function (e) { return e.code || (e.extensions && e.extensions.code) || ''; });
    err.status = r.code;
    throw err;
  }
  return body.data;
}

var EXPIRED_MSG = 'Your Sleeper session expired. Please log in again.';
var BACKGROUND_ = false;      // set while the timed check runs
var AUTH_OK_ = false;         // a Sleeper request with the login has worked in this run
var AUTH_GRACE = 3 * 3600;    // a background check believes a refused login only after this long
var PENDING_UNKNOWN_MSG = "Couldn't read your pending claims on Sleeper, so no claims were submitted: " +
  'the plan could repeat ones you already have.';

/**
 * Sleeper rejected our token: forget it (stops the autopilot) and say so once. In a background check
 * that only happens once Sleeper has refused it for AUTH_GRACE: a short outage on Sleeper's side
 * mustn't stop the autopilot until you log in again. Until then the check stops and retries.
 */
function sessionExpired_() {
  if (BACKGROUND_ && token_()) {
    var now = Date.now() / 1000, since = getJson_('auth_fail_since', 0);
    if (!since) { since = now; putJson_('auth_fail_since', since); }
    if (now - since < AUTH_GRACE) {
      var retry = new Error('Sleeper refused your login at the last check(s); trying again every 30 minutes. ' +
                            'If it keeps refusing for 3 hours, you will need to log in again.');
      retry.expired = true;   // stops this check like an expired session...
      retry.authRetry = true; // ...but keeps the login
      return retry;
    }
  }
  deleteJson_('auth_fail_since');
  if (token_()) {
    store_().deleteProperty('token');
    log_({ level: 'error', title: EXPIRED_MSG });
    notify_('action', 'Sleeper session expired', 'Open Sleeper Autopilot and connect again. Until then nothing is ' +
            'checked or changed.');
  }
  var e = new Error(EXPIRED_MSG);
  e.expired = true;
  return e;
}

function jwtClaims_(token) {
  try {
    var part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    while (part.length % 4) part += '=';
    return JSON.parse(Utilities.newBlob(Utilities.base64Decode(part)).getDataAsString());
  } catch (e) {
    return {};
  }
}

function pendingWaivers_(token, leagueId) {
  var q = 'query league_transactions_filtered($leagueId: String!, $rosterIdFilters: [Int], $typeFilters: [String],' +
    ' $legFilters: [Int], $statusFilters: [String], $limit: Int) { league_transactions_filtered(league_id: $leagueId,' +
    ' roster_id_filters: $rosterIdFilters, type_filters: $typeFilters, leg_filters: $legFilters,' +
    ' status_filters: $statusFilters, limit: $limit) { transaction_id type status roster_ids adds drops settings } }';
  return gql_(q, { leagueId: leagueId, rosterIdFilters: [], typeFilters: ['waiver'], legFilters: [],
                   statusFilters: ['pending'], limit: 100 }, token).league_transactions_filtered || [];
}

/**
 * Save the lineup for NFL week ``week``. Sleeper keeps a lineup per week
 * ("matchup leg"); roster_update_starters only covers the league's current leg,
 * which lags a day behind (it advances when waivers run), and silently keeps the
 * old lineup otherwise. So we write the week's leg, also update the roster when
 * the league is already on that week, and check what Sleeper sends back.
 */
function setStarters_(token, leagueId, rosterId, starters, week, leagueLeg) {
  var same = function (got) { return got && got.join(',') === starters.join(','); };
  var q = 'mutation update_matchup_leg($leagueId: String!, $rosterId: Int!, $round: Int!, $leg: Int!,' +
    ' $starters: [String]) { update_matchup_leg(league_id: $leagueId, roster_id: $rosterId, round: $round,' +
    ' leg: $leg, starters: $starters) { leg round starters } }';
  var leg = gql_(q, { leagueId: leagueId, rosterId: rosterId, round: week, leg: week, starters: starters },
                 token, 1).update_matchup_leg;
  if (!leg || !same(leg.starters)) throw new Error("Sleeper didn't accept the week " + week + ' lineup.');
  if (Number(leagueLeg) === Number(week)) {
    var rq = 'mutation roster_update_starters($leagueId: String!, $rosterId: Int!, $starters: [String]) {' +
      ' roster_update_starters(league_id: $leagueId, roster_id: $rosterId, starters: $starters) { roster_id starters } }';
    var roster = gql_(rq, { leagueId: leagueId, rosterId: rosterId, starters: starters }, token, 1).roster_update_starters;
    if (!roster || !same(roster.starters)) throw new Error("Sleeper didn't accept the lineup.");
  }
  return leg;
}

function submitClaim_(token, leagueId, rosterId, add, drop, bid) {
  var q = 'mutation submit_waiver_claim($leagueId: String!, $k_adds: [String], $v_adds: [Int], $k_drops: [String],' +
    ' $v_drops: [Int], $k_settings: [String], $v_settings: [Int]) { submit_waiver_claim(league_id: $leagueId,' +
    ' k_adds: $k_adds, v_adds: $v_adds, k_drops: $k_drops, v_drops: $v_drops, k_settings: $k_settings,' +
    ' v_settings: $v_settings) { transaction_id type status leg adds drops roster_ids } }';
  var v = { leagueId: leagueId, k_adds: [add], v_adds: [rosterId],
            k_drops: drop ? [drop] : [], v_drops: drop ? [rosterId] : [] };
  if (bid !== null && bid !== undefined) {
    v.k_settings = ['waiver_bid'];
    v.v_settings = [Math.floor(bid)];
  }
  return gql_(q, v, token, 1);
}

/**
 * Pick up a free agent right away (dropping ``drop``, if any), exactly as sleeper.com's
 * Add button does. Players still on waivers need submit_waiver_claim instead.
 */
function addFreeAgent_(token, leagueId, rosterId, add, drop) {
  var q = 'mutation league_create_transaction($k_adds: [String], $v_adds: [Int], $k_drops: [String], $v_drops: [Int]) {' +
    ' league_create_transaction(league_id: "' + String(leagueId).replace(/\D/g, '') + '", type: "free_agent",' +
    ' k_adds: $k_adds, v_adds: $v_adds, k_drops: $k_drops, v_drops: $v_drops) {' +
    ' adds drops leg roster_ids status transaction_id type } }';
  var t = gql_(q, { k_adds: [add], v_adds: [rosterId], k_drops: drop ? [drop] : [], v_drops: drop ? [rosterId] : [] },
               token, 1).league_create_transaction;
  if (!t || !t.adds || !(add in t.adds) || (t.status && t.status !== 'complete')) {
    throw new Error("Sleeper didn't complete the pickup" + (t && t.status ? ' (' + t.status + ')' : '') + '.');
  }
  return t;
}

/**
 * Put exactly ``reserve`` in this roster's IR spots, as sleeper.com's IR button does: the
 * players stay on the roster, and those in IR spots stop taking a roster spot.
 */
/**
 * Drop a player (no pickup), the way sleeper.com's Drop button does. Only used to make room for a
 * player who must come off IR; the first time from the app's button, by the autopilot only after
 * Sleeper has accepted one.
 */
function dropPlayer_(token, leagueId, rosterId, drop) {
  var q = 'mutation league_create_transaction($k_adds: [String], $v_adds: [Int], $k_drops: [String], $v_drops: [Int]) {' +
    ' league_create_transaction(league_id: "' + String(leagueId).replace(/\D/g, '') + '", type: "free_agent",' +
    ' k_adds: $k_adds, v_adds: $v_adds, k_drops: $k_drops, v_drops: $v_drops) {' +
    ' adds drops leg roster_ids status transaction_id type } }';
  var t = gql_(q, { k_adds: [], v_adds: [], k_drops: [drop], v_drops: [rosterId] }, token, 1).league_create_transaction;
  if (!t || !t.drops || !(drop in t.drops) || (t.status && t.status !== 'complete')) {
    throw new Error("Sleeper didn't complete the drop" + (t && t.status ? ' (' + t.status + ')' : '') + '.');
  }
  return t;
}

function setReserve_(token, leagueId, rosterId, reserve) {
  var q = 'mutation roster_update_reserve($rosterId: Int!, $reserve: [String]) {' +
    ' roster_update_reserve(league_id: "' + String(leagueId).replace(/\D/g, '') + '", roster_id: $rosterId,' +
    ' reserve: $reserve) { roster_id reserve } }';
  var r = gql_(q, { rosterId: rosterId, reserve: reserve }, token, 1).roster_update_reserve;
  var key = function (list) { return (list || []).slice().sort().join(','); };
  if (!r || key(r.reserve) !== key(reserve)) throw new Error("Sleeper didn't accept the IR change.");
  return r.reserve || [];
}

/** Recently dropped players are on waivers until waiver_clears_at: player id -> epoch seconds. */
function waiverClears_(token, leagueId) {
  var q = 'query league_players($league_id: String!) { league_players(league_id: $league_id) { player_id settings } }';
  var out = {};
  (gql_(q, { league_id: leagueId }, token).league_players || []).forEach(function (p) {
    var t = p.settings && p.settings.waiver_clears_at;
    if (t) out[p.player_id] = Number(t);
  });
  return out;
}

/** Trade offers open on Sleeper that involve this roster (sent or received). */
function pendingTrades_(token, leagueId, rosterId) {
  var q = 'query league_transactions_filtered($leagueId: String!, $rosterIdFilters: [Int], $typeFilters: [String],' +
    ' $legFilters: [Int], $statusFilters: [String], $limit: Int) { league_transactions_filtered(league_id: $leagueId,' +
    ' roster_id_filters: $rosterIdFilters, type_filters: $typeFilters, leg_filters: $legFilters,' +
    ' status_filters: $statusFilters, limit: $limit) { transaction_id type status roster_ids adds drops creator created } }';
  return gql_(q, { leagueId: leagueId, rosterIdFilters: [rosterId], typeFilters: ['trade'], legFilters: [],
                   statusFilters: ['proposed'], limit: 50 }, token).league_transactions_filtered || [];
}

/**
 * Offer a trade, as sleeper.com's trade screen does: every player is added to the roster
 * getting him and dropped from the one giving him up. The other manager accepts or not on Sleeper.
 */
function proposeTrade_(token, leagueId, myRid, theirRid, give, get) {
  var q = 'mutation propose_trade($k_adds: [String], $v_adds: [Int], $k_drops: [String], $v_drops: [Int]) {' +
    ' propose_trade(league_id: "' + String(leagueId).replace(/\D/g, '') + '", k_adds: $k_adds, v_adds: $v_adds,' +
    ' k_drops: $k_drops, v_drops: $v_drops) { transaction_id status type adds drops roster_ids } }';
  var players = get.concat(give);
  var to = get.map(function () { return myRid; }).concat(give.map(function () { return theirRid; }));
  var from = get.map(function () { return theirRid; }).concat(give.map(function () { return myRid; }));
  var t = gql_(q, { k_adds: players, v_adds: to, k_drops: players, v_drops: from }, token, 1).propose_trade;
  if (!t || !t.transaction_id || (t.status && t.status !== 'proposed')) {
    throw new Error("Sleeper didn't accept the trade offer" + (t && t.status ? ' (' + t.status + ')' : '') + '.');
  }
  return t;
}

/** Display name (and avatar) of each manager in a league, by user id. */
function leagueUsers_(leagueId) {
  return cached_('users:' + leagueId, 3600, function () {
    var out = {};
    (sleeper_('/league/' + leagueId + '/users') || []).forEach(function (u) {
      out[u.user_id] = { name: u.display_name || 'Unknown', avatar: u.avatar || null };
    });
    return out;
  });
}

/** Projected points per player for NFL ``week``: Sleeper's projections, scored with these rules. */
function projectedPoints_(leagueId, scoring, season, week) {
  return cachedFresh_('proj:' + leagueId + ':' + season + ':' + week, 3600, function () {
    var pos = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'].map(function (x) { return '&position%5B%5D=' + x; }).join('');
    var r = fetch_(SLEEPER_API + '/projections/nfl/' + season + '/' + week + '?season_type=regular' + pos);
    if (r.code !== 200) throw new Error('Sleeper projections failed (HTTP ' + r.code + ')');
    var out = {};
    JSON.parse(r.text).forEach(function (e) {
      var pts = scorePoints_(completeKicking_(e.stats || {}), scoring);
      if (pts) out[e.player_id] = Math.round(pts * 10) / 10;
    });
    return out;
  });
}

/** Fantasy points for a stat line under a league's scoring_settings (stat -> points per unit). */
function scorePoints_(stats, scoring) {
  var t = 0;
  Object.keys(stats).forEach(function (k) { if (scoring[k]) t += Number(stats[k]) * scoring[k]; });
  return t;
}

/**
 * Sleeper's game stats list long field goals both ways (fgm_50p and fgm_50_59 / fgm_60p) and
 * misses both by distance and in total, and leagues may score either; its projections only
 * carry one form. Fill in the others, as the real stat line would have them.
 */
function completeKicking_(stats) {
  var s = {}, n = function (k) { return Number(s[k]) || 0; };
  Object.keys(stats).forEach(function (k) { s[k] = stats[k]; });
  ['fgm', 'fgmiss'].forEach(function (k) {
    if (k + '_50p' in s && !(k + '_50_59' in s) && !(k + '_60p' in s)) s[k + '_50_59'] = s[k + '_50p'];
    else if (!(k + '_50p' in s) && (k + '_50_59' in s || k + '_60p' in s)) s[k + '_50p'] = n(k + '_50_59') + n(k + '_60p');
  });
  if (!('fgmiss' in s)) {
    var miss = ['fgmiss_0_19', 'fgmiss_20_29', 'fgmiss_30_39', 'fgmiss_40_49', 'fgmiss_50p'];
    if (miss.some(function (k) { return k in s; })) s.fgmiss = miss.reduce(function (t, k) { return t + n(k); }, 0);
  }
  return s;
}

/** This week's games by NFL team: {status: 'pre' | 'in' | 'post', left: share still to play, clock}. */
function gameStates_(season, week) {
  return cached_('games:' + season + ':' + week, 60, function () {
    var r = fetch_(SLEEPER_API + '/scores/nfl/regular/' + season + '/' + week);
    if (r.code !== 200) throw new Error('Sleeper scores failed (HTTP ' + r.code + ')');
    var out = {};
    (JSON.parse(r.text) || []).forEach(function (g) {
      var m = g.metadata || {};
      var status = m.is_over || g.status === 'complete' ? 'post'
        : m.is_in_progress || m.has_started || g.status === 'in_progress' ? 'in' : 'pre';
      var info = { status: status, left: status === 'pre' ? 1 : status === 'post' ? 0 : gameLeft_(m.quarter_num, m.time_remaining),
                   clock: status === 'in' ? [m.quarter, m.time_remaining].filter(Boolean).join(' ') : null };
      [m.home_team || g.home, m.away_team || g.away].forEach(function (t) { if (t) out[normTeam_(t)] = info; });
    });
    return out;
  });
}

/** Share of regulation still to play from the quarter (5+: overtime) and its clock ("MM:SS"). */
function gameLeft_(quarter, clock) {
  var q = Number(quarter) || 1;
  if (q > 4) return 0.02;
  var m = /^(\d+):(\d+)/.exec(String(clock || ''));
  var sec = m ? Math.min(900, Number(m[1]) * 60 + Number(m[2])) : 900;
  return Math.max(0, Math.min(1, ((4 - q) * 900 + sec) / 3600));
}

/** Chance the first team outscores the second (a weekly swing of ~2.3 x sqrt(points still to come)). */
function winChance_(a, aLeft, b, bLeft) {
  var sd = Math.sqrt(5.3 * (Math.max(0, aLeft) + Math.max(0, bLeft)));
  if (sd < 0.5) return a > b ? 1 : a < b ? 0 : 0.5;
  return normCdf_((a - b) / sd);
}

function normCdf_(x) {  // Abramowitz & Stegun 7.1.26
  var t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  var erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t *
    Math.exp(-x * x / 2);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Players this roster picked up in the last 7 days (claims or free agents): id -> epoch ms. */
function recentAdds_(leagueId, rosterId, leg, nowMs) {
  var out = {};
  [leg, leg - 1].forEach(function (l) {
    if (!(l >= 1)) return;
    (sleeper_('/league/' + leagueId + '/transactions/' + l, true) || []).forEach(function (t) {
      if (t.status !== 'complete' || nowMs - t.status_updated > 7 * 86400000) return;
      Object.keys(t.adds || {}).forEach(function (p) { if (t.adds[p] === rosterId) out[p] = t.status_updated; });
    });
  });
  return out;
}

/** Upgrades the app made as free-agent pickups during a league's current leg (waiver cycle). */
function upgradesDone_(leagueId, leg) {
  var d = getJson_('upgrades_done', {})[leagueId];
  return d && d.leg === leg ? d.n : 0;
}

function countUpgrade_(leagueId, leg) {
  var all = getJson_('upgrades_done', {});
  all[leagueId] = { leg: leg, n: upgradesDone_(leagueId, leg) + 1 };
  putJson_('upgrades_done', all);
}

/** Find the ``{...}`` that starts at ``start`` (string-aware). Returns end index. */
function matchBrace_(text, start) {
  var depth = 0, inStr = false;
  for (var j = start; j < text.length; j++) {
    var c = text.charCodeAt(j);
    if (inStr) {
      if (c === 92) j++;              // backslash
      else if (c === 34) inStr = false;
    } else if (c === 34) inStr = true;
    else if (c === 123) depth++;
    else if (c === 125 && --depth === 0) return j;
  }
  throw new Error('Unbalanced JSON');
}

function parseEcr_(html) {
  var m = /var\s+ecrData\s*=\s*/.exec(html);
  if (!m) throw new Error('FantasyPros page layout changed (no ecrData)');
  var start = m.index + m[0].length;
  return JSON.parse(html.substring(start, matchBrace_(html, start) + 1));
}

/** One FantasyPros ECR list, slimmed down for caching. */
function fpList_(slug) {
  // Refreshed every 30 minutes; if FantasyPros fails, the last good copy (kept up to 6 hours) is used.
  return cachedFresh_('fp2:' + slug, 30 * 60, function () {
    var r = fetch_(FP_BASE + slug + '.php');
    if (r.code !== 200) throw new Error('FantasyPros ' + slug + ' failed (HTTP ' + r.code + ')');
    var d = parseEcr_(r.text);
    return {
      week: Number(d.week || 0), label: d.type || slug,
      players: d.players.map(function (p) {
        return [p.player_id, p.player_name, p.player_position_id, p.player_team_id, Number(p.rank_ecr),
                p.pos_rank || '', p.player_bye_week, p.player_opponent, p.player_game_kickoff_ts || null,
                p.player_game_status || null];
      }),
    };
  });
}

/** fantasypros_id -> sleeper_id, from the DynastyProcess cross-site id table. */
function fpToSleeper_() {
  return cachedFresh_('dp_ids2', 3 * 3600, function () {
    var r = fetch_(DP_IDS_URL);
    if (r.code !== 200) throw new Error("Couldn't download the player id table (HTTP " + r.code + ')');
    var rows = Utilities.parseCsv(r.text);
    var head = rows[0] || [], fi = head.indexOf('fantasypros_id'), si = head.indexOf('sleeper_id'), map = {};
    if (fi < 0 || si < 0) throw new Error('The player id table changed its format');
    for (var i = 1; i < rows.length; i++) {
      var f = rows[i][fi], s = rows[i][si];
      if (f && s && f !== 'NA' && s !== 'NA') map[f] = s;
    }
    return map;
  });
}

/**
 * How old Sleeper's player list (injury news) may be. Sleeper asks apps to fetch it
 * rarely, so it's refreshed every 6 hours, but from the moment a kickoff slot's inactives
 * are announced (about 90 minutes before the games) until kickoff, at most 15 minutes, so
 * each check before kickoff sees who was ruled out.
 */
function playersMaxAge_(kickoffs, now) {
  var since = null;
  kickoffs.forEach(function (k) {
    var out = k - 80 * 60;
    if (out <= now && now < k && (since === null || out > since)) since = out;
  });
  return since === null ? 6 * 3600 : Math.min(15 * 60, Math.max(60, now - since));
}

/**
 * Sleeper's player db is ~14 MB; we keep only fantasy-relevant players as
 * [name, position, team, injury_status, fantasy_positions, injury_body_part]. Refreshed more
 * often close to kickoff so game-day inactives are picked up.
 */
function playersSlim_(maxAgeSec) {
  return cachedFresh_('players2', maxAgeSec, function () {
    var r = fetch_(SLEEPER_REST + '/players/nfl');
    if (r.code !== 200) throw new Error("Couldn't download Sleeper's player list (HTTP " + r.code + ')');
    var out = parsePlayers_(r.text);
    if (!Object.keys(out).length) throw new Error("Sleeper's player list came back empty");
    return out;
  });
}

function parsePlayers_(text) {
  var out = {}, i = text.indexOf('{') + 1;
  var keep = /"position":"(QB|RB|WR|TE|K|DEF)"/;
  while (true) {
    var ks = text.indexOf('"', i);
    if (ks < 0) break;
    var ke = text.indexOf('"', ks + 1);
    var os = text.indexOf('{', ke);
    if (os < 0) break;
    var oe = matchBrace_(text, os);
    var chunk = text.substring(os, oe + 1);
    if (keep.test(chunk)) {
      var p = JSON.parse(chunk);
      if (p.team || p.active) {
        var name = p.full_name || ((p.first_name || '') + ' ' + (p.last_name || '')).trim();
        var fpos = p.fantasy_positions && p.fantasy_positions.join(',') !== p.position ? p.fantasy_positions : null;
        out[text.substring(ks + 1, ke)] = [name, p.position, p.team || null, p.injury_status || null, fpos,
                                           p.injury_status ? p.injury_body_part || null : null];
      }
    }
    i = oe + 1;
  }
  return out;
}

// ===================================================================
// Rankings: FantasyPros lists keyed by Sleeper id
// ===================================================================

function normTeam_(t) { t = String(t || '').toUpperCase(); return TEAM_ALIASES[t] || t; }

function normName_(n) {
  return String(n || '').toLowerCase().replace(/[.']/g, '').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '')
    .replace(/[^a-z]/g, '');
}

function IdMap_(players, fpToSleeper) {
  this.players = players;
  this.fp = fpToSleeper;
  this.byName = {};
  var self = this;
  Object.keys(players).forEach(function (pid) {
    var p = players[pid];
    (p[4] || [p[1]]).forEach(function (pos) {
      var k = normName_(p[0]) + '|' + pos;
      (self.byName[k] = self.byName[k] || []).push(pid);
    });
  });
}

IdMap_.prototype.sleeperId = function (fpId, name, pos, team) {
  if (pos === 'DST') return this.players[team] ? team : null;
  var sid = this.fp[String(fpId)];
  if (sid && this.players[sid]) return sid;
  var cands = this.byName[normName_(name) + '|' + pos] || [];
  if (cands.length > 1) {
    var players = this.players;
    var sameTeam = cands.filter(function (c) { return players[c][2] === team; });
    if (sameTeam.length) cands = sameTeam;
  }
  return cands.length === 1 ? cands[0] : null;
};

function RankList_(data, idmap, now) {
  this.week = data.week;
  this.label = data.label;
  this.byId = new Map();
  this.unmatched = [];
  this.teamKickoff = {};
  this.teamTbd = {};  // teams with an opponent this week but no kickoff time yet
  var self = this;
  data.players.forEach(function (row) {
    var name = row[1], pos = row[2], team = normTeam_(row[3]), bye = row[6], opp = row[7];
    var kickoff = row[8], status = row[9];
    if (kickoff) self.teamKickoff[team] = kickoff;
    else if (opp && String(bye) !== String(self.week)) self.teamTbd[team] = true;
    var sid = idmap.sleeperId(row[0], name, pos, team);
    if (!sid) { self.unmatched.push(name); return; }
    if (self.byId.has(sid)) return;
    self.byId.set(sid, {
      rank: row[4], posRank: row[5], name: name, team: team, kickoff: kickoff,
      bye: !!self.week && (String(bye) === String(self.week) || (opp === '' && !kickoff)),
      started: !!(kickoff && kickoff <= now) || status === 'inprogress' || status === 'closed',
    });
  });
}

RankList_.prototype.get = function (sid) { return this.byId.get(sid) || null; };

RankList_.prototype.firstKickoff = function () {
  var ks = Object.keys(this.teamKickoff).map(function (t) { return this.teamKickoff[t]; }, this);
  return ks.length ? Math.min.apply(null, ks) : null;
};

function scoringFormat_(scoring) {
  var rec = Number(scoring.rec || 0);
  return rec >= 0.75 ? 'PPR' : rec >= 0.25 ? 'HALF' : 'STD';
}

/** Shared per-execution data: Sleeper state + players, cached ECR lists. */
function Ctx_(token) {
  this.token = token;
  this.now = Date.now() / 1000;
  this.state = cached_('sleeper_state', 600, function () { return sleeper_('/state/nfl'); });
  this.lists = {};
  var kickoffs = {};
  this.ranksRaw_(FP.OP.PPR).players.forEach(function (r) { if (r[8]) kickoffs[r[8]] = true; });
  this.players = playersSlim_(playersMaxAge_(Object.keys(kickoffs).map(Number), this.now));
  this.idmap = new IdMap_(this.players, fpToSleeper_());
}

Ctx_.prototype.ranksRaw_ = function (slug) { return fpList_(slug); };

Ctx_.prototype.ranks = function (slug) {
  if (!this.lists[slug]) {
    // A kicker/defense list that failed isn't tried again in the same check (those lookups are frequent and
    // their failure is worked around); a main list is, since one blip mustn't sink the whole check.
    this.failedLists = this.failedLists || {};
    if (this.failedLists[slug]) throw this.failedLists[slug];
    try {
      this.lists[slug] = new RankList_(fpList_(slug), this.idmap, this.now);
    } catch (e) {
      if (!e.expired && [FP.K, FP.DST, FP.ROS_K, FP.ROS_DST].indexOf(slug) >= 0) this.failedLists[slug] = e;
      throw e;
    }
  }
  return this.lists[slug];
};

/** Bye week of every NFL team, from FantasyPros' rest-of-season lists. */
Ctx_.prototype.byes = function () {
  if (!this._byes) {
    var out = {};
    [FP.ROS.PPR, FP.ROS_K, FP.ROS_DST].forEach(function (slug) {
      this.ranksRaw_(slug).players.forEach(function (row) { if (Number(row[6])) out[normTeam_(row[3])] = Number(row[6]); });
    }, this);
    this._byes = out;
  }
  return this._byes;
};

function myLeagues_(ctx, userId) {
  // Fresh: the league's week (leg) moves on at the waiver run, and a cached copy would hide it.
  return sleeper_('/user/' + userId + '/leagues/nfl/' + ctx.state.league_season, true) || [];
}

function withLeague_(leagueId, fn) {
  var token = requireToken_();
  var ctx = new Ctx_(token);
  var user = getJson_('user', {});
  var data = myLeagues_(ctx, user.user_id).filter(function (l) { return l.league_id === leagueId; })[0];
  if (!data) throw new Error('League not found');
  return fn(new League_(ctx, data, user.user_id, leagueCfg_(settings_(), leagueId)));
}

// ===================================================================
// Lineup optimizer
// ===================================================================

function starterSlots_(rosterPositions) {
  return rosterPositions.filter(function (s) { return NON_STARTING.indexOf(s) < 0; });
}

/** Min-cost assignment of every row to a distinct column (rows <= cols). */
function hungarian_(cost) {
  var n = cost.length, m = cost[0].length, INF = Infinity;
  var u = new Array(n + 1).fill(0), v = new Array(m + 1).fill(0);
  var p = new Array(m + 1).fill(0), way = new Array(m + 1).fill(0);
  for (var i = 1; i <= n; i++) {
    p[0] = i;
    var j0 = 0, minv = new Array(m + 1).fill(INF), used = new Array(m + 1).fill(false);
    do {
      used[j0] = true;
      var i0 = p[j0], delta = INF, j1 = 0;
      for (var j = 1; j <= m; j++) {
        if (used[j]) continue;
        var cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (var jj = 0; jj <= m; jj++) {
        if (used[jj]) { u[p[jj]] += delta; v[jj] -= delta; } else minv[jj] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { var jw = way[j0]; p[j0] = p[jw]; j0 = jw; } while (j0);
  }
  var assign = new Array(n);
  for (var c = 1; c <= m; c++) if (p[c]) assign[p[c] - 1] = c - 1;
  return assign;
}

/**
 * Best starters for ``slots``. ``cost(pid, slot)`` is lower-is-better or null
 * when ineligible. Locked players (game started) can't move; slots we don't
 * model (IDP...) stay exactly as they are.
 */
function optimize_(slots, current, roster, cost, locked) {
  locked = locked || {};
  current = current.slice();
  while (current.length < slots.length) current.push(EMPTY);
  var fixed = {}, taken = {};
  slots.forEach(function (slot, i) {
    var pid = current[i];
    if (!SLOT_ELIGIBILITY[slot] || (pid !== EMPTY && locked[pid])) { fixed[i] = true; taken[pid] = true; }
  });
  var pool = roster.filter(function (pid) { return !taken[pid] && !locked[pid]; });
  var openIdx = [];
  for (var i = 0; i < slots.length; i++) if (!fixed[i]) openIdx.push(i);
  var starters = current.slice();
  if (openIdx.length) {
    var cols = pool.concat(openIdx.map(function () { return EMPTY; }));
    var nowStarting = {};
    current.forEach(function (p) { nowStarting[p] = true; });
    var matrix = openIdx.map(function (si) {
      return cols.map(function (pid) {
        if (pid === EMPTY) return EMPTY_COST;
        var c = cost(pid, slots[si]);
        if (c === null || c === undefined) return INELIGIBLE;
        // Tiny nudges so ties keep players where they are (no pointless slot swaps).
        return c - (current[si] === pid ? 2e-3 : nowStarting[pid] ? 1e-3 : 0);
      });
    });
    hungarian_(matrix).forEach(function (col, r) {
      starters[openIdx[r]] = matrix[r][col] < INELIGIBLE ? cols[col] : EMPTY;
    });
    // Never take out a player who is still on the roster without putting someone in:
    // an empty slot there means data didn't load (e.g. the player list), not a better lineup.
    var onRoster = {}, inLineup = {};
    roster.forEach(function (p) { onRoster[p] = true; });
    starters.forEach(function (p) { inLineup[p] = true; });
    openIdx.forEach(function (i) {
      var p = current[i];
      if (starters[i] === EMPTY && p !== EMPTY && onRoster[p] && !inLineup[p]) { starters[i] = p; inLineup[p] = true; }
    });
    keepPositions_(slots, current, starters, openIdx);
  }
  var changes = [], keptLocked = [];
  slots.forEach(function (slot, i) {
    if (current[i] !== starters[i]) changes.push([i, slot, current[i], starters[i]]);
    if (fixed[i] && current[i] !== EMPTY && SLOT_ELIGIBILITY[slot]) keptLocked.push(current[i]);
  });
  return { starters: starters, changes: changes, locked: keptLocked };
}

/** Within identical slots (RB, RB...), keep players where they already sit. */
function keepPositions_(slots, current, starters, openIdx) {
  var groups = {};
  openIdx.forEach(function (i) { (groups[slots[i]] = groups[slots[i]] || []).push(i); });
  Object.keys(groups).forEach(function (g) {
    var idx = groups[g];
    var chosen = idx.map(function (i) { return starters[i]; });
    var stay = {}, stayed = {};
    idx.forEach(function (i) {
      if (current[i] !== EMPTY && chosen.indexOf(current[i]) >= 0) { stay[i] = current[i]; stayed[current[i]] = true; }
    });
    var rest = chosen.filter(function (p) { return !stayed[p]; });
    idx.forEach(function (i) { starters[i] = i in stay ? stay[i] : rest.shift(); });
  });
}

// ===================================================================
// Waivers
// ===================================================================

/**
 * Best free agent first; each claim drops the weakest player it clearly beats.
 * Position minimums count healthy players only (an Out WR doesn't fill a WR spot),
 * and past o.maxDepth (e.g. a 4th QB in superflex) a pickup may only replace a
 * player at its own position.
 */
function planUpgrades_(o) {
  var counts = {}, total = {}, fit = {};
  var healthy = o.healthy || function () { return true; };
  var maxDepth = o.maxDepth || {}, startOnly = o.startOnly || {};
  (o.countFrom || o.myPlayers).forEach(function (p) {  // the roster as it will be (pending moves included)
    var pos = o.position(p);
    total[pos] = (total[pos] || 0) + 1;
    if (healthy(p)) {
      counts[pos] = (counts[pos] || 0) + 1;
      (fit[pos] = fit[pos] || []).push(p);
    }
  });
  // At a position whose bench never plays (a 2nd QB in a 1-QB league), a pickup is worth his rank
  // only if he'd start: he must clearly beat the healthy player he'd take the spot from.
  var benchOnly = function (fa, fv, fpos) {
    var n = startOnly[fpos];
    if (n === undefined) return false;
    var vals = (fit[fpos] || []).map(o.value).filter(function (v) { return v !== null; })
      .sort(function (a, b) { return a - b; });
    return vals.length >= n && vals[n - 1] - fv < o.minGain;
  };
  var openSpots = o.rosterLimit - o.myPlayers.length;
  var allow = o.allow || function () { return true; };  // e.g. "doesn't open a hole in this week's lineup"
  var cands = o.myPlayers.filter(function (p) {
    return !o.protected[p] && !o.blockedDrops[p] && o.dropValue(p) !== null;
  }).sort(function (a, b) { return o.dropValue(b) - o.dropValue(a); });  // weakest first
  var fas = o.freeAgents.filter(function (p) { return o.value(p) !== null; })
    .sort(function (a, b) { return o.value(a) - o.value(b); });
  var claims = [];
  for (var f = 0; f < fas.length && claims.length < o.maxClaims; f++) {
    var fa = fas[f], fv = o.value(fa), fpos = o.position(fa);
    // Past useful depth (a 4th QB): healthy players count for a healthy pickup; an injured pickup adds no
    // usable depth, so everyone at the position counts (two injured QBs don't make room for a third).
    var have = healthy(fa) ? (counts[fpos] || 0) : (total[fpos] || 0);
    var deep = maxDepth[fpos] !== undefined && have >= maxDepth[fpos] || benchOnly(fa, fv, fpos);
    // An open spot needs no drop, but with o.openSpotGain the pickup must still beat your weakest player.
    var weakest = cands.length ? o.dropValue(cands[0]) : Infinity;
    if (openSpots > 0 && !deep && (!o.openSpotGain || weakest - fv >= o.openSpotGain) && allow(fa, null, claims)) {
      claims.push({ add: fa, drop: null, addValue: fv, dropValue: null, kind: 'upgrade' });
      openSpots--;
      total[fpos] = (total[fpos] || 0) + 1;
      if (healthy(fa)) { counts[fpos] = (counts[fpos] || 0) + 1; (fit[fpos] = fit[fpos] || []).push(fa); }
      continue;
    }
    for (var c = 0; c < cands.length; c++) {
      var d = cands[c], dv = o.dropValue(d);
      if (dv - fv < o.minGain) break;
      if (o.extraGain && dv - fv < o.minGain + o.extraGain(d)) continue;
      var dpos = o.position(d);
      if (dpos !== fpos && deep) continue;
      // Healthy players left at the drop's position (an injured pickup doesn't replace a healthy one).
      var atPos = counts[dpos] || 0;
      var left = atPos - (healthy(d) ? 1 : 0) + (dpos === fpos && healthy(fa) ? 1 : 0);
      if (left < atPos && left < (o.minimums[dpos] || 0)) continue;
      // Last, as it's the costly check (and it notes a move that only waits for this week's games).
      if (!allow(fa, d, claims)) continue;
      claims.push({ add: fa, drop: d, addValue: fv, dropValue: dv, kind: 'upgrade' });
      cands.splice(c, 1);
      total[dpos]--;
      total[fpos] = (total[fpos] || 0) + 1;
      if (healthy(d)) { counts[dpos]--; fit[dpos] = fit[dpos].filter(function (p) { return p !== d; }); }
      if (healthy(fa)) { counts[fpos] = (counts[fpos] || 0) + 1; (fit[fpos] = fit[fpos] || []).push(fa); }
      break;
    }
  }
  return claims;
}

function faabBid_(value, remaining, tiers, minBid) {
  if (remaining < minBid) return null;
  var frac = 0;
  for (var i = 0; i < tiers.length; i++) if (value <= tiers[i][0]) { frac = tiers[i][1]; break; }
  return Math.max(minBid, Math.min(remaining, Math.floor(frac * remaining)));
}

function superflexTemplate_(opList, players) {
  var byPos = { QB: [], RB: [], WR: [], TE: [] };
  opList.byId.forEach(function (r, sid) {
    var p = players[sid];
    if (p && byPos[p[1]] && !r.bye) byPos[p[1]].push(r.rank);
  });
  var out = {};
  Object.keys(byPos).forEach(function (k) {
    if (byPos[k].length) out[k] = byPos[k].sort(function (a, b) { return a - b; });
  });
  return out;
}

function templateValue_(template, pos, n) {
  var ranks = template[pos];
  if (!ranks || !n) return null;
  if (n <= ranks.length) return ranks[n - 1];
  var tail = ranks.slice(-10);
  var step = Math.max(1, (tail[tail.length - 1] - tail[0]) / Math.max(1, tail.length - 1));
  return ranks[ranks.length - 1] + step * (n - ranks.length);
}

// ===================================================================
// League: read its rules, plan (and maybe apply) moves
// ===================================================================

function League_(ctx, data, userId, cfg) {
  this.ctx = ctx;
  this.data = data;
  this.cfg = cfg;
  this.id = data.league_id;
  this.name = data.name || data.league_id;
  this.slots = starterSlots_(data.roster_positions || []);
  this.fmt = scoringFormat_(data.scoring_settings || {});
  this.qbPremium = this.slots.indexOf('SUPER_FLEX') >= 0 ||
    this.slots.filter(function (s) { return s === 'QB'; }).length >= 2;
  this.settings = data.settings || {};
  this.faab = this.settings.waiver_type === 2;
  this.rolling = this.settings.waiver_type === 0;  // a successful claim sends you to the back of the line
  this.passTd6 = Number((data.scoring_settings || {}).pass_td || 4) >= 6;
  this.userId = userId;
  this.rosters = sleeper_('/league/' + this.id + '/rosters', true);
  this.roster = this.rosters.filter(function (r) {
    return r.owner_id === userId || (r.co_owners || []).indexOf(userId) >= 0;
  })[0] || null;
}

League_.prototype.p = function (pid) { return this.ctx.players[pid] || null; };

// League data fetched at most once per run (the planner and the safety check share it).
League_.prototype.pending_ = function () {
  if (this._pending === undefined) {
    var rid = this.roster.roster_id;
    this._pending = pendingWaivers_(this.ctx.token, this.id).filter(function (t) {
      return (t.roster_ids || []).indexOf(rid) >= 0;
    });
  }
  return this._pending;
};
/** A player as the page shows him, with his rest-of-season rank (none if the list won't load). */
League_.prototype.rosView_ = function (pid) {
  var pos = this.pos(pid), rank = null;
  try {
    rank = this.ctx.ranks(pos === 'K' ? FP.ROS_K : pos === 'DEF' ? FP.ROS_DST : FP.ROS[this.fmt]).get(pid) || null;
  } catch (e) {
    if (e.expired) throw e;
  }
  return this.view(pid, rank);
};

/** A claim pending on Sleeper as the page shows it: who comes in, who goes and the bid (FAAB leagues). */
League_.prototype.pendingClaimView_ = function (t) {
  var self = this, vw = function (pid) { return self.rosView_(pid); };
  var settings = t.settings;
  if (typeof settings === 'string') {
    try { settings = JSON.parse(settings); } catch (e) { settings = null; }
  }
  var add = Object.keys(t.adds || {})[0], drop = Object.keys(t.drops || {})[0];
  var bid = this.faab && settings && settings.waiver_bid != null ? Number(settings.waiver_bid) : null;
  return { add: add ? vw(add) : null, drop: drop ? vw(drop) : null, bid: bid };
};
/**
 * IR spots. Players Sleeper lists as IR move into open spots, so they stop taking a roster spot
 * (players who are only Out stay put: most are back within days, and Sleeper blocks every add and
 * drop while a healthy player sits in an IR spot). A healthy player still in an IR spot goes back
 * to the roster when there's room, and is flagged when there isn't.
 */
League_.prototype.planReserve = function () {
  if (this._reserve) return this._reserve;
  var self = this, slots = Number(this.settings.reserve_slots) || 0, reserve = (this.roster.reserve || []).slice();
  var status = function (p) { return (self.p(p) || [])[3]; };
  // Rankings are only looked at for the few players who might move, so a FantasyPros list
  // that fails to load (say, kickers) doesn't stop anything else.
  var locked = function (p) {  // his game has started: Sleeper doesn't move him in or out of IR
    try {
      var l = self.weeklyList(self.pos(p)), r = l && l.get(p);
      var ko = (r && r.kickoff) || (l ? l.teamKickoff[self.team(p)] : 0);
      return !!(r && r.started) || !!(ko && ko <= self.ctx.now);
    } catch (e) {
      if (e.expired) throw e;
      return true;  // can't tell whether his game has started: leave him where he is
    }
  };
  // No longer allowed in an IR spot by this league's rules (healthy, questionable, or e.g. Doubtful in a
  // league that only takes IR): Sleeper blocks adds and claims until he's off. Untracked players are left alone.
  var stale = reserve.filter(function (p) { return self.p(p) && !self.irAllowed_(status(p)); });
  var value = null, num = function (p) {
    try {
      value = value || self.rosValueFn_();
      var v = value(p);
      return v === null ? UNRANKED : v;
    } catch (e) {
      if (e.expired) throw e;
      return UNRANKED;
    }
  };
  var cands = this.activePlayers().filter(function (p) { return status(p) === 'IR' && !locked(p); })
    .sort(function (a, b) { return num(a) - num(b); });
  var room = rosterLimit_(this.data) - this.activePlayers().length;
  var m = Math.min(cands.length, Math.max(0, slots - reserve.length));
  var free = stale.filter(function (p) { return !locked(p); });
  var b = Math.min(free.length, Math.max(0, room + m));        // the roster has room once IR players leave it
  m = Math.min(cands.length, Math.max(0, slots - reserve.length + b));  // ...and IR spots once they're back
  var back = free.slice(0, b);
  var stuck = stale.filter(function (p) { return back.indexOf(p) < 0; });
  // To make room: the least valuable player who isn't starred, locked or in a trade offer (the stuck
  // player himself if he's worth less).
  var makeRoom = null, lead = stuck.filter(function (p) { return !locked(p); })[0];
  var offers = lead ? this.tradeHold_() : {};
  if (lead && !this._tradeUnknown) {  // can't tell who's in a trade offer: no advice on whom to drop
    var keep = Object.assign(this.neverDrop(), offers);
    var starting = this.roster.starters || [];
    var longTerm = Number(this.settings.type) === 1 || Number(this.settings.type) === 2;
    var pool = this.activePlayers().concat(lead).filter(function (p) {   // bench QB/RB/WR/TE (or him)
      if (longTerm && (num(p) >= UNRANKED || status(p) === 'IR')) return false;  // keeper/dynasty: never cut
      return !keep[p] && !locked(p) && SKILL.indexOf(self.pos(p)) >= 0 && (p === lead || starting.indexOf(p) < 0);
    });
    makeRoom = pool.sort(function (a, b) { return num(b) - num(a); })[0] || null;
  }
  return (this._reserve = { slots: slots, players: reserve, moves: cands.slice(0, m), back: back, stuck: stuck,
                            stuckLocked: stuck.filter(locked), makeRoom: makeRoom });
};

/**
 * Make room for ``leadId``, who must come off IR with the roster full: drop ``dropId`` (him, if he's
 * worth the least) and move him back to the roster. Throws if Sleeper refuses either step.
 */
League_.prototype.makeRoom_ = function (dropId, leadId, who) {
  var self = this, token = this.ctx.token, rid = this.roster.roster_id;
  var nm = function (p) { return (self.p(p) || [p])[0]; };
  dropPlayer_(token, this.id, rid, dropId);
  if (!getJson_('drop_verified', 0)) putJson_('drop_verified', Date.now());
  var lines = ['Dropped ' + nm(dropId)];
  if (dropId !== leadId) {
    setReserve_(token, this.id, rid, (this.roster.reserve || []).filter(function (p) { return p !== leadId; }));
    lines.push('Moved ' + nm(leadId) + ' back to the roster');
  }
  log_({ level: 'change', league: this.name, title: 'Made room for a player back from IR (' + who + ')', lines: lines });
  return lines;
};

/** Whether this league's IR spots take a player with this Sleeper status (IR and PUP always). */
League_.prototype.irAllowed_ = function (status) {
  if (status === 'IR' || status === 'PUP') return true;
  var key = { Out: 'reserve_allow_out', Doubtful: 'reserve_allow_doubtful', Sus: 'reserve_allow_sus',
              NA: 'reserve_allow_na', DNR: 'reserve_allow_dnr', COV: 'reserve_allow_cov' }[status];
  return !!(key && Number(this.settings[key]));
};

/** Players in an open trade offer (sent or received): dropping one would quietly kill the offer. */
League_.prototype.tradeHold_ = function () {
  if (this._tradeHold) return this._tradeHold;
  var rid = this.roster.roster_id, out = {};
  try {
    pendingTrades_(this.ctx.token, this.id, rid).forEach(function (t) {
      Object.keys(t.drops || {}).forEach(function (p) { if (Number(t.drops[p]) === rid) out[p] = true; });
    });
  } catch (e) {
    if (e.expired) throw e;
    this._tradeUnknown = String(e.message || e);  // can't tell who's in an offer: no drops this check
  }
  return (this._tradeHold = out);
};

/** Injured players kept off the drop lists while an IR spot is open: they can go there instead. */
League_.prototype.irHold_ = function () {
  var self = this, r = this.planReserve(), out = {};
  if (r.slots - r.players.length + r.back.length <= 0) return out;
  this.activePlayers().forEach(function (p) {
    var st = (self.p(p) || [])[3];
    // Only a player who could actually go into the open IR spot (the league's IR eligibility).
    if (['IR', 'Out', 'PUP', 'Sus'].indexOf(st) >= 0 && self.irAllowed_(st)) out[p] = true;
  });
  return out;
};

League_.prototype.reserveView_ = function () {
  var self = this, r = this.planReserve(), vw = function (p) { return self.rosView_(p); };
  if (!r.slots && !r.players.length) return null;
  return { slots: r.slots, players: r.players.map(vw), moves: r.moves.map(vw), back: r.back.map(vw),
           stuck: r.stuck.map(vw), stuckLocked: r.stuckLocked.map(vw), makeRoom: r.makeRoom ? vw(r.makeRoom) : null };
};

League_.prototype.applyReserve = function (res, who) {
  var r = res.reserve;
  if (!r || r.error || (!r.moves.length && !r.back.length)) return;
  var back = r.back.map(function (v) { return v.id; });
  var next = (this.roster.reserve || []).filter(function (p) { return back.indexOf(p) < 0; })
    .concat(r.moves.map(function (v) { return v.id; }));
  try {
    setReserve_(this.ctx.token, this.id, this.roster.roster_id, next);
    this.roster.reserve = next;
    this._reserve = undefined;
    r.applied = true;
    log_({ level: 'change', league: this.name, title: 'IR updated (' + who + ')', lines: reserveLines_(r) });
  } catch (e) {
    if (e.expired) throw e;
    r.applyError = String(e.message || e);
    log_({ level: 'error', league: this.name, title: 'IR update failed', lines: [r.applyError] });
  }
};

League_.prototype.clears_ = function () {
  if (this._clears === undefined) this._clears = waiverClears_(this.ctx.token, this.id);
  return this._clears;
};
League_.prototype.recent_ = function () {
  if (this._recent === undefined) {
    try {
      this._recent = recentAdds_(this.id, this.roster.roster_id, Number(this.settings.leg) || Number(this.ctx.state.week),
                                 Date.now());
    } catch (e) {
      if (e.expired) throw e;
      this._recent = {};
    }
  }
  return this._recent;
};

/** When a player's game kicks off this week (0: no game). */
League_.prototype.kickoffOf = function (pid, kickoff) {
  var r = this.weeklyRank(pid);
  return (r && r.kickoff) || kickoff[this.team(pid)] || 0;
};

/**
 * Sleeper's own rule, once the week's waivers have run: a free agent is on nobody's roster,
 * wasn't just dropped (waiver_clears_at), and his game hasn't started (a team on bye:
 * until the week's first game kicks off).
 */
League_.prototype.isFreeAgent = function (pid, clears, kickoff) {
  var first = Math.min.apply(null, Object.keys(kickoff).map(function (t) { return kickoff[t]; }).filter(Boolean));
  return !(clears[pid] > this.ctx.now) && (this.kickoffOf(pid, kickoff) || first) > this.ctx.now;
};
League_.prototype.pos = function (pid) { var p = this.p(pid); return p ? p[1] : '?'; };
League_.prototype.positions = function (pid) { var p = this.p(pid); return p ? (p[4] || [p[1]]) : []; };
League_.prototype.team = function (pid) { return this.pos(pid) === 'DEF' ? pid : (this.p(pid) || [])[2] || null; };
League_.prototype.eligible = function (pid, slot) {
  var ok = SLOT_ELIGIBILITY[slot];
  return this.positions(pid).some(function (x) { return ok.indexOf(x) >= 0; });
};

/** Rest-of-season value of a QB/RB/WR/TE (an ECR-like rank, lower is better), or null. */
League_.prototype.rosValueFn_ = function () {
  var self = this, ros = this.ctx.ranks(FP.ROS[this.fmt]);
  var template = this.qbPremium ? superflexTemplate_(this.weeklyList('QB'), this.ctx.players) : null;
  return function (pid) {
    var pos = self.pos(pid), r = ros.get(pid);
    if (SKILL.indexOf(pos) < 0 || !r) return null;
    var v = r.rank;
    if (template) {
      var m = /(\d+)$/.exec(r.posRank || '');
      v = templateValue_(template, pos, m ? Number(m[1]) : null);
    }
    return v !== null && pos === 'QB' && self.passTd6 ? v * TD6_QB_VALUE : v;
  };
};

/**
 * How many ECR spots better a QB counts in the SUPER_FLEX spot this week, from Sleeper's projections
 * in this league's scoring (so 6-point passing TDs count; FantasyPros' superflex ranks assume 4).
 * Each QB is matched with the RB/WR/TE projected for the same points; the lean is the typical gap
 * in rank among QBs ranked 10-60. One number for every QB, so ECR still orders the QBs (and two
 * starting QBs are never swapped between QB and SUPER_FLEX for nothing). Null without projections.
 */
League_.prototype.superflexLean_ = function () {
  if (this._sfLean !== undefined) return this._sfLean;
  var self = this, lean = null;
  try {
    var proj = projectedPoints_(this.id, this.data.scoring_settings || {}, this.ctx.state.league_season,
                                Number(this.ctx.state.week));
    var list = this.weeklyList('QB');  // the superflex list: QBs ranked with RB/WR/TE
    var pts = [], ranks = [], gaps = [];
    list.byId.forEach(function (r, pid) {
      var pos = self.pos(pid);
      if (pos === 'QB' || SKILL.indexOf(pos) < 0 || r.bye || !(proj[pid] > 0)) return;
      pts.push(proj[pid]);
      ranks.push(r.rank);
    });
    // Match by order: the k-th best projection among RB/WR/TE goes with the k-th best rank.
    pts.sort(function (a, b) { return b - a; });
    ranks.sort(function (a, b) { return a - b; });
    list.byId.forEach(function (r, pid) {
      var x = proj[pid];
      if (self.pos(pid) !== 'QB' || r.bye || !(x > 0) || r.rank < 10 || r.rank > 60) return;
      var k = 0;
      while (k < pts.length && pts[k] > x) k++;  // RB/WR/TE projected for more than him
      if (k === 0 || k === pts.length) return;   // off the scale: says nothing about the gap
      gaps.push(r.rank - (ranks[k - 1] + (pts[k - 1] - x) / (pts[k - 1] - pts[k] || 1) * (ranks[k] - ranks[k - 1])));
    });
    if (pts.length >= 30 && gaps.length >= 5) {
      gaps.sort(function (a, b) { return a - b; });
      var mid = Math.floor(gaps.length / 2);
      lean = Math.max(0, gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2);
    }
  } catch (e) {
    if (e.expired) throw e;
  }
  return (this._sfLean = lean);
};

/** The same league seen from another roster (e.g. this week's opponent). */
League_.prototype.forRoster = function (roster) {
  var lg = Object.create(League_.prototype);
  for (var k in this) if (Object.prototype.hasOwnProperty.call(this, k) && k.charAt(0) !== '_') lg[k] = this[k];
  lg.roster = roster;
  return lg;
};

League_.prototype.activePlayers = function () {
  var r = this.roster, hidden = {};
  (r.reserve || []).concat(r.taxi || []).forEach(function (p) { hidden[p] = true; });
  return (r.players || []).filter(function (p) { return !hidden[p]; });
};

League_.prototype.weeklyList = function (pos) {
  if (pos === 'K') return this.ctx.ranks(FP.K);
  if (pos === 'DEF') return this.ctx.ranks(FP.DST);
  if (SKILL.indexOf(pos) < 0) return null;
  if (this.qbPremium) return this.ctx.ranks(FP.OP[this.fmt]);   // QBs ranked against RB/WR/TE
  return this.ctx.ranks(pos === 'QB' ? FP.QB : FP.FLEX[this.fmt]);
};

League_.prototype.weeklyRank = function (pid) {
  var pos = this.pos(pid), l;
  try {
    l = this.weeklyList(pos);
  } catch (e) {
    // A kicker or defense list that won't load leaves those spots as they are (no rank to compare);
    // the main list failing still stops the lineup check.
    if (e.expired || (pos !== 'K' && pos !== 'DEF')) throw e;
    return null;
  }
  return l ? l.get(pid) : null;
};

League_.prototype.view = function (pid, rank, extra) {
  var p = this.p(pid) || ['Player ' + pid, '', null];  // not tracked (e.g. IDP): left as you set it
  var v = { id: pid, name: pid === EMPTY ? '(empty)' : p[0], pos: p[1], team: this.team(pid),
            injury: p[3] || null, injuryDetail: p[5] || null,   // Sleeper's status (Questionable, Out, IR...) and body part
            rank: rank && rank.rank !== undefined ? rank.rank
              : (typeof rank === 'number' && rank < UNRANKED ? Math.round(rank) : null),
            posRank: rank && rank.posRank ? rank.posRank : null };
  Object.keys(extra || {}).forEach(function (k) { v[k] = extra[k]; });
  return v;
};

League_.prototype.flags = function () {
  var f = [this.fmt === 'STD' ? 'Standard' : this.fmt === 'HALF' ? 'Half PPR' : 'PPR'];
  f.push(this.slots.indexOf('SUPER_FLEX') >= 0 ? 'Superflex' : this.qbPremium ? '2QB' : '1QB');
  f.push(this.faab ? 'FAAB' : 'Waiver priority');
  var sc = this.data.scoring_settings || {};
  if (sc.bonus_rec_te) f.push('TE premium');
  if ((sc.pass_td || 4) >= 6) f.push('6pt pass TD');
  if (this.settings.best_ball) f.push('Best ball');
  return f;
};

/** Plan this league (nothing is written). */
League_.prototype.evaluate = function (what) {
  var res = { id: this.id, name: this.name, flags: this.flags(), slots: this.slots,
              settings: this.cfg, superflex: this.slots.indexOf('SUPER_FLEX') >= 0,
              notes: [], lineup: null, waivers: null, status: this.data.status };
  if (!this.roster) { res.notes.push("You don't have a team in this league."); return res; }
  if (this.data.status !== 'in_season') { res.notes.push('League is ' + this.data.status + '.'); return res; }
  try {
    if (what.lineup) {
      res.lineup = this.settings.best_ball ? { skipped: 'Best ball: Sleeper sets the lineup.' } : this.planLineup();
    }
  } catch (e) {
    if (e.expired) throw e;
    res.lineup = { error: String(e.message || e) };
  }
  try {
    if (what.lineup || what.reserve) res.reserve = this.reserveView_();
  } catch (e) {
    if (e.expired) throw e;
    res.reserve = { error: String(e.message || e) };
  }
  // Free agents first: they're added now, and the waiver plan covers what's left.
  try {
    if (what.freeAgents) res.freeAgents = this.planWaivers({ freeAgents: true });
  } catch (e) {
    if (e.expired) throw e;
    res.freeAgents = { error: String(e.message || e) };
  }
  try {
    var f = res.freeAgents;
    if (what.waivers) res.waivers = this.planWaivers({ after: f && !f.error && !f.waiting ? f : null });
  } catch (e) {
    if (e.expired) throw e;
    res.waivers = { error: String(e.message || e) };
  }
  try {
    res.safety = checkPlans_(this, res);
  } catch (e) {
    if (e.expired) throw e;
    res.safety = ['The safety check itself failed: ' + (e.message || e)];
  }
  return res;
};

/**
 * This roster's lineup for NFL ``week`` as Sleeper will score it: the week's
 * matchup entry. roster.starters is the league's current week, which lags a day.
 */
League_.prototype.weekStarters = function (week) {
  var rid = this.roster.roster_id, mine = null;
  try {
    mine = (sleeper_('/league/' + this.id + '/matchups/' + week, true) || [])
      .filter(function (m) { return m.roster_id === rid; })[0];
  } catch (e) { /* no matchups for this week (bye/offseason): fall back */ }
  return (mine && mine.starters && mine.starters.length ? mine.starters : this.roster.starters) || [];
};

/** Whether this week's lineup on Sleeper has a starting spot that's empty or holds someone no longer on the roster. */
League_.prototype.lineupHole_ = function () {
  var mine = {};
  this.activePlayers().forEach(function (p) { mine[p] = true; });
  var slots = this.slots;
  return this.weekStarters(Number(this.ctx.state.week)).some(function (p, i) {
    return SLOT_ELIGIBILITY[slots[i]] && (p === EMPTY || !mine[p]);
  });
};

/** Kickoff time per NFL team this week, from the weekly lists this league uses. */
League_.prototype.weekKickoffs = function () {
  var self = this, kickoff = {};
  this.slots.forEach(function (s) {
    (SLOT_ELIGIBILITY[s] || []).forEach(function (pos) {
      var l;
      try {
        l = self.weeklyList(pos);
      } catch (e) {
        if (e.expired || (pos !== 'K' && pos !== 'DEF')) throw e;
        return;  // the other lists have the same teams' games
      }
      Object.keys(l.teamKickoff).forEach(function (t) { kickoff[t] = l.teamKickoff[t]; });
      // A game whose time isn't set yet (postponed, rescheduled, late-season TBD) is still a game.
      Object.keys(l.teamTbd).forEach(function (t) { if (!(t in kickoff)) kickoff[t] = 0; });
    });
  });
  return kickoff;
};

/** Why a player can't play this week ('Out', 'bye'...), or null. */
League_.prototype.whyOut = function (pid, kickoff) {
  var injury = (this.p(pid) || [])[3], r = this.weeklyRank(pid);
  if (this.cfg.bench_statuses.indexOf(injury) >= 0) return injury;
  if ((r && r.bye) || !(this.team(pid) in kickoff)) return 'bye';
  return null;
};

League_.prototype.planLineup = function () {
  var self = this, ctx = this.ctx, cfg = this.cfg;
  var main = this.weeklyList(this.qbPremium ? 'QB' : 'RB');
  var week = Number(ctx.state.week);
  if (main.week !== week) {
    return { skipped: 'FantasyPros rankings are for week ' + main.week + '; Sleeper is on week ' + week + '.' };
  }
  var kickoff = this.weekKickoffs();
  var info = {};
  var current = this.weekStarters(week);
  var everyone = this.activePlayers().concat(current);
  var keep = this.neverDrop();
  everyone.forEach(function (pid) {
    if (pid === EMPTY || info[pid]) return;
    if (!self.p(pid)) { info[pid] = { r: null, locked: false, why: null }; return; }  // IDP etc.: not ours to judge
    var r = self.weeklyRank(pid);
    var ko = (r && r.kickoff) || kickoff[self.team(pid)];
    info[pid] = { r: r, ko: ko, locked: !!(r && r.started) || !!(ko && ko <= ctx.now), why: self.whyOut(pid, kickoff),
                  questionable: (self.p(pid) || [])[3] === 'Questionable' };
  });
  var times = Object.keys(info).map(function (pid) { return info[pid].ko; }).filter(Boolean);
  var first = Math.min.apply(null, times), last = Math.max.apply(null, times);
  var sfLean = this.slots.indexOf('SUPER_FLEX') >= 0 ? this.superflexLean_() : null;
  var qbLean = sfLean !== null ? sfLean : SF_QB_LEAN + (this.passTd6 ? TD6_QB_LEAN : 0);
  var cost = function (pid, slot) {
    if (!self.eligible(pid, slot)) return null;
    var i = info[pid];
    var c = (i.r ? i.r.rank : UNRANKED) + (i.why ? UNAVAILABLE : 0) + (i.questionable ? QUESTIONABLE : 0);
    if (slot === 'SUPER_FLEX' && self.positions(pid).indexOf('QB') >= 0) c -= qbLean;
    // In a flex slot, a later game keeps a swap open if he's ruled out late. Never worth a whole rank spot.
    if (SLOT_ELIGIBILITY[slot].length > 1 && i.ko && last > first) c -= LATE_FLEX * (i.ko - first) / (last - first);
    return c;
  };
  var locked = {};
  Object.keys(info).forEach(function (pid) { if (info[pid].locked) locked[pid] = true; });
  var out = optimize_(this.slots, current, this.activePlayers(), cost, locked);
  var arranged = this.keepLateBackups_(out.starters, this.activePlayers(), cost, locked, kickoff);
  if (arranged !== out.starters) {
    out.starters = arranged;
    out.changes = [];
    arranged.forEach(function (p, i) { if (current[i] !== p) out.changes.push([i, self.slots[i], current[i], p]); });
  }
  var vw = function (pid) {
    if (pid === EMPTY) return self.view(EMPTY);
    var i = info[pid];
    return self.view(pid, i.r, { why: i.why, locked: i.locked, keep: !!keep[pid], tracked: !!self.p(pid) });
  };
  var after = {}, before = {};
  out.starters.forEach(function (p) { after[p] = true; });
  current.forEach(function (p) { before[p] = true; });
  return {
    week: week,
    changes: out.changes.length,
    starters: out.starters,
    current: current,
    lineup: out.starters.map(function (pid, i) {
      var v = vw(pid); v.slot = self.slots[i]; v.isNew = pid !== EMPTY && !before[pid]; return v;
    }),
    benched: current.filter(function (p) { return p !== EMPTY && !after[p]; }).map(vw),
    bench: this.activePlayers().filter(function (p) { return !after[p]; }).map(vw)
      .sort(function (a, b) { return (a.rank || 9999) - (b.rank || 9999); }),
    // Starting spots nobody healthy can fill this week (and not locked yet).
    holes: out.starters.map(function (p, i) {
      var slot = self.slots[i];
      if (!SLOT_ELIGIBILITY[slot] || (p !== EMPTY && (!info[p].why || info[p].locked))) return null;
      return { slot: slot, out: p };
    }).filter(Boolean),
    lockedIds: Object.keys(locked),
    warnings: out.starters.filter(function (p) {
      return p !== EMPTY && info[p].why && !info[p].locked;
    }).map(function (p) {
      return vw(p).name + ' (' + info[p].why + ') starts: you have no healthy ' + self.pos(p) +
        ' to replace him. Check the waiver plan or add a free agent.';
    }),
  };
};

/**
 * A questionable starter whose game is ahead needs someone who can still take his spot once his
 * inactives are out (INACTIVES before his kickoff): a bench player, or a chain through a flex spot,
 * whose own game hasn't started by then. If nobody can, a starter with a game after that moment
 * goes to the bench, and a bench player costing at most BACKUP_SWAP ranking spots takes his spot.
 * The backup comes in if the starter is ruled out; if he plays, little is lost.
 * ``cost``: the lineup's slot cost; ``locked``: players whose game started. Returns ``starters``
 * unchanged (the same array) or a new one.
 */
League_.prototype.keepLateBackups_ = function (starters, roster, cost, locked, kickoff) {
  var self = this, slots = this.slots, now = this.ctx.now, info = {};
  roster.concat(starters).forEach(function (p) {
    if (p === EMPTY || info[p] || !self.p(p)) return;
    var ko = self.kickoffOf(p, kickoff);
    info[p] = { ko: ko, why: self.whyOut(p, kickoff), questionable: self.p(p)[3] === 'Questionable',
                locked: !!locked[p] || !!(ko && ko <= now) };
  });
  var shaky = function (lineup) {
    return lineup.filter(function (p) {
      var i = info[p];
      return p !== EMPTY && i && i.questionable && !i.why && !i.locked && i.ko && i.ko > now &&
        SKILL.indexOf(self.pos(p)) >= 0;
    });
  };
  /** Spots nobody can play in at time ``t`` if ``out`` is ruled out (players whose game started stay put). */
  var holesAt = function (lineup, t, out) {
    var stay = {};
    roster.concat(lineup).forEach(function (p) {
      if (p !== EMPTY && info[p] && (info[p].locked || (info[p].ko && info[p].ko <= t))) stay[p] = true;
    });
    var c = function (p, slot) {
      if (!self.eligible(p, slot)) return null;
      return p === out || (info[p] && info[p].why) ? 100 : 1;
    };
    var best = optimize_(slots, lineup, roster.filter(function (p) { return p !== out; }), c, stay).starters;
    return best.filter(function (p, i) {
      return SLOT_ELIGIBILITY[slots[i]] && (p === EMPTY || p === out || (info[p] && info[p].why));
    }).length;
  };
  var covered = function (lineup, q) {
    var t = info[q].ko - INACTIVES;
    return holesAt(lineup, t, q) <= holesAt(lineup, t, null);
  };
  var total = function (lineup) {
    return lineup.reduce(function (t, p, i) {
      if (!SLOT_ELIGIBILITY[slots[i]]) return t;
      var c = p === EMPTY ? null : cost(p, slots[i]);
      return t + (c === null || c === undefined ? UNRANKED + UNAVAILABLE : c);
    }, 0);
  };
  var stay = {};
  Object.keys(info).forEach(function (p) { if (info[p].locked) stay[p] = true; });
  var lineup = starters;
  shaky(lineup).forEach(function (q) {
    if (covered(lineup, q)) return;
    var t = info[q].ko - INACTIVES, base = total(lineup), best = null, bestCost = BACKUP_SWAP;
    // Bench one starter whose game is after q's inactives and fill the lineup again without him.
    lineup.forEach(function (s) {
      var is = info[s];
      if (s === q || s === EMPTY || !is || is.locked || !is.ko || is.ko <= t || is.questionable || is.why) return;
      var next = optimize_(slots, lineup, roster.filter(function (p) { return p !== s; }), cost, stay).starters;
      var extra = total(next) - base;
      if (extra > bestCost || next.indexOf(q) < 0 || !covered(next, q)) return;
      // ...and every questionable starter covered before stays covered.
      if (shaky(lineup).some(function (o) { return o !== q && covered(lineup, o) && next.indexOf(o) >= 0 && !covered(next, o); })) return;
      best = next; bestCost = extra;
    });
    if (best) lineup = best;
  });
  return lineup;
};

/**
 * The starting spots this week that nobody on ``roster`` can play in, as [{slot, out}] (out:
 * who'd sit there, or EMPTY). Players who can play take the narrowest spots first, so the
 * empty ones are the easiest to fill and the answer doesn't depend on which of two equal
 * lineups gets picked. Locked players stay where they are in ``current`` (or on the bench).
 */
League_.prototype.weekHoles = function (roster, current, locked, kickoff) {
  var self = this;
  locked = locked || {};
  var width = function (slot) { return SLOT_ELIGIBILITY[slot].length; };
  var cost = function (p, slot) {
    if (!self.eligible(p, slot)) return null;
    return self.whyOut(p, kickoff) ? 100 - width(slot) : width(slot);
  };
  var cur = (current || []).map(function (p) { return roster.indexOf(p) >= 0 ? p : EMPTY; });
  var out = [];
  optimize_(this.slots, cur, roster, cost, locked).starters.forEach(function (p, i) {
    var slot = self.slots[i];
    if (!SLOT_ELIGIBILITY[slot] || (p !== EMPTY && locked[p])) return;
    if (p === EMPTY || self.whyOut(p, kickoff)) out.push({ slot: slot, out: p });
  });
  return out;
};

/**
 * True if ``after`` fills this week's starting spots at least as well as ``before`` (with
 * ``fills``: better): it fills as many, and still as many once up to three players of any
 * positions are added, so trading the only QB who plays for a flex player counts as worse.
 * It counts spots that can be filled rather than looking at which one ends up empty, so it
 * doesn't depend on which of two equal lineups is picked. Locked players stay put.
 */
League_.prototype.noWorseWeek = function (before, after, current, locked, kickoff, fills) {
  var self = this;
  locked = locked || {};
  current = current || [];
  var slots = this.slots.filter(function (slot) { return !!SLOT_ELIGIBILITY[slot]; });
  var positions = [];
  slots.forEach(function (slot) {
    SLOT_ELIGIBILITY[slot].forEach(function (pos) { if (positions.indexOf(pos) < 0) positions.push(pos); });
  });
  var shape = function (roster) {
    var on = {}, open = [], filled = 0;
    roster.forEach(function (p) { on[p] = true; });
    self.slots.forEach(function (slot, i) {
      if (!SLOT_ELIGIBILITY[slot]) return;
      var p = current[i];
      if (p && p !== EMPTY && locked[p] && on[p]) filled++; else open.push(slot);
    });
    var players = roster.filter(function (p) { return !locked[p] && !self.whyOut(p, kickoff); }).map(function (p) {
      return open.map(function (slot, j) { return self.eligible(p, slot) ? j : -1; }).filter(function (j) { return j >= 0; });
    });
    return { open: open, filled: filled, players: players };
  };
  var count = function (sh, extra) {  // most spots filled, with extra players of these positions
    var players = sh.players.concat(extra.map(function (pos) {
      return sh.open.map(function (slot, j) { return SLOT_ELIGIBILITY[slot].indexOf(pos) >= 0 ? j : -1; })
        .filter(function (j) { return j >= 0; });
    }));
    var match = {};  // open spot -> player (augmenting paths)
    var assign = function (pi, seen) {
      return players[pi].some(function (j) {
        if (seen[j]) return false;
        seen[j] = true;
        if (match[j] === undefined || assign(match[j], seen)) { match[j] = pi; return true; }
        return false;
      });
    };
    var n = sh.filled;
    for (var i = 0; i < players.length; i++) if (assign(i, {})) n++;
    return n;
  };
  var b = shape(before), a = shape(after), nb = count(b, []), na = count(a, []);  // b/a: before/after
  if (fills ? na <= nb : na < nb) return false;
  var holes = slots.length - nb;
  if (!holes) return true;
  // Every mix of up to three added players (as many as there are empty spots).
  var extras = [[]];
  for (var k = 0; k < Math.min(holes, 3); k++) {
    extras = extras.concat(extras.filter(function (x) { return x.length === k; }).reduce(function (all, x) {
      var from = x.length ? positions.indexOf(x[x.length - 1]) : 0;
      return all.concat(positions.slice(from).map(function (p) { return x.concat([p]); }));
    }, []));
  }
  return extras.every(function (x) { return !x.length || count(a, x) >= count(b, x); });
};

/**
 * This week's lineup as the planner and the safety check judge a move: ``current`` (free agency:
 * the lineup on Sleeper) and ``locked`` (players whose game started, who stay where they are).
 * - lineup(roster): the best lineup by this week's ranks;
 * - score(roster): that lineup as one number, lower is better (empty spots count as very bad);
 * - shaky(plan): its questionable starters whose game is still ahead;
 * - covered(x, roster, plan, after): whether x has a backup, i.e. if he's ruled out ``after``
 *   (default: the same roster) still fills as many spots as ``roster`` with him, using only players
 *   whose game hasn't started by the time his inactives are out.
 */
League_.prototype.weekModel_ = function (current, locked, kickoff) {
  var self = this;
  locked = locked || {};
  var lean = 0;
  if (this.slots.indexOf('SUPER_FLEX') >= 0) {
    var sf = this.superflexLean_();
    lean = sf !== null ? sf : SF_QB_LEAN + (this.passTd6 ? TD6_QB_LEAN : 0);
  }
  var cost = function (pid, slot) {
    if (!self.eligible(pid, slot)) return null;
    var r = self.weeklyRank(pid);
    var c = (r ? r.rank : UNRANKED) + (self.whyOut(pid, kickoff) ? UNAVAILABLE : 0);
    return slot === 'SUPER_FLEX' && self.positions(pid).indexOf('QB') >= 0 ? c - lean : c;
  };
  var lineup = function (roster) {
    if (!current) return optimize_(self.slots, [], roster, cost).starters;
    var cur = current.map(function (p) { return roster.indexOf(p) >= 0 ? p : EMPTY; });
    return optimize_(self.slots, cur, roster, cost, locked).starters;
  };
  return {
    cost: cost,
    lineup: lineup,
    score: function (roster) {
      return lineup(roster).reduce(function (t, p, i) {
        var slot = self.slots[i];
        if (!SLOT_ELIGIBILITY[slot]) return t;
        return t + (p === EMPTY ? UNRANKED + UNAVAILABLE : cost(p, slot));
      }, 0);
    },
    shaky: function (plan) {
      return plan.filter(function (p) {
        var ko = p !== EMPTY && self.kickoffOf(p, kickoff);
        return ko && ko > self.ctx.now && !locked[p] && SKILL.indexOf(self.pos(p)) >= 0 &&
          (self.p(p) || [])[3] === 'Questionable';
      });
    },
    /** ``plan`` as the autopilot sets it: a late backup kept on the bench for a questionable starter. */
    arrange: function (roster, plan) {
      return self.keepLateBackups_(plan || lineup(roster), roster, cost, locked, kickoff);
    },
    covered: function (x, roster, plan, after) {
      var ko = self.kickoffOf(x, kickoff), gone = Object.assign({}, locked);
      var without = (after || roster).filter(function (p) { return p !== x; });
      roster.concat(without).forEach(function (p) {
        var k = self.kickoffOf(p, kickoff);
        if (p !== x && k && k <= ko - INACTIVES) gone[p] = true;  // his game started before x's inactives
      });
      return self.noWorseWeek(roster, without, plan, gone, kickoff, false);
    },
  };
};

League_.prototype.minimums = function () {
  var c = {};
  this.slots.forEach(function (s) { c[s] = (c[s] || 0) + 1; });
  var g = function (k) { return c[k] || 0; };
  var mins = { QB: g('QB') + g('SUPER_FLEX'), RB: g('RB'), WR: g('WR'), TE: g('TE'), K: g('K'), DEF: g('DEF') };
  if (this.qbPremium) mins.QB += 1;      // bye-week / injury cover when you start two QBs
  if (mins.RB) mins.RB += 1;
  if (mins.WR) mins.WR += 1;
  var o = this.cfg.min_roster || {};
  Object.keys(o).forEach(function (k) { mins[k] = o[k]; });
  return mins;
};

/**
 * Positions whose bench players never play because no flex spot takes them (QB without a
 * SUPER_FLEX), each with its number of starting spots: {QB: 1} in a 1-QB league.
 */
League_.prototype.startOnly = function () {
  var slots = this.slots, out = {};
  SKILL.forEach(function (pos) {
    var own = 0, flex = false;
    slots.forEach(function (s) {
      if ((SLOT_ELIGIBILITY[s] || []).indexOf(pos) < 0) return;
      if (s === pos) own++; else flex = true;
    });
    if (own && !flex) out[pos] = own;
  });
  return out;
};

/** Past this many healthy players at a position, extra ones barely help (a 4th QB). */
League_.prototype.maxDepth = function () {
  var c = {};
  this.slots.forEach(function (s) { c[s] = (c[s] || 0) + 1; });
  return { QB: (c.QB || 0) + (c.SUPER_FLEX || 0) + 1, TE: (c.TE || 0) + 1 };
};

/**
 * The waiver plan, or with ``opts.freeAgents`` the free-agent plan: after this week's
 * waivers have run, unrostered players whose game is still ahead (and who weren't just
 * dropped) can be added right away, which fills holes without spending waiver priority.
 */
League_.prototype.planWaivers = function (opts) {
  var self = this, ctx = this.ctx, cfg = this.cfg;
  var fa = !!(opts && opts.freeAgents);
  var faOpen = fa || Number(this.settings.leg) === Number(ctx.state.week);  // this week's waivers have run
  var notes = [], lp = null, clears = {};
  if (fa) {
    if (Number(this.settings.leg) !== Number(ctx.state.week)) {
      return { freeAgents: true, waiting: "Free agents open up once this week's waivers have run.", claims: [], notes: [] };
    }
    lp = this.planLineup();
    if (lp.skipped) return { freeAgents: true, waiting: lp.skipped, claims: [], notes: [] };
    clears = this.clears_();
  }
  // Free agency happens now: players whose game has started can't be dropped, and this week's
  // starters aren't given up for a one-week pickup.
  var locked = {}, starting = {};
  if (fa) {
    lp.lockedIds.forEach(function (p) { locked[p] = true; });
    lp.starters.forEach(function (p) { starting[p] = true; });
  }
  var rostered = {};
  this.rosters.forEach(function (r) {
    (r.players || []).concat(r.reserve || [], r.taxi || []).forEach(function (p) { rostered[p] = true; });
  });
  var pending = [], pendingUnknown = false;
  try {
    pending = this.pending_();
  } catch (e) {
    if (e.expired) throw e;
    // Without them the plan could repeat claims you already have: show it, but don't submit it.
    pendingUnknown = true;
    notes.push("Couldn't read your pending claims on Sleeper (" + e.message + '), so this plan may repeat ' +
               "them and won't be submitted until that works again.");
  }
  var pendingAdds = {}, pendingDrops = {};
  pending.forEach(function (t) {
    Object.keys(t.adds || {}).forEach(function (p) { pendingAdds[p] = true; });
    Object.keys(t.drops || {}).forEach(function (p) { pendingDrops[p] = true; });
  });
  // Planned free-agent pickups happen first; this waiver plan is for what's left.
  var after = (opts && opts.after) || null, afterAdds = {}, afterDrops = {}, afterUpgrades = 0;
  if (after) {
    after.claims.forEach(function (c) {
      afterAdds[c.add.id] = true;
      if (c.drop) afterDrops[c.drop.id] = true;
      if (c.kind === 'upgrade') afterUpgrades++;
    });
  }
  if (faOpen && !fa) {
    try {
      clears = this.clears_();
    } catch (e) {
      if (e.expired) throw e;
      clears = null;  // can't tell who's a free agent, so no claims (they could be for free agents)
      notes.push("Couldn't read who's on waivers on Sleeper, so no claims are planned until that works again.");
    }
  }
  var kickoffNow = faOpen ? this.weekKickoffs() : {};
  var freeNow = function (pid) { return !!clears && self.isFreeAgent(pid, clears, kickoffNow); };
  // Players you just picked up need twice the usual gain to be dropped again.
  var recent = this.recent_();
  var ros = ctx.ranks(FP.ROS[this.fmt]);
  var value = this.rosValueFn_();
  var keep = Object.assign(this.neverDrop(), this.irHold_(), this.tradeHold_());
  var noDrops = !!this._tradeUnknown;
  if (noDrops) {
    notes.push("Couldn't read your open trade offers on Sleeper (" + this._tradeUnknown + '), so nobody is dropped ' +
               'until that works again.');
  }
  var mine = this.activePlayers();
  // Keeper and dynasty leagues: a player FantasyPros' redraft lists leave out (a stashed rookie) or one on
  // IR is never cut-able, since he can't be got back.
  var longTerm = Number(this.settings.type) === 1 || Number(this.settings.type) === 2;
  var slotCount = {};
  this.slots.forEach(function (s) { slotCount[s] = (slotCount[s] || 0) + 1; });
  // Rest-of-season K/DEF rank (1 = best); 999 when unranked.
  var kdMissing = {};  // positions whose rest-of-season list didn't load
  var kdNum = function (pid) {
    var list;
    try {
      list = ctx.ranks(self.pos(pid) === 'K' ? FP.ROS_K : FP.ROS_DST);
    } catch (e) {
      if (e.expired) throw e;
      kdMissing[self.pos(pid)] = true;
      return 1;  // no rankings: counts as a top one, so he's never dropped or streamed out
    }
    var r = list.get(pid), m = r && /(\d+)$/.exec(r.posRank || '');
    return m ? Number(m[1]) : 999;
  };
  // More K/DEF than slots (e.g. last week's bye-week streamer): an extra can go if
  // he's outside the rest-of-season top 12 and not needed for the coming week.
  var excessKD = {};
  ['K', 'DEF'].forEach(function (pos) {
    var at = mine.filter(function (p) { return self.pos(p) === pos; });
    var n = slotCount[pos] || 0;
    if (!n || at.length <= n) return;
    var weekly;
    try {
      weekly = ctx.ranks(pos === 'K' ? FP.K : FP.DST);
    } catch (e) {
      if (e.expired) throw e;
      return;  // no weekly rankings: nobody counts as an extra
    }
    var thisWeek = function (p) { var r = weekly.get(p); return r && !r.bye ? r.rank : 999; };
    var needed = {};
    at.slice().sort(function (a, b) { return kdNum(a) - kdNum(b); }).slice(0, n).forEach(function (p) { needed[p] = true; });
    at.slice().sort(function (a, b) { return thisWeek(a) - thisWeek(b); }).slice(0, n).forEach(function (p) { needed[p] = true; });
    at.forEach(function (p) { if (!needed[p] && kdNum(p) > 12) excessKD[p] = true; });
  });
  var healthy = function (p) { return cfg.bench_statuses.indexOf((self.p(p) || [])[3]) < 0; };
  var dropValue = function (pid) {
    if (noDrops || keep[pid]) return null;
    if (excessKD[pid]) return UNRANKED;
    if (SKILL.indexOf(self.pos(pid)) < 0) return null;
    if (longTerm && (self.p(pid) || [])[3] === 'IR') return null;
    var v = value(pid);
    if (v === null && !ros.get(pid) && !self.weeklyRank(pid)) return longTerm ? null : UNRANKED;  // in no ECR list: cut-able
    return v;
  };
  var relevant = {};
  this.slots.forEach(function (s) {
    (SLOT_ELIGIBILITY[s] || []).forEach(function (p) { if (SKILL.indexOf(p) >= 0) relevant[p] = true; });
  });
  var fas = [];
  ros.byId.forEach(function (r, pid) {
    if (!rostered[pid] && !pendingAdds[pid] && relevant[self.pos(pid)] && (self.p(pid) || [])[2]) fas.push(pid);
  });
  var rosCost = function (pid, slot) {
    if (!self.eligible(pid, slot)) return null;
    if (slot === 'K' || slot === 'DEF') return kdNum(pid);
    var v = value(pid);
    return v === null ? UNRANKED : v;
  };
  var core = {};
  optimize_(this.slots, [], mine, rosCost).starters.forEach(function (p) { core[p] = true; });
  var limit = (this.data.roster_positions || []).filter(function (s) { return s !== 'IR' && s !== 'TAXI'; }).length;
  // The weekly limit covers claims already pending on Sleeper, free-agent upgrades made
  // since this week's waivers ran and the ones planned above (fill-ins and streams don't count).
  var pendingUpgrades = Object.keys(pendingAdds).filter(function (p) { return SKILL.indexOf(self.pos(p)) >= 0; }).length;
  var used = pendingUpgrades + upgradesDone_(this.id, Number(this.settings.leg)) + afterUpgrades;
  var room = Math.max(0, cfg.max_claims - used);
  if (used && !room) {
    notes.push('Your limit of ' + cfg.max_claims + ' upgrades a week is used up (pending claims and this week\'s pickups).');
  }
  // Rolling waivers: a successful claim sends you to the back of the line, so a high
  // priority is only spent on a clear upgrade or to fill a starting spot.
  var prio = Number((this.roster.settings || {}).waiver_position) || null, teams = this.rosters.length;
  var guard = !fa && this.rolling && prio && prio <= Math.ceil(teams / 2);
  var minGain = cfg.min_gain * (guard ? 2 : 1);
  if (guard) {
    notes.push('Your waiver priority is #' + prio + ' of ' + teams + ' and a claim sends you to the back of the line, ' +
               'so upgrades must gain ' + minGain + ' spots instead of ' + cfg.min_gain + ', and kicker/defense ' +
               'matchup swaps wait until waivers have run, then come from free agency (no priority cost).');
  }
  var name = function (pid) { return (self.p(pid) || [pid])[0]; };
  var hardMin = { QB: slotCount.QB || 0, RB: slotCount.RB || 0, WR: slotCount.WR || 0, TE: slotCount.TE || 0 };
  // The league's last week (the final): nothing after it counts, so any bench player who isn't
  // needed this week may go for a fill-in, and there are no rest-of-season upgrades.
  var finalWeek = Number(ctx.state.week) >= lastPlayoffWeek_(this.settings);

  // ---- Moves, one at a time, each on the roster as it will be after the ones before -------
  // Free agents are picked up now; claims go through at the waiver run. Pending claims and
  // (for the waiver plan) the free-agent plan come first. A move may not open a hole in
  // this week's lineup while this week can still be helped.
  var claims = [], usedDrops = {}, adding = {}, heldForWeek = [];
  var blocked = Object.assign({}, pendingDrops, afterDrops, locked);  // this plan can't drop them
  var withMoves = function (roster, moves) {
    var r = roster.slice();
    moves.forEach(function (c) {
      if (c.drop) r = r.filter(function (p) { return p !== c.drop; });
      if (r.indexOf(c.add) < 0) r.push(c.add);
    });
    return r;
  };
  // The roster once everything planned has gone through (for roster spots and depth)...
  var base = mine.filter(function (p) { return !pendingDrops[p] && !afterDrops[p]; });
  Object.keys(pendingAdds).concat(Object.keys(afterAdds)).forEach(function (p) { if (base.indexOf(p) < 0) base.push(p); });
  var rosterNow = function () { return withMoves(base, claims); };
  // ...and the one that plays this week: in free agency, claims still pending only go through
  // at next week's waiver run; before the run, pending claims go through with this plan's.
  var weekBase = fa ? mine.slice() : base;
  var weekRoster = function (moves) { return withMoves(weekBase, moves || claims); };
  var refused = fa ? getJson_('fa_refused', {}) : {}, refusedKey = this.id + ':' + this.settings.leg + ':';
  var available = function (pid) {
    if (rostered[pid] || pendingAdds[pid] || afterAdds[pid] || adding[pid]) return false;
    if (fa && (refused[refusedKey + pid] || 0) >= 2) return false;  // Sleeper keeps refusing him this week
    if (fa) return freeNow(pid);
    // After the waiver run, claims are only for players still on waivers (and none if we can't tell).
    return !faOpen || (clears !== null && !freeNow(pid));
  };
  // This week's games, if a move can still help them (claims go through before Thursday).
  var mainList = this.weeklyList(this.qbPremium ? 'QB' : 'RB');
  var weekMatters = fa || (!faOpen && mainList.week === Number(ctx.state.week) && mainList.firstKickoff() > ctx.now);
  var kickoff = weekMatters || faOpen ? this.weekKickoffs() : {};
  var week = this.weekModel_(fa ? lp.current : null, locked, kickoff);
  /** This week's best lineup for a roster (in free agency, locked players stay where they are). */
  var weekLineup = week.lineup;
  /** Starting spots nobody on this roster can fill this week. */
  var holesOf = function (roster) {
    return weekMatters ? self.weekHoles(roster, fa ? lp.current : [], locked, kickoff) : [];
  };
  var openSpots = function () { return limit - rosterNow().length; };
  var droppable = function (p) {
    return !noDrops && mine.indexOf(p) >= 0 && rosterNow().indexOf(p) >= 0 && !blocked[p] && !usedDrops[p] && !keep[p];
  };
  /** Points a bench player adds to your lineups in the remaining weeks (free agents as the fallback). */
  var seasonModel = null;
  var futureCost = function (p) {
    if (seasonModel === null) {
      try { seasonModel = self.tradeModel_(); } catch (e) { if (e.expired) throw e; seasonModel = false; }
    }
    if (!seasonModel) return null;
    var roster = rosterNow();
    return seasonModel.season(roster) - seasonModel.season(roster.filter(function (x) { return x !== p; }));
  };
  /**
   * A bench player to give up for a one-week pickup: cheap, not needed this week, not just picked up.
   * With ``lastResort`` (a starting spot would score nothing otherwise): the bench player whose loss
   * costs your lineups the fewest points in the remaining weeks, if that's less than ``gain`` (what
   * the fill-in scores this week). A backup QB in a 1-QB league, or a player out himself, costs
   * little; a player just picked up may go if he can't play this week.
   */
  var spare = function (lastResort, gain) {
    var need = {}, rosters = [rosterNow(), weekRoster()];
    if (weekMatters) weekLineup(weekRoster()).forEach(function (p) { need[p] = true; });
    var healthyAt = function (pos) {
      return Math.min.apply(null, rosters.map(function (r) {
        return r.filter(function (p) { return self.pos(p) === pos && healthy(p); }).length;
      }));
    };
    var cands = mine.filter(function (p) {
      var v = dropValue(p), pos = self.pos(p);
      if (!droppable(p) || need[p] || starting[p] || v === null) return false;
      if (finalWeek) return !healthy(p) || !(pos in hardMin) || healthyAt(pos) - 1 >= hardMin[pos];
      if (core[p] || (!lastResort && v < SPARE_MIN)) return false;
      if (recent[p] && !excessKD[p] && !(lastResort && self.whyOut(p, kickoff))) return false;
      return !healthy(p) || !(pos in hardMin) || healthyAt(pos) - 1 >= hardMin[pos];
    });
    if (lastResort && !finalWeek) {
      var costs = {};
      cands.forEach(function (p) { costs[p] = futureCost(p); });
      if (cands.some(function (p) { return costs[p] === null; })) {  // no season model: the old rule (outside the top 100)
        cands = cands.filter(function (p) { return dropValue(p) >= LAST_RESORT_MIN; });
      } else {
        return cands.filter(function (p) { return costs[p] < (gain || 0); })
          .sort(function (a, b) { return costs[a] - costs[b] || dropValue(b) - dropValue(a); })[0] || null;
      }
    }
    return cands.sort(function (a, b) { return dropValue(b) - dropValue(a); })[0] || null;
  };
  /** Who goes for a pickup that fills ``hole``: a kicker/defense swaps with one of yours if possible. */
  var dropFor = function (hole, lastResort, gain) {
    if (hole.slot === 'K' || hole.slot === 'DEF') {
      var kds = mine.filter(function (p) { return self.pos(p) === hole.slot && droppable(p) && kdNum(p) > 12; });
      kds.sort(function (a, b) {
        return (self.whyOut(b, kickoff) ? 1 : 0) - (self.whyOut(a, kickoff) ? 1 : 0) || kdNum(b) - kdNum(a);
      });
      if (kds.length) return kds[0];
    }
    return spare(lastResort, gain);
  };
  /**
   * A move may not leave a starting spot this week that nobody can play in, whether or not the
   * moves before it go through (a rival can win a claim; a pickup can fail). With ``fills`` it
   * must also fill one of the empty spots.
   */
  /**
   * Whether ``add`` may take the place of ``drop`` before this week's games: one of this week's
   * starters whose game is still ahead only goes for a player with no injury designation who plays
   * this week (the score check makes sure he's no worse). Otherwise the move waits until after his game.
   */
  var replacesStarter = function (add, drop, roster) {
    if (week.lineup(roster).indexOf(drop) < 0 || locked[drop] || self.whyOut(drop, kickoff)) return true;
    var ko = self.kickoffOf(drop, kickoff);
    if (ko && ko <= ctx.now) return true;
    var a = self.weeklyRank(add);
    return !(self.p(add) || [])[3] && !!a && !a.bye && !self.whyOut(add, kickoff);
  };
  var noNewHoles = function (fills, ros) {
    var noWorse = function (before, after, better) {
      return self.noWorseWeek(before, after, fa ? lp.current : [], locked, kickoff, better);
    };
    return function (add, drop, inner) {
      if (!weekMatters) return true;
      var move = [{ add: add, drop: drop }], prior = claims.concat(inner || []);
      var before = weekRoster(prior), after = weekRoster(prior.concat(move));
      if (!noWorse(before, after, fills)) return false;
      // This week's games come first: a rest-of-season move that weakens this week's lineup
      // waits until the player it drops has played.
      if (drop && (week.score(after) > week.score(before) || week.score(withMoves(mine, move)) > week.score(mine) ||
                   (ros && !replacesStarter(add, drop, before)))) {
        if (!heldForWeek.some(function (h) { return h.add === add; })) heldForWeek.push({ add: add, drop: drop });
        return false;
      }
      if (fa && drop && cfg.cover_byes && !keepsBackups(before, after)) return false;
      // And on its own: the moves before it, and claims pending on Sleeper, may not go through.
      return noWorse(mine, withMoves(mine, move), false);
    };
  };
  var upgrade = function (cands, max, mustFill) {
    if (max <= 0 || !cands.length) return [];
    var roster = rosterNow();
    var made = planUpgrades_({
      freeAgents: cands, myPlayers: roster, countFrom: roster, value: value, dropValue: dropValue,
      position: function (p) { return self.pos(p); }, protected: core, minimums: self.minimums(),
      maxDepth: self.maxDepth(), startOnly: self.startOnly(), healthy: healthy, extraGain: function (p) { return recent[p] ? cfg.min_gain : 0; },
      rosterLimit: limit, maxClaims: max, minGain: minGain, openSpotGain: guard ? minGain : 0,
      blockedDrops: Object.assign({}, blocked, usedDrops, roster.reduce(function (m, p) {
        if (mine.indexOf(p) < 0) m[p] = true;
        return m;
      }, {})),
      allow: noNewHoles(mustFill, true),
    });
    made.forEach(function (c) { claims.push(c); adding[c.add] = true; if (c.drop) usedDrops[c.drop] = true; });
    return made;
  };
  var kdText = function (p) {
    var pos = self.pos(p), n = kdNum(p);
    return kdMissing[pos] ? 'no ' + pos + ' rankings loaded' : pos + n + ' rest of season';
  };
  var label = function (p) {
    var pos = self.pos(p);
    return name(p) + (pos === 'K' || pos === 'DEF' ? ' (' + kdText(p) + ')' : '');
  };
  var fill = function (hole) {
    if (guard && (hole.slot === 'K' || hole.slot === 'DEF')) {
      notes.push('Your ' + hole.slot + ' spot needs someone this week, but a claim would spend your top waiver ' +
                 'priority, so the free-agent plan fills it once waivers have run.');
      return;
    }
    var best = null, bestRank = Infinity, unranked = false;
    SLOT_ELIGIBILITY[hole.slot].forEach(function (pos) {
      var list;
      try {
        list = self.weeklyList(pos);
      } catch (e) {
        if (e.expired || (pos !== 'K' && pos !== 'DEF')) throw e;
        unranked = true;
        return;
      }
      list.byId.forEach(function (r, pid) {
        // A questionable fill-in only if nobody healthy is available (he'd need a backup of his own).
        var rank = r.rank + ((self.p(pid) || [])[3] === 'Questionable' ? UNAVAILABLE : 0);
        if (self.eligible(pid, hole.slot) && !self.whyOut(pid, kickoff) && available(pid) && rank < bestRank) {
          best = pid; bestRank = rank;
        }
      });
    });
    if (unranked && !best) {
      notes.push('Your ' + hole.slot + " spot needs someone this week, but FantasyPros' " + hole.slot +
                 " rankings didn't load, so pick one yourself.");
      return;
    }
    var kd = hole.slot === 'K' || hole.slot === 'DEF';
    var star = hole.out !== EMPTY && kd && (keep[hole.out] || kdNum(hole.out) <= 12);
    var who = hole.out === EMPTY ? 'Your ' + hole.slot + ' spot is empty this week'
      : name(hole.out) + ' (' + self.pos(hole.out) + ', ' + self.whyOut(hole.out, kickoff) +
        (kd ? ', ' + kdText(hole.out) : '') + ") can't play this week" +
        (star ? (kd && kdMissing[self.pos(hole.out)] ? " and isn't dropped without rankings" : ' and is too good to drop') : '');
    var drop = openSpots() > 0 ? null : dropFor(hole), lastResort = false;
    if (best && drop && !noNewHoles(false)(best, drop)) drop = null;  // he'd be needed if an earlier move fails
    if (best && !drop && openSpots() <= 0) {  // the spot would score nothing: a less cheap player may go
      drop = dropFor(hole, true, seasonModel !== false && futureCost(best) !== null ? seasonModel.ppg(best) : 0);
      lastResort = !!drop;
      if (drop && !noNewHoles(false)(best, drop)) { drop = null; lastResort = false; }
    }
    if (!best || (openSpots() <= 0 && !drop)) {
      notes.push(who + (star ? ', but ' : ' and nobody on your bench can fill in, but ') +
                 (best ? 'no bench player is cheap enough to give up' : 'no free agent is available') +
                 (fa ? '. Add one yourself if you can.' : ' right now. The free-agent plan tries again once waivers have run.'));
      return;
    }
    claims.push({ add: best, drop: drop, addValue: bestRank % UNAVAILABLE, dropValue: drop ? dropValue(drop) : null, kind: 'cover' });
    adding[best] = true;
    if (drop) usedDrops[drop] = true;
    notes.push(who + (star ? ', so this ' : ' and nobody on your bench can fill in, so this ') +
               (fa ? 'picks up ' : 'adds ') + name(best) + (fa ? ' as a free agent' : ' for the week') +
               (drop ? ' and drops ' + name(drop) + (kd && self.pos(drop) === hole.slot ? '.' :
                lastResort ? ', who adds the least to your lineups for the rest of the season, since the spot would ' +
                'score nothing otherwise.' :
                ', who is easy to replace.') : '.'));
  };
  /**
   * Whether ``x`` (a questionable starter) has a backup: if he's ruled out, ``after`` (default: the
   * same roster) fills as many spots as ``roster`` does with him, using only players whose game
   * hasn't started by the time his inactives are out (those who started earlier stay where they are).
   */
  var coveredOn = week.covered, shaky = week.shaky;
  /** A move from ``before`` to ``after`` mustn't take away the backup a questionable starter has. */
  var keepsBackups = function (before, after) {
    var plan = week.arrange(before);
    return shaky(plan).every(function (y) {
      return after.indexOf(y) < 0 || !coveredOn(y, before, plan) || coveredOn(y, after, week.arrange(after));
    });
  };
  var backups = function () {
    var plan = week.arrange(weekRoster());  // the lineup the autopilot sets (a late backup kept if possible)
    var risky = shaky(plan);
    risky.forEach(function (x) {
      var roster = weekRoster();
      if (coveredOn(x, roster, plan)) return;
      var ko = self.kickoffOf(x, kickoff);
      // The best free agent (by this week's rank) who would take over, playing no earlier than him.
      var seen = {}, pool = [];
      SKILL.forEach(function (pos) {
        if (!relevant[pos]) return;
        self.weeklyList(pos).byId.forEach(function (r, pid) {
          if (seen[pid] || self.pos(pid) !== pos) return;
          seen[pid] = true;
          var k = self.kickoffOf(pid, kickoff), inj = (self.p(pid) || [])[3];
          if (k > ko - INACTIVES && !self.whyOut(pid, kickoff) && inj !== 'Questionable' && available(pid)) pool.push([pid, r.rank]);
        });
      });
      pool.sort(function (a, b) { return a[1] - b[1]; });
      var best = null, bestRank = null;
      for (var i = 0; i < pool.length && i < 80 && !best; i++) {
        if (coveredOn(x, roster, plan, roster.concat(pool[i][0]))) { best = pool[i][0]; bestRank = pool[i][1]; }
      }
      var who = name(x) + ' (' + self.pos(x) + ', questionable) starts and nobody on your bench could take his spot ' +
        'if he\'s ruled out';
      if (!best) {
        notes.push(who + ', and no free agent whose game is still ahead then could either.');
        return;
      }
      var drop = openSpots() > 0 ? null : spare();
      if (drop) {
        var after = roster.filter(function (p) { return p !== drop; }).concat(best);
        var keepsOthers = risky.every(function (y) {
          return y === x || !coveredOn(y, roster, plan) || coveredOn(y, after, plan);  // nobody else loses his backup
        });
        if (!keepsOthers || !coveredOn(x, roster, plan, after) || !noNewHoles(false)(best, drop)) drop = null;
      }
      if (openSpots() <= 0 && !drop) {
        notes.push(who + ', but no bench player is cheap enough to give up for a backup.');
        return;
      }
      claims.push({ add: best, drop: drop, addValue: bestRank, dropValue: drop ? dropValue(drop) : null, kind: 'backup' });
      adding[best] = true;
      if (drop) usedDrops[drop] = true;
      notes.push(who + ', so this picks up ' + name(best) + ' as a backup' +
                 (drop ? ' and drops ' + name(drop) + ', who is easy to replace.' : '.'));
    });
  };
  var fas = [];
  ros.byId.forEach(function (r, pid) { if (relevant[self.pos(pid)] && (self.p(pid) || [])[2] && available(pid)) fas.push(pid); });
  var wanted = function (hole) { return (hole.slot === 'K' || hole.slot === 'DEF') ? cfg.stream_k_def : cfg.cover_byes; };
  // 1. An upgrade that also fills an empty starting spot does both jobs.
  holesOf(weekRoster()).forEach(function (hole) {
    if (!wanted(hole) || hole.slot === 'K' || hole.slot === 'DEF') return;
    var fits = fas.filter(function (p) {
      return !adding[p] && self.eligible(p, hole.slot) && !self.whyOut(p, kickoff) && (self.p(p) || [])[3] !== 'Questionable';
    });
    var made = upgrade(fits, Math.min(1, room), true);
    room -= made.length;
    made.forEach(function (c) { notes.push(name(c.add) + ' is an upgrade and also fills the ' + hole.slot + ' spot this week.'); });
  });
  // 2. Fill-ins for the spots still empty: they get first pick of the cheap bench players.
  holesOf(weekRoster()).forEach(function (hole) { if (wanted(hole)) fill(hole); });
  // 2a. Superflex: with fewer of your QBs playing this week than QB and superflex spots, a non-QB plays
  // superflex. A healthy free-agent QB ranked clearly better there is picked up for the week.
  if (slotCount.SUPER_FLEX && cfg.cover_byes && weekMatters) {
    var sfPlan = weekLineup(weekRoster());
    self.slots.forEach(function (slot, i) {
      var occ = sfPlan[i];
      if (slot !== 'SUPER_FLEX' || (occ !== EMPTY && (self.pos(occ) === 'QB' || locked[occ]))) return;
      var occCost = occ === EMPTY ? UNRANKED + UNAVAILABLE : week.cost(occ, slot);
      var best = null, bestRank = Infinity;
      self.weeklyList('QB').byId.forEach(function (r, pid) {
        var ko = self.kickoffOf(pid, kickoff);
        if (self.pos(pid) !== 'QB' || !available(pid) || self.whyOut(pid, kickoff) || (self.p(pid) || [])[3]) return;
        if ((ko && ko <= ctx.now) || r.rank >= bestRank) return;
        best = pid; bestRank = r.rank;
      });
      if (!best || occCost - bestRank < SF_STREAM_MARGIN) return;
      var drop = openSpots() > 0 ? null : spare();
      if (drop && !noNewHoles(false)(best, drop)) drop = null;
      var who = (occ === EMPTY ? 'Nobody' : name(occ)) + ' would play superflex this week (not enough of your QBs play)';
      if (openSpots() <= 0 && !drop) {
        notes.push(who + '. ' + name(best) + ' (QB) would be better there, but no bench player is cheap enough to give up.');
        return;
      }
      claims.push({ add: best, drop: drop, addValue: bestRank, dropValue: drop ? dropValue(drop) : null, kind: 'cover' });
      adding[best] = true;
      if (drop) usedDrops[drop] = true;
      notes.push(who + ', so this ' + (fa ? 'picks up ' : 'adds ') + name(best) + ' (QB) for the week' +
                 (drop ? ' and drops ' + name(drop) + ', who is easy to replace.' : '.'));
    });
  }
  // 2b. Backups, picked up in the daytime: a questionable starter whose spot nobody could take
  // if he's ruled out gets one, so the autopilot can swap him in right after inactives, at any hour.
  if (fa && cfg.cover_byes) backups();
  // 3. Rest-of-season upgrades with whatever room is left (none in the league's last week).
  if (finalWeek) notes.push("It's the last week of your season, so only this week's lineup counts: no rest-of-season upgrades.");
  else room -= upgrade(fas.filter(function (p) { return !adding[p]; }), room, false).length;
  heldForWeek.filter(function (h) { return !adding[h.add]; }).slice(0, 1).forEach(function (h) {
    notes.push(name(h.add) + ' would be an upgrade over ' + name(h.drop) + ', but ' + name(h.drop) +
               ' helps your lineup this week, so that waits until after his game.');
  });
  // 4. Kicker/defense swaps for a clearly better matchup this week.
  if (cfg.stream_k_def && (fa || !faOpen)) {
    [['K', FP.K], ['DEF', FP.DST]].forEach(function (pair) {
      var pos = pair[0];
      if (self.slots.indexOf(pos) < 0) return;
      var wl;
      try {
        wl = ctx.ranks(pair[1]);
      } catch (e) {
        if (e.expired) throw e;
        return;  // no weekly rankings for this position: no stream this week
      }
      var first = wl.firstKickoff();
      if (!fa && (!first || first <= ctx.now)) {
        notes.push(pos + " streaming waits for next week's rankings.");
        return;
      }
      var at = function (p) { return self.pos(p) === pos; };
      if (Object.keys(pendingAdds).some(at) || Object.keys(adding).some(at)) return;  // already streaming
      var mineAt = weekRoster().filter(at);
      if (fa && mineAt.some(function (p) { return locked[p]; })) return;            // his game already started
      var wv = function (pid) { var r = wl.get(pid); return !r || r.bye || self.whyOut(pid, kickoff) ? null : r.rank; };
      var playing = mineAt.filter(function (p) { return wv(p) !== null; });
      if (!playing.length || guard) return;  // nobody plays: a hole (handled above); top waiver priority: not for this
      var myBest = Math.min.apply(null, playing.map(wv));
      var best = null;
      wl.byId.forEach(function (r, pid) { if (available(pid) && wv(pid) !== null && (!best || r.rank < wv(best))) best = pid; });
      if (!best || myBest - wv(best) < cfg.stream_margin) return;
      var keepers = mineAt.filter(function (p) {
        return !droppable(p) || (kdNum(p) <= 12 && kdNum(best) >= kdNum(p));  // a top-12 one stays unless the streamer is better for good
      });
      var drop = mineAt.filter(function (p) { return keepers.indexOf(p) < 0; })
        .sort(function (a, b) { return (wv(b) === null ? 1e9 : wv(b)) - (wv(a) === null ? 1e9 : wv(a)); })[0] || null;
      if (drop && !noNewHoles(false)(best, drop)) return;
      if (!drop && openSpots() <= 0) {
        keepers.forEach(function (p) {
          if (kdNum(p) <= 12) notes.push('Keeping ' + label(p) + ' rather than dropping him for a one-week ' + pos + ' stream.');
        });
        return;
      }
      claims.push({ add: best, drop: drop, addValue: wv(best), dropValue: drop ? dropValue(drop) : null, kind: 'stream' });
      adding[best] = true;
      if (drop) usedDrops[drop] = true;
    });
  }
  var ir = this.planReserve(), offIr = ir.back.concat(ir.stuck), held = offIr.length && claims.length;
  if (offIr.length) {
    if (claims.length) {
      notes.push('No ' + (fa ? 'pickups' : 'claims') + ' until ' + offIr.map(name).join(', ') + (offIr.length > 1 ? ' are' : ' is') +
                 " off IR: Sleeper refuses them while someone the league doesn't allow there sits in an IR spot.");
    }
    claims = [];
  }
  if (this.faab && !fa) {
    var budget = (this.settings.waiver_budget || 0) - ((this.roster.settings || {}).waiver_budget_used || 0);
    var minBid = this.settings.waiver_bid_min || 0;
    claims.forEach(function (c) {
      c.bid = c.kind === 'upgrade' ? faabBid_(c.addValue, budget, cfg.faab_tiers, minBid)
                                   : (budget >= minBid ? minBid : null);
    });
    if (claims.some(function (c) { return c.bid === null; })) notes.push('Not enough FAAB left for some claims.');
    claims = claims.filter(function (c) { return c.bid !== null; });
  }
  return {
    freeAgents: fa,
    pending: pending.length,
    pendingClaims: pending.map(function (t) { return self.pendingClaimView_(t); }),
    pendingUnknown: pendingUnknown,
    irBlocked: held ? offIr.map(name) : null,  // claims held until these players are off IR
    faab: this.faab,
    priority: prio ? { position: prio, teams: teams, rolling: this.rolling } : null,
    basis: (this.qbPremium ? 'rest-of-season ECR, superflex-adjusted' : 'rest-of-season ECR') +
      (this.passTd6 ? ', QBs boosted for 6-pt passing TDs' : ''),
    notes: notes,
    claims: claims.map(function (c) {
      var vw = function (pid, value) {
        if (c.kind === 'upgrade') {
          var pos = self.pos(pid);  // a spare K/DEF: show his real rest-of-season rank
          var kd = pos === 'K' || pos === 'DEF' ? self.rosView_(pid) : null;
          return kd && kd.rank !== null ? kd : self.view(pid, value);
        }
        var r = self.weeklyRank(pid), wl = null, team = self.team(pid);
        try { wl = self.weeklyList(self.pos(pid)); } catch (e) { if (e.expired) throw e; }
        var noGame = wl && !(team in wl.teamKickoff) && !(team in wl.teamTbd);
        return self.view(pid, r || value, { why: noGame || (r && r.bye) ? 'bye' : null });
      };
      return { kind: c.kind, bid: c.bid === undefined ? null : c.bid,
               add: vw(c.add, c.addValue), drop: c.drop ? vw(c.drop, c.dropValue) : null };
    }),
  };
};

/**
 * Plain rules every plan must pass, checked separately from how the plan was made: a
 * violation means a bug in the planner. Nothing is then done automatically (or by the
 * buttons) for that league, and the page shows the problem. Returns the problems found.
 */
function checkPlans_(lg, res) {
  var out = [];
  if (!lg.roster || res.status !== 'in_season') return out;
  var ctx = lg.ctx, cfg = lg.cfg;
  var name = function (p) { return (lg.p(p) || ['player ' + p])[0]; };
  var shown = [];
  var kickoff = lg.weekKickoffs();
  var locked = function (p) {
    var r = lg.weeklyRank(p), ko = lg.kickoffOf(p, kickoff);
    return !!(r && r.started) || !!(ko && ko <= ctx.now);
  };
  // Lineup: valid, no locked player moved, nobody out while a healthy bench player could play.
  var L = res.lineup;
  if (L && L.starters) {
    var seen = {};
    L.starters.forEach(function (p, i) {
      var slot = lg.slots[i];
      if (p === EMPTY) return;
      if (seen[p]) out.push(name(p) + ' is in the lineup twice.');
      seen[p] = true;
      var stays = L.current && L.current[i] === p && locked(p);  // already there and his game started
      if (SLOT_ELIGIBILITY[slot] && lg.p(p) && !lg.eligible(p, slot) && !stays) out.push(name(p) + " can't play " + slot + '.');
      if (L.current && L.current[i] !== p) {
        if (L.current[i] !== EMPTY && locked(L.current[i])) out.push(name(L.current[i]) + "'s game has started, but he'd be moved.");
        if (locked(p) && L.current.indexOf(p) !== i) out.push(name(p) + "'s game has started, but he'd be moved in.");
      }
    });
    var free = (L.bench || []).filter(function (b) { return b.tracked && !b.why && !b.locked; });
    (L.lineup || []).forEach(function (v) {
      if (!v.why || v.locked || !SLOT_ELIGIBILITY[v.slot]) return;
      var alt = free.filter(function (b) { return lg.eligible(b.id, v.slot); })[0];
      if (alt) out.push(v.name + ' (' + v.why + ') would start at ' + v.slot + ' while ' + alt.name + ' sits.');
    });
    shown = shown.concat(L.lineup || [], L.bench || []);
  }
  // IR: only players listed as IR go in, and never more than the league's IR spots.
  var R = res.reserve;
  if (R && !R.error && (R.moves.length || R.back.length)) {
    var active = {};
    lg.activePlayers().forEach(function (p) { active[p] = true; });
    R.moves.forEach(function (v) {
      if (!active[v.id]) out.push(v.name + " isn't on your roster, so he can't go on IR.");
      if ((lg.p(v.id) || [])[3] !== 'IR') out.push(v.name + " would go on IR, but Sleeper doesn't list him as IR.");
    });
    R.back.forEach(function (v) {
      if ((lg.roster.reserve || []).indexOf(v.id) < 0) out.push(v.name + " isn't in an IR spot.");
    });
    if ((lg.roster.reserve || []).length - R.back.length + R.moves.length > R.slots) {
      out.push('The IR change needs more IR spots than the league has (' + R.slots + ').');
    }
  }
  // No claims or pickups while someone the league doesn't allow in an IR spot sits there: Sleeper refuses them.
  var ir = lg.planReserve();
  if ((ir.back.length || ir.stuck.length) && ((res.freeAgents && (res.freeAgents.claims || []).length) ||
                                              (res.waivers && (res.waivers.claims || []).length))) {
    out.push('Claims or pickups are planned while a player must come off IR first.');
  }
  // Moves: free-agent pickups happen first, then the waiver claims.
  var F = res.freeAgents && !res.freeAgents.error && !res.freeAgents.waiting ? res.freeAgents : null;
  var W = res.waivers && !res.waivers.error ? res.waivers : null;
  if (F || W) {
    var rostered = {}, mine = {}, keep = lg.neverDrop(), hold = lg.irHold_(), trading = lg.tradeHold_(), recent = lg.recent_();
    lg.rosters.forEach(function (r) {
      (r.players || []).concat(r.reserve || [], r.taxi || []).forEach(function (p) { rostered[p] = true; });
    });
    lg.activePlayers().forEach(function (p) { mine[p] = true; });
    var faOpen = Number(lg.settings.leg) === Number(ctx.state.week), clears = null;
    try { clears = faOpen ? lg.clears_() : null; } catch (e) { if (e.expired) throw e; }
    var pending = [];
    try { pending = lg.pending_(); } catch (e) { if (e.expired) throw e; }
    var size = Object.keys(mine).length, added = {}, dropped = {}, upgrades = 0, pendingSkill = 0;
    pending.forEach(function (t) {
      size += Object.keys(t.adds || {}).length - Object.keys(t.drops || {}).filter(function (p) { return mine[p]; }).length;
    });
    var before = size;  // after the claims already pending: the plan mustn't make it worse
    pending.forEach(function (t) {
      Object.keys(t.adds || {}).forEach(function (p) { if (SKILL.indexOf(lg.pos(p)) >= 0) pendingSkill++; });
      Object.keys(t.drops || {}).forEach(function (p) { dropped[p] = true; });
    });
    // Depth at each position as the moves go through (pending claims first): past useful depth
    // (a 4th QB) an upgrade only replaces a player at its own position, and an injured pickup
    // counts everyone at it, healthy or not.
    var depth = lg.maxDepth(), startOnly = lg.startOnly(), rosValue = lg.rosValueFn_(), all = {}, fit = {}, fitAt = {};
    var isFit = function (p) { return cfg.bench_statuses.indexOf((lg.p(p) || [])[3]) < 0; };
    var count = function (p, n) {
      var pos = lg.pos(p);
      all[pos] = (all[pos] || 0) + n;
      if (!isFit(p)) return;
      fit[pos] = (fit[pos] || 0) + n;
      fitAt[pos] = (fitAt[pos] || []).filter(function (x) { return x !== p; }).concat(n > 0 ? [p] : []);
    };
    var depthRoster = Object.keys(mine).filter(function (p) { return !dropped[p]; });
    pending.forEach(function (t) {
      Object.keys(t.adds || {}).forEach(function (p) { if (depthRoster.indexOf(p) < 0) depthRoster.push(p); });
    });
    depthRoster.forEach(function (p) { count(p, 1); });
    [[F, 'pickup'], [W, 'claim']].forEach(function (pair) {
      var plan = pair[0], how = pair[1];
      if (!plan) return;
      plan.claims.forEach(function (c) {
        var a = c.add.id, d = c.drop && c.drop.id;
        shown.push(c.add);
        if (rostered[a]) out.push(name(a) + ' is already on a roster.');
        if (added[a]) out.push(name(a) + ' would be added twice.');
        added[a] = true;
        size++;
        if (c.kind === 'upgrade') upgrades++;
        var apos = lg.pos(a), have = isFit(a) ? fit[apos] || 0 : all[apos] || 0;
        if (c.kind === 'upgrade' && depth[apos] !== undefined && have >= depth[apos] && (!d || lg.pos(d) !== apos)) {
          out.push(name(a) + ' would be ' + apos + ' number ' + (have + 1) + ' (past useful depth) without replacing a ' + apos + '.');
        }
        // A position whose bench never plays (a 2nd QB in a 1-QB league): an upgrade there must start.
        if (c.kind === 'upgrade' && startOnly[apos] !== undefined && (!d || lg.pos(d) !== apos) && c.add.rank) {
          var vals = (fitAt[apos] || []).map(rosValue).filter(function (v) { return v !== null; })
            .sort(function (x, y) { return x - y; });
          if (vals.length >= startOnly[apos] && vals[startOnly[apos] - 1] - c.add.rank < cfg.min_gain) {
            out.push(name(a) + " wouldn't start (your league starts " + startOnly[apos] + ' ' + apos + ') and would replace ' +
                     (d ? 'a ' + lg.pos(d) : 'nobody') + ', so he adds nothing.');
          }
        }
        count(a, 1);
        if (d) count(d, -1);
        if (c.kind !== 'upgrade' && lg.whyOut(a, kickoff)) out.push(name(a) + " can't play this week but is picked up for it.");
        if (clears && how === 'pickup' && !lg.isFreeAgent(a, clears, kickoff)) out.push(name(a) + " isn't a free agent right now.");
        if (clears && how === 'claim' && lg.isFreeAgent(a, clears, kickoff)) {
          out.push(name(a) + ' is a free agent right now: he should be picked up, not claimed for next week.');
        }
        if (!clears && faOpen) out.push("Can't check on Sleeper whether " + name(a) + ' is still on waivers.');
        if (!d) return;
        shown.push(c.drop);
        size--;
        if (!mine[d]) out.push(name(d) + " isn't on your roster.");
        if (dropped[d]) out.push(name(d) + ' would be dropped twice.');
        dropped[d] = true;
        if (keep[d]) out.push(name(d) + ' is starred (kept) but would be dropped.');
        if (hold[d]) out.push(name(d) + ' is injured and an IR spot is open, but would be dropped.');
        if (trading[d]) out.push(name(d) + ' is in an open trade offer but would be dropped.');
        if (lg._tradeUnknown) out.push("Couldn't read your open trade offers, so " + name(d) + " can't be dropped safely.");
        if ((Number(lg.settings.type) === 1 || Number(lg.settings.type) === 2) && SKILL.indexOf(lg.pos(d)) >= 0 &&
            ((lg.p(d) || [])[3] === 'IR' || !ctx.ranks(FP.ROS[lg.fmt]).get(d))) {
          out.push(name(d) + ' would be cut, but in a keeper or dynasty league a player on IR or missing from the rankings is kept.');
        }
        if (how === 'pickup' && locked(d)) out.push(name(d) + "'s game has started, so he can't be dropped now.");
        var kd = lg.pos(d) === 'K' || lg.pos(d) === 'DEF';
        if (c.kind !== 'upgrade' && recent[d] && !kd && !lg.whyOut(d, kickoff)) {
          out.push(name(d) + ' was just picked up and would be dropped for a one-week pickup.');
        }
        if (c.kind === 'upgrade' && !kd && c.add.rank && c.drop.rank) {
          var need = cfg.min_gain * (recent[d] ? 2 : 1);
          if (c.drop.rank - c.add.rank < need) {
            out.push(name(a) + ' for ' + name(d) + ' gains ' + (c.drop.rank - c.add.rank) + ' spots, less than ' + need +
                     (recent[d] ? ' (he was just picked up).' : '.'));
          }
        }
      });
    });
    var limit = (lg.data.roster_positions || []).filter(function (s) { return s !== 'IR' && s !== 'TAXI'; }).length;
    if (size > Math.max(limit, before)) {
      out.push('After these moves your roster would have ' + size + ' players; the limit is ' + limit + '.');
    }
    // The weekly limit: claims already pending and this week's upgrades leave this much room.
    var room = Math.max(0, cfg.max_claims - pendingSkill - upgradesDone_(lg.id, Number(lg.settings.leg)));
    if (upgrades > room) out.push('More upgrades than your limit of ' + cfg.max_claims + ' a week.');
    // No move may leave a starting spot this week with nobody who can play in it. Free agents
    // join now; claims made before the waiver run join before this week's games.
    var weekList = lg.weeklyList(lg.qbPremium ? 'QB' : 'RB'), first = weekList.firstKickoff();
    var moves = F ? F.claims : W && !faOpen && weekList.week === Number(ctx.state.week) && first > ctx.now ? W.claims : [];
    if (moves.length) {
      // Players whose game has started stay where they are: in the lineup or on the bench.
      var lockedNow = {}, startersNow = (L && L.current) || (lg.roster.starters || []).slice();
      Object.keys(mine).forEach(function (p) { if (locked(p)) lockedNow[p] = true; });
      var noWorse = function (before, after) { return lg.noWorseWeek(before, after, startersNow, lockedNow, kickoff, false); };
      var week0 = Object.keys(mine), week = week0;
      if (!F) {  // before the waiver run, pending claims go through with the plan's
        pending.forEach(function (t) {
          week = week.filter(function (p) { return !(t.drops || {})[p]; }).concat(Object.keys(t.adds || {}));
        });
      }
      var apply = function (roster, c) {
        return roster.filter(function (p) { return !c.drop || p !== c.drop.id; }).concat([c.add.id]);
      };
      // Each move after the ones before it, and on its own (they and pending claims can fail).
      var model = lg.weekModel_(F ? startersNow : null, lockedNow, kickoff);
      var sofar = week, opens = false;
      moves.forEach(function (c) {
        var next = apply(sofar, c);
        if (!noWorse(sofar, next) || !noWorse(week0, apply(week0, c))) opens = true;
        // This week's lineup never gets weaker from a move made before its games.
        if (c.drop && (model.score(next) > model.score(sofar) || model.score(apply(week0, c)) > model.score(week0))) {
          out.push('Dropping ' + c.drop.name + ' for ' + c.add.name + " would weaken this week's lineup.");
        }
        // A starter whose game is ahead only goes for a player with no injury designation who plays this week.
        var dk = c.drop && lg.kickoffOf(c.drop.id, kickoff);
        if (c.kind === 'upgrade' && c.drop && model.lineup(sofar).indexOf(c.drop.id) >= 0 && !lockedNow[c.drop.id] &&
            !lg.whyOut(c.drop.id, kickoff) && !(dk && dk <= ctx.now)) {
          var ar = lg.weeklyRank(c.add.id);
          if ((lg.p(c.add.id) || [])[3] || !ar || ar.bye || lg.whyOut(c.add.id, kickoff)) {
            out.push(c.drop.name + ' starts this week, but would be dropped for ' + c.add.name +
                     ', who has an injury designation or no game this week.');
          }
        }
        // A questionable starter never loses the backup he has (free agency: this week).
        if (F && cfg.cover_byes && c.drop) {
          var plan = model.arrange(sofar);
          model.shaky(plan).forEach(function (y) {
            if (next.indexOf(y) >= 0 && model.covered(y, sofar, plan) && !model.covered(y, next, model.arrange(next))) {
              out.push('Dropping ' + c.drop.name + ' would leave ' + name(y) + ' (questionable) without a backup.');
            }
          });
        }
        sofar = next;
      });
      if (opens) out.push('These moves would leave a starting spot this week with nobody who can play.');
    }
  }
  shown.forEach(function (v) {
    if (v.rank >= UNRANKED) out.push(v.name + ' shows an internal value (' + v.rank + ') as his rank.');
  });
  return out;
}

League_.prototype.neverDrop = function () {
  var self = this, wanted = {}, names = {};
  (this.cfg.never_drop || []).forEach(function (x) {
    wanted[String(x)] = true;
    if (normName_(x)) names[normName_(x)] = true;  // an id like "4034" has no name part
  });
  var out = {};
  (this.roster.players || []).forEach(function (pid) {
    if (wanted[pid] || names[normName_((self.p(pid) || [])[0])]) out[pid] = true;
  });
  return out;
};

League_.prototype.applyLineup = function (res, who) {
  var l = res.lineup;
  if (!l || l.error || l.skipped || !l.changes) return;
  try {
    setStarters_(this.ctx.token, this.id, this.roster.roster_id, l.starters, l.week, this.settings.leg);
    l.applied = true;
    log_({ level: 'change', league: this.name, title: 'Lineup updated (' + who + ')', lines: lineupLines_(l) });
  } catch (e) {
    if (e.expired) throw e;
    l.applyError = String(e.message || e);
    log_({ level: 'error', league: this.name, title: 'Lineup update failed', lines: [l.applyError] });
  }
};

League_.prototype.applyFreeAgents = function (res, who) {
  var f = res.freeAgents, self = this;
  if (!f || f.error || f.waiting || !f.claims.length) return;
  if (f.pendingUnknown) {
    f.submitError = PENDING_UNKNOWN_MSG;
    return;
  }
  var lines = [];
  f.claims.forEach(function (c) {
    try {
      addFreeAgent_(self.ctx.token, self.id, self.roster.roster_id, c.add.id, c.drop && c.drop.id);
      c.submitted = true;
      if (c.kind === 'upgrade') countUpgrade_(self.id, Number(self.settings.leg));
      lines.push('Added ' + c.add.name + (c.drop ? ', dropped ' + c.drop.name : ''));
    } catch (e) {
      if (e.expired) throw e;
      c.error = String(e.message || e);
      lines.push('FAILED ' + c.add.name + ': ' + c.error);
    }
  });
  if (who === 'autopilot') lines = lines.filter(function (l) { return l.indexOf('FAILED ') !== 0; });
  if (!lines.length) return;
  log_({ level: who !== 'autopilot' && f.claims.some(function (c) { return c.error; }) ? 'error' : 'change',
         league: this.name, title: 'Free agents picked up (' + who + ')', lines: lines });
};

League_.prototype.applyClaims = function (res, who) {
  var w = res.waivers, self = this;
  if (!w || w.error || !w.claims.length) return;
  if (w.pendingUnknown) {
    w.submitError = PENDING_UNKNOWN_MSG;
    return;
  }
  var lines = [];
  w.claims.forEach(function (c) {
    try {
      submitClaim_(self.ctx.token, self.id, self.roster.roster_id, c.add.id, c.drop && c.drop.id,
                   self.faab ? c.bid : null);
      c.submitted = true;
      lines.push('Claim ' + c.add.name + (c.drop ? ', drop ' + c.drop.name : '') + (self.faab ? ' ($' + c.bid + ')' : ''));
    } catch (e) {
      if (e.expired) throw e;
      c.error = String(e.message || e);
      lines.push('FAILED ' + c.add.name + ': ' + c.error);
    }
  });
  if (who === 'autopilot') lines = lines.filter(function (l) { return l.indexOf('FAILED ') !== 0; });
  if (!lines.length) return;
  log_({ level: who !== 'autopilot' && w.claims.some(function (c) { return c.error; }) ? 'error' : 'change',
         league: this.name, title: 'Waiver claims submitted (' + who + ')', lines: lines });
};

// ===================================================================
// Matchup: projections and live points
// ===================================================================

/**
 * This week's matchup: both lineups with Sleeper's projections (in this league's scoring),
 * live points once games start, and the lineup the autopilot would set for each side.
 */
League_.prototype.matchup = function () {
  var self = this, ctx = this.ctx, week = Number(ctx.state.week), season = ctx.state.league_season;
  var ms = [];
  try { ms = sleeper_('/league/' + this.id + '/matchups/' + week, true) || []; } catch (e) { /* no games this week */ }
  var mine = ms.filter(function (m) { return m.roster_id === self.roster.roster_id; })[0];
  if (!mine || mine.matchup_id == null) return { week: week, none: 'No matchup this week.' };
  var theirs = ms.filter(function (m) { return m.matchup_id === mine.matchup_id && m.roster_id !== mine.roster_id; })[0];
  var oppRoster = theirs ? this.rosters.filter(function (r) { return r.roster_id === theirs.roster_id; })[0] : null;
  var proj = projectedPoints_(this.id, this.data.scoring_settings || {}, season, week);
  var games = {};
  try { games = gameStates_(season, week); } catch (e) { /* no live scores: projections only */ }
  var haveGames = Object.keys(games).length > 0;
  var kickoff = this.weekKickoffs(), users = leagueUsers_(this.id);
  var r1 = function (x) { return Math.round(x * 10) / 10; };
  var side = function (lg, m) {
    var row = function (pid, slot) {
      if (!pid || pid === EMPTY) return { slot: slot, id: EMPTY, name: '(empty)', proj: 0, pts: null, exp: 0, left: 0, status: 'empty' };
      if (!lg.p(pid)) {  // a player the app doesn't track (e.g. IDP): Sleeper's points so far, no projection
        var got = Number((m.players_points || {})[pid] || 0);
        return lg.view(pid, null, { slot: slot, proj: 0, pts: r1(got), exp: r1(got), left: 0, status: 'other', why: null, clock: null });
      }
      var g = games[lg.team(pid)], why = lg.whyOut(pid, kickoff);
      var status = g ? g.status : haveGames || why === 'bye' ? 'bye' : 'pre';
      var p = why || status === 'bye' ? 0 : proj[pid] || 0;  // out or on bye: nothing to expect
      var pts = status === 'in' || status === 'post' ? Number((m.players_points || {})[pid] || 0) : null;
      var left = status === 'in' ? p * g.left : status === 'pre' ? p : 0;
      return lg.view(pid, null, { slot: slot, proj: r1(p), pts: pts === null ? null : r1(pts), exp: r1((pts || 0) + left),
                                  left: r1(left), status: status, why: why, clock: status === 'in' ? g.clock : null,
                                  kickoff: status === 'pre' ? lg.kickoffOf(pid, kickoff) || null : null });
    };
    var lineup = function (starters) {
      var rows = lg.slots.map(function (slot, i) { return row(starters[i], slot); });
      var total = 0, left = 0;
      rows.forEach(function (x) { total += x.exp; left += x.left; });
      return { rows: rows, total: r1(total), left: r1(left) };
    };
    var plan = null;
    try { plan = lg.planLineup(); } catch (e) { if (e.expired) throw e; }
    var u = users[lg.roster.owner_id] || {}, st = lg.roster.settings || {};
    return { name: u.name || 'Team ' + lg.roster.roster_id, avatar: u.avatar || null,
             record: (st.wins || 0) + '-' + (st.losses || 0) + (st.ties ? '-' + st.ties : ''),
             current: lineup((m.starters && m.starters.length ? m.starters : lg.roster.starters) || []),
             best: plan && plan.starters ? lineup(plan.starters) : null };
  };
  var me = side(this, mine), opp = oppRoster ? side(this.forRoster(oppRoster), theirs) : null;
  var chance = function (a, b) { return a && b ? Math.round(100 * winChance_(a.total, a.left, b.total, b.left)) : null; };
  var rows = me.current.rows.concat(opp ? opp.current.rows : []);
  var next = rows.map(function (x) { return x.kickoff; }).filter(function (k) { return k && k > ctx.now; });
  return {
    week: week, me: me, opp: opp,
    win: { current: chance(me.current, opp && opp.current),
           best: chance(me.best || me.current, opp && (opp.best || opp.current)) },
    live: rows.some(function (x) { return x.status === 'in'; }),
    started: rows.some(function (x) { return x.status === 'in' || x.status === 'post'; }),
    nextKick: next.length ? Math.min.apply(null, next) : null,  // the page refreshes more often from shortly before
    updated: Date.now(),
  };
};

// ===================================================================
// Trades
// ===================================================================

/**
 * The last week of a league's playoffs: one round per week (round type 0), a two-week final
 * (1) or two weeks a round (2); a bracket of N teams takes ceil(log2 N) rounds.
 */
function lastPlayoffWeek_(settings) {
  var start = Number(settings.playoff_week_start) || 15;
  var rounds = Math.max(1, Math.ceil(Math.log(Math.max(2, Number(settings.playoff_teams) || 4)) / Math.LN2));
  var type = Number(settings.playoff_round_type) || 0;
  var weeks = type === 2 ? 2 * rounds : type === 1 ? rounds + 1 : rounds;
  return Math.min(18, start + weeks - 1);
}

/** Roster spots that count toward the limit (IR and taxi don't). */
function rosterLimit_(data) {
  return (data.roster_positions || []).filter(function (s) { return s !== 'IR' && s !== 'TAXI'; }).length;
}

/** Standing of every roster: roster id -> place (1 = first), by wins and then points scored. */
function standings_(rosters) {
  var pts = function (r) { var s = r.settings || {}; return (s.fpts || 0) + (s.fpts_decimal || 0) / 100; };
  var order = rosters.slice().sort(function (a, b) {
    return ((b.settings || {}).wins || 0) - ((a.settings || {}).wins || 0) || pts(b) - pts(a);
  });
  var out = {};
  order.forEach(function (r, i) { out[r.roster_id] = i + 1; });
  return out;
}

/**
 * Points of the best lineup from ``items`` ({pos: [positions], v: points}). A player's worth
 * doesn't depend on his slot, so taking the best players first and keeping each one that still
 * fits (moving earlier ones around if needed: augmenting paths) gives the exact best lineup.
 */
function lineupPoints_(slots, items) {
  var open = slots.filter(function (s) { return SLOT_ELIGIBILITY[s]; }).map(function (s) { return SLOT_ELIGIBILITY[s]; });
  var sorted = items.slice().sort(function (a, b) { return b.v - a.v; });
  var owner = open.map(function () { return -1; }), total = 0;
  var fits = function (x, j) { return x.pos.some(function (p) { return open[j].indexOf(p) >= 0; }); };
  var place = function (i, seen) {
    for (var j = 0; j < open.length; j++) {
      if (seen[j] || !fits(sorted[i], j)) continue;
      seen[j] = true;
      if (owner[j] < 0 || place(owner[j], seen)) { owner[j] = i; return true; }
    }
    return false;
  };
  sorted.forEach(function (x, i) { if (place(i, {})) total += x.v; });
  return total;
}

/**
 * The trade finder's view of the rest of the season: each player's rough points per game (from
 * the same rest-of-season values the waiver plan uses), bye weeks, and the best free agent at
 * each position as a fallback. A roster is worth its best lineup in every remaining week
 * (playoff weeks count half: they only matter if you get there).
 */
League_.prototype.tradeModel_ = function () {
  var self = this, ctx = this.ctx;
  var value = this.rosValueFn_(), rosK = ctx.ranks(FP.ROS_K), rosD = ctx.ranks(FP.ROS_DST), byes = ctx.byes();
  var cache = {};
  var ppg = function (pid) {
    if (pid in cache) return cache[pid];
    var pos = self.pos(pid), v = 0;
    if (pos === 'K' || pos === 'DEF') {
      var r = (pos === 'K' ? rosK : rosD).get(pid), m = r && /(\d+)$/.exec(r.posRank || '');
      if (m) v = Math.max(KD_FLOOR, KD_TOP - KD_SLOPE * Math.log(Number(m[1])));
    } else {
      var x = value(pid);
      if (x !== null) v = Math.max(PPG_FLOOR, PPG_TOP - PPG_SLOPE * Math.log(Math.max(1, x)));
    }
    return (cache[pid] = v);
  };
  var rostered = {};
  this.rosters.forEach(function (r) {
    (r.players || []).concat(r.reserve || [], r.taxi || []).forEach(function (p) { rostered[p] = true; });
  });
  var best = {};
  [ctx.ranks(FP.ROS[this.fmt]), rosK, rosD].forEach(function (list) {
    list.byId.forEach(function (r, pid) {
      if (rostered[pid] || !self.p(pid)) return;
      var pos = self.pos(pid), v = ppg(pid);
      if (v > (best[pos] || 0)) best[pos] = v;
    });
  });
  var spares = [];  // free agents: two at RB and WR (they also fill flex spots), one elsewhere
  Object.keys(best).forEach(function (pos) {
    for (var i = 0; i < (pos === 'RB' || pos === 'WR' ? 2 : 1); i++) spares.push({ pos: [pos], v: best[pos] });
  });
  var week = Number(ctx.state.week);
  var first = this.weeklyList(this.qbPremium ? 'QB' : 'RB').firstKickoff();
  var playoffs = Number(this.settings.playoff_week_start) || 15, last = lastPlayoffWeek_(this.settings);
  var weeks = [];
  for (var w = week + (first && first <= ctx.now ? 1 : 0); w <= last; w++) weeks.push({ week: w, weight: w >= playoffs ? 0.5 : 1 });
  var memo = {};
  return {
    weeks: weeks,
    weight: weeks.reduce(function (t, x) { return t + x.weight; }, 0),
    ppg: ppg,
    season: function (players) {
      var key = players.slice().sort().join(',');
      if (key in memo) return memo[key];
      var items = players.map(function (p) { return { pos: self.positions(p), v: ppg(p), bye: byes[self.team(p)] }; })
        .filter(function (x) { return x.v > 0; });
      var total = 0;
      weeks.forEach(function (w) {
        total += w.weight * lineupPoints_(self.slots, items.filter(function (x) { return x.bye !== w.week; }).concat(spares));
      });
      return (memo[key] = total);
    },
  };
};

/**
 * Trades where both teams' lineups get better for the rest of the season and yours gets better
 * by more: one-for-one, two-for-one and one-for-two with every other team, best few per team.
 * opts.focus: only trades that bring in a player at that position. Nothing is sent.
 */
League_.prototype.findTrades = function (opts) {
  var self = this, ctx = this.ctx, week = Number(ctx.state.week);
  var deadline = Number(this.settings.trade_deadline) || 0;
  if (this.settings.disable_trades) return { closed: 'Trades are turned off in this league.', trades: [], offers: [] };
  if (deadline && week > deadline) return { closed: 'The trade deadline (week ' + deadline + ') has passed.', trades: [], offers: [] };
  var M = this.tradeModel_();
  if (!M.weeks.length) return { closed: 'No weeks left to play.', trades: [], offers: [] };
  var keep = this.neverDrop(), users = leagueUsers_(this.id), limit = rosterLimit_(this.data);
  var mine = this.activePlayers(), base = M.season(mine), myRid = this.roster.roster_id;
  var place = standings_(this.rosters), playoffTeams = Number(this.settings.playoff_teams) || 0;
  var opponent = null;
  try {
    var ms = sleeper_('/league/' + this.id + '/matchups/' + week, true) || [];
    var me = ms.filter(function (m) { return m.roster_id === myRid; })[0];
    var opp = me && ms.filter(function (m) { return m.matchup_id === me.matchup_id && m.roster_id !== myRid; })[0];
    opponent = opp ? opp.roster_id : null;
  } catch (e) { /* no matchup this week */ }
  var ros = ctx.ranks(FP.ROS[this.fmt]), rosK = ctx.ranks(FP.ROS_K), rosD = ctx.ranks(FP.ROS_DST);
  var view = function (pid) {
    var pos = self.pos(pid), r = (pos === 'K' ? rosK : pos === 'DEF' ? rosD : ros).get(pid);
    return self.view(pid, r, { keep: !!keep[pid] });
  };
  var team = function (r) {
    var st = r.settings || {};
    return { rosterId: r.roster_id, name: (users[r.owner_id] || {}).name || 'Team ' + r.roster_id,
             record: (st.wins || 0) + '-' + (st.losses || 0) + (st.ties ? '-' + st.ties : ''), place: place[r.roster_id],
             playoffSpot: !!playoffTeams && place[r.roster_id] <= playoffTeams, opponent: r.roster_id === opponent };
  };
  var active = function (r) {
    var hidden = {};
    (r.reserve || []).concat(r.taxi || []).forEach(function (p) { hidden[p] = true; });
    return (r.players || []).filter(function (p) { return !hidden[p]; });
  };
  var without = function (list, out) { return list.filter(function (p) { return out.indexOf(p) < 0; }); };
  var perWeek = function (x) { return Math.round(10 * x / M.weight) / 10; };
  var gives = mine.filter(function (p) { return M.ppg(p) > 0 && !keep[p]; });
  var added = {};
  var myAdd = function (p) {  // what he alone would add to your lineups
    if (!(p in added)) added[p] = M.season(mine.concat([p])) - base;
    return added[p];
  };
  var minMine = 0.25 * M.weight, minTheirs = 0.05 * M.weight;
  var trades = [];
  this.rosters.forEach(function (r) {
    if (r.roster_id === myRid || !r.owner_id) return;
    var theirs = active(r), tBase = M.season(theirs), tAdded = {};
    var helps = function (p) {
      if (!(p in tAdded)) tAdded[p] = M.season(theirs.concat([p])) - tBase;
      return tAdded[p] > 0.5;
    };
    var gets = theirs.filter(function (p) { return M.ppg(p) > 0 && myAdd(p) > 0.5; });
    var giveSets = gives.map(function (p) { return [p]; });
    gives.forEach(function (a, i) {
      gives.slice(i + 1).forEach(function (b) { if (helps(a) || helps(b)) giveSets.push([a, b]); });
    });
    var getSets = gets.map(function (p) { return [p]; });
    gets.forEach(function (a, i) { gets.slice(i + 1).forEach(function (b) { getSets.push([a, b]); }); });
    var found = [];
    giveSets.forEach(function (G) {
      getSets.forEach(function (R) {
        if (G.length + R.length > 3) return;
        if (opts.focus && !R.some(function (p) { return self.pos(p) === opts.focus; })) return;
        if (mine.length - G.length + R.length > limit) return;  // you'd have to drop someone first
        var myGain = M.season(without(mine, G).concat(R)) - base;
        if (myGain < minMine) return;
        var theirGain = M.season(without(theirs, R).concat(G)) - tBase;
        if (theirGain < minTheirs || theirGain > myGain) return;
        found.push({ G: G, R: R, me: myGain, them: theirGain, theyDrop: theirs.length - R.length + G.length > limit });
      });
    });
    found.sort(function (a, b) { return b.me - a.me || (a.G.length + a.R.length) - (b.G.length + b.R.length); });
    var kept = [];
    found.forEach(function (t) {
      if (kept.length >= 3) return;
      var inside = function (a, b) { return a.every(function (p) { return b.indexOf(p) >= 0; }); };
      if (kept.some(function (k) { return inside(k.G, t.G) && inside(k.R, t.R); })) return;  // same deal plus a throw-in
      kept.push(t);
    });
    kept.forEach(function (t) {
      trades.push({ partner: team(r), give: t.G.map(view), get: t.R.map(view), me: perWeek(t.me), them: perWeek(t.them),
                    fair: t.them >= 0.4 * t.me, theyDrop: t.theyDrop });
    });
  });
  trades.sort(function (a, b) { return b.me - a.me; });
  // Offers already open on Sleeper, valued the same way.
  var offers = [];
  try {
    pendingTrades_(ctx.token, this.id, myRid).forEach(function (t) {
      var partnerRid = (t.roster_ids || []).filter(function (x) { return x !== myRid; })[0];
      var r = self.rosters.filter(function (x) { return x.roster_id === partnerRid; })[0];
      if (!r) return;
      var get = Object.keys(t.adds || {}).filter(function (p) { return t.adds[p] === myRid; });
      var give = Object.keys(t.drops || {}).filter(function (p) { return t.drops[p] === myRid; });
      var theirs = active(r);
      offers.push({ id: t.transaction_id, sent: t.creator === self.userId, partner: team(r), give: give.map(view),
                    get: get.map(view), me: perWeek(M.season(without(mine, give).concat(get)) - base),
                    them: perWeek(M.season(without(theirs, get).concat(give)) - M.season(theirs)) });
    });
  } catch (e) {
    if (e.expired) throw e;
  }
  return { weeks: M.weeks.length, from: M.weeks[0].week, focus: opts.focus || null, trades: trades.slice(0, 30),
           offers: offers, deadline: deadline || null };
};

/** Send one trade offer after checking it against the fresh rosters (see proposeTrade). */
League_.prototype.proposeTrade = function (offer) {
  var self = this, myRid = this.roster.roster_id, week = Number(this.ctx.state.week);
  var partner = this.rosters.filter(function (r) { return r.roster_id === Number(offer.rosterId); })[0];
  var give = (offer.give || []).map(String), get = (offer.get || []).map(String);
  var deadline = Number(this.settings.trade_deadline) || 0;
  var name = function (p) { return (self.p(p) || ['Player ' + p])[0]; };
  if (!partner || partner.roster_id === myRid) throw new Error('That team is not in this league.');
  if (this.settings.disable_trades) throw new Error('Trades are turned off in this league.');
  if (deadline && week > deadline) throw new Error('The trade deadline (week ' + deadline + ') has passed.');
  if (!give.length || !get.length || give.length + get.length > 4) throw new Error('A trade needs players on both sides.');
  var all = give.concat(get);
  if (all.some(function (p, i) { return all.indexOf(p) !== i; })) throw new Error('Each player can only be in a trade once.');
  var keep = this.neverDrop();
  give.forEach(function (p) {
    if ((self.roster.players || []).indexOf(p) < 0) throw new Error(name(p) + ' is no longer on your roster. Reload the page.');
    if (keep[p]) throw new Error(name(p) + " is starred (kept), so the app won't trade him.");
  });
  get.forEach(function (p) {
    if ((partner.players || []).indexOf(p) < 0) throw new Error(name(p) + ' is no longer on that roster. Reload the page.');
  });
  var activeAfter = this.activePlayers().filter(function (p) { return give.indexOf(p) < 0; }).length + get.length;
  if (activeAfter > rosterLimit_(this.data)) {
    throw new Error('This trade would put you over the roster limit. Make room first.');
  }
  var key = give.concat(get).sort().join(',');
  var open = [];
  try { open = pendingTrades_(this.ctx.token, this.id, myRid); } catch (e) { if (e.expired) throw e; }
  if (open.some(function (t) { return Object.keys(t.adds || {}).sort().join(',') === key; })) {
    throw new Error('This offer is already open on Sleeper.');
  }
  var t = proposeTrade_(this.ctx.token, this.id, myRid, partner.roster_id, give, get);
  var who = (leagueUsers_(this.id)[partner.owner_id] || {}).name || 'team ' + partner.roster_id;
  log_({ level: 'change', league: this.name, title: 'Trade offered to ' + who,
         lines: ['You give: ' + give.map(name).join(', '), 'You get: ' + get.map(name).join(', ')] });
  return { sent: true, to: who, transactionId: t.transaction_id };
};
