"use strict";

/*
 * NOVA Server
 *
 * Der Groq-Key liegt nur als geheime Umgebungsvariable auf dem Server:
 *   GROQ_API_KEY = geheimer Groq-Key (nur bei Render eintragen!)
 *   NOVA_CODE    = eigener geheimer Code, den NOVA bei jeder Anfrage mitschickt
 *
 * Niemals einen echten Key in diese Datei schreiben.
 */

const http = require("http");

const PORT = Number(process.env.PORT) || 3000;
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

const ALLOWED_MODELS = new Set([
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
]);
const DEFAULT_MODEL = "openai/gpt-oss-20b";

const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOTAL_CHARS = 20000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TOKENS = 600;

// Einfaches Rate-Limit: maximal 30 Chat-Anfragen pro Minute und IP-Adresse.
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60 * 1000;
const rateBuckets = new Map(); // ip -> Array von Zeitstempeln

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Nova-Code");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function sendJson(res, status, data) {
  if (res.headersSent) return;
  const body = JSON.stringify(data);
  setCorsHeaders(res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { ok: false, error: message, message });
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unbekannt";
}

function isRateLimited(ip) {
  const now = Date.now();
  const recent = (rateBuckets.get(ip) || []).filter(
    (time) => now - time < RATE_WINDOW_MS
  );
  recent.push(now);
  rateBuckets.set(ip, recent);

  // Alte Einträge gelegentlich aufräumen, damit der Speicher nicht wächst.
  if (rateBuckets.size > 1000) {
    for (const [key, times] of rateBuckets) {
      const kept = times.filter((time) => now - time < RATE_WINDOW_MS);
      if (kept.length === 0) rateBuckets.delete(key);
      else rateBuckets.set(key, kept);
    }
  }

  return recent.length > RATE_LIMIT;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("body-too-large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function validateMessages(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return { error: "Es wurden keine Nachrichten geschickt." };
  }
  if (input.length > MAX_MESSAGES) {
    return { error: "Zu viele Nachrichten auf einmal. Bitte kürzer fragen." };
  }

  const messages = [];
  let totalChars = 0;

  for (const item of input) {
    if (!item || typeof item !== "object") {
      return { error: "Eine Nachricht hat ein falsches Format." };
    }
    const role = item.role;
    const content = item.content;
    if (!["system", "user", "assistant"].includes(role)) {
      return { error: "Eine Nachricht hat eine unbekannte Rolle." };
    }
    if (typeof content !== "string" || content.trim().length === 0) {
      return { error: "Eine Nachricht ist leer." };
    }
    if (content.length > MAX_MESSAGE_CHARS) {
      return { error: "Eine Nachricht ist zu lang. Bitte kürzer schreiben." };
    }
    totalChars += content.length;
    if (totalChars > MAX_TOTAL_CHARS) {
      return { error: "Die Unterhaltung ist zu lang. Bitte neu starten." };
    }
    messages.push({ role, content });
  }

  return { messages };
}

function groqErrorMessage(status) {
  if (status === 429) {
    return "Gerade sind zu viele Anfragen unterwegs. Bitte kurz warten und es dann noch einmal versuchen.";
  }
  if (status === 401 || status === 403) {
    return "Der Groq-Key auf dem Server ist falsch oder fehlt. Bitte bei Render unter Environment den Wert GROQ_API_KEY prüfen.";
  }
  if (status === 400 || status === 404) {
    return "Groq konnte diese Anfrage nicht verarbeiten. Bitte die Frage anders stellen oder das andere Modell wählen.";
  }
  return "Groq antwortet gerade nicht richtig. Bitte es gleich noch einmal versuchen.";
}

function groqErrorStatus(status) {
  if (status === 429) return 429;
  if (status === 401 || status === 403) return 500;
  return 502;
}

async function callGroq({ messages, model, stream, signal }) {
  return fetch(GROQ_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      // Ohne Browser-ähnlichen User-Agent blockt Cloudflare manche Server.
      "User-Agent": "Mozilla/5.0 (compatible; NovaServer/1.0)",
    },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: MAX_TOKENS,
      temperature: 0.7,
      stream,
    }),
    signal,
  });
}

async function handleChat(req, res) {
  // 1. Geheimen NOVA-Code prüfen.
  const expectedCode = process.env.NOVA_CODE;
  if (!expectedCode) {
    sendError(
      res,
      500,
      "Auf dem Server fehlt der geheime NOVA_CODE. Bitte bei Render unter Environment eintragen."
    );
    return;
  }
  if (req.headers["x-nova-code"] !== expectedCode) {
    sendError(res, 401, "Der NOVA-Code ist falsch. Bitte in NOVA den richtigen Code eintragen.");
    return;
  }

  // 2. Rate-Limit pro IP-Adresse.
  if (isRateLimited(clientIp(req))) {
    sendError(res, 429, "Zu viele Anfragen in einer Minute. Bitte kurz warten.");
    return;
  }

  // 3. Server-Key muss vorhanden sein (Wert wird nie ausgegeben).
  if (!process.env.GROQ_API_KEY) {
    sendError(
      res,
      500,
      "Auf dem Server fehlt der Groq-Key. Bitte bei Render unter Environment den Wert GROQ_API_KEY eintragen."
    );
    return;
  }

  // 4. Anfrage lesen und prüfen.
  let payload;
  try {
    const raw = await readBody(req);
    payload = JSON.parse(raw || "{}");
  } catch (err) {
    if (err && err.status === 413) {
      sendError(res, 413, "Die Anfrage ist zu groß. Bitte kürzer schreiben.");
    } else {
      sendError(res, 400, "Die Anfrage konnte nicht gelesen werden.");
    }
    return;
  }

  const checked = validateMessages(payload.messages);
  if (checked.error) {
    sendError(res, 400, checked.error);
    return;
  }

  const model = ALLOWED_MODELS.has(payload.model) ? payload.model : DEFAULT_MODEL;
  const wantStream = payload.stream !== false;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60 * 1000);
  req.on("close", () => controller.abort());

  try {
    const groqRes = await callGroq({
      messages: checked.messages,
      model,
      stream: wantStream,
      signal: controller.signal,
    });

    if (!groqRes.ok) {
      // Fehlertext von Groq nur intern lesen, nie roh an den Browser geben.
      try { await groqRes.text(); } catch (_) { /* ignorieren */ }
      sendError(res, groqErrorStatus(groqRes.status), groqErrorMessage(groqRes.status));
      return;
    }

    const contentType = groqRes.headers.get("content-type") || "";

    // Fallback: Kein Stream möglich oder nicht gewünscht -> JSON { answer }.
    if (!wantStream || !groqRes.body || contentType.includes("application/json")) {
      const data = await groqRes.json().catch(() => null);
      const answer =
        data &&
        Array.isArray(data.choices) &&
        data.choices[0] &&
        data.choices[0].message &&
        typeof data.choices[0].message.content === "string"
          ? data.choices[0].message.content
          : "";
      if (!answer) {
        sendError(res, 502, "Groq hat keine Antwort geschickt. Bitte es noch einmal versuchen.");
        return;
      }
      sendJson(res, 200, { ok: true, answer });
      return;
    }

    // Streaming: Groq schickt Server-Sent Events. Wir geben nur den
    // reinen Antworttext Stück für Stück an NOVA weiter.
    setCorsHeaders(res);
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });

    const reader = groqRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sentAnything = false;

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const dataText = trimmed.slice(5).trim();
      if (!dataText || dataText === "[DONE]") return;
      try {
        const data = JSON.parse(dataText);
        const delta =
          data &&
          Array.isArray(data.choices) &&
          data.choices[0] &&
          data.choices[0].delta;
        const piece = delta && typeof delta.content === "string" ? delta.content : "";
        if (piece) {
          sentAnything = true;
          res.write(piece);
        }
      } catch (_) {
        // Einzelne kaputte Stream-Zeilen überspringen.
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) handleLine(line);
    }
    buffer += decoder.decode();
    if (buffer) handleLine(buffer);

    if (!sentAnything && !res.writableEnded) {
      res.write("Ich habe gerade keine Antwort bekommen. Bitte frag mich noch einmal.");
    }
    res.end();
  } catch (err) {
    if (res.headersSent) {
      // Stream lief schon: sauber beenden statt abstürzen.
      try { res.end(); } catch (_) { /* ignorieren */ }
      return;
    }
    if (err && err.name === "AbortError") {
      sendError(res, 504, "Groq braucht gerade zu lange. Bitte es noch einmal versuchen.");
      return;
    }
    sendError(res, 502, "Der NOVA Server konnte Groq nicht erreichen. Bitte es gleich noch einmal versuchen.");
  } finally {
    clearTimeout(timeout);
  }
}

function handleStatusPage(res) {
  const html = `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NOVA Server</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0b1020; color: #eef2ff;
         display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 24px; }
  main { max-width: 560px; text-align: center; }
  h1 { font-size: 2.2rem; margin-bottom: 0.4rem; }
  p { line-height: 1.55; color: #c7d2fe; }
  .orb { font-size: 3.5rem; }
</style>
</head>
<body>
<main>
  <div class="orb">✨</div>
  <h1>NOVA Server läuft</h1>
  <p>Alles bereit. Der Groq-Key liegt nur hier auf dem Server und wird
     niemals an ein Gerät geschickt.</p>
  <p>In NOVA trägst du nur diese Server-Adresse und deinen geheimen
     NOVA-Code ein – auf jedem Gerät.</p>
</main>
</body>
</html>`;
  setCorsHeaders(res);
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
  });
  res.end(html);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === "GET" && path === "/health") {
    sendJson(res, 200, { ok: true, name: "NOVA Server" });
    return;
  }

  if (req.method === "GET" && path === "/") {
    handleStatusPage(res);
    return;
  }

  if (req.method === "POST" && path === "/chat") {
    handleChat(req, res).catch(() => {
      sendError(res, 500, "Auf dem NOVA Server ist etwas schiefgelaufen. Bitte es noch einmal versuchen.");
    });
    return;
  }

  sendError(res, 404, "Diese Adresse gibt es auf dem NOVA Server nicht.");
});

server.listen(PORT, () => {
  console.log(`NOVA Server läuft auf Port ${PORT}`);
});
