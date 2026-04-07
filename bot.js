'use strict';
/**
 * bot.js — Mineflayer MC relay core
 *
 * Features:
 *  • Relay MC chat / join / leave / system  →  Discord webhook
 *  • Auto-join: poll server until online, then connect (only when server confirmed up)
 *  • Auto-reconnect on kick/drop
 *  • Discord name aliases
 *  • Blocked system message filter (webhook relay suppression)
 *  • Online player list (from bot session OR from status ping)
 *  • Chat automations: match messages → auto-reply
 *  • Full MC status ping: MOTD, player count, player names — no login required
 *  • Clear logs API
 */

const mineflayer = require('mineflayer');
const axios      = require('axios');
const net        = require('net');

// ── Persistent config ─────────────────────────────────────────────────────────

const config = {
  host:       'man.serveminecraft.net',
  port:       25565,
  username:   'ShadowZ2',
  webhookUrl: 'https://discord.com/api/webhooks/1483880461754171554/Wb0Vp7OCg-Xk6-DPjLHfiRajZEZqWhXJkcigZMWp6WjtfxxhBD5dS3TBQoDKmW1aX282',
  version:    '1.19.4'
};

// ── Runtime state ─────────────────────────────────────────────────────────────

let bot            = null;
let status         = 'disconnected';
let autoJoin       = false;
let manualStop     = false;
let autoJoinTimer  = null;
let blockedPhrases = [];
let nameAliases    = {};
let useDisplayName = false;
let automations    = [];
const logs         = [];

// Last server ping result — updated on every probe + manual /api/ping
let lastPing = {
  online: false, motd: '', players: [],
  playerCount: 0, maxPlayers: 0, latency: null,
  version: '', checkedAt: null
};

// ── Logging ───────────────────────────────────────────────────────────────────

function log(msg, type = 'info') {
  logs.unshift({ msg, type, time: new Date().toISOString() });
  if (logs.length > 200) logs.pop();
  console.log(`[${type.toUpperCase()}] ${msg}`);
}

function clearLogs() {
  logs.length = 0;
  logs.push({ msg: 'Logs cleared', type: 'info', time: new Date().toISOString() });
}

// ── Webhook queue ─────────────────────────────────────────────────────────────

const WEBHOOK_INTERVAL_MS = 1000;
const MAX_RETRIES         = 7;
const BASE_BACKOFF_MS     = 2000;
const webhookQueue        = [];
let   webhookBusy         = false;

function scheduleFlush(delayMs = 0) { setTimeout(flushQueue, delayMs); }

async function flushQueue() {
  if (webhookBusy || !webhookQueue.length || !config.webhookUrl) return;
  webhookBusy   = true;
  const item    = webhookQueue[0];
  try {
    await axios.post(config.webhookUrl, item.payload, { timeout: 10000 });
    webhookQueue.shift();
    webhookBusy = false;
    if (webhookQueue.length) scheduleFlush(WEBHOOK_INTERVAL_MS);
  } catch (err) {
    const s = err.response?.status;
    item.attempts = (item.attempts || 0) + 1;
    if (s === 429) {
      const wait = ((err.response.data?.retry_after) || 2) * 1000;
      log(`Webhook rate-limited — retrying in ${Math.round(wait/1000)}s`, 'warn');
      webhookBusy = false; scheduleFlush(wait); return;
    }
    if (s >= 400 && s < 500) {
      log(`Webhook permanent error ${s} — dropping`, 'error');
      webhookQueue.shift(); webhookBusy = false;
      if (webhookQueue.length) scheduleFlush(WEBHOOK_INTERVAL_MS); return;
    }
    if (item.attempts >= MAX_RETRIES) {
      log(`Webhook failed after ${MAX_RETRIES} attempts — dropping`, 'error');
      webhookQueue.shift(); webhookBusy = false;
      if (webhookQueue.length) scheduleFlush(WEBHOOK_INTERVAL_MS); return;
    }
    const backoff = Math.min(BASE_BACKOFF_MS * 2 ** (item.attempts - 1), 60000);
    log(`Webhook error ${s||'network'} (attempt ${item.attempts}/${MAX_RETRIES}) — retry in ${Math.round(backoff/1000)}s`, 'warn');
    webhookBusy = false; scheduleFlush(backoff);
  }
}

function queueWebhook(payload) {
  if (!config.webhookUrl) return;
  if (webhookQueue.length >= 200) { log('Webhook queue full — dropping oldest', 'warn'); webhookQueue.shift(); }
  webhookQueue.push({ payload, attempts: 0 });
  if (!webhookBusy) scheduleFlush(0);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function isBlocked(text) {
  return text ? blockedPhrases.some(p => p.trim() && text.toLowerCase().includes(p.trim().toLowerCase())) : false;
}

function isFakePlayer(name) {
  return !name || name.startsWith('|') || /slot_\d+/i.test(name);
}

function teamColor(team) {
  if (!team) return 0x95a5a6;
  const t = team.toLowerCase();
  if (t.includes('red'))                        return 0xe74c3c;
  if (t.includes('blue'))                       return 0x3498db;
  if (t.includes('green'))                      return 0x2ecc71;
  if (t.includes('yellow'))                     return 0xf1c40f;
  if (t.includes('gold'))                       return 0xf39c12;
  if (t.includes('purple'))                     return 0x9b59b6;
  if (t.includes('aqua'))                       return 0x1abc9c;
  if (t.includes('white'))                      return 0xecf0f1;
  if (t.includes('gray')||t.includes('grey'))   return 0x95a5a6;
  if (t.includes('black'))                      return 0x2c3e50;
  if (t.includes('admin')||t.includes('owner')) return 0xe74c3c;
  if (t.includes('mod'))                        return 0x3498db;
  if (t.includes('vip'))                        return 0xf1c40f;
  let hash = 0;
  for (const c of team) hash = c.charCodeAt(0) + ((hash << 5) - hash);
  return Math.abs(hash) % 0xFFFFFF;
}

// ── Chat automations ──────────────────────────────────────────────────────────

function runAutomations(text) {
  if (!bot || status !== 'connected' || !automations.length || !text) return;
  for (const rule of automations) {
    if (!rule.trigger || !rule.response) continue;
    const h = text.toLowerCase(), n = rule.trigger.toLowerCase();
    const match = rule.matchType === 'exact'       ? h === n
                : rule.matchType === 'startswith'  ? h.startsWith(n)
                :                                    h.includes(n);
    if (match) {
      log(`[AUTO] Trigger: "${rule.trigger}" → "${rule.response}"`, 'info');
      setTimeout(() => {
        if (bot && status === 'connected') {
          bot.chat(rule.response);
          log(`[AUTO] Sent: ${rule.response}`, 'success');
        }
      }, rule.delay ?? 600);
    }
  }
}

// ── Webhook senders ───────────────────────────────────────────────────────────

function sendChatMessage(mcUsername, chatText, team) {
  if (isBlocked(chatText)) { log(`[BLOCKED] ${chatText}`, 'warn'); return; }
  const hasTeam = !!team?.trim();
  const label   = hasTeam ? `[${team}] ${mcUsername}` : mcUsername;
  queueWebhook({
    username:   label,
    avatar_url: `https://mc-heads.net/avatar/${encodeURIComponent(mcUsername)}/64`,
    embeds: [{ description: `**${label}**: ${chatText}`, color: teamColor(hasTeam ? team : null), footer: { text: config.host }, timestamp: new Date().toISOString() }]
  });
}

function sendJoinLeave(mcUsername, joined) {
  queueWebhook({
    username:   mcUsername,
    avatar_url: `https://mc-heads.net/avatar/${encodeURIComponent(mcUsername)}/64`,
    embeds: [{ description: `${joined?'📥':'📤'} **${mcUsername}** ${joined?'joined':'left'} the game`, color: joined?0x2ecc71:0xe74c3c, footer: { text: config.host }, timestamp: new Date().toISOString() }]
  });
}

function sendSystemMessage(text) {
  if (isBlocked(text)) { log(`[BLOCKED] ${text}`, 'warn'); return; }
  queueWebhook({
    username:   config.host || 'Server',
    avatar_url: 'https://mc-heads.net/avatar/MHF_Herobrine/64',
    embeds: [{ description: `📢 ${text}`, color: 0x778ca3, footer: { text: config.host }, timestamp: new Date().toISOString() }]
  });
}

// ── MC Status Ping ────────────────────────────────────────────────────────────

function writeVarInt(arr, val) {
  val = val >>> 0;
  do {
    let byte = val & 0x7F;
    val >>>= 7;
    if (val !== 0) byte |= 0x80;
    arr.push(byte);
  } while (val !== 0);
}

function readVarInt(buf, offset) {
  let result = 0, shift = 0;
  while (offset < buf.length) {
    const byte = buf[offset++];
    result |= (byte & 0x7F) << shift;
    shift += 7;
    if (!(byte & 0x80)) return [result, offset];
    if (shift >= 35) throw new Error('VarInt overflow');
  }
  throw new Error('VarInt incomplete');
}

function encodePacket(data) {
  const lenArr = [];
  writeVarInt(lenArr, data.length);
  return Buffer.concat([Buffer.from(lenArr), data]);
}

function stripColors(str) {
  if (!str) return '';
  return str.replace(/§[0-9a-fk-or]/gi, '').replace(/\u00A7[0-9a-fk-or]/gi, '').trim();
}

function extractMotd(desc) {
  if (!desc) return '';
  if (typeof desc === 'string') return stripColors(desc);
  const parts = [];
  if (desc.text)  parts.push(desc.text);
  if (desc.extra) for (const e of desc.extra) parts.push(typeof e === 'string' ? e : (e.text || ''));
  return stripColors(parts.join(''));
}

function pingServer(host, port) {
  host = host || config.host;
  port = Number(port || config.port) || 25565;

  return new Promise(resolve => {
    if (!host) return resolve({ online: false });

    const socket = new net.Socket();
    let done     = false;
    let rxBuf    = Buffer.alloc(0);
    const t0     = Date.now();

    const finish = res => { if (done) return; done = true; socket.destroy(); resolve(res); };

    socket.setTimeout(8000);
    socket.once('timeout', () => finish({ online: false }));
    socket.once('error',   () => finish({ online: false }));

    socket.once('connect', () => {
      try {
        const hostBuf = Buffer.from(host, 'utf8');
        const hs      = [];
        hs.push(0x00);
        writeVarInt(hs, 0);
        writeVarInt(hs, hostBuf.length);
        for (const b of hostBuf) hs.push(b);
        hs.push((port >> 8) & 0xFF, port & 0xFF);
        hs.push(0x01);
        socket.write(Buffer.concat([
          encodePacket(Buffer.from(hs)),
          encodePacket(Buffer.from([0x00]))
        ]));
      } catch { finish({ online: false }); }
    });

    socket.on('data', chunk => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      try {
        let off = 0;
        const [pktLen, after1] = readVarInt(rxBuf, off); off = after1;
        if (rxBuf.length < off + pktLen) return;
        const [pktId, after2]  = readVarInt(rxBuf, off);
        if (pktId !== 0x00) return finish({ online: false });
        const [jsonLen, after3] = readVarInt(rxBuf, after2);
        if (rxBuf.length < after3 + jsonLen) return;
        const json = JSON.parse(rxBuf.slice(after3, after3 + jsonLen).toString('utf8'));
        finish({
          online:      true,
          motd:        extractMotd(json.description),
          players:     (json.players?.sample || []).map(p => ({ name: p.name, id: p.id })),
          playerCount: json.players?.online  ?? 0,
          maxPlayers:  json.players?.max     ?? 0,
          latency:     Date.now() - t0,
          version:     json.version?.name   || '',
          checkedAt:   new Date().toISOString()
        });
      } catch { /* buffer incomplete */ }
    });

    socket.connect(port, host);
  });
}

// ── probeServer ───────────────────────────────────────────────────────────────

async function probeServer() {
  if (!config.host) return false;
  const result = await pingServer(config.host, config.port);
  lastPing = result.online
    ? { ...result, checkedAt: new Date().toISOString() }
    : { ...lastPing, online: false, checkedAt: new Date().toISOString() };
  return result.online;
}

// ── Auto-join scheduler ───────────────────────────────────────────────────────

function clearAutoJoinTimer() {
  if (autoJoinTimer) { clearTimeout(autoJoinTimer); autoJoinTimer = null; }
}

function scheduleAutoJoin(delayMs = 15000) {
  clearAutoJoinTimer();
  if (!autoJoin || manualStop) return;
  log(`Auto-join: next probe in ${delayMs / 1000}s…`, 'warn');
  autoJoinTimer = setTimeout(async () => {
    if (!autoJoin || manualStop || bot) return;
    const online = await probeServer();
    if (online) {
      log('Auto-join: server online — connecting…', 'success');
      createBot();
    } else {
      log('Auto-join: server offline — retrying in 15s…', 'warn');
      scheduleAutoJoin(15000);
    }
  }, delayMs);
}

// ── Text collector ────────────────────────────────────────────────────────────

function collectText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;

  let out = '';

  // Always collect this node's own text first (even if empty string)
  if (node.text) out += node.text;

  // Recurse into every child in the extra array
  if (Array.isArray(node.extra)) {
    for (const child of node.extra) {
      out += collectText(child);
    }
  }

  return out;
}

// ── Chat parser ───────────────────────────────────────────────────────────────
//
// Packet shape confirmed from debug-output.json:
//
//   root.extra[0].extra = [
//     [0]  rank/avatar block  → hoverEvent.contents.extra[0].extra[0].extra[0].text = "Username "
//     [1]  name click block   → .extra[0].extra[0].extra[0].extra[0] = {
//                                 color:"aqua",
//                                 extra:[
//                                   { text:"LAW" },                ← rank label
//                                   { extra:[{ text:"◈" }, { extra:[{ text:"Rajnish_op5" }] }] }
//                                 ]
//                               }
//     [2]  chat text block    → deeply nested formatting → gray node → { text:": message" }
//     [3]  filter block       → ignored
//   ]

function parseServerChat(json) {
  try {
    const raw = typeof json === 'string' ? JSON.parse(json) : json;
    if (!raw) return null;

    const outerExtra = raw.extra?.[0]?.extra;
    if (!Array.isArray(outerExtra) || outerExtra.length < 3) return null;

    // ── Username ───────────────────────────────────────────────────────────
    // From your fix snippet: hoverEvent → text inside nested extras
    // obj.json.extra[0].extra[0].extra[0].extra[0].hoverEvent.contents.extra[0].extra[0].extra[0].text.trim()
    const usernameNode = outerExtra[0]
      ?.extra?.[0]
      ?.extra?.[0]
      ?.hoverEvent?.contents
      ?.extra?.[0]
      ?.extra?.[0]
      ?.extra?.[0];

    const username = usernameNode?.text?.trim();
    if (!username) return null;

    // ── Rank / Team name ────────────────────────────────────────────────────
    // obj.json.extra[0].extra[1].extra[0].extra[0].extra[0].extra[0].text
    // → walk through chain and take the first visible text token (team name / rank)
    const nameBlock = outerExtra[1]
      ?.extra?.[0]
      ?.extra?.[0]
      ?.extra?.[0]
      ?.extra?.[0];

    const rank = nameBlock?.text?.trim() || null;

    // ── Chat text ──────────────────────────────────────────────────────────
    // obj.json.extra[0].extra[2].extra[0].extra[0].extra[0].extra[0].extra[0].extra[0].extra[0].text.substring(2)
    // Better: recursively collect all text then strip ": "
    const chatRaw = collectText(outerExtra[2]).trim();
    const chatText = chatRaw.replace(/^:\s*/, '');

    if (!chatText) return null;

    return { rank, username, chatText };

  } catch (e) {
    // Keep this log temporarily to see if server JSON format ever changes
    log(`[PARSE ERROR] ${e.message}`, 'warn');
    return null;
  }
}
// ── Bot lifecycle ─────────────────────────────────────────────────────────────

function createBot() {
  if (!config.host || !config.username) { log('Missing host or username', 'error'); return; }
  if (bot) return;

  status = 'connecting';
  log(`Connecting to ${config.host}:${config.port} as ${config.username}…`);

  bot = mineflayer.createBot({
    host: config.host, port: Number(config.port),
    username: config.username, version: config.version, auth: 'offline'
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
  // Some servers send all messages as 'system' — we accept system/chat both
  if (!["system", "chat"].includes(position)) return;

  const plain = message.toString().trim();
  if (!plain) return;

  const json = message.json ?? message.unsigned?.json ?? null;
  const parsed = parseServerChat(json);

  if (parsed) {
    const { rank, username, chatText } = parsed;
    log(`[CHAT] ${rank ? `[${rank}] ` : ''}${username}: ${chatText}`, 'success');

    sendChatMessage(username, chatText, rank || null);
    runAutomations(chatText); // run against the message content, not the raw "team◈ign"
  } else {
    // Safeguard: skip standard join/leave lines (the relay is usually handled by playerJoined/playerLeft)
    if (plain.endsWith('joined the game') || plain.endsWith('left the game')) return;

    log(`[SYS] ${plain}`);
    sendSystemMessage(plain);
    runAutomations(plain);
  }
});

  let fired = false;
  const onDisconnect = (label, detail, type = 'warn') => {
    if (fired) return;
    fired = true; status = 'disconnected';
    log(`${label}: ${detail}`, type);
    bot = null;
    if (autoJoin && !manualStop) {
      log('Auto-join: disconnected — retrying in 10s…', 'warn');
      scheduleAutoJoin(10000);
    }
  };
  bot.once('kicked', r   => onDisconnect('Kicked', r, 'error'));
  bot.once('error',  err => onDisconnect('Error', err.message, 'error'));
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
  bot.chat(message); log(`[SENT] ${message}`, 'success'); return true;
}

function sendDiscordChat(discordKey, text) {
  if (!bot || status !== 'connected') return false;
  const safe = text.replace(/^[\\/\\.]+/, '').trim();
  if (!safe) return false;
  const displayName = nameAliases[discordKey] || discordKey;
  const prefix      = `(${displayName}): `;
  const body        = safe.slice(0, 256 - prefix.length);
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

function getLastPing() { return lastPing; }

// ── Settings setters ──────────────────────────────────────────────────────────

function setAutoJoin(enabled) {
  autoJoin = !!enabled;
  if (autoJoin && status === 'disconnected' && !bot) { manualStop = false; scheduleAutoJoin(0); }
  if (!autoJoin) clearAutoJoinTimer();
  log(`Auto-join ${autoJoin ? 'enabled' : 'disabled'}`);
}

function setBlockedPhrases(phrases)  { blockedPhrases = Array.isArray(phrases) ? phrases : []; }
function setNameAliases(aliases)     { nameAliases    = (aliases && typeof aliases === 'object') ? aliases : {}; }
function setUseDisplayName(val)      { useDisplayName = !!val; log(`Name key: ${useDisplayName ? 'display name' : 'username'}`); }
function setAutomations(rules)       {
  automations = Array.isArray(rules) ? rules.filter(r => r.trigger && r.response) : [];
  log(`Automations updated: ${automations.length} rule(s)`);
}

// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  config, createBot, destroyBot, sendChat, sendDiscordChat,
  getOnlinePlayers, pingServer, getLastPing,
  setAutoJoin, setBlockedPhrases, setNameAliases, setUseDisplayName, setAutomations,
  clearLogs,
  getLogs:           () => logs,
  getStatus:         () => status,
  getAutoJoin:       () => autoJoin,
  getUseDisplayName: () => useDisplayName,
  getNameAliases:    () => nameAliases,
  getAutomations:    () => automations,
  getBot:            () => bot
};
