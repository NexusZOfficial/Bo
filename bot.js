'use strict';

const mineflayer = require('mineflayer');
const axios      = require('axios');

const config = {
  host:       'man.serveminecraft.net',
  port:       25565,
  username:   'ShadowZ2',
  webhookUrl: 'https://discord.com/api/webhooks/1483880461754171554/Wb0Vp7OCg-Xk6-DPjLHfiRajZEZqWhXJkcigZMWp6WjtfxxhBD5dS3TBQoDKmW1aX282',
  version:    '1.19.4'
};

let bot            = null;
let status         = 'disconnected';
let autoJoin       = false;
let manualStop     = false;
let autoJoinTimer  = null;
let blockedPhrases = [];
let nameAliases    = {};
let useDisplayName = false;
const logs         = [];

function log(msg, type = 'info') {
  logs.unshift({ msg, type, time: new Date().toISOString() });
  if (logs.length > 200) logs.pop();
  console.log(`[${type.toUpperCase()}] ${msg}`);
}

// ── Webhook queue ─────────────────────────────────────────────────────────────

const WEBHOOK_INTERVAL_MS = 1000;
const MAX_RETRIES         = 7;
const BASE_BACKOFF_MS     = 2000;

const webhookQueue = [];
let   webhookBusy  = false;

function scheduleFlush(delayMs = 0) {
  setTimeout(flushQueue, delayMs);
}

async function flushQueue() {
  if (webhookBusy || !webhookQueue.length) return;
  if (!config.webhookUrl) return;

  webhookBusy = true;
  const item = webhookQueue[0];

  try {
    await axios.post(config.webhookUrl, item.payload, { timeout: 10000 });
    webhookQueue.shift();
    webhookBusy = false;
    if (webhookQueue.length) scheduleFlush(WEBHOOK_INTERVAL_MS);

  } catch (err) {
    const status  = err.response?.status;
    item.attempts = (item.attempts || 0) + 1;

    if (status === 429) {
      const wait = ((err.response.data?.retry_after) || 2) * 1000;
      log(`Webhook rate-limited — retrying in ${Math.round(wait / 1000)}s`, 'warn');
      webhookBusy = false;
      scheduleFlush(wait);
      return;
    }

    if (status >= 400 && status < 500) {
      log(`Webhook permanent error ${status} — dropping message`, 'error');
      webhookQueue.shift();
      webhookBusy = false;
      if (webhookQueue.length) scheduleFlush(WEBHOOK_INTERVAL_MS);
      return;
    }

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

function clanColor(clan) {
  if (!clan) return 0x95a5a6;
  const t = clan.toLowerCase();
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
  for (const c of clan) hash = c.charCodeAt(0) + ((hash << 5) - hash);
  return Math.abs(hash) % 0xFFFFFF;
}

// ── Chat JSON parser ──────────────────────────────────────────────────────────
//
// Server format (from debug JSON):
//
// json.extra[0]
//   .extra[0] = rank/clan block (clickEvent open_url mineacademy)
//   .extra[1] = username block  (clickEvent suggest_command /tell)
//     .extra[0].extra[0].extra[0]
//       .extra[0].text  = clan name  e.g. "balls" / "Wemmbling"
//       .extra[1]       = ◈ separator
//         .extra[0].text = username  e.g. "balls6767" / "lawrenze123"
//   .extra[2] = message block
//     deep chain ending in { color:"gray", extra:[{ text:": ohhh" }] }
//
// Returns { clan, username, message } or null if parse fails

function extractPlainText(node) {
  if (!node) return '';
  let result = node.text || '';
  if (Array.isArray(node.extra)) {
    for (const child of node.extra) result += extractPlainText(child);
  }
  return result;
}

function parseChatJson(json) {
  try {
    // Must have extra[0].extra with at least 3 entries
    const root = json?.extra?.[0]?.extra;
    if (!Array.isArray(root) || root.length < 3) return null;

    // ── Username block ────────────────────────────────────────────────────────
    // root[1] = white block with clickEvent suggest_command /tell
    const tellBlock = root[1]
      ?.extra?.[0]   // clickEvent wrapper
      ?.extra?.[0]   // hoverEvent wrapper
      ?.extra?.[0];  // dark_aqua clan color block

    if (!tellBlock) return null;

    // clan name is the first text inside the dark_aqua block
    const clan = tellBlock.extra?.[0]?.text?.trim() || null;

    // username is inside the dark_gray ◈ separator block
    const username = tellBlock.extra?.[1]
      ?.extra?.[0]   // white block
      ?.extra?.[0]   // username text
      ?.text?.trim() || null;

    if (!username) return null;

    // ── Message block ─────────────────────────────────────────────────────────
    // root[2] is the message — extract all plain text then strip leading ": "
    const rawMsg = extractPlainText(root[2]).trim();
    const message = rawMsg.startsWith(': ') ? rawMsg.slice(2) : rawMsg;

    if (!message) return null;

    return { clan, username, message };

  } catch (e) {
    return null;
  }
}

// ── Webhook senders ───────────────────────────────────────────────────────────

function sendChatMessage(username, message, clan) {
  if (isBlocked(message)) { log(`[BLOCKED] ${message}`, 'warn'); return; }
  const hasClan = !!clan?.trim();
  const label   = hasClan ? `[${clan}] ${username}` : username;
  queueWebhook({
    username:   label,
    avatar_url: `https://mc-heads.net/avatar/${encodeURIComponent(username)}/64`,
    embeds: [{
      description: `**${label}**: ${message}`,
      color:       clanColor(hasClan ? clan : null),
      footer:      { text: config.host },
      timestamp:   new Date().toISOString()
    }]
  });
}

function sendJoinLeave(mcUsername, joined) {
  queueWebhook({
    username:   mcUsername,
    avatar_url: `https://mc-heads.net/avatar/${encodeURIComponent(mcUsername)}/64`,
    embeds: [{
      description: `${joined ? '📥' : '📤'} **${mcUsername}** ${joined ? 'joined' : 'left'} the game`,
      color:       joined ? 0x2ecc71 : 0xe74c3c,
      footer:      { text: config.host },
      timestamp:   new Date().toISOString()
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
      color:       0x778ca3,
      footer:      { text: config.host },
      timestamp:   new Date().toISOString()
    }]
  });
}

// ── Server probe ──────────────────────────────────────────────────────────────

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
    probe.once('kicked', () => finish(true));
    probe.once('error',  () => finish(false));
    setTimeout(() => finish(false), 7000);
  });
}

// ── Auto-join ─────────────────────────────────────────────────────────────────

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

    // ── Try new chat format first ─────────────────────────────────────────────
    const rawJson = message.json;
    if (rawJson) {
      const parsed = parseChatJson(rawJson);
      if (parsed) {
        const { clan, username, message: chatText } = parsed;
        log(`[CHAT] ${clan ? `[${clan}] ` : ''}${username}: ${chatText}`, 'success');
        sendChatMessage(username, chatText, clan);
        return;
      }
    }

    // ── Fall through to system message ────────────────────────────────────────
    if (plain.endsWith('joined the game') || plain.endsWith('left the game')) return;
    log(`[SYS] ${plain}`);
    sendSystemMessage(plain);
  });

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

function sendChat(message) {
  if (!bot || status !== 'connected') { log('Bot not connected', 'error'); return false; }
  bot.chat(message);
  log(`[SENT] ${message}`, 'success');
  return true;
}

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

function getOnlinePlayers() {
  if (!bot || status !== 'connected') return null;
  return Object.values(bot.players)
    .map(p => p.username)
    .filter(n => n && !isFakePlayer(n) && n !== config.username);
}

// ── Settings ──────────────────────────────────────────────────────────────────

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
