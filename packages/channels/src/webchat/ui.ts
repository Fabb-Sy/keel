/**
 * Location of the static web chat HTML file when served directly from disk in development.
 * Production single-file bundles should serve `WEB_CHAT_HTML` directly from memory.
 */
export const WEB_CHAT_HTML_URL = new URL("../../web/index.html", import.meta.url);

/**
 * Self-contained, zero-framework Demo Academy web chat UI (HTML + CSS + vanilla JS) that
 * mirrors `packages/channels/web/index.html`.
 */
export const WEB_CHAT_HTML = `<!doctype html>
<html lang="id">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="color-scheme" content="light dark" />
    <title>Demo Academy — Chat</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #eef0f5;
        --surface: #ffffff;
        --surface-2: #f6f7fb;
        --border: #dde1ea;
        --text: #141823;
        --muted: #5d6576;
        --accent: #4338ca;
        --accent-text: #ffffff;
        --accent-soft: #e8e7fb;
        --bot-bg: #f1f3f8;
        --ok: #16a34a;
        --warn: #d97706;
        --bad: #dc2626;
        --error-bg: #fdecec;
        --error-text: #9f1d1d;
        --shadow: 0 10px 30px rgb(20 24 35 / 0.08), 0 1px 3px rgb(20 24 35 / 0.06);
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0b0e14;
          --surface: #131722;
          --surface-2: #181d2a;
          --border: #262d3d;
          --text: #e9ecf3;
          --muted: #98a1b3;
          --accent: #818cf8;
          --accent-text: #0b1020;
          --accent-soft: #1f2340;
          --bot-bg: #1c2232;
          --ok: #22c55e;
          --warn: #f59e0b;
          --bad: #f87171;
          --error-bg: #3a1619;
          --error-text: #fecaca;
          --shadow: 0 10px 30px rgb(0 0 0 / 0.35);
        }
      }
      * {
        box-sizing: border-box;
      }
      html,
      body {
        height: 100%;
      }
      body {
        margin: 0;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: var(--bg);
        color: var(--text);
        display: flex;
        justify-content: center;
        padding: 1.25rem;
        -webkit-font-smoothing: antialiased;
      }
      main {
        width: 100%;
        max-width: 720px;
        height: calc(100dvh - 2.5rem);
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 18px;
        box-shadow: var(--shadow);
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      header {
        padding: 0.9rem 1.1rem;
        border-bottom: 1px solid var(--border);
        display: flex;
        align-items: center;
        gap: 0.75rem;
      }
      .avatar {
        flex: none;
        width: 40px;
        height: 40px;
        border-radius: 12px;
        display: grid;
        place-items: center;
        background: var(--accent);
        color: var(--accent-text);
        font-weight: 700;
        font-size: 0.9rem;
        letter-spacing: 0.02em;
      }
      .title {
        min-width: 0;
      }
      header h1 {
        margin: 0;
        font-size: 1rem;
        font-weight: 650;
      }
      #status {
        display: inline-flex;
        align-items: center;
        gap: 0.4rem;
        font-size: 0.8rem;
        color: var(--muted);
      }
      #status::before {
        content: "";
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: var(--warn);
      }
      #status[data-state="online"]::before {
        background: var(--ok);
      }
      #status[data-state="offline"]::before {
        background: var(--bad);
      }
      #messages {
        flex: 1;
        overflow-y: auto;
        padding: 1.1rem;
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
        background: var(--surface-2);
        scroll-behavior: smooth;
      }
      .row {
        display: flex;
        flex-direction: column;
        max-width: 80%;
        animation: rise 0.18s ease-out;
      }
      .row.user {
        align-self: flex-end;
        align-items: flex-end;
      }
      .row.assistant {
        align-self: flex-start;
      }
      .row.system {
        align-self: center;
        max-width: 90%;
      }
      .bubble {
        padding: 0.65rem 0.9rem;
        border-radius: 16px;
        line-height: 1.5;
        white-space: pre-wrap;
        word-break: break-word;
        font-size: 0.95rem;
      }
      .user .bubble {
        background: var(--accent);
        color: var(--accent-text);
        border-bottom-right-radius: 5px;
      }
      .assistant .bubble {
        background: var(--surface);
        border: 1px solid var(--border);
        border-bottom-left-radius: 5px;
      }
      .system .bubble {
        background: var(--error-bg);
        color: var(--error-text);
        font-size: 0.85rem;
        text-align: center;
      }
      .meta {
        font-size: 0.7rem;
        color: var(--muted);
        margin: 0.2rem 0.35rem 0;
      }
      .typing .bubble {
        display: inline-flex;
        gap: 4px;
        padding: 0.8rem 0.95rem;
      }
      .typing .dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--muted);
        opacity: 0.4;
        animation: blink 1.2s infinite ease-in-out;
      }
      .typing .dot:nth-child(2) {
        animation-delay: 0.15s;
      }
      .typing .dot:nth-child(3) {
        animation-delay: 0.3s;
      }
      #suggestions {
        display: flex;
        flex-wrap: wrap;
        gap: 0.45rem;
        padding: 0.25rem 0 0.25rem;
      }
      #suggestions[hidden] {
        display: none;
      }
      .chip {
        border: 1px solid var(--border);
        background: var(--surface);
        color: var(--text);
        border-radius: 999px;
        padding: 0.4rem 0.8rem;
        font: inherit;
        font-size: 0.85rem;
        cursor: pointer;
        transition:
          border-color 0.15s,
          background 0.15s;
      }
      .chip:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .chip:hover:not(:disabled) {
        border-color: var(--accent);
        background: var(--accent-soft);
      }
      form {
        display: flex;
        align-items: flex-end;
        gap: 0.5rem;
        padding: 0.75rem 0.85rem 0.4rem;
        border-top: 1px solid var(--border);
        background: var(--surface);
      }
      input[name="website"] {
        position: absolute;
        left: -9999px;
        width: 1px;
        height: 1px;
        opacity: 0;
      }
      #input {
        flex: 1;
        resize: none;
        max-height: 140px;
        padding: 0.7rem 0.9rem;
        border: 1px solid var(--border);
        border-radius: 14px;
        background: var(--surface-2);
        color: var(--text);
        font: inherit;
        line-height: 1.4;
      }
      #input:focus {
        outline: 2px solid var(--accent);
        outline-offset: -1px;
        border-color: transparent;
      }
      #send {
        flex: none;
        width: 44px;
        height: 44px;
        border: none;
        border-radius: 14px;
        background: var(--accent);
        color: var(--accent-text);
        display: grid;
        place-items: center;
        cursor: pointer;
      }
      #send svg {
        width: 20px;
        height: 20px;
      }
      #send:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      footer {
        padding: 0 1rem 0.7rem;
        font-size: 0.72rem;
        color: var(--muted);
        text-align: center;
        background: var(--surface);
      }
      footer a {
        color: inherit;
      }
      .sr-only {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip: rect(0 0 0 0);
        white-space: nowrap;
      }
      @keyframes rise {
        from {
          opacity: 0;
          transform: translateY(4px);
        }
      }
      @keyframes blink {
        0%,
        80%,
        100% {
          opacity: 0.3;
          transform: translateY(0);
        }
        40% {
          opacity: 1;
          transform: translateY(-2px);
        }
      }
      @media (max-width: 640px) {
        body {
          padding: 0;
        }
        main {
          height: 100dvh;
          border: none;
          border-radius: 0;
          box-shadow: none;
        }
        .row {
          max-width: 88%;
        }
        form {
          padding-bottom: max(0.4rem, env(safe-area-inset-bottom));
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .row,
        .typing .dot {
          animation: none;
        }
        #messages {
          scroll-behavior: auto;
        }
      }
    </style>
  </head>
  <body>
    <main>
      <header>
        <div class="avatar" aria-hidden="true">DA</div>
        <div class="title">
          <h1>Demo Academy</h1>
          <span id="status" data-state="connecting" aria-live="polite">Menghubungkan…</span>
        </div>
      </header>
      <section id="messages" aria-live="polite" aria-label="Percakapan">
        <div id="suggestions" hidden>
          <button type="button" class="chip">Ada kursus apa saja?</button>
          <button type="button" class="chip">Kelas paling murah apa?</button>
          <button type="button" class="chip">Bagaimana cara daftar?</button>
          <button type="button" class="chip">Kebijakan refund?</button>
        </div>
      </section>
      <form id="chat-form" autocomplete="off">
        <input name="website" tabindex="-1" aria-hidden="true" value="" />
        <label for="input" class="sr-only">Pesan</label>
        <textarea
          id="input"
          name="text"
          rows="1"
          maxlength="1000"
          placeholder="Tulis pertanyaan…"
          required
          disabled
        ></textarea>
        <button id="send" type="submit" aria-label="Kirim" disabled>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
      </form>
      <footer>
        Jawaban dibuat AI dan bisa keliru. Ketik <strong>admin</strong> untuk bicara dengan staf. Ditenagai
        <a href="https://github.com/Fabb-Sy/keel" target="_blank" rel="noopener noreferrer">Keel</a>.
      </footer>
    </main>
    <script type="module">
      const cfg = Object.assign(
        {
          sessionUrl: "/webchat/session",
          messagesUrl: "/webchat/messages",
          eventsUrl: "/webchat/events",
        },
        window.KEEL_WEBCHAT_CONFIG || {},
      );

      // The server rejects messages sent within 2 s of the session start (bot filter).
      const MIN_SESSION_AGE_MS = 2200;
      // Stop showing the typing indicator if no reply arrives in time.
      const TYPING_TIMEOUT_MS = 45000;

      const statusEl = document.getElementById("status");
      const messagesEl = document.getElementById("messages");
      const suggestionsEl = document.getElementById("suggestions");
      const formEl = document.getElementById("chat-form");
      const inputEl = document.getElementById("input");
      const sendEl = document.getElementById("send");

      let token = null;
      let eventSource = null;
      let connected = false;
      let sessionStartedAt = 0;
      let typingEl = null;
      let typingTimer = null;
      const seen = new Set();

      function timeLabel(date) {
        return date.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
      }

      function nearBottom() {
        return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
      }

      function appendBubble(role, text, at) {
        const stick = role !== "assistant" || nearBottom();
        const row = document.createElement("div");
        row.className = \`row \${role}\`;
        const bubble = document.createElement("div");
        bubble.className = "bubble";
        bubble.textContent = text;
        row.appendChild(bubble);
        if (role !== "system") {
          const meta = document.createElement("div");
          meta.className = "meta";
          meta.textContent = timeLabel(at || new Date());
          row.appendChild(meta);
        }
        messagesEl.insertBefore(row, typingEl || null);
        if (stick) messagesEl.scrollTop = messagesEl.scrollHeight;
      }

      function showTyping() {
        clearTimeout(typingTimer);
        typingTimer = setTimeout(hideTyping, TYPING_TIMEOUT_MS);
        if (typingEl) return;
        typingEl = document.createElement("div");
        typingEl.className = "row assistant typing";
        typingEl.setAttribute("aria-label", "Asisten sedang mengetik");
        const bubble = document.createElement("div");
        bubble.className = "bubble";
        for (let i = 0; i < 3; i++) {
          const dot = document.createElement("span");
          dot.className = "dot";
          bubble.appendChild(dot);
        }
        typingEl.appendChild(bubble);
        messagesEl.appendChild(typingEl);
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }

      function hideTyping() {
        clearTimeout(typingTimer);
        typingEl?.remove();
        typingEl = null;
      }

      function refreshControls() {
        inputEl.disabled = !connected;
        sendEl.disabled = !connected || inputEl.value.trim() === "";
        for (const chip of suggestionsEl.querySelectorAll(".chip")) chip.disabled = !connected;
      }

      function setConnected(isConnected, label, state) {
        connected = isConnected;
        statusEl.textContent = label;
        statusEl.dataset.state = state || (isConnected ? "online" : "offline");
        refreshControls();
      }

      function autosize() {
        inputEl.style.height = "auto";
        inputEl.style.height = \`\${Math.min(inputEl.scrollHeight, 140)}px\`;
      }

      function randomUuid() {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
          return crypto.randomUUID();
        }
        return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0;
          const v = c === "x" ? r : (r & 0x3) | 0x8;
          return v.toString(16);
        });
      }

      function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
      }

      async function init() {
        try {
          const res = await fetch(cfg.sessionUrl, { method: "POST" });
          if (!res.ok) {
            setConnected(false, "Tidak tersedia");
            appendBubble(
              "system",
              res.status === 429
                ? "Batas percakapan hari ini sudah tercapai. Silakan coba lagi besok."
                : \`Chat belum bisa dimulai (HTTP \${res.status}). Coba muat ulang halaman.\`,
            );
            return;
          }
          const data = await res.json();
          token = data.token;
          sessionStartedAt = Date.now();
          const streamUrl = new URL(cfg.eventsUrl, window.location.origin);
          streamUrl.searchParams.set("token", token);
          eventSource = new EventSource(streamUrl.toString());
          eventSource.addEventListener("open", () => setConnected(true, "Online"));
          eventSource.addEventListener("message", (event) => {
            try {
              const payload = JSON.parse(event.data);
              if (!payload || typeof payload.text !== "string") return;
              if (payload.id && seen.has(payload.id)) return;
              if (payload.id) seen.add(payload.id);
              const at = payload.sentAt ? new Date(payload.sentAt) : new Date();
              hideTyping();
              appendBubble("assistant", payload.text, Number.isNaN(at.getTime()) ? new Date() : at);
            } catch {
              // Ignore malformed SSE frames.
            }
          });
          eventSource.addEventListener("error", () => {
            setConnected(false, "Menghubungkan ulang…", "connecting");
          });
          setConnected(true, "Online");
          appendBubble(
            "assistant",
            "Halo! Saya asisten Demo Academy. Tanyakan soal kursus, harga, jadwal, atau pendaftaran. You can also ask in English.",
          );
          suggestionsEl.hidden = false;
          messagesEl.appendChild(suggestionsEl);
          inputEl.focus();
        } catch {
          setConnected(false, "Offline");
          appendBubble("system", "Tidak bisa terhubung ke server chat.");
        }
      }

      async function send(text) {
        if (!text || !token) return;
        const honeypot = formEl.elements.namedItem("website")?.value || "";
        suggestionsEl.hidden = true;
        appendBubble("user", text);
        showTyping();

        try {
          const wait = sessionStartedAt + MIN_SESSION_AGE_MS - Date.now();
          if (wait > 0) await sleep(wait);
          const res = await fetch(cfg.messagesUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: \`Bearer \${token}\`,
            },
            body: JSON.stringify({
              messageId: randomUuid(),
              text,
              website: honeypot,
            }),
          });
          if (!res.ok) {
            hideTyping();
            appendBubble(
              "system",
              res.status === 429
                ? "Terlalu banyak pesan. Tunggu sebentar lalu coba lagi."
                : \`Pesan tidak terkirim (HTTP \${res.status}).\`,
            );
          }
        } catch {
          hideTyping();
          appendBubble("system", "Koneksi terputus saat mengirim pesan.");
        }
      }

      formEl.addEventListener("submit", (event) => {
        event.preventDefault();
        const text = inputEl.value.trim();
        if (!text) return;
        inputEl.value = "";
        autosize();
        refreshControls();
        inputEl.focus();
        send(text);
      });

      inputEl.addEventListener("input", () => {
        autosize();
        refreshControls();
      });

      inputEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          formEl.requestSubmit();
        }
      });

      suggestionsEl.addEventListener("click", (event) => {
        const chip = event.target.closest(".chip");
        if (chip && connected) send(chip.textContent.trim());
      });

      init();
    </script>
  </body>
</html>
`;
