/* RVW リレーサーバ — 複数端末の認識イベントを中継する依存ゼロのWebSocketサーバ。
 * 受信したメッセージを送信者以外の全クライアントへブロードキャストするだけの
 * 最小構成 (RFC6455のテキスト/バイナリ/ping/closeのみ実装)。
 * 起動:  node tools/relay-server.mjs   (PORT環境変数で変更可、既定8521)
 * 状態:  http://localhost:8521 で接続数を確認できる */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const PORT = process.env.PORT || 8521;
const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const clients = new Set();
let relayed = 0;

const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`RVW relay 稼働中\n接続クライアント: ${clients.size}\n中継メッセージ累計: ${relayed}\nWebSocket URL: ws://<このホスト>:${PORT}\n`);
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = createHash('sha1').update(key + MAGIC).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  const client = { socket, buffer: Buffer.alloc(0) };
  clients.add(client);
  const drop = () => { clients.delete(client); try { socket.destroy(); } catch (_) {} };
  socket.on('data', (chunk) => {
    client.buffer = Buffer.concat([client.buffer, chunk]);
    try { processFrames(client); } catch (_) { drop(); }
  });
  socket.on('close', drop);
  socket.on('error', drop);
  console.log(`+ client (${clients.size})`);
});

function processFrames(c) {
  for (;;) {
    const buf = c.buffer;
    if (buf.length < 2) return;
    const op = buf[0] & 0x0f;
    const masked = buf[1] & 0x80;
    let len = buf[1] & 0x7f, off = 2;
    if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    const maskLen = masked ? 4 : 0;
    if (buf.length < off + maskLen + len) return;
    const mask = masked ? buf.subarray(off, off + 4) : null;
    const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    c.buffer = buf.subarray(off + maskLen + len);

    if (op === 8) { clients.delete(c); c.socket.end(); return; }       // close
    if (op === 9) { c.socket.write(encodeFrame(payload, 0xA)); continue; } // ping → pong
    if (op === 1 || op === 2) broadcast(payload, op, c);
  }
}

function encodeFrame(payload, op = 1) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | op, len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | op; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | op; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

function broadcast(payload, op, from) {
  relayed++;
  const frame = encodeFrame(payload, op);
  for (const c of clients) {
    if (c === from) continue;
    try { c.socket.write(frame); } catch (_) { clients.delete(c); }
  }
}

server.listen(PORT, () => console.log(`RVW relay: ws://localhost:${PORT} (status: http://localhost:${PORT})`));
