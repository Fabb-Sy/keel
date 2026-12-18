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
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Demo Academy — Chat</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f6f7f9;
        --surface: #ffffff;
        --border: #d9dee7;
        --text: #161c24;
        --muted: #5c6675;
        --accent: #1d4ed8;
        --accent-text: #ffffff;
        --bot-bg: #eef2f7;
        --error-bg: #fee2e2;
        --error-text: #991b1b;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0f141b;
          --surface: #171e28;
          --border: #2a3444;
          --text: #eef2f7;
          --muted: #9aa5b5;
          --accent: #3b82f6;
          --accent-text: #ffffff;
          --bot-bg: #222c3a;
          --error-bg: #3b171b;
          --error-text: #fecaca;
        }
      }
      * {
        box-sizing: border-box;
      }
      body {
        margin: 0;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: var(--bg);
        color: var(--text);
        min-height: 100dvh;
        display: flex;
        justify-content: center;
        padding: 1rem;
      }
      main {
        width: 100%;
        max-width: 680px;
        height: calc(100dvh - 2rem);
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 12px;
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      header {
        padding: 0.9rem 1.1rem;
        border-bottom: 1px solid var(--border);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
      }
      header h1 {
        margin: 0;
        font-size: 1rem;
        font-weight: 600;
      }
      #status {
        font-size: 0.8rem;
        color: var(--muted);
      }
      #messages {
        flex: 1;
        overflow-y: auto;
        padding: 1rem;
        display: flex;
        flex-direction: column;
        gap: 0.65rem;
      }
      .bubble {
        max-width: 82%;
        padding: 0.65rem 0.85rem;
        border-radius: 10px;
        line-height: 1.45;
        white-space: pre-wrap;
        word-break: break-word;
        font-size: 0.95rem;
      }
      .bubble.user {
        align-self: flex-end;
        background: var(--accent);
        color: var(--accent-text);
      }
      .bubble.assistant {
        align-self: flex-start;
        background: var(--bot-bg);
      }
      .bubble.system {
        align-self: center;
        background: var(--error-bg);
        color: var(--error-text);
        font-size: 0.85rem;
      }
      form {
        display: flex;
        gap: 0.5rem;
        padding: 0.85rem;
        border-top: 1px solid var(--border);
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
        padding: 0.65rem 0.8rem;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--bg);
        color: var(--text);
        font: inherit;
      }
      #send {
        padding: 0.65rem 1.1rem;
        border: none;
        border-radius: 8px;
        background: var(--accent);
        color: var(--accent-text);
        font: inherit;
        font-weight: 600;
        cursor: pointer;
      }
      #send:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
    </style>
  </head>
  <body>
    <main>
      <header>
        <h1>Demo Academy Support</h1>
        <span id="status" aria-live="polite">Connecting…</span>
      </header>
      <section id="messages" aria-live="polite" aria-label="Chat messages"></section>
      <form id="chat-form" autocomplete="off">
        <input name="website" tabindex="-1" aria-hidden="true" value="" />
        <input
          id="input"
          name="text"
          type="text"
          maxlength="1000"
          placeholder="Ask about courses, schedules, or type 'admin' for staff…"
          required
          disabled
        />
        <button id="send" type="submit" disabled>Send</button>
      </form>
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

      const statusEl = document.getElementById("status");
      const messagesEl = document.getElementById("messages");
      const formEl = document.getElementById("chat-form");
      const inputEl = document.getElementById("input");
      const sendEl = document.getElementById("send");

      let token = null;
      let eventSource = null;

      function appendBubble(role, text) {
        const div = document.createElement("div");
        div.className = \`bubble \${role}\`;
        div.textContent = text;
        messagesEl.appendChild(div);
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }

      function setConnected(connected, label) {
        statusEl.textContent = label;
        inputEl.disabled = !connected;
        sendEl.disabled = !connected;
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

      async function init() {
        try {
          const res = await fetch(cfg.sessionUrl, { method: "POST" });
          if (!res.ok) {
            setConnected(false, "Unavailable");
            appendBubble("system", \`Unable to start chat session (HTTP \${res.status}).\`);
            return;
          }
          const data = await res.json();
          token = data.token;
          const streamUrl = new URL(cfg.eventsUrl, window.location.origin);
          streamUrl.searchParams.set("token", token);
          eventSource = new EventSource(streamUrl.toString());
          eventSource.addEventListener("open", () => setConnected(true, "Connected"));
          eventSource.addEventListener("message", (event) => {
            try {
              const payload = JSON.parse(event.data);
              if (payload && typeof payload.text === "string") {
                appendBubble("assistant", payload.text);
              }
            } catch {
              // Ignore malformed SSE frames.
            }
          });
          eventSource.addEventListener("error", () => {
            setConnected(false, "Reconnecting…");
          });
          setConnected(true, "Connected");
          appendBubble(
            "assistant",
            "Halo! Welcome to Demo Academy. Ask about courses or schedules, or type 'admin' to reach staff.",
          );
        } catch {
          setConnected(false, "Offline");
          appendBubble("system", "Could not connect to the chat server.");
        }
      }

      formEl.addEventListener("submit", async (event) => {
        event.preventDefault();
        const text = inputEl.value.trim();
        if (!text || !token) return;
        const honeypot = formEl.elements.namedItem("website")?.value || "";
        inputEl.value = "";
        sendEl.disabled = true;
        appendBubble("user", text);

        try {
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
            const msg =
              res.status === 429
                ? "Too many messages. Please wait a moment before sending again."
                : \`Message could not be sent (HTTP \${res.status}).\`;
            appendBubble("system", msg);
          }
        } catch {
          appendBubble("system", "Network error while sending message.");
        } finally {
          sendEl.disabled = false;
          inputEl.focus();
        }
      });

      init();
    </script>
  </body>
</html>
`;
