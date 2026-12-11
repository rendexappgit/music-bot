/**
 * SSRF guards for user-supplied track URLs.
 *
 * - Page URLs (SoundCloud/YouTube/Bandcamp) go to yt-dlp, limited to those hosts and extractors.
 * - Direct audio URLs are fetched here (not by ffmpeg) so every hop, redirects included,
 *   is https and connects only to public IPs (checked at connect time, so DNS rebinding is covered too).
 */

const dns = require('dns');
const net = require('net');
const https = require('https');

// What the API's music search/queue produces (api/src/websocket/handlers.js handleMusicPlay).
const EXTRACTOR_HOSTS = ['soundcloud.com', 'youtube.com', 'youtu.be', 'bandcamp.com'];
// yt-dlp --use-extractors value: never the generic extractor, so a redirect to an arbitrary host isn't fetched.
const YTDLP_EXTRACTORS = 'soundcloud.*,youtube.*,bandcamp.*';
const MAX_REDIRECTS = 5;

const blocked = new net.BlockList();
for (const [ip, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(ip, prefix, 'ipv4');
for (const [ip, prefix] of [
  // IPv4-mapped (::ffff:a.b.c.d) is checked against the IPv4 rules by BlockList itself.
  ['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) blocked.addSubnet(ip, prefix, 'ipv6');

function isPrivateIp(address) {
  const family = net.isIP(address);
  if (!family) return true;
  return blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

// https only, no credentials, no IP literals or local names.
function isSafeRemoteUrl(value) {
  let u;
  try { u = new URL(value); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (/^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return false; // IP literals
  return true;
}

function isExtractorUrl(value) {
  if (!isSafeRemoteUrl(value)) return false;
  const host = new URL(value).hostname.toLowerCase();
  return EXTRACTOR_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

// dns.lookup drop-in that refuses private/reserved addresses (used as the socket `lookup`).
function publicLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return cb(err);
    const list = Array.isArray(address) ? address : [{ address }];
    if (list.some((a) => isPrivateIp(a.address))) return cb(new Error(`Blocked non-public address for ${hostname}`));
    cb(null, address, family);
  });
}

function assertPublicHost(url) {
  return new Promise((resolve, reject) => {
    publicLookup(new URL(url).hostname, { all: true }, (err) => (err ? reject(err) : resolve()));
  });
}

// GET a direct audio URL, following redirects by hand (each hop re-validated). Resolves with the response stream.
function openPublicStream(url, headers, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    if (!isSafeRemoteUrl(url)) return reject(new Error('Audio URL not allowed'));
    const req = https.get(url, { headers: headers || {}, lookup: publicLookup, timeout: 15000 }, (res) => {
      const { statusCode, headers: resHeaders } = res;
      if (statusCode >= 300 && statusCode < 400 && resHeaders.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error('Too many redirects'));
        return resolve(openPublicStream(new URL(resHeaders.location, url).href, headers, redirectsLeft - 1));
      }
      if (statusCode !== 200) {
        res.resume();
        return reject(new Error(`Audio fetch failed: HTTP ${statusCode}`));
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('Audio fetch timed out')));
    req.on('error', reject);
  });
}

module.exports = { YTDLP_EXTRACTORS, isSafeRemoteUrl, isExtractorUrl, isPrivateIp, assertPublicHost, openPublicStream };

// Self-check (no network): node src/services/urlSafety.js
if (require.main === module) {
  const assert = require('assert');
  assert(isExtractorUrl('https://soundcloud.com/a/b'));
  assert(isExtractorUrl('https://m.soundcloud.com/a/b'));
  assert(isExtractorUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
  assert(isExtractorUrl('https://artist.bandcamp.com/track/x'));
  assert(!isExtractorUrl('https://evilsoundcloud.com/a'));
  assert(!isExtractorUrl('https://soundcloud.com.evil.com/a'));
  assert(!isExtractorUrl('http://soundcloud.com/a'));
  assert(!isExtractorUrl('https://example.com/page'));
  assert(isSafeRemoteUrl('https://cdn.example.com/a.mp3'));
  for (const bad of ['http://cdn.example.com/a.mp3', 'https://169.254.169.254/latest', 'https://2130706433/',
    'https://0x7f.1/', 'https://[::1]/', 'https://localhost/a.mp3', 'https://u:p@cdn.example.com/a.mp3', 'file:///etc/passwd']) {
    assert(!isSafeRemoteUrl(bad), bad);
  }
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'not-an-ip']) {
    assert(isPrivateIp(ip), ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) assert(!isPrivateIp(ip), ip);
  // localhost resolves locally (no network) and must be refused. 'localhost.' slips past the name
  // filter on purpose: the connect-time lookup guard has to catch it.
  const refused = (p) => p.then(() => assert.fail('allowed'), (err) => assert(/Blocked/.test(err.message), err.message));
  Promise.all([assertPublicHost('https://localhost/'), openPublicStream('https://localhost./a.mp3')].map(refused))
    .then(() => console.log('urlSafety self-check OK'));
}
