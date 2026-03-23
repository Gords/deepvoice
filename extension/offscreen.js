/* eslint-env browser */
/* global LivekitClient, chrome */

let room = null;
let captureStream = null;
let micStream = null;
let audioContext = null;
let mixAudioContext = null;

function log(...args) {
  console.log('[OFFSCREEN]', ...args);
  // Also forward to background so we can see logs in the service worker console
  try {
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_LOG', msg: args.map(String).join(' ') });
  } catch (_) {}
}

function sendStatus(status, extra = {}) {
  try { chrome.runtime.sendMessage({ type: 'STATUS_UPDATE', status, ...extra }); } catch (_) {}
}

function sendError(msg) {
  try { chrome.runtime.sendMessage({ type: 'ERROR', message: msg }); } catch (_) {}
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

async function cleanup() {
  log('Cleaning up...');

  if (room) {
    try { room.disconnect(); } catch (e) { log('Error disconnecting room:', e); }
    room = null;
  }

  if (captureStream) {
    captureStream.getTracks().forEach((t) => t.stop());
    captureStream = null;
  }

  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }

  if (audioContext) {
    try { await audioContext.close(); } catch (_) {}
    audioContext = null;
  }

  if (mixAudioContext) {
    try { await mixAudioContext.close(); } catch (_) {}
    mixAudioContext = null;
  }
}

// ---------------------------------------------------------------------------
// Start capture & LiveKit connection
// ---------------------------------------------------------------------------

async function startCapture(streamId, serverUrl) {
  // 1. Capture tab audio
  log('Capturing tab audio with streamId:', streamId);
  try {
    captureStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      }
    });
    log('Tab audio captured, tracks:', captureStream.getAudioTracks().length);
  } catch (e) {
    log('Tab capture failed:', e.name, e.message);
    // Non-fatal — we can still send mic audio
  }

  // 2. Play captured tab audio locally so the user still hears the meeting
  if (captureStream) {
    try {
      audioContext = new AudioContext();
      const source = audioContext.createMediaStreamSource(captureStream);
      source.connect(audioContext.destination);
      log('Local tab audio playback connected');
    } catch (e) {
      log('Local playback setup failed (non-fatal):', e.message);
    }
  }

  // 3. Capture microphone
  log('Capturing microphone...');
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    log('Microphone captured, tracks:', micStream.getAudioTracks().length);
  } catch (e) {
    log('Microphone capture failed:', e.name, e.message);
  }

  if (!captureStream && !micStream) {
    throw new Error('Neither tab audio nor microphone could be captured');
  }

  // 4. Mix available audio streams into one track
  mixAudioContext = new AudioContext();
  const mixDest = mixAudioContext.createMediaStreamDestination();

  if (captureStream) {
    const tabSource = mixAudioContext.createMediaStreamSource(captureStream);
    tabSource.connect(mixDest);
    log('Tab audio added to mix');
  }

  if (micStream) {
    const micSource = mixAudioContext.createMediaStreamSource(micStream);
    micSource.connect(mixDest);
    log('Mic audio added to mix');
  }

  const mixedTrack = mixDest.stream.getAudioTracks()[0];
  log('Mixed audio track ready');

  // 5. Fetch LiveKit token
  log('Fetching LiveKit token from', serverUrl);
  const tokenRes = await fetch(`${serverUrl}/api/voice-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ participant_name: 'MeetBridge' })
  });

  if (!tokenRes.ok) {
    throw new Error(`Token request failed: ${tokenRes.status} ${tokenRes.statusText}`);
  }

  const { token, livekit_url: livekitUrl } = await tokenRes.json();
  log('Token received, connecting to LiveKit at', livekitUrl);

  // 6. Connect to LiveKit
  room = new LivekitClient.Room();
  await room.connect(livekitUrl, token);
  log('Connected to room:', room.name);
  sendStatus('connected', { roomName: room.name });

  // 7. Publish mixed audio
  await room.localParticipant.publishTrack(mixedTrack, {
    source: LivekitClient.Track.Source.Microphone
  });
  log('Published mixed audio track to LiveKit');

  // 8. Subscribe to agent audio (play agent responses)
  room.on(LivekitClient.RoomEvent.TrackSubscribed, (track) => {
    if (track.kind === LivekitClient.Track.Kind.Audio) {
      log('Agent audio track subscribed');
      const el = track.attach();
      el.volume = 1.0;
      document.body.appendChild(el);
    }
  });

  // 9. Handle data channel events (transcript, heartbeat)
  room.on(LivekitClient.RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
    if (topic !== 'client_actions') return;

    let data;
    try {
      data = JSON.parse(new TextDecoder().decode(payload));
    } catch (_) {
      return;
    }

    if (data.type !== 'client_action') return;

    if (data.action === 'heartbeat') {
      room.localParticipant.publishData(
        new TextEncoder().encode(JSON.stringify({
          type: 'client_action',
          action: 'heartbeat_ack',
          payload: { timestamp: data.payload.timestamp }
        })),
        { reliable: true, topic: 'client_actions' }
      );
      try { chrome.runtime.sendMessage({ type: 'HEARTBEAT' }); } catch (_) {}
      return;
    }

    if (data.action === 'send_transcript') {
      try {
        chrome.runtime.sendMessage({
          type: 'TRANSCRIPT',
          role: data.payload.role,
          text: data.payload.text,
          timestamp: data.payload.timestamp
        });
      } catch (_) {}
      return;
    }

    try {
      chrome.runtime.sendMessage({
        type: 'AGENT_ACTION',
        action: data.action,
        payload: data.payload
      });
    } catch (_) {}
  });

  // 10. Room event handlers
  room.on(LivekitClient.RoomEvent.Disconnected, async () => {
    log('Disconnected from LiveKit room');
    await cleanup();
    sendStatus('disconnected');
  });

  log('Bridge fully initialized');
}

// ---------------------------------------------------------------------------
// Message listener — uses OFFSCREEN_START / OFFSCREEN_STOP (not START_CAPTURE)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'OFFSCREEN_START') {
    log('Received OFFSCREEN_START');
    startCapture(message.streamId, message.serverUrl)
      .then(() => sendResponse({ success: true }))
      .catch(async (err) => {
        log('OFFSCREEN_START error:', err);
        sendError(err.message);
        await cleanup();
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (message.type === 'OFFSCREEN_STOP') {
    log('Received OFFSCREEN_STOP');
    cleanup()
      .then(() => {
        sendStatus('disconnected');
        sendResponse({ success: true });
      })
      .catch((err) => {
        log('OFFSCREEN_STOP error:', err);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }
});

log('Offscreen document loaded');
