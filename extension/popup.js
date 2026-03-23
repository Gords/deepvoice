// ============================================================
// DeepVoice — Chrome Extension Popup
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

  // Pattern 1: DISPATCH @handle\n├── task: description
  const DISPATCH_BLOCK_RE =
    /DISPATCH\s+@(\w+)\s*\n[^]*?(?:task:\s*(.+?)(?:\n|$))/gi;

  // Pattern 2: @handle — description (or @handle - description)
  const DISPATCH_INLINE_RE = /@(\w+)\s*(?:—|-{1,2})\s*(.+?)(?:\n|$)/g;

  // ── DOM References ─────────────────────────────────────────
  const dom = {
    statusDot: document.getElementById("status-dot"),
    statusText: document.getElementById("status-text"),
    connectBtn: document.getElementById("connect-btn"),
    transcript: document.getElementById("transcript"),
    transcriptEmpty: document.getElementById("transcript-empty"),
    agents: document.getElementById("agents"),
    agentsEmpty: document.getElementById("agents-empty"),
  };

  // ── State ──────────────────────────────────────────────────
  const state = {
    connected: false,
    agentTasks: {}, // { handle: [ { description, status } ] }
  };

  // ── Initialise ─────────────────────────────────────────────
  function init() {
    dom.connectBtn.addEventListener("click", onConnectClick);

    // Request current status from background
    chrome.runtime.sendMessage({ type: "GET_STATUS" }, function (response) {
      if (chrome.runtime.lastError) return;
      if (!response) return;

      if (response.connected) {
        setStatus("connected");
        showDisconnectButton();

        // Load any existing transcript history
        if (response.transcript && response.transcript.length > 0) {
          response.transcript.forEach(function (entry) {
            appendTranscript(entry.role, entry.text, entry.timestamp);
          });
        }

        // Load any existing agent tasks
        if (response.agentTasks) {
          state.agentTasks = response.agentTasks;
          renderAgentTeams();
        }
      } else if (response.capturing) {
        setStatus("connecting");
        dom.connectBtn.textContent = "Connecting\u2026";
        dom.connectBtn.disabled = true;
      }
    });

    // Listen for real-time messages from background
    chrome.runtime.onMessage.addListener(onMessage);
  }

  // ── Connect / Disconnect ───────────────────────────────────
  function onConnectClick() {
    if (state.connected) {
      // Disconnect
      chrome.runtime.sendMessage({ type: "STOP_CAPTURE" }, function (response) {
        if (chrome.runtime.lastError) {
          showError("Failed to disconnect");
          return;
        }
        resetUI();
      });
    } else {
      // Connect — request mic from popup (user click = user gesture)
      setStatus("connecting");
      dom.connectBtn.textContent = "Requesting mic\u2026";
      dom.connectBtn.disabled = true;

      // Skip mic request in popup — offscreen handles it.
      // Just connect directly.
      startCapture();
    }
  }

  function startCapture() {
      chrome.runtime.sendMessage({ type: "START_CAPTURE" }, function (response) {
        if (chrome.runtime.lastError) {
          showError("Failed to connect");
          setStatus("disconnected");
          dom.connectBtn.textContent = "Connect to Meeting";
          dom.connectBtn.disabled = false;
          return;
        }

        if (response && response.error) {
          showError(response.error);
          setStatus("disconnected");
          dom.connectBtn.textContent = "Connect to Meeting";
          dom.connectBtn.disabled = false;
        }
        // Success will arrive via STATUS_UPDATE message
      });
  }

  function showDisconnectButton() {
    state.connected = true;
    dom.connectBtn.textContent = "Disconnect";
    dom.connectBtn.classList.add("disconnect");
    dom.connectBtn.disabled = false;
  }

  function resetUI() {
    state.connected = false;
    state.agentTasks = {};
    setStatus("disconnected");
    dom.connectBtn.textContent = "Connect to Meeting";
    dom.connectBtn.classList.remove("disconnect");
    dom.connectBtn.disabled = false;
  }

  // ── Message Handler ────────────────────────────────────────
  function onMessage(message, sender, sendResponse) {
    if (!message || !message.type) return;

    switch (message.type) {
      case "STATUS_UPDATE":
        handleStatusUpdate(message);
        break;

      case "TRANSCRIPT":
        handleTranscript(message);
        break;

      case "AGENT_DISPATCH":
      case "AGENT_ACTION":
        handleAgentAction(message);
        break;

      case "HEARTBEAT":
        handleHeartbeat();
        break;

      case "ERROR":
        showError(message.text || message.error || "Unknown error");
        break;
    }
  }

  function handleStatusUpdate(message) {
    var status = message.status || "disconnected";
    setStatus(status);

    if (status === "connected") {
      showDisconnectButton();
    } else if (status === "disconnected") {
      resetUI();
    }
  }

  function handleTranscript(message) {
    var role = message.role || "agent";
    var text = message.text || "";
    if (!text) return;

    appendTranscript(role, text);

    // Scan agent messages for dispatch patterns
    if (role === "agent") {
      parseAgentDispatches(text);
    }
  }

  function handleAgentAction(message) {
    var handle = (message.handle || "").toLowerCase();
    var description = message.description || message.task || "Dispatched task";
    var status = message.status || "queued";

    if (AGENT_HANDLES.includes(handle)) {
      addAgentTask(handle, description, status);
    }
  }

  function handleHeartbeat() {
    dom.statusDot.classList.add("flash");
    setTimeout(function () {
      dom.statusDot.classList.remove("flash");
    }, 400);
  }

  // ── Status ─────────────────────────────────────────────────
  function setStatus(status) {
    dom.statusDot.setAttribute("data-status", status);

    var labels = {
      disconnected: "Disconnected",
      connecting: "Connecting\u2026",
      connected: "Connected",
    };
    dom.statusText.textContent = labels[status] || status;
  }

  function showError(text) {
    var previous = dom.statusText.textContent;
    dom.statusText.textContent = text;
    dom.statusText.style.color = "#e17055";

    setTimeout(function () {
      dom.statusText.textContent = previous;
      dom.statusText.style.color = "";
    }, 3000);
  }

  // ── Transcript Rendering ───────────────────────────────────
  function appendTranscript(role, text, timestamp) {
    // Hide empty state
    if (dom.transcriptEmpty) {
      dom.transcriptEmpty.style.display = "none";
    }

    var entry = document.createElement("div");
    entry.className = "transcript-entry";
    entry.setAttribute("data-role", role);

    var time;
    if (timestamp) {
      time = new Date(timestamp);
    } else {
      time = new Date();
    }
    var timeStr = time.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });

    entry.innerHTML =
      '<div class="transcript-meta">' +
      '<span class="transcript-role">' +
      escapeHtml(role.toUpperCase()) +
      "</span>" +
      '<span class="transcript-time">' +
      timeStr +
      "</span>" +
      "</div>" +
      '<div class="transcript-text">' +
      escapeHtml(text) +
      "</div>";

    dom.transcript.appendChild(entry);
    dom.transcript.scrollTop = dom.transcript.scrollHeight;
  }

  // ── Agent Dispatch Parsing ─────────────────────────────────
  function parseAgentDispatches(text) {
    var foundAny = false;

    // Try block-style dispatches first
    var match;
    DISPATCH_BLOCK_RE.lastIndex = 0;
    while ((match = DISPATCH_BLOCK_RE.exec(text)) !== null) {
      var handle = match[1].toLowerCase();
      var task = match[2] ? match[2].trim() : "Dispatched task";
      if (AGENT_HANDLES.includes(handle)) {
        addAgentTask(handle, task, "queued");
        foundAny = true;
      }
    }

    // Try inline-style dispatches
    DISPATCH_INLINE_RE.lastIndex = 0;
    while ((match = DISPATCH_INLINE_RE.exec(text)) !== null) {
      var handle = match[1].toLowerCase();
      var task = match[2] ? match[2].trim() : "Dispatched task";
      if (AGENT_HANDLES.includes(handle) && !foundAny) {
        addAgentTask(handle, task, "queued");
      }
    }

    // If block pattern found agents, run inline again to catch different agents
    if (foundAny) {
      DISPATCH_INLINE_RE.lastIndex = 0;
      while ((match = DISPATCH_INLINE_RE.exec(text)) !== null) {
        var handle = match[1].toLowerCase();
        var task = match[2] ? match[2].trim() : "Dispatched task";
        if (AGENT_HANDLES.includes(handle)) {
          var existing = state.agentTasks[handle] || [];
          var alreadyExists = existing.some(function (t) {
            return t.description === task;
          });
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

    state.agentTasks[handle].push({ description: description, status: status });
    renderAgentTeams();
  }

  function renderAgentTeams() {
    // Hide empty state
    if (dom.agentsEmpty) {
      dom.agentsEmpty.style.display = "none";
    }

    // Clear existing rendered groups
    var existing = dom.agents.querySelectorAll(".agent-group");
    existing.forEach(function (el) {
      el.remove();
    });

    for (var i = 0; i < AGENT_HANDLES.length; i++) {
      var handle = AGENT_HANDLES[i];
      var tasks = state.agentTasks[handle];
      if (!tasks || tasks.length === 0) continue;

      var group = document.createElement("div");
      group.className = "agent-group";

      // Group header
      var header = document.createElement("div");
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
      for (var j = 0; j < tasks.length; j++) {
        var task = tasks[j];
        var item = document.createElement("div");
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

      dom.agents.appendChild(group);
    }
  }

  // ── Utilities ──────────────────────────────────────────────
  function escapeHtml(str) {
    var div = document.createElement("div");
    div.appendChild(document.createTextNode(str));
    return div.innerHTML;
  }

  // ── Boot ───────────────────────────────────────────────────
  init();
})();
