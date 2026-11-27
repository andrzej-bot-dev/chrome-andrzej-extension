// E2E helper: a dependency-free WebSocket server (RFC 6455, text frames only)
// — just enough to stand in for the browser-agent daemon the extension's
// lib/taskintake.js connects to (ws://127.0.0.1:18880/ws).
import http from "node:http";
import crypto from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x81, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

function makeConn(socket) {
  let buf = Buffer.alloc(0);
  let parts = [];
  const conn = { onMessage: () => {}, onClose: () => {}, open: true, send(obj) { if (conn.open) socket.write(frame(typeof obj === "string" ? obj : JSON.stringify(obj))); }, close() { try { socket.end(); } catch { /* gone */ } } };
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0, opcode = buf[0] & 0x0f, masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      }
      buf = buf.subarray(need);
      if (opcode === 0x8) { conn.open = false; try { socket.end(); } catch { /* gone */ } conn.onClose(); return; }
      if (opcode === 0x9) { socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); continue; }
      if (opcode === 0xa) continue;
      parts.push(payload);
      if (fin) { const text = Buffer.concat(parts).toString("utf8"); parts = []; try { conn.onMessage(text); } catch (e) { console.error("[mini-ws] handler error:", e); } }
    }
  });
  socket.on("close", () => { if (conn.open) { conn.open = false; conn.onClose(); } });
  socket.on("error", () => {});
  return conn;
}

export function startWsServer(port, path, onConnection) {
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on("upgrade", (req, socket) => {
    if (!String(req.url || "").startsWith(path)) { socket.destroy(); return; }
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    onConnection(makeConn(socket));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) }));
  });
}
