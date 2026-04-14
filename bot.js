'use strict';
/**
 * bot.js — Mineflayer MC relay core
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
  version:    'auto'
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
//
// Design goals:
//   • Exactly ONE flush loop running at all times (flushLoop flag)
//   • Messages sent one-by-one with MIN_GAP_MS spacing between them
//   • On 429: pause the whole loop for retry_after + small buffer
//   • On permanent 4xx: drop the message, move on
//   • On network/5xx: exponential backoff per-item, drop after MAX_RETRIES
//   • Queue capped at MAX_QUEUE to prevent unbounded memory growth

const MIN_GAP_MS   = 1500;   // minimum ms between successful sends
const MAX_RETRIES  = 5;
const BASE_BACKOFF = 2000;   // ms, doubles each retry
const MAX_QUEUE    = 100;

const webhookQueue = [];
let   flushRunning = false;   // single-loop guard
let   flushTimer   = null;    // handle for the scheduled next tick

function _cancelFlushTimer() {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

function _scheduleFlush(delayMs = 0) {
  _cancelFlushTimer();
  flushTimer = setTimeout(_flushTick, delayMs);
}

async function _flushTick() {
  flushTimer    = null;
  flushRunning  = true;

  if (!config.webhookUrl || webhookQueue.length === 0) {
    flushRunning = false;
    return;
  }

  const item = webhookQueue[0];

  try {
    await axios.post(config.webhookUrl, item.payload, { timeout: 10000 });

    // ── Success ──────────────────────────────────────────────────
    webhookQueue.shift();
    flushRunning = false;

    if (webhookQueue.length > 0) {
      _scheduleFlush(MIN_GAP_MS);
    }

  } catch (err) {
    const status = err.response?.status;

    // ── 429 Rate limited ─────────────────────────────────────────
    if (status === 429) {
      const retryAfterSec = err.response?.data?.retry_after ?? 2;
      const waitMs        = Math.ceil(retryAfterSec * 1000) + 500; // +500ms buffer
      log(`Webhook rate-limited — pausing queue for ${(waitMs / 1000).toFixed(1)}s (${webhookQueue.length} item(s) pending)`, 'warn');
      flushRunning = false;
      _scheduleFlush(waitMs);
      return;
    }

    // ── Permanent 4xx (bad webhook, deleted, etc.) ────────────────
    if (status >= 400 && status < 500) {
      log(`Webhook permanent error ${status} — dropping message`, 'error');
      webhookQueue.shift();
      flushRunning = false;
      if (webhookQueue.length > 0) _scheduleFlush(MIN_GAP_MS);
      return;
    }

    // ── Network / 5xx — retry with backoff ───────────────────────
    item.attempts = (item.attempts || 0) + 1;

    if (item.attempts >= MAX_RETRIES) {
      log(`Webhook failed after ${MAX_RETRIES} attempts — dropping message`, 'error');
      webhookQueue.shift();
      flushRunning = false;
      if (webhookQueue.length > 0) _scheduleFlush(MIN_GAP_MS);
      return;
    }

    const backoffMs = Math.min(BASE_BACKOFF * 2 ** (item.attempts - 1), 30000);
    log(`Webhook error ${status || 'network'} (attempt ${item.attempts}/${MAX_RETRIES}) — retrying in ${(backoffMs / 1000).toFixed(1)}s`, 'warn');
    flushRunning = false;
    _scheduleFlush(backoffMs);
  }
}

/**
 * Add a payload to the queue. Starts the flush loop if it isn't running.
 */
function queueWebhook(payload) {
  if (!config.webhookUrl) return;

  // Drop oldest if queue is full
  if (webhookQueue.length >= MAX_QUEUE) {
    log(`Webhook queue full (${MAX_QUEUE}) — dropping oldest message`, 'warn');
    webhookQueue.shift();
  }

  webhookQueue.push({ payload, attempts: 0 });

  // Only kick off the loop if it isn't already scheduled or running
  if (!flushRunning && flushTimer === null) {
    _scheduleFlush(0);
  }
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

// ── Chat automations ──────────────────────────────────────────────────────────

function runAutomations(text) {
  if (!bot || status !== 'connected' || !automations.length || !text) return;
  for (const rule of automations) {
    if (!rule.trigger || !rule.response) continue;
    const h = text.toLowerCase(), n = rule.trigger.toLowerCase();
    const match = rule.matchType === 'exact'      ? h === n
                : rule.matchType === 'startswith' ? h.startsWith(n)
                :                                   h.includes(n);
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
    embeds: [{
      description: `**${label}**: ${chatText}`,
      color:       teamColor(hasTeam ? team : null),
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

    const finish = res => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(res);
    };

    socket.setTimeout(10000);
    socket.once('timeout', () => { log(`Ping timeout for ${host}:${port}`, 'warn'); finish({ online: false }); });
    socket.once('error',   err => { log(`Ping error for ${host}:${port} — ${err.message}`, 'warn'); finish({ online: false }); });

    socket.once('connect', () => {
      try {
        const hostBuf = Buffer.from(host, 'utf8');
        const hsData  = [];
        hsData.push(0x00);
        writeVarInt(hsData, 0);
        writeVarInt(hsData, hostBuf.length);
        for (const b of hostBuf) hsData.push(b);
        hsData.push((port >> 8) & 0xFF);
        hsData.push(port & 0xFF);
        hsData.push(0x01);
        socket.write(Buffer.concat([
          encodePacket(Buffer.from(hsData)),
          encodePacket(Buffer.from([0x00]))
        ]));
      } catch (e) { log(`Ping build error — ${e.message}`, 'warn'); finish({ online: false }); }
    });

    socket.on('data', chunk => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      try {
        let off = 0;
        if (rxBuf.length < 1) return;
        const [pktLen, after1] = readVarInt(rxBuf, off); off = after1;
        if (rxBuf.length < off + pktLen) return;
        const [pktId, after2]   = readVarInt(rxBuf, off);
        if (pktId !== 0x00) { log(`Ping unexpected packet ID 0x${pktId.toString(16)}`, 'warn'); return finish({ online: false }); }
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
          protocol:    json.version?.protocol ?? null,
          checkedAt:   new Date().toISOString()
        });
      } catch (e) {
        if (e.message !== 'VarInt incomplete') { log(`Ping parse error — ${e.message}`, 'warn'); finish({ online: false }); }
      }
    });

    socket.connect(port, host);
  });
}

// ── Protocol → mineflayer version string map ──────────────────────────────────

const PROTOCOL_TO_VERSION = {
  769: '1.21.4',
  768: '1.21.2',
  767: '1.21',
  766: '1.20.6',
  765: '1.20.4',
  764: '1.20.2',
  763: '1.20.1',
  762: '1.19.4',
  761: '1.19.3',
  760: '1.19.2',
  759: '1.19',
  758: '1.18.2',
  757: '1.18.1',
  756: '1.17.1',
  755: '1.17',
  754: '1.16.5',
  753: '1.16.3',
  751: '1.16.2',
  736: '1.16.1',
  578: '1.15.2',
  575: '1.15.1',
  573: '1.15',
  498: '1.14.4',
  490: '1.14.3',
  485: '1.14.2',
  480: '1.14.1',
  477: '1.14',
  404: '1.13.2',
  401: '1.13.1',
  393: '1.13',
  340: '1.12.2',
  338: '1.12.1',
  335: '1.12',
  315: '1.11',
  110: '1.9.4',
  47:  '1.8.9'
};

function protocolToVersion(protocol) {
  if (!protocol) return null;
  if (PROTOCOL_TO_VERSION[protocol]) return PROTOCOL_TO_VERSION[protocol];
  const keys = Object.keys(PROTOCOL_TO_VERSION).map(Number).sort((a, b) => b - a);
  for (const k of keys) {
    if (protocol >= k) return PROTOCOL_TO_VERSION[k];
  }
  return null;
}

// ── probeServer ───────────────────────────────────────────────────────────────

async function probeServer() {
  if (!config.host) return false;
  try {
    const result = await pingServer(config.host, config.port);
    lastPing = result.online
      ? { ...result, checkedAt: new Date().toISOString() }
      : { ...lastPing, online: false, checkedAt: new Date().toISOString() };
    log(`Probe result: ${result.online ? 'ONLINE' : 'OFFLINE'} (${config.host}:${config.port})${result.online ? ` ver=${result.version} protocol=${result.protocol}` : ''}`, result.online ? 'info' : 'warn');
    return result.online;
  } catch (e) {
    log(`probeServer error — ${e.message}`, 'error');
    return false;
  }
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
    if (!autoJoin || manualStop) return;
    if (bot) { log('Auto-join: bot already exists — skipping', 'info'); return; }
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
  if (node.text) out += node.text;
  if (Array.isArray(node.extra)) for (const child of node.extra) out += collectText(child);
  return out;
}

// ── Chat parser ───────────────────────────────────────────────────────────────

function parseServerChat(json) {
  try {
    const raw = typeof json === 'string' ? JSON.parse(json) : json;
    if (!raw) return null;
    const outerExtra = raw.extra?.[0]?.extra;
    if (!Array.isArray(outerExtra) || outerExtra.length < 3) return null;
    const usernameNode = outerExtra[0]?.extra?.[0]?.extra?.[0]?.hoverEvent?.contents?.extra?.[0]?.extra?.[0]?.extra?.[0];
    const username     = usernameNode?.text?.trim();
    if (!username) return null;
    const nameBlock = outerExtra[1]?.extra?.[0]?.extra?.[0]?.extra?.[0]?.extra?.[0];
    const rank      = nameBlock?.text?.trim() || null;
    const chatRaw   = collectText(outerExtra[2]).trim();
    const chatText  = chatRaw.replace(/^:\s*/, '');
    if (!chatText) return null;
    return { rank, username, chatText };
  } catch (e) {
    log(`[PARSE ERROR] ${e.message}`, 'warn');
    return null;
  }
}

// ── Resolve version to use ────────────────────────────────────────────────────

async function resolveVersion() {
  if (config.version && config.version !== 'auto') {
    log(`Using pinned version: ${config.version}`, 'info');
    return config.version;
  }

  log('Version set to auto — pinging server to detect…', 'info');
  const ping = await pingServer(config.host, config.port);

  if (!ping.online) {
    log('Auto-detect ping failed — falling back to 1.20.4', 'warn');
    return '1.20.4';
  }

  log(`Server reports: version="${ping.version}" protocol=${ping.protocol}`, 'info');

  const mapped = protocolToVersion(ping.protocol);
  if (mapped) {
    log(`Auto-detected version: ${mapped} (protocol ${ping.protocol})`, 'success');
    return mapped;
  }

  const match = ping.version.match(/1\.\d+(?:\.\d+)?/);
  if (match) {
    log(`Auto-detected version from string: ${match[0]}`, 'success');
    return match[0];
  }

  log(`Could not map protocol ${ping.protocol} — falling back to false (mineflayer auto)`, 'warn');
  return false;
}

// ── Bot lifecycle ─────────────────────────────────────────────────────────────

function createBot() {
  if (!config.host || !config.username) { log('Missing host or username', 'error'); return; }

  manualStop = false;

  if (bot) { log('createBot called but bot instance already exists — skipping', 'warn'); return; }

  status = 'connecting';
  log(`Connecting to ${config.host}:${config.port} as ${config.username}…`);

  const preCheck   = new net.Socket();
  let preCheckDone = false;

  preCheck.setTimeout(8000);

  preCheck.once('connect', () => {
    preCheckDone = true;
    preCheck.destroy();
    log(`Pre-flight TCP OK — port ${config.port} reachable`, 'info');
    resolveVersion().then(ver => _spawnBot(ver)).catch(e => {
      log(`resolveVersion error — ${e.message}`, 'error');
      _spawnBot(false);
    });
  });

  preCheck.once('timeout', () => {
    if (preCheckDone) return;
    preCheckDone = true;
    preCheck.destroy();
    log(`Pre-flight TCP TIMEOUT — ${config.host}:${config.port} unreachable`, 'error');
    status = 'disconnected';
    if (autoJoin && !manualStop) scheduleAutoJoin(15000);
  });

  preCheck.once('error', err => {
    if (preCheckDone) return;
    preCheckDone = true;
    preCheck.destroy();
    log(`Pre-flight TCP ERROR — ${err.code || err.message}`, 'error');
    status = 'disconnected';
    if (autoJoin && !manualStop) scheduleAutoJoin(15000);
  });

  preCheck.connect(Number(config.port), config.host);
}

function _spawnBot(resolvedVersion) {
  log(`Spawning mineflayer bot — host=${config.host} port=${config.port} user=${config.username} resolvedVersion=${resolvedVersion}…`);

  const botOptions = {
    host:           config.host,
    port:           Number(config.port),
    username:       config.username,
    auth:           'offline',
    connectTimeout: 30000,
    keepAlive:      true,
    hideErrors:     false
  };

  if (resolvedVersion) {
    botOptions.version = resolvedVersion;
  }

  bot = mineflayer.createBot(botOptions);

  let packetCount = 0;
  const MAX_RAW   = 30;

  setImmediate(() => {
    if (!bot || !bot._client) {
      log('[DEBUG] bot._client not available after setImmediate', 'error');
      return;
    }

    const client    = bot._client;
    const rawSocket = client.socket ?? client.stream ?? null;

    if (rawSocket) {
      rawSocket.on('close', hadError => {
        log(`[SOCKET] TCP closed — hadError=${hadError}`, hadError ? 'error' : 'warn');
      });
      rawSocket.on('error', err => {
        log(`[SOCKET] TCP error — ${err.code || err.message}`, 'error');
      });
    } else {
      log('[DEBUG] No raw socket found on bot._client', 'warn');
    }

    client.on('packet', (data, meta) => {
      packetCount++;
      if (packetCount <= MAX_RAW) {
        const dataStr = JSON.stringify(data);
        const preview = dataStr.length > 300 ? dataStr.slice(0, 300) + '…' : dataStr;
        log(`[PKT #${packetCount}] state=${client.state} name=${meta.name} data=${preview}`, 'info');
      }
    });

    client.on('state', (newState, oldState) => {
      log(`[STATE] ${oldState} → ${newState}`, 'info');
    });

    client.on('disconnect', packet => {
      let reason = '';
      try {
        const r = packet?.reason;
        reason = typeof r === 'string' ? collectText(JSON.parse(r)) : collectText(r);
      } catch { reason = String(packet?.reason ?? '(no reason)'); }
      log(`[LOGIN DISCONNECT] "${reason}"`, 'error');
    });

    client.on('kick_disconnect', packet => {
      let reason = '';
      try {
        const r = packet?.reason;
        reason = typeof r === 'string' ? collectText(JSON.parse(r)) : collectText(r);
      } catch { reason = String(packet?.reason ?? '(no reason)'); }
      log(`[PLAY KICK] "${reason}"`, 'error');
    });
  });

  bot.once('login', () => {
    status = 'connected';
    clearAutoJoinTimer();
    log(`✓ Logged in as ${bot.username} | server version: ${bot.version}`, 'success');
  });

  bot.once('spawn', () => {
    log(`✓ Bot spawned — gameMode=${bot.game?.gameMode} dimension=${bot.game?.dimension}`, 'success');
  });

  bot.on('resourcePack', (url, hash, forced) => {
    log(`[RESOURCE PACK] forced=${forced} — accepting`, 'info');
    bot.acceptResourcePack();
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
    if (!['system', 'chat'].includes(position)) return;
    const plain = message.toString().trim();
    if (!plain) return;
    const json   = message.json ?? message.unsigned?.json ?? null;
    const parsed = parseServerChat(json);
    if (parsed) {
      const { rank, username, chatText } = parsed;
      log(`[CHAT] ${rank ? `[${rank}] ` : ''}${username}: ${chatText}`, 'success');
      sendChatMessage(username, chatText, rank || null);
      runAutomations(chatText);
    } else {
      if (plain.endsWith('joined the game') || plain.endsWith('left the game')) return;
      log(`[SYS] ${plain}`);
      sendSystemMessage(plain);
      runAutomations(plain);
    }
  });

  let fired = false;

  const onDisconnect = (label, detail, type = 'warn') => {
    if (fired) return;
    fired  = true;
    status = 'disconnected';
    log(`[DISCONNECT] ${label}: ${detail}`, type);
    log(`[DISCONNECT] packets received: ${packetCount} | state: ${bot?._client?.state ?? 'unknown'}`, 'info');
    bot = null;
    if (autoJoin && !manualStop) {
      log('Auto-join: retrying in 10s…', 'warn');
      scheduleAutoJoin(10000);
    }
  };

  bot.once('kicked', r => {
    const reason = typeof r === 'string' ? r : JSON.stringify(r);
    log(`[KICKED RAW] ${reason}`, 'error');
    onDisconnect('Kicked', reason, 'error');
  });

  bot.once('error', err => {
    log(`[ERROR RAW] code=${err.code} msg=${err.message}`, 'error');
    onDisconnect('Error', err.message, 'error');
  });

  bot.once('end', reason => {
    const detail = reason ? `reason=${reason}` : 'connection closed (no reason given)';
    log(`[END RAW] ${detail}`, 'warn');
    onDisconnect('Disconnected', detail);
  });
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
function setAutomations(rules) {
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
