// Koyeb entry: Node-обёртка вокруг worker.js (Cloudflare-логика без изменений).
// Koyeb Node buildpack слушает PORT (по умолчанию 8000).
import http from "node:http";
import worker from "./worker.js";

const PORT = Number(process.env.PORT) || 8000;

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || `localhost:${PORT}`;
    const url = new URL(req.url, `http://${host}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : String(value));
    }

    let body;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (chunks.length) body = Buffer.concat(chunks);
    }

    const request = new Request(url, {
      method: req.method,
      headers,
      body,
      // @ts-ignore — duplex нужен Node для стриминга body
      duplex: body ? "half" : undefined,
    });

    const response = await worker.fetch(request);

    const outHeaders = {};
    response.headers.forEach((value, name) => {
      if (name.toLowerCase() === "transfer-encoding" || name.toLowerCase() === "content-encoding") return;
      outHeaders[name] = value;
    });
    res.writeHead(response.status, outHeaders);

    if (req.method === "HEAD" || !response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
    }
    res.end(JSON.stringify({ error: "server_error", detail: String(error?.message || error) }));
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`tube-proxy listening on ${PORT}`);
});
