require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------------------------------------------------------------------------
// Module-level bot state
// ---------------------------------------------------------------------------
let botState = {
  status: 'idle',   // idle | queued | joining | in_meeting | error
  meet_url: null,
};

// ---------------------------------------------------------------------------
// POST /api/voice-token
// Proxy to Vocal Bridge API to obtain a LiveKit token.
// ---------------------------------------------------------------------------
app.post('/api/voice-token', async (req, res) => {
  try {
    const { participant_name } = req.body;

    if (!participant_name) {
      return res.status(400).json({ error: 'participant_name is required' });
    }

    const response = await fetch('https://vocalbridgeai.com/api/v1/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': process.env.VOCAL_BRIDGE_API_KEY,
      },
      body: JSON.stringify({ participant_name }),
    });

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json(data);
    }

    return res.json(data);
  } catch (err) {
    console.error('Error fetching voice token:', err);
    return res.status(500).json({ error: 'Failed to fetch voice token' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/bot/join
// Queue a Google Meet URL for the bot to join.
// ---------------------------------------------------------------------------
app.post('/api/bot/join', (req, res) => {
  const { meet_url } = req.body;

  if (!meet_url) {
    return res.status(400).json({ error: 'meet_url is required' });
  }

  botState = {
    status: 'queued',
    meet_url,
  };

  return res.json({ status: 'queued', meet_url });
});

// ---------------------------------------------------------------------------
// GET /api/bot/status
// Return the current bot state so the bot (or UI) can poll it.
// ---------------------------------------------------------------------------
app.get('/api/bot/status', (_req, res) => {
  return res.json(botState);
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
const server = app.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Kill the other process or use a different port.`);
  } else {
    console.error('Server error:', err);
  }
  process.exit(1);
});
