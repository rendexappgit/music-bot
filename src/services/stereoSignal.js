/**
 * Stereo publish for rtc-node.
 *
 * rtc-node (the Rust SDK) has no stereo option: its AddTrackRequest never sets `stereo`, so the LiveKit server drops
 * stereo=1 from its SDP answer and libwebrtc encodes the music as mono Opus in VoIP (speech) mode, and listeners are
 * offered no sprop-stereo, so they decode mono too. The bot's signaling goes through this localhost relay, which sets
 * AddTrackRequest.stereo on the way out; media still flows straight to LiveKit.
 * ponytail: byte-level protobuf patch; drop this relay once rtc-node can publish stereo itself.
 */
const http = require('http');
const { WebSocket, WebSocketServer } = require('ws');

function varint(n) {
  const out = [];
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
  out.push(n);
  return Buffer.from(out);
}

// SignalRequest{add_track (field 4)} gets AddTrackRequest.stereo (field 12) = true; anything else is passed as is
function withStereo(buf) {
  if (buf[0] !== 0x22) return buf;
  let len = 0, shift = 0, i = 1;
  for (; i < buf.length && i < 6; i++) {
    len += (buf[i] & 0x7f) * 2 ** shift;
    shift += 7;
    if (!(buf[i] & 0x80)) { i++; break; }
  }
  if (i + len !== buf.length) return buf;
  const body = Buffer.concat([buf.subarray(i), Buffer.from([0x60, 0x01])]);
  return Buffer.concat([Buffer.from([0x22]), varint(body.length), body]);
}

/** Starts a relay to `livekitUrl` (wss://...); resolves to { url, close } where url is the ws://127.0.0.1 one to connect to */
function startStereoRelay(livekitUrl) {
  const target = new URL(livekitUrl);
  const httpBase = `${target.protocol === 'wss:' ? 'https:' : 'http:'}//${target.host}`;
  const wsBase = `${target.protocol}//${target.host}`;
  const headersOf = (req) => (req.headers.authorization ? { authorization: req.headers.authorization } : {});

  // Plain HTTP (rtc/validate after a failed connect): fetched and passed back
  const server = http.createServer(async (req, res) => {
    try {
      const r = await fetch(httpBase + req.url, { headers: headersOf(req) });
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'text/plain' });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (err) {
      res.writeHead(502).end(err.message);
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const upstream = new WebSocket(wsBase + req.url, { headers: headersOf(req) });
    upstream.once('unexpected-response', (_, res) => {
      socket.end(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n\r\n`);
    });
    upstream.once('error', () => socket.destroy());
    upstream.once('open', () => wss.handleUpgrade(req, socket, head, (client) => {
      client.on('message', (data, isBinary) => upstream.send(isBinary ? withStereo(data) : data, { binary: isBinary }));
      upstream.on('message', (data, isBinary) => client.send(data, { binary: isBinary }));
      client.on('close', () => upstream.close());
      upstream.on('close', () => client.close());
      client.on('error', () => upstream.terminate());
      upstream.on('error', () => client.terminate());
    }));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      url: `ws://127.0.0.1:${server.address().port}`,
      close: () => { wss.clients.forEach((c) => c.terminate()); server.close(); },
    }));
  });
}

module.exports = { startStereoRelay, withStereo };
