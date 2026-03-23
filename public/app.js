// ============================================================
// DeepVoice — Meet Agent Bridge  |  Client Application
// ============================================================

(function () {
  "use strict";

  // ── Constants ──────────────────────────────────────────────
  const AGENT_HANDLES = [
    "backend",
    "frontend",
    "devops",
    "qa",
    "docs",
    "data",
    "security",
  ];

  const STATUS_POLL_INTERVAL = 3000;

  // ── DOM References ─────────────────────────────────────────
  const dom = {
    meetUrl: document.getElementById("meet-url"),
    deployBtn: document.getElementById("deploy-btn"),
    statusBadge: document.getElementById("status-badge"),
    statusLabel: document.getElementById("status-label"),
    transcriptBody: document.getElementById("transcript-body"),
    transcriptEmpty: document.getElementById("transcript-empty"),
    agentsBody: document.getElementById("agents-body"),
    agentsEmpty: document.getElementById("agents-empty"),
    connectionInfo: document.getElementById("connection-info"),
    participantCount: document.getElementById("participant-count"),
    sessionTime: document.getElementById("session-time"),
  };

  // ── State ──────────────────────────────────────────────────
  const state = {
    room: null,
    botSessionId: null,
    statusPollTimer: null,
    sessionStart: null,
    sessionTimer: null,
    agentTasks: {}, // { handle: [ { description, status } ] }
  };

  // ── Initialise ─────────────────────────────────────────────
  function init() {
    dom.deployBtn.addEventListener("click", onDeployClick);
    dom.meetUrl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") onDeployClick();
    });
  }

  // ── Bot Deployment ─────────────────────────────────────────
  async function onDeployClick() {
    const url = dom.meetUrl.value.trim();
    if (!url) {
      dom.meetUrl.focus();
      return;
    }

    setStatus("connecting");
    dom.deployBtn.disabled = true;
    dom.deployBtn.textContent = "Deploying\u2026";

    try {
      const res = await fetch("/api/bot/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ meet_url: url }),
      });

      if (!res.ok) {
        const err = await res.text();
        throw new Error(err || "Failed to deploy bot");
      }

      const data = await res.json();
      state.botSessionId = data.session_id || null;

      startStatusPolling();
      await connectToLiveKit();
    } catch (err) {
      console.error("[deploy]", err);
      setStatus("disconnected");
      dom.deployBtn.disabled = false;
      dom.deployBtn.textContent = "Deploy Bot to Meeting";
      alert("Deployment failed: " + err.message);
    }
  }

  // ── Status Polling ─────────────────────────────────────────
  function startStatusPolling() {
    stopStatusPolling();
    pollStatus();
    state.statusPollTimer = setInterval(pollStatus, STATUS_POLL_INTERVAL);
  }

  function stopStatusPolling() {
    if (state.statusPollTimer) {
      clearInterval(state.statusPollTimer);
      state.statusPollTimer = null;
    }
  }

  async function pollStatus() {
    try {
      const qs = state.botSessionId
        ? "?session_id=" + encodeURIComponent(state.botSessionId)
        : "";
      const res = await fetch("/api/bot/status" + qs);
      if (!res.ok) return;

      const data = await res.json();

      if (data.participant_count !== undefined) {
        dom.participantCount.textContent =
          "Participants: " + data.participant_count;
      }

      if (data.status === "left" || data.status === "error") {
        stopStatusPolling();
        setStatus("disconnected");
        dom.deployBtn.disabled = false;
        dom.deployBtn.textContent = "Deploy Bot to Meeting";
      }
    } catch (err) {
      console.error("[status-poll]", err);
    }
  }

  // ── LiveKit Connection ─────────────────────────────────────
  async function connectToLiveKit() {
    try {
      const tokenRes = await fetch("/api/voice-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participant_name: "Dashboard" }),
      });

      if (!tokenRes.ok) {
        throw new Error("Could not obtain voice token");
      }

      const tokenData = await tokenRes.json();
      const token = tokenData.token;
      const wsUrl = tokenData.livekit_url;

      if (!token || !wsUrl) {
        throw new Error("Missing token or livekit_url from /api/voice-token");
      }

      const room = new LivekitClient.Room({
        adaptiveStream: true,
        dynacast: false,
      });

      attachRoomListeners(room);

      await room.connect(wsUrl, token);

      state.room = room;
      state.sessionStart = Date.now();
      startSessionTimer();

      dom.connectionInfo.textContent = "Room: " + (room.name || "connected");

      setStatus("connected");
      dom.deployBtn.textContent = "Bot Deployed";
    } catch (err) {
      console.error("[livekit]", err);
      setStatus("disconnected");
      dom.deployBtn.disabled = false;
      dom.deployBtn.textContent = "Deploy Bot to Meeting";
    }
  }

  function attachRoomListeners(room) {
    room.on(LivekitClient.RoomEvent.DataReceived, onDataReceived);

    room.on(LivekitClient.RoomEvent.ParticipantConnected, () => {
      updateParticipantCount(room);
    });

    room.on(LivekitClient.RoomEvent.ParticipantDisconnected, () => {
      updateParticipantCount(room);
    });

    room.on(LivekitClient.RoomEvent.Connected, () => {
      updateParticipantCount(room);
    });

    room.on(LivekitClient.RoomEvent.Disconnected, () => {
      setStatus("disconnected");
      dom.deployBtn.disabled = false;
      dom.deployBtn.textContent = "Deploy Bot to Meeting";
      stopSessionTimer();
      stopStatusPolling();
    });
  }

  function updateParticipantCount(room) {
    const count = room.numParticipants + 1; // include local
    dom.participantCount.textContent = "Participants: " + count;
  }

  // ── Data Channel Handling ──────────────────────────────────
  function onDataReceived(payload, participant, _kind, topic) {
    let text;
    try {
      text =
        typeof payload === "string"
          ? payload
          : new TextDecoder().decode(payload);
    } catch {
      return;
    }

    if (topic === "client_actions") {
      handleClientAction(text, participant);
    }
  }

  function handleClientAction(raw, participant) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type !== "client_action") return;

    // Heartbeat handling
    if (msg.action === "heartbeat") {
      sendHeartbeatAck(msg.payload);
      return;
    }

    // Transcript handling
    if (msg.action === "send_transcript") {
      const role = msg.payload?.role || "agent";
      const text = msg.payload?.text || "";
      if (!text) return;

      appendTranscript(role, text);

      // If it's an agent message, scan for dispatches
      if (role === "agent") {
        parseAgentDispatches(text);
      }
    }
  }

  function sendHeartbeatAck(payload) {
    if (!state.room || state.room.state !== "connected") return;

    const data = new TextEncoder().encode(
      JSON.stringify({
        type: "client_action",
        action: "heartbeat_ack",
        payload: { timestamp: payload?.timestamp || Date.now() },
      })
    );

    try {
      state.room.localParticipant.publishData(data, {
        reliable: true,
        topic: "client_actions",
      });
    } catch (err) {
      console.error("[heartbeat-ack]", err);
    }
  }

  // ── Transcript UI ──────────────────────────────────────────
  function appendTranscript(role, text) {
    // Hide empty state
    if (dom.transcriptEmpty) {
      dom.transcriptEmpty.style.display = "none";
    }

    const entry = document.createElement("div");
    entry.className = "transcript-entry";
    entry.setAttribute("data-role", role);

    const now = new Date();
    const timeStr = now.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });

    entry.innerHTML =
      '<div class="transcript-meta">' +
      '<span class="transcript-role">' +
      escapeHtml(role) +
      "</span>" +
      '<span class="transcript-time">' +
      timeStr +
      "</span>" +
      "</div>" +
      '<div class="transcript-text">' +
      escapeHtml(text) +
      "</div>";

    dom.transcriptBody.appendChild(entry);
    dom.transcriptBody.scrollTop = dom.transcriptBody.scrollHeight;
  }

  // ── Agent Dispatch Parsing ─────────────────────────────────

  // Pattern 1:  DISPATCH @handle\n├── task: description
  const DISPATCH_BLOCK_RE =
    /DISPATCH\s+@(\w+)\s*\n[^]*?(?:task:\s*(.+?)(?:\n|$))/gi;

  // Pattern 2:  @handle — description  (or @handle - description)
  const DISPATCH_INLINE_RE = /@(\w+)\s*(?:—|-{1,2})\s*(.+?)(?:\n|$)/g;

  function parseAgentDispatches(text) {
    let foundAny = false;

    // Try block-style dispatches first
    let match;
    DISPATCH_BLOCK_RE.lastIndex = 0;
    while ((match = DISPATCH_BLOCK_RE.exec(text)) !== null) {
      const handle = match[1].toLowerCase();
      const task = match[2] ? match[2].trim() : "Dispatched task";
      if (AGENT_HANDLES.includes(handle)) {
        addAgentTask(handle, task, "queued");
        foundAny = true;
      }
    }

    // Try inline-style dispatches
    DISPATCH_INLINE_RE.lastIndex = 0;
    while ((match = DISPATCH_INLINE_RE.exec(text)) !== null) {
      const handle = match[1].toLowerCase();
      const task = match[2] ? match[2].trim() : "Dispatched task";
      if (AGENT_HANDLES.includes(handle) && !foundAny) {
        // Avoid duplicates if block-style already captured this agent
        addAgentTask(handle, task, "queued");
      }
    }

    // If block pattern found agents but inline also found different agents,
    // run inline again to catch them
    if (foundAny) {
      DISPATCH_INLINE_RE.lastIndex = 0;
      while ((match = DISPATCH_INLINE_RE.exec(text)) !== null) {
        const handle = match[1].toLowerCase();
        const task = match[2] ? match[2].trim() : "Dispatched task";
        if (AGENT_HANDLES.includes(handle)) {
          // Only add if this exact task is not already present
          const existing = state.agentTasks[handle] || [];
          const alreadyExists = existing.some(
            (t) => t.description === task
          );
          if (!alreadyExists) {
            addAgentTask(handle, task, "queued");
          }
        }
      }
    }
  }

  function addAgentTask(handle, description, status) {
    if (!state.agentTasks[handle]) {
      state.agentTasks[handle] = [];
    }

    state.agentTasks[handle].push({ description, status });
    renderAgentTeams();
  }

  function renderAgentTeams() {
    // Hide empty state
    if (dom.agentsEmpty) {
      dom.agentsEmpty.style.display = "none";
    }

    // Clear existing rendered groups
    const existing = dom.agentsBody.querySelectorAll(".agent-group");
    existing.forEach((el) => el.remove());

    for (const handle of AGENT_HANDLES) {
      const tasks = state.agentTasks[handle];
      if (!tasks || tasks.length === 0) continue;

      const group = document.createElement("div");
      group.className = "agent-group";

      // Group header
      const header = document.createElement("div");
      header.className = "agent-group-header";
      header.innerHTML =
        '<span class="agent-handle" data-agent="' +
        handle +
        '">@' +
        handle +
        "</span>" +
        '<span class="task-count">' +
        tasks.length +
        " task" +
        (tasks.length !== 1 ? "s" : "") +
        "</span>";
      group.appendChild(header);

      // Task items
      for (const task of tasks) {
        const item = document.createElement("div");
        item.className = "task-item";
        item.innerHTML =
          '<span class="task-description">' +
          escapeHtml(task.description) +
          "</span>" +
          '<span class="task-status" data-status="' +
          task.status +
          '">' +
          task.status +
          "</span>";
        group.appendChild(item);
      }

      dom.agentsBody.appendChild(group);
    }
  }

  // ── Status Badge ───────────────────────────────────────────
  function setStatus(status) {
    dom.statusBadge.setAttribute("data-status", status);
    const labels = {
      disconnected: "Disconnected",
      connecting: "Connecting\u2026",
      connected: "Connected",
    };
    dom.statusLabel.textContent = labels[status] || status;
  }

  // ── Session Timer ──────────────────────────────────────────
  function startSessionTimer() {
    stopSessionTimer();
    updateSessionTime();
    state.sessionTimer = setInterval(updateSessionTime, 1000);
  }

  function stopSessionTimer() {
    if (state.sessionTimer) {
      clearInterval(state.sessionTimer);
      state.sessionTimer = null;
    }
  }

  function updateSessionTime() {
    if (!state.sessionStart) {
      dom.sessionTime.textContent = "\u2014";
      return;
    }
    const elapsed = Math.floor((Date.now() - state.sessionStart) / 1000);
    const h = Math.floor(elapsed / 3600);
    const m = Math.floor((elapsed % 3600) / 60);
    const s = elapsed % 60;
    const parts = [];
    if (h > 0) parts.push(String(h).padStart(2, "0"));
    parts.push(String(m).padStart(2, "0"));
    parts.push(String(s).padStart(2, "0"));
    dom.sessionTime.textContent = "Session: " + parts.join(":");
  }

  // ── Utilities ──────────────────────────────────────────────
  function escapeHtml(str) {
    const div = document.createElement("div");
    div.appendChild(document.createTextNode(str));
    return div.innerHTML;
  }

  // ── Boot ───────────────────────────────────────────────────
  init();
})();
