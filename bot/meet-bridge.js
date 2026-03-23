// ---------------------------------------------------------------------------
// meet-bridge.js
// Joins a Google Meet call via Puppeteer (stealth) and bridges its audio to a
// Vocal Bridge orchestrator agent running in a LiveKit room.
// ---------------------------------------------------------------------------

require('dotenv').config();

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const livekit = require('livekit-client');

puppeteer.use(StealthPlugin());

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const API_BASE = process.env.API_BASE || 'http://localhost:3000';
const POLL_INTERVAL_MS = 3000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(prefix, ...args) {
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`[${ts}] ${prefix}`, ...args);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// 0. Poll local server for a queued Meet URL
// ---------------------------------------------------------------------------
async function pollForMeetUrl() {
  log('[BRIDGE]', 'Polling for a queued meeting URL ...');
  while (true) {
    try {
      const res = await fetch(`${API_BASE}/api/bot/status`);
      const data = await res.json();
      if (data.status === 'queued' && data.meet_url) {
        log('[BRIDGE]', `Meeting URL received: ${data.meet_url}`);
        return data.meet_url;
      }
    } catch (err) {
      log('[BRIDGE]', `Poll error: ${err.message}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

// ---------------------------------------------------------------------------
// 1. Launch browser
// ---------------------------------------------------------------------------
async function launchBrowser() {
  log('[MEET]', 'Launching Chrome ...');

  const browser = await puppeteer.launch({
    headless: false,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--disable-web-security',
      '--auto-accept-camera-and-microphone-capture',
      '--allow-running-insecure-content',
      '--disable-features=IsolateOrigins,site-per-process',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-infobars',
      '--window-size=1280,720',
      '--autoplay-policy=no-user-gesture-required',
    ],
    defaultViewport: { width: 1280, height: 720 },
    ignoreDefaultArgs: ['--mute-audio'],
  });

  log('[MEET]', 'Browser launched');
  return browser;
}

// ---------------------------------------------------------------------------
// 2. Join Google Meet
// ---------------------------------------------------------------------------
async function joinMeet(page, meetUrl) {
  log('[MEET]', `Navigating to ${meetUrl}`);
  await page.goto(meetUrl, { waitUntil: 'networkidle2', timeout: 60000 });
  log('[MEET]', 'Page loaded');

  // --- Helper: click first matching selector that exists ----------------------
  async function clickIfFound(selectors, label) {
    for (const sel of selectors) {
      try {
        const el = await page.$(sel);
        if (el) {
          await el.click();
          log('[MEET]', `Clicked: ${label} (${sel})`);
          return true;
        }
      } catch (_) {
        // ignore
      }
    }
    return false;
  }

  // --- Phase A: Dismiss cookie / sign-in popups ------------------------------
  log('[MEET]', 'Phase A: Dismissing popups ...');
  await sleep(2000);

  // "Got it" / "Dismiss" style buttons
  await clickIfFound(
    [
      'button[aria-label="Got it"]',
      'button[aria-label="Dismiss"]',
      '[data-mdc-dialog-action="ok"]',
    ],
    'popup dismiss',
  );
  await sleep(1000);

  // --- Phase B: Turn off camera and mic before joining -----------------------
  log('[MEET]', 'Phase B: Turning off camera & mic ...');

  // Mic toggle (aria-label usually contains "microphone")
  await clickIfFound(
    [
      '[data-is-muted="false"][aria-label*="microphone" i]',
      '[aria-label*="Turn off microphone" i]',
      '[aria-label*="Mute microphone" i]',
    ],
    'mute mic',
  );
  await sleep(500);

  // Camera toggle
  await clickIfFound(
    [
      '[data-is-muted="false"][aria-label*="camera" i]',
      '[aria-label*="Turn off camera" i]',
    ],
    'mute camera',
  );
  await sleep(500);

  // --- Phase C: Enter name if needed (for non-logged-in sessions) ------------
  log('[MEET]', 'Phase C: Checking if name input is required ...');
  const nameInput = await page.$('input[aria-label="Your name"]');
  if (nameInput) {
    await nameInput.click({ clickCount: 3 });
    await nameInput.type('DeepVoice Bot');
    log('[MEET]', 'Entered bot name');
    await sleep(500);
  }

  // --- Phase D: Click the join button ----------------------------------------
  log('[MEET]', 'Phase D: Looking for join button ...');

  // Google Meet has several variants depending on context:
  //   "Ask to join", "Join now", "Join", "Switch here"
  const joinSelectors = [
    // Text-based queries (xpath-like or built-in ::-p-text)
    '::-p-text("Ask to join")',
    '::-p-text("Join now")',
    '::-p-text("Join")',
    // Aria label approaches
    'button[aria-label="Ask to join"]',
    'button[aria-label="Join now"]',
    'button[aria-label="Join"]',
    // Data attribute (older builds)
    '[data-idom-class*="join"]',
  ];

  let joined = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    joined = await clickIfFound(joinSelectors, 'join button');
    if (joined) break;
    log('[MEET]', `Join button not found yet (attempt ${attempt + 1}/10)`);
    await sleep(2000);
  }

  if (!joined) {
    throw new Error('Could not find a join button after 10 attempts');
  }

  log('[MEET]', 'Join button clicked — waiting to enter the meeting ...');
  await sleep(5000);

  // --- Phase E: Verify we're in the meeting ----------------------------------
  // Look for elements that only appear once inside the call
  const inMeeting = await page.evaluate(() => {
    // The meeting toolbar or "people" button usually appears only in-call
    return !!(
      document.querySelector('[data-call-active="true"]') ||
      document.querySelector('[aria-label="People"]') ||
      document.querySelector('[aria-label="Chat with everyone"]') ||
      document.querySelector('[data-meeting-title]')
    );
  });

  if (inMeeting) {
    log('[MEET]', 'Successfully joined the meeting');
  } else {
    log('[MEET]', 'May still be in the lobby — waiting for host to admit ...');
    // Wait longer for host to let us in
    await sleep(15000);
    log('[MEET]', 'Continuing regardless — check the browser window');
  }
}

// ---------------------------------------------------------------------------
// 3. Connect to LiveKit (Vocal Bridge agent)
// ---------------------------------------------------------------------------
async function connectToAgent() {
  log('[LIVEKIT]', 'Requesting token from local server ...');

  const tokenRes = await fetch(`${API_BASE}/api/voice-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      participant_name: 'MeetBot',
    }),
  });

  if (!tokenRes.ok) {
    const errBody = await tokenRes.text();
    throw new Error(`Token request failed (${tokenRes.status}): ${errBody}`);
  }

  const tokenData = await tokenRes.json();
  const { token, livekit_url: livekitUrl } = tokenData;

  if (!token || !livekitUrl) {
    throw new Error(
      `Unexpected token response — missing token or url: ${JSON.stringify(tokenData)}`,
    );
  }

  log('[LIVEKIT]', `Token obtained. Connecting to ${livekitUrl} ...`);

  const room = new livekit.Room({
    adaptiveStream: true,
    dynacast: true,
  });

  // --- Room-level event handlers --------------------------------------------

  room.on(livekit.RoomEvent.Connected, () => {
    log('[LIVEKIT]', 'Connected to LiveKit room');
  });

  room.on(livekit.RoomEvent.Disconnected, (reason) => {
    log('[LIVEKIT]', `Disconnected from LiveKit room (reason: ${reason})`);
  });

  room.on(livekit.RoomEvent.ParticipantConnected, (participant) => {
    log('[LIVEKIT]', `Participant joined: ${participant.identity} (kind: ${participant.kind})`);
  });

  room.on(livekit.RoomEvent.ParticipantDisconnected, (participant) => {
    log('[LIVEKIT]', `Participant left: ${participant.identity}`);
  });

  room.on(livekit.RoomEvent.TrackSubscribed, (track, publication, participant) => {
    log(
      '[LIVEKIT]',
      `Track subscribed: ${track.kind} from ${participant.identity} (sid: ${publication.trackSid})`,
    );

    if (track.kind === 'audio') {
      log('[LIVEKIT]', 'Agent audio track received — audio bridge will pick this up');
    }
  });

  room.on(livekit.RoomEvent.TrackUnsubscribed, (track, _pub, participant) => {
    log('[LIVEKIT]', `Track unsubscribed: ${track.kind} from ${participant.identity}`);
  });

  room.on(livekit.RoomEvent.DataReceived, (payload, participant, kind, topic) => {
    try {
      const text = new TextDecoder().decode(payload);
      log('[LIVEKIT]', `Data from ${participant?.identity || 'server'} [${topic || kind}]: ${text}`);
    } catch (_) {
      log('[LIVEKIT]', `Binary data received (${payload.byteLength} bytes)`);
    }
  });

  room.on(livekit.RoomEvent.TranscriptionReceived, (segments, participant, publication) => {
    for (const seg of segments) {
      const who = participant?.identity || 'unknown';
      const final = seg.final ? '' : ' (partial)';
      log('[LIVEKIT]', `Transcript [${who}]${final}: ${seg.text}`);
    }
  });

  room.on(livekit.RoomEvent.ActiveSpeakersChanged, (speakers) => {
    if (speakers.length > 0) {
      const names = speakers.map((s) => s.identity).join(', ');
      log('[LIVEKIT]', `Active speakers: ${names}`);
    }
  });

  // --- Connect ---------------------------------------------------------------
  await room.connect(livekitUrl, token);
  log('[LIVEKIT]', `Joined room "${room.name}" as "${room.localParticipant.identity}"`);

  // Log participants already in the room
  const remotes = Array.from(room.remoteParticipants.values());
  if (remotes.length > 0) {
    log('[LIVEKIT]', `Participants already in room: ${remotes.map((p) => p.identity).join(', ')}`);
  } else {
    log('[LIVEKIT]', 'No other participants in the room yet');
  }

  return room;
}

// ---------------------------------------------------------------------------
// 4. Bridge audio between Meet and LiveKit
// ---------------------------------------------------------------------------
async function bridgeAudio(page, room) {
  log('[BRIDGE]', 'Setting up audio bridge ...');

  // ---- A. Capture Meet audio via Web Audio API inside the page ----------------
  log('[BRIDGE]', 'Injecting audio capture script into Meet page ...');

  await page.evaluate(() => {
    // Create an AudioContext to capture all audio output from the page
    window.__deepvoice = window.__deepvoice || {};
    const ctx = new AudioContext({ sampleRate: 16000 });
    window.__deepvoice.audioCtx = ctx;

    // Capture the destination (output) audio by hooking into all <audio>/<video> elements
    const dest = ctx.createMediaStreamDestination();
    window.__deepvoice.dest = dest;
    window.__deepvoice.sources = [];

    function hookMediaElements() {
      const elements = document.querySelectorAll('audio, video');
      elements.forEach((el) => {
        if (el.__deepvoiceHooked) return;
        el.__deepvoiceHooked = true;
        try {
          const source = ctx.createMediaElementSource(el);
          source.connect(dest);
          source.connect(ctx.destination); // still play locally
          window.__deepvoice.sources.push(source);
          console.log('[BRIDGE] Hooked media element:', el.tagName, el.src || '(stream)');
        } catch (err) {
          console.warn('[BRIDGE] Could not hook element:', err.message);
        }
      });
    }

    // Hook existing + watch for new ones
    hookMediaElements();
    const observer = new MutationObserver(() => hookMediaElements());
    observer.observe(document.body, { childList: true, subtree: true });
    window.__deepvoice.observer = observer;

    // Set up a MediaRecorder on the captured stream
    const stream = dest.stream;
    if (stream.getAudioTracks().length === 0) {
      console.warn('[BRIDGE] No audio tracks in captured stream yet');
    }

    window.__deepvoice.chunks = [];
    window.__deepvoice.recording = false;

    try {
      const recorder = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' });
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) {
          window.__deepvoice.chunks.push(e.data);
        }
      };
      recorder.start(1000); // 1-second chunks
      window.__deepvoice.recorder = recorder;
      window.__deepvoice.recording = true;
      console.log('[BRIDGE] MediaRecorder started on Meet audio');
    } catch (err) {
      console.warn('[BRIDGE] MediaRecorder failed:', err.message);
    }
  });

  log('[BRIDGE]', 'Audio capture script injected');

  // ---- B. Periodically read audio chunks from the page -----------------------
  log('[BRIDGE]', 'Starting audio chunk polling ...');

  const chunkPoller = setInterval(async () => {
    try {
      const chunkCount = await page.evaluate(() => {
        return window.__deepvoice ? window.__deepvoice.chunks.length : 0;
      });

      if (chunkCount > 0) {
        log('[BRIDGE]', `Meet audio: ${chunkCount} chunk(s) buffered`);
        // Clear the buffer in the page
        await page.evaluate(() => {
          window.__deepvoice.chunks = [];
        });
      }
    } catch (err) {
      // Page might have navigated; ignore
    }
  }, 5000);

  // ---- C. Listen for agent audio from LiveKit --------------------------------
  log('[BRIDGE]', 'Listening for agent audio tracks from LiveKit ...');

  room.on(livekit.RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (track.kind === 'audio') {
      log(
        '[BRIDGE]',
        `Agent audio track available from ${participant.identity} — ` +
          'platform-specific audio routing required to play into Meet',
      );

      // NOTE: In a full implementation, this is where we would:
      // 1. Attach the track to get a MediaStream
      // 2. Route that MediaStream into the Puppeteer page's audio input
      //
      // This requires platform-level audio routing:
      //   - macOS: BlackHole or similar virtual audio device
      //   - Linux: PulseAudio virtual sink / loopback
      //
      // For the MVP, we log that the track is available.
      log(
        '[BRIDGE]',
        'To complete audio bridging, configure a virtual audio device ' +
          '(BlackHole on macOS / PulseAudio loopback on Linux) ' +
          'and pass --use-file-for-fake-audio-capture=<path> to Chrome.',
      );
    }
  });

  log('[BRIDGE]', 'Audio bridge initialized (MVP mode: capture + log)');
  log('[BRIDGE]', '------------------------------------------------------');
  log('[BRIDGE]', 'AUDIO BRIDGING NOTES:');
  log('[BRIDGE]', '  Meet -> Agent: audio chunks are captured via MediaRecorder.');
  log('[BRIDGE]', '    Full pipeline needs: capture chunks -> decode PCM -> publish');
  log('[BRIDGE]', '    as a LocalAudioTrack to the LiveKit room.');
  log('[BRIDGE]', '  Agent -> Meet: agent audio tracks arrive via LiveKit.');
  log('[BRIDGE]', '    Full pipeline needs: virtual audio device (BlackHole/PulseAudio)');
  log('[BRIDGE]', '    routed as Chrome\'s fake audio input.');
  log('[BRIDGE]', '------------------------------------------------------');

  return { chunkPoller };
}

// ---------------------------------------------------------------------------
// 5. Main
// ---------------------------------------------------------------------------
async function main() {
  log('[BRIDGE]', '=== DeepVoice Meet Bridge starting ===');

  // Determine the Meet URL: CLI arg or poll
  const meetUrl = process.argv[2] || (await pollForMeetUrl());

  if (!meetUrl || !meetUrl.startsWith('https://meet.google.com/')) {
    console.error('[BRIDGE] Invalid Meet URL:', meetUrl);
    process.exit(1);
  }

  let browser;
  let room;

  try {
    // --- Step 1: Launch browser -----------------------------------------------
    browser = await launchBrowser();
    const page = (await browser.pages())[0] || (await browser.newPage());

    // Grant permissions for microphone and camera
    const context = browser.defaultBrowserContext();
    await context.overridePermissions('https://meet.google.com', [
      'microphone',
      'camera',
      'notifications',
    ]);

    // --- Step 2: Join Google Meet ----------------------------------------------
    await joinMeet(page, meetUrl);

    // --- Step 3: Connect to the LiveKit agent ----------------------------------
    room = await connectToAgent();

    // --- Step 4: Bridge audio --------------------------------------------------
    const bridge = await bridgeAudio(page, room);

    // --- Keep alive: log status periodically -----------------------------------
    log('[BRIDGE]', 'Bridge is running. Press Ctrl+C to exit.');

    const statusInterval = setInterval(() => {
      const remotes = room.remoteParticipants
        ? Array.from(room.remoteParticipants.values())
            .map((p) => p.identity)
            .join(', ')
        : 'none';
      log('[BRIDGE]', `Status — LiveKit participants: [${remotes}]`);
    }, 30000);

    // --- Graceful shutdown -----------------------------------------------------
    async function shutdown() {
      log('[BRIDGE]', 'Shutting down ...');

      clearInterval(statusInterval);
      if (bridge.chunkPoller) clearInterval(bridge.chunkPoller);

      try {
        if (room) {
          await room.disconnect();
          log('[LIVEKIT]', 'Disconnected from LiveKit');
        }
      } catch (_) {
        // ignore
      }

      try {
        if (browser) {
          await browser.close();
          log('[MEET]', 'Browser closed');
        }
      } catch (_) {
        // ignore
      }

      log('[BRIDGE]', 'Goodbye.');
      process.exit(0);
    }

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (err) {
    log('[BRIDGE]', `Fatal error: ${err.message}`);
    console.error(err);

    if (room) {
      try {
        await room.disconnect();
      } catch (_) {
        // ignore
      }
    }
    if (browser) {
      try {
        await browser.close();
      } catch (_) {
        // ignore
      }
    }

    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
main();
