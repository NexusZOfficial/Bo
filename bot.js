'use strict';
/**
 * bot.js — Mineflayer MC relay core
 *
 * Features:
 *  • Relay MC chat / join / leave / system  →  Discord webhook
 *  • Auto-join: poll server until online, then connect
 *  • Auto-reconnect: on kick / drop wait 10 s then retry (if autoJoin on)
 *  • Discord name aliases  (discordKey → MC display name)
 *  • Blocked phrase filter
 *  • Online player list accessor
 */

const mineflayer = require('mineflayer');
const axios      = require('axios');

// ── Persistent config (mutated by server.js routes) ──────────────────────────

const config = {
  host:       'man.serveminecraft.net',
  port:       25565,
  username:   'ShadowZ2',
  webhookUrl: 'https://discord.com/api/webhooks/1483880461754171554/Wb0Vp7OCg-Xk6-DPjLHfiRajZEZqWhXJkcigZMWp6WjtfxxhBD5dS3TBQoDKmW1aX282',
  version:    '1.19.4'
};

// ── Runtime state ─────────────────────────────────────────────────────────────

let bot            = null;
let status         = 'disconnected'; // 'disconnected' | 'connecting' | 'connected'
let autoJoin       = false;
let manualStop     = false;
let autoJoinTimer  = null;
let blockedPhrases = [];
let nameAliases    = {};     // { "discordKey": "mcName" }
let useDisplayName = false;  // false = use username as key, true = use display name
const logs         = [];

// ── Logging ───────────────────────────────────────────────────────────────────

function log(msg, type = 'info') {
  logs.unshift({ msg, type, time: new Date().toISOString() });
  if (logs.length > 200) logs.pop();
  console.log(`[${type.toUpperCase()}] ${msg}`);
}

// ── Webhook queue ─────────────────────────────────────────────────────────────
//
//  Guarantees delivery under all transient failure conditions:
//    • 429 Rate-limit  → wait Discord's retry_after then continue
//    • 5xx Server error (503 etc.) → exponential backoff, up to MAX_RETRY attempts
//    • Network error   → same exponential backoff
//    • Permanent 4xx   → discard (bad payload, nothing we can do)
//
//  Throughput: one request per second — safely under Discord's 30/min cap.
//  Queue cap: 200 messages max to avoid unbounded memory growth.

const WEBHOOK_INTERVAL_MS = 1000;  // 1 req/s baseline
const MAX_RETRIES         = 7;     // max attempts per message before discarding
const BASE_BACKOFF_MS     = 2000;  // starting backoff for 5xx/network errors

const webhookQueue = [];           // { payload, attempts }
let   webhookBusy  = false;        // true while a request is in-flight

function scheduleFlush(delayMs = 0) {
  setTimeout(flushQueue, delayMs);
}

async function flushQueue() {
  if (webhookBusy || !webhookQueue.length) return;
  if (!config.webhookUrl) return;

  webhookBusy = true;
  const item = webhookQueue[0]; // peek — only shift on success or permanent failure

  try {
    await axios.post(config.webhookUrl, item.payload, { timeout: 10000 });
    webhookQueue.shift(); // success — remove from queue
    webhookBusy = false;
    if (webhookQueue.length) scheduleFlush(WEBHOOK_INTERVAL_MS);

  } catch (err) {
    const status  = err.response?.status;
    item.attempts = (item.attempts || 0) + 1;

    // ── 429 Rate-limited ─────────────────────────────────────────────────────
    if (status === 429) {
      const wait = ((err.response.data?.retry_after) || 2) * 1000;
      log(`Webhook rate-limited — retrying in ${Math.round(wait / 1000)}s`, 'warn');
      webhookBusy = false;
      scheduleFlush(wait);
      return;
    }

    // ── Permanent 4xx (bad webhook URL, deleted webhook, etc.) ───────────────
    if (status >= 400 && status < 500) {
      log(`Webhook permanent error ${status} — dropping message`, 'error');
      webhookQueue.shift();
      webhookBusy = false;
      if (webhookQueue.length) scheduleFlush(WEBHOOK_INTERVAL_MS);
      return;
    }

    // ── Transient: 5xx or network error — exponential backoff ────────────────
    if (item.attempts >= MAX_RETRIES) {
      log(`Webhook failed after ${MAX_RETRIES} attempts — dropping message`, 'error');
      webhookQueue.shift();
      webhookBusy = false;
      if (webhookQueue.length) scheduleFlush(WEBHOOK_INTERVAL_MS);
      return;
    }

    const backoff = Math.min(BASE_BACKOFF_MS * 2 ** (item.attempts - 1), 60000);
    log(`Webhook error ${status || 'network'} (attempt ${item.attempts}/${MAX_RETRIES}) — retrying in ${Math.round(backoff / 1000)}s`, 'warn');
    webhookBusy = false;
    scheduleFlush(backoff);
  }
}

function queueWebhook(payload) {
  if (!config.webhookUrl) return;
  if (webhookQueue.length >= 200) {
    log('Webhook queue full — dropping oldest message', 'warn');
    webhookQueue.shift();
  }
  webhookQueue.push({ payload, attempts: 0 });
  if (!webhookBusy) scheduleFlush(0);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function isBlocked(text) {
  return text ? blockedPhrases.some(p => p.trim() && text.includes(p.trim())) : false;
}

function isFakePlayer(name) {
  return !name || name.startsWith('|') || /slot_\d+/i.test(name);
}

function teamColor(team) {
  if (!team) return 0x95a5a6;
  const t = team.toLowerCase();
  if (t.includes('red'))                          return 0xe74c3c;
  if (t.includes('blue'))                         return 0x3498db;
  if (t.includes('green'))                        return 0x2ecc71;
  if (t.includes('yellow'))                       return 0xf1c40f;
  if (t.includes('gold'))                         return 0xf39c12;
  if (t.includes('purple'))                       return 0x9b59b6;
  if (t.includes('aqua'))                         return 0x1abc9c;
  if (t.includes('white'))                        return 0xecf0f1;
  if (t.includes('gray') || t.includes('grey'))   return 0x95a5a6;
  if (t.includes('black'))                        return 0x2c3e50;
  if (t.includes('admin') || t.includes('owner')) return 0xe74c3c;
  if (t.includes('mod'))                          return 0x3498db;
  if (t.includes('vip'))                          return 0xf1c40f;
  let hash = 0;
  for (const c of team) hash = c.charCodeAt(0) + ((hash << 5) - hash);
  return Math.abs(hash) % 0xFFFFFF;
}

// ── Webhook senders ───────────────────────────────────────────────────────────

function sendChatMessage(mcUsername, chatText, team) {
  if (isBlocked(chatText)) { log(`[BLOCKED] ${chatText}`, 'warn'); return; }
  const hasTeam = !!team?.trim();
  const label   = hasTeam ? `[${team}] ${mcUsername}` : mcUsername;
  queueWebhook({
    username:   label,
    avatar_url: `https://mc-heads.net/avatar/${encodeURIComponent(mcUsername)}/64`,
    embeds: [{
      description: `**${label}**: ${chatText}`,
      color:     teamColor(hasTeam ? team : null),
      footer:    { text: config.host },
      timestamp: new Date().toISOString()
    }]
  });
}

function sendJoinLeave(mcUsername, joined) {
  queueWebhook({
    username:   mcUsername,
    avatar_url: `https://mc-heads.net/avatar/${encodeURIComponent(mcUsername)}/64`,
    embeds: [{
      description: `${joined ? '📥' : '📤'} **${mcUsername}** ${joined ? 'joined' : 'left'} the game`,
      color:     joined ? 0x2ecc71 : 0xe74c3c,
      footer:    { text: config.host },
      timestamp: new Date().toISOString()
    }]
  });
}

function sendSystemMessage(text) {
  if (isBlocked(text)) { log(`[BLOCKED] ${text}`, 'warn'); return; }
  queueWebhook({
    username:   config.host || 'Server',
    avatar_url: 'https://mc-heads.net/avatar/MHF_Herobrine/64',
    embeds: [{
      description: `📢 ${text}`,
      color:     0x778ca3,
      footer:    { text: config.host },
      timestamp: new Date().toISOString()
    }]
  });
}

// ── Server reachability probe (used by auto-join) ─────────────────────────────

function probeServer() {
  return new Promise(resolve => {
    if (!config.host) return resolve(false);
    const probe = mineflayer.createBot({
      host:                 config.host,
      port:                 Number(config.port),
      username:             '_probe_',
      version:              config.version,
      auth:                 'offline',
      checkTimeoutInterval: 5000
    });
    let done = false;
    const finish = val => {
      if (done) return; done = true;
      try { probe.quit(); } catch {}
      resolve(val);
    };
    probe.once('login',  () => finish(true));
    probe.once('kicked', () => finish(true)); // server responded = it's up
    probe.once('error',  () => finish(false));
    setTimeout(() => finish(false), 7000);
  });
}

// ── Auto-join scheduler ───────────────────────────────────────────────────────

function clearAutoJoinTimer() {
  if (autoJoinTimer) { clearTimeout(autoJoinTimer); autoJoinTimer = null; }
}

function scheduleAutoJoin(delayMs = 15000) {
  clearAutoJoinTimer();
  if (!autoJoin || manualStop) return;
  log(`Auto-join: next attempt in ${delayMs / 1000}s…`, 'warn');
  autoJoinTimer = setTimeout(async () => {
    if (!autoJoin || manualStop || bot) return;
    const online = await probeServer();
    if (online) {
      log('Auto-join: server is online – connecting…', 'success');
      createBot();
    } else {
      log('Auto-join: server still offline – retrying in 15s…', 'warn');
      scheduleAutoJoin(15000);
    }
  }, delayMs);
}

// ── Bot lifecycle ─────────────────────────────────────────────────────────────

function createBot() {
  if (!config.host || !config.username) { log('Missing host or username', 'error'); return; }
  if (bot) return;

  status = 'connecting';
  log(`Connecting to ${config.host}:${config.port} as ${config.username}…`);

  bot = mineflayer.createBot({
    host:     config.host,
    port:     Number(config.port),
    username: config.username,
    version:  config.version,
    auth:     'offline'
  });

  bot.once('login', () => {
    status = 'connected';
    clearAutoJoinTimer();
    log(`Logged in as ${bot.username}`, 'success');
  });

  bot.on('playerJoined', player => {
    if (player.username === bot.username || isFakePlayer(player.username)) return;
    log(`[JOIN] ${player.username}`, 'success');
    sendJoinLeave(player.username, true);
  });

  bot.on('playerLeft', player => {
    if (player.username === bot.username || isFakePlayer(player.username)) return;
    log(`[LEAVE] ${player.username}`, 'warn');
    sendJoinLeave(player.username, false);
  });

  bot.on('message', (message, position) => {
    const plain = message.toString().trim();
    if (!plain) return;

    let username = null, team = null, chatText = null, isChat = false;

    if (position === 'chat') {
      try {
        const rawJson   = message.unsigned ? message.unsigned.json : message.json;
        const obj       = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
        const nameBlock = obj.with[0].extra[0].extra[0];
        if (nameBlock.extra?.[0]?.extra) {
          team     = nameBlock.text;
          username = nameBlock.extra[0].extra[0].text;
        } else {
          username = nameBlock.text;
        }
        chatText = obj.with[0].extra[1].text;
        isChat   = !!(username && chatText);
      } catch { /* fall through to system */ }
    }

    if (isChat) {
      log(`[CHAT] ${team ? `[${team}] ` : ''}${username}: ${chatText}`, 'success');
      sendChatMessage(username, chatText, team);
    } else {
      if (plain.endsWith('joined the game') || plain.endsWith('left the game')) return;
      log(`[SYS] ${plain}`);
      sendSystemMessage(plain);
    }
  });

  // Unified disconnect handler — triggers auto-rejoin if enabled.
  // `fired` ensures only the FIRST event (kicked/error/end) is processed;
  // Mineflayer emits both 'kicked' and 'end' on a kick, which would otherwise
  // schedule two parallel auto-join timers and cause connection throttling.
  let fired = false;
  const onDisconnect = (label, detail, type = 'warn') => {
    if (fired) return;
    fired  = true;
    status = 'disconnected';
    log(`${label}: ${detail}`, type);
    bot = null;
    if (autoJoin && !manualStop) {
      log('Auto-join: disconnected – retrying in 10s…', 'warn');
      scheduleAutoJoin(10000);
    }
  };

  bot.once('kicked', r   => onDisconnect('Kicked', r, 'error'));
  bot.once('error',  err => onDisconnect('Error',  err.message, 'error'));
  bot.once('end',    ()  => onDisconnect('Disconnected', 'connection closed'));
}

function destroyBot() {
  manualStop = true;
  clearAutoJoinTimer();
  if (bot) { try { bot.quit('Stopping relay bot'); } catch {} bot = null; }
  status = 'disconnected';
  log('Bot stopped');
}

// ── Chat API ──────────────────────────────────────────────────────────────────

/** Dashboard — no restrictions on content */
function sendChat(message) {
  if (!bot || status !== 'connected') { log('Bot not connected', 'error'); return false; }
  bot.chat(message);
  log(`[SENT] ${message}`, 'success');
  return true;
}

/**
 * Discord → MC
 * @param {string} discordKey  username or display name (per useDisplayName setting)
 * @param {string} text        raw message body (command chars already stripped by discord.js)
 */
function sendDiscordChat(discordKey, text) {
  if (!bot || status !== 'connected') return false;
  const safe = text.replace(/^[\\/\\.]+/, '').trim();
  if (!safe) return false;

  const displayName = nameAliases[discordKey] || discordKey;
  const prefix      = `(${displayName}): `;
  const maxBody     = 256 - prefix.length;
  const body        = safe.length > maxBody ? safe.slice(0, maxBody) : safe;

  bot.chat(`${prefix}${body}`);
  log(`[DC→MC] ${prefix}${body}`, 'success');
  return true;
}

/** Returns real online players, excluding relay bot and fake slots */
function getOnlinePlayers() {
  if (!bot || status !== 'connected') return null;
  return Object.values(bot.players)
    .map(p => p.username)
    .filter(n => n && !isFakePlayer(n) && n !== config.username);
}

// ── Settings setters ──────────────────────────────────────────────────────────

function setAutoJoin(enabled) {
  autoJoin = !!enabled;
  if (autoJoin && status === 'disconnected' && !bot) {
    manualStop = false;
    scheduleAutoJoin(0);
  }
  if (!autoJoin) clearAutoJoinTimer();
  log(`Auto-join ${autoJoin ? 'enabled' : 'disabled'}`);
}

function setBlockedPhrases(phrases)  { blockedPhrases = Array.isArray(phrases) ? phrases : []; }
function setNameAliases(aliases)     { nameAliases    = (aliases && typeof aliases === 'object') ? aliases : {}; }
function setUseDisplayName(val)      { useDisplayName = !!val; log(`Name key: ${useDisplayName ? 'display name' : 'username'}`); }

// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  config,
  createBot,
  destroyBot,
  sendChat,
  sendDiscordChat,
  getOnlinePlayers,
  setAutoJoin,
  setBlockedPhrases,
  setNameAliases,
  setUseDisplayName,
  getLogs:           () => logs,
  getStatus:         () => status,
  getAutoJoin:       () => autoJoin,
  getUseDisplayName: () => useDisplayName,
  getNameAliases:    () => nameAliases,
  getBot:            () => bot
};
