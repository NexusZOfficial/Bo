'use strict';
/**
 * server.js — Express HTTP API + static dashboard
 */

const express    = require('express');
const path       = require('path');
const botManager = require('./bot');
const discord    = require('./discord');

const app  = express();
const PORT = process.env.PORT || 9956;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── MC Bot ────────────────────────────────────────────────────────────────────

app.get('/api/status', (req, res) => {
  res.json({
    status:  botManager.getStatus(),
    online:  botManager.getStatus() === 'connected',
    autoJoin: botManager.getAutoJoin(),
    config: {
      host:       botManager.config.host,
      port:       botManager.config.port,
      username:   botManager.config.username,
      version:    botManager.config.version,
      webhookUrl: botManager.config.webhookUrl
    },
    discord: {
      status:    discord.getDiscordStatus(),
      channelId: discord.dcState.channelId || '1483852603652571237',
      roleId:    discord.dcState.roleId    || '1489692361247162418',
      hasToken:  !!discord.dcState.token
    },
    nameSettings: {
      useDisplayName: botManager.getUseDisplayName(),
      aliases:        botManager.getNameAliases()
    }
  });
});

app.get('/api/logs', (req, res) => {
  res.json({ logs: botManager.getLogs() });
});

app.post('/api/connect', (req, res) => {
  const { host, port, username, webhookUrl, version } = req.body;
  if (!host || !username) return res.status(400).json({ error: 'host and username required' });

  botManager.config.host       = host.trim();
  botManager.config.port       = Number(port) || 25565;
  botManager.config.username   = username.trim();
  botManager.config.webhookUrl = webhookUrl || '';
  botManager.config.version    = version || '1.20.1';

  if (botManager.getStatus() !== 'disconnected') {
    botManager.destroyBot();
    setTimeout(() => botManager.createBot(), 1000);
  } else {
    botManager.createBot();
  }
  res.json({ ok: true });
});

app.post('/api/disconnect', (req, res) => {
  botManager.destroyBot();
  res.json({ ok: true });
});

app.post('/api/chat', (req, res) => {
  const { message } = req.body;
  if (!message) return res.status(400).json({ error: 'message required' });
  res.json({ ok: botManager.sendChat(message) });
});

app.post('/api/autojoin', (req, res) => {
  const { enabled } = req.body;
  botManager.setAutoJoin(!!enabled);
  res.json({ ok: true, autoJoin: botManager.getAutoJoin() });
});

app.post('/api/blocked', (req, res) => {
  const { phrases } = req.body;
  if (!Array.isArray(phrases)) return res.status(400).json({ error: 'phrases must be an array' });
  botManager.setBlockedPhrases(phrases);
  res.json({ ok: true });
});

// ── Name aliases & display-name setting ──────────────────────────────────────

app.post('/api/names', (req, res) => {
  const { aliases, useDisplayName } = req.body;
  if (aliases !== undefined)        botManager.setNameAliases(aliases);
  if (useDisplayName !== undefined) botManager.setUseDisplayName(useDisplayName);
  res.json({ ok: true });
});

// ── Discord Bot ───────────────────────────────────────────────────────────────

app.post('/api/discord/start', (req, res) => {
  const { token, channelId, roleId } = req.body;
  if (!token || !channelId) return res.status(400).json({ error: 'token and channelId required' });
  discord.startDiscordBot(token, channelId, roleId);
  res.json({ ok: true });
});

app.post('/api/discord/stop', (req, res) => {
  discord.stopDiscordBot();
  res.json({ ok: true });
});

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, () => console.log(`Dashboard running on port ${PORT}`));
