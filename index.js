/**
 * Vercel 出口节点（Worker 计费版）
 *
 * 与上游模板的差别
 * -----------------
 * 原项目让用户直接连 Vercel，全站共用一个 UUID，没有账号概念也没有任何流量
 * 计量，因此无法接进机场计费。
 *
 * 这里改成「出口」角色：只有你的 Cloudflare Worker 会连进来，Worker 负责
 * 认证用户、检查套餐、统计流量，本函数只做一件事 —— 把请求转发到真实目标。
 *
 * 链路：
 *   客户端 --VLESS/WS--> Worker（认证 + 计费）--WS--> 本函数 --> 目标站
 *
 * 安全约束
 * --------
 * 必须设置 VERCEl_TOKEN；没有它任何连接都会被拒绝，否则这个函数会变成
 * 公开的开放代理（Vercel 明令禁止，且会立刻被发现）。
 */
const http = require('http');
const net = require('net');
const dns = require('dns');
const crypto = require('crypto');
const { WebSocket, createWebSocketStream } = require('ws');

const PORT = process.env.PORT || 3000;

// Shared secret with the Worker. No default on purpose: an empty token must not
// silently become an open proxy.
const TOKEN = process.env.VERCEL_TOKEN || '';

// Only these paths are served. Anything else 404s, so a scanner cannot tell the
// function apart from a plain web app.
const TUNNEL_PATH = process.env.TUNNEL_PATH || '/_tunnel';

const SHOW_LOG = !!process.env.SHOW_LOG;
function log(...args) { if (SHOW_LOG) console.log(...args); }
function logWarn(...args) { if (SHOW_LOG) console.warn(...args); }

// Refuse destinations that would turn this into an internal-network pivot.
const PRIVATE_V4 = /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[0-2]\d)\./;
function isBlockedHost(host) {
  if (!host) return true;
  const h = String(host).toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (PRIVATE_V4.test(h)) return true;
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  return false;
}

/**
 * 一次常量时间比较，避免 token 通过时序泄漏。
 */
function tokenMatches(provided) {
  if (!TOKEN || !provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(TOKEN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const httpServer = http.createServer((req, res) => {
  // A plain page for anything that is not the tunnel, so the deployment looks
  // like an ordinary site to anyone who stumbles onto it.
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><title>Service</title><h1>Service OK</h1>');
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

const wss = new WebSocket.Server({ server: httpServer, maxPayload: 16 * 1024 * 1024 });

wss.on('connection', (ws, req) => {
  // Path and token have to be right before anything is read off the socket.
  const url = req.url || '';
  const path = url.split('?')[0];
  if (path !== TUNNEL_PATH) {
    ws.close(1008, 'bad path');
    return;
  }
  const params = new URL('http://x' + url).searchParams;
  if (!tokenMatches(params.get('token'))) {
    ws.close(1008, 'unauthorized');
    return;
  }

  let ready = false;
  let buffer = Buffer.alloc(0);

  // The Worker sends a one-line handshake first: `HOST <host> <port>\n`.
  // Everything after it is opaque payload, both directions.
  ws.on('message', function onFirst(data) {
    if (ready) return;
    buffer = Buffer.concat([buffer, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
    if (buffer.length > 1024) { ws.close(1008, 'bad handshake'); return; }
    const nl = buffer.indexOf(0x0a);
    if (nl < 0) return;

    const line = buffer.slice(0, nl).toString('utf8').trim();
    const rest = buffer.slice(nl + 1);
    const m = /^HOST (\S+) (\d{1,5})$/.exec(line);
    if (!m) { ws.close(1008, 'bad handshake'); return; }
    const host = m[1];
    const port = Number(m[2]);
    if (isBlockedHost(host) || !(port >= 1 && port <= 65535)) {
      ws.close(1008, 'blocked target');
      return;
    }

    ready = true;
    ws.removeListener('message', onFirst);
    log('tunnel ->', host + ':' + port);

    const connect = (address) => {
      const socket = net.connect({ host: address, port }, () => {
        // Tell the Worker the tunnel is open, then pass the remaining bytes.
        ws.send(Buffer.from('OK\n'));
        if (rest.length) socket.write(rest);
        const duplex = createWebSocketStream(ws);
        duplex.on('error', () => {});
        socket.on('error', () => {});
        duplex.pipe(socket).pipe(duplex);
      });
      socket.on('error', (e) => {
        logWarn('connect failed', host, e && e.code);
        try { ws.close(1011, 'connect failed'); } catch {}
      });
      return socket;
    };

    // Resolve first so a failed DNS does not leave a dangling socket, then fall
    // back to letting the runtime resolve when the lookup is unavailable.
    dns.lookup(host, (err, address) => {
      if (err) { connect(host); return; }
      connect(address);
    });
  });

  ws.on('error', () => {});
});

// Buffering is what turns a slow client into a memory spike; cap the wiring.
httpServer.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

httpServer.listen(PORT, () => log('listening on', PORT));

module.exports = httpServer;
