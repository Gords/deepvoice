// background.js — DeepVoice Meet Bridge service worker
// Manages tab capture, offscreen document lifecycle, and message relay.

const LOG_PREFIX = '[BG]';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let state = {
  capturing: false,
  connected: false,
  tabId: null,
  transcript: [],
  agentTasks: {},
};

// ---------------------------------------------------------------------------
// Offscreen document helpers
// ---------------------------------------------------------------------------

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  return contexts.length > 0;
}

async function createOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    console.log(LOG_PREFIX, 'Offscreen exists, skipping creation.');
    return;
  }
  console.log(LOG_PREFIX, 'Creating offscreen document…');
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Capture tab audio + mic and stream to LiveKit.',
  });
  console.log(LOG_PREFIX, 'Offscreen document created.');
}

async function closeOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    console.log(LOG_PREFIX, 'Closing offscreen document…');
    await chrome.offscreen.closeDocument();
    console.log(LOG_PREFIX, 'Offscreen document closed.');
  }
}

function resetState() {
  state = {
    capturing: false,
    connected: false,
    tabId: null,
    transcript: [],
    agentTasks: {},
  };
}

// ---------------------------------------------------------------------------
// Message handling
// Uses distinct message types:
//   Popup → Background:    START_CAPTURE, STOP_CAPTURE, GET_STATUS
//   Background → Offscreen: OFFSCREEN_START, OFFSCREEN_STOP
//   Offscreen → Background: STATUS_UPDATE, TRANSCRIPT, HEARTBEAT, ERROR, etc.
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { type } = message;

  // Ignore messages we send to offscreen (they bounce back)
  if (type === 'OFFSCREEN_START' || type === 'OFFSCREEN_STOP') {
    return false;
  }

  console.log(LOG_PREFIX, 'Received:', type);

  switch (type) {
    case 'START_CAPTURE':
      handleStartCapture(message, sender)
        .then((result) => sendResponse(result))
        .catch((err) => {
          console.error(LOG_PREFIX, 'START_CAPTURE failed:', err);
          sendResponse({ success: false, error: err.message });
        });
      return true;

    case 'STOP_CAPTURE':
      handleStopCapture()
        .then((result) => sendResponse(result))
        .catch((err) => {
          console.error(LOG_PREFIX, 'STOP_CAPTURE failed:', err);
          sendResponse({ success: false, error: err.message });
        });
      return true;

    case 'GET_STATUS':
      sendResponse({
        capturing: state.capturing,
        connected: state.connected,
        tabId: state.tabId,
        transcript: state.transcript,
        agentTasks: state.agentTasks,
      });
      return false;

    // Messages from offscreen — store only (popup gets them directly)
    case 'TRANSCRIPT':
      state.transcript.push({ role: message.role, text: message.text, timestamp: message.timestamp });
      return false;

    case 'STATUS_UPDATE':
      state.connected = message.status === 'connected';
      return false;

    case 'MIC_PERMISSION_GRANTED':
      console.log(LOG_PREFIX, 'Mic permission granted');
      state.micPermission = true;
      return false;

    case 'MIC_PERMISSION_DENIED':
      console.log(LOG_PREFIX, 'Mic permission denied:', message.error);
      return false;

    case 'OFFSCREEN_LOG':
      console.log('[OFFSCREEN]', message.msg);
      return false;

    case 'HEARTBEAT':
    case 'ERROR':
    case 'AGENT_DISPATCH':
    case 'AGENT_ACTION':
      return false;

    default:
      return false;
  }
});

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

async function handleStartCapture(message, sender) {
  let tabId = sender.tab?.id ?? null;

  if (!tabId) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab) throw new Error('No active tab found.');
    tabId = activeTab.id;
  }

  console.log(LOG_PREFIX, 'Requesting stream ID for tab', tabId);

  const streamId = await new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      if (chrome.runtime.lastError) {
        return reject(new Error(chrome.runtime.lastError.message));
      }
      resolve(id);
    });
  });

  console.log(LOG_PREFIX, 'Got streamId:', streamId);

  // Close any stale offscreen and create fresh
  await closeOffscreenDocument();
  await createOffscreenDocument();

  // Wait a moment for offscreen to register its listener
  await new Promise((r) => setTimeout(r, 300));

  // Send to offscreen using a DISTINCT message type (not START_CAPTURE)
  const serverUrl = message.serverUrl || 'http://localhost:3000';

  console.log(LOG_PREFIX, 'Sending OFFSCREEN_START to offscreen…');
  await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_START',
    streamId,
    serverUrl,
  });

  state.capturing = true;
  state.tabId = tabId;

  console.log(LOG_PREFIX, 'Capture started for tab', tabId);
  return { success: true, tabId };
}

async function handleStopCapture() {
  console.log(LOG_PREFIX, 'Stopping capture…');

  try {
    await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP' });
  } catch (err) {
    console.warn(LOG_PREFIX, 'Could not send STOP to offscreen:', err.message);
  }

  // Wait for cleanup, then close
  await new Promise((r) => setTimeout(r, 500));
  try {
    await closeOffscreenDocument();
  } catch (err) {
    console.warn(LOG_PREFIX, 'Error closing offscreen:', err.message);
  }

  state.capturing = false;
  state.connected = false;
  state.tabId = null;

  console.log(LOG_PREFIX, 'Capture stopped.');
  return { success: true };
}

console.log(LOG_PREFIX, 'Service worker initialised.');
