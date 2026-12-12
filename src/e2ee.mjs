// Voice/video E2EE room key agreement, shared by web and React Native (pure JS, no WebCrypto / Node crypto).
// The API only relays the messages (gateway op E2EE_SIGNAL) and never sees the room key.
//
// Protocol v1, per LiveKit room session:
//  - Everyone makes an ephemeral X25519 keypair and broadcasts HELLO{pub, epoch, origin} (the key it holds, if any).
//    A HELLO carrying a pub we did not know is answered with our own HELLO{reply} addressed to the sender.
//  - A room key is identified by (epoch, origin = who created it). Order: higher epoch wins, then the smaller origin.
//  - Leader = smallest identity among the participants holding the best key. It sends KEY{epoch, origin, pub, wraps}
//    to everyone not holding it: wraps[identity] = XChaCha20-Poly1305(HKDF(x25519(leaderPriv, theirPub),
//    salt = room, info = 'rendex-e2ee-v1|' + epoch), roomKey), AAD = room|epoch|origin|from|to.
//  - First one in an empty room (or nobody holding a key after retryMs) creates a random 32-byte key, epoch 1.
//  - A participant leaves: the leader creates a new key (epoch + 1) for those who remain (forward secrecy).
//  - Races (two empty-room creators, two leaders rotating at once) converge on the best (epoch, origin).
// The fingerprint covers the key and every participant's ephemeral public key: a server swapping keys
// (MITM) makes it differ between the people comparing it. pairCode(peer) is the same check for two people only
// (both see the same digits unless someone in between swapped either party's public key).
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';

export const PROTOCOL_VERSION = 1;
/** LiveKit keyring slot for an epoch (key ring size 16): old keys stay usable while frames in flight drain. */
export const keyIndex = (epoch) => epoch % 16;
export const toHex = bytesToHex;

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_EPOCH = 2 ** 31;
const MAX_PENDING_IDS = 64;
// A key/announcement may be at most this many epochs ahead of ours: a participant pushing the epoch to
// MAX_EPOCH would make every later rotation invalid (room split, no new key after it leaves)
const MAX_EPOCH_STEP = 64;
const isEpoch = (e) => Number.isInteger(e) && e > 0 && e < MAX_EPOCH;
const inReach = (e, cur) => !cur || e <= cur.epoch + MAX_EPOCH_STEP;
const isId = (s) => typeof s === 'string' && s.length > 0 && s.length <= 128;
const same = (a, b) => !!a && !!b && a.epoch === b.epoch && a.origin === b.origin;
/** a is strictly better than b (null = no key). */
const better = (a, b) => !!a && (!b || a.epoch > b.epoch || (a.epoch === b.epoch && a.origin < b.origin));
const defaultRandom = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

export class E2EESession {
  /**
   * @param {object} o
   * @param {string} o.room        LiveKit room name (HKDF salt, AAD)
   * @param {string} o.identity    own LiveKit participant identity
   * @param {(payload: object, to?: string) => void} o.send   broadcast to the room, or to one identity
   * @param {(key: Uint8Array, epoch: number) => void} o.onKey  a new room key to install (slot keyIndex(epoch))
   * @param {(fp: string|null) => void} [o.onFingerprint]
   * @param {(codes: Record<string, string|null>) => void} [o.onPeers]  pairCodes() changed
   * @param {(n: number) => Uint8Array} [o.randomBytes]  CSPRNG (RN: expo-crypto getRandomBytes)
   */
  constructor({ room, identity, send, onKey, onFingerprint = () => {}, onPeers = () => {}, randomBytes = defaultRandom, retryMs = 3000, maxRetries = 3 }) {
    Object.assign(this, { room, identity, sendFn: send, onKey, onFingerprint, onPeers, randomBytes, retryMs, maxRetries });
    this.priv = randomBytes(32);
    this.pub = bytesToHex(x25519.getPublicKey(this.priv));
    this.peers = new Map(); // identity -> { pub, keyId, sent }
    this.pending = new Map(); // signals from identities LiveKit has not reported yet
    this.cur = null; // { epoch, origin, key }
    this.timer = null;
    this.tries = 0;
    this.lastFp = null;
    this.lastPairs = '{}';
    this.stopped = false;
  }

  get epoch() { return this.cur?.epoch || 0; }

  /** Connected to the room; `remoteIdentities` = participants already there. */
  start(remoteIdentities = []) {
    for (const id of remoteIdentities) this.participantJoined(id);
    if (!this.peers.size) return this.create(1);
    this.hello();
    this.arm();
  }

  /** Re-announce (after a signalling reconnect: a rotation may have been missed; the leader re-sends). */
  resync() {
    if (this.stopped) return;
    this.hello();
    this.arm();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.cur = null;
    this.priv = null;
  }

  participantJoined(id) {
    if (this.stopped || id === this.identity || this.peers.has(id)) return;
    this.peers.set(id, { pub: null, keyId: null, sent: null });
    const queued = this.pending.get(id);
    this.pending.delete(id);
    for (const m of queued || []) this.receive(id, m);
  }

  participantLeft(id) {
    this.pending.delete(id);
    if (this.stopped || !this.peers.delete(id)) return;
    if (this.isLeader()) this.create(this.cur.epoch + 1);
    else this.emitFp();
  }

  /** A signal relayed by the server; `from` is the sender identity the server stamped. */
  receive(from, m) {
    if (this.stopped || from === this.identity || !m || m.v !== PROTOCOL_VERSION) return;
    const p = this.peers.get(from);
    if (!p) {
      if (!this.pending.has(from) && this.pending.size >= MAX_PENDING_IDS) return;
      const q = this.pending.get(from) || [];
      q.push(m);
      this.pending.set(from, q.slice(-4));
      return;
    }
    if (m.t === 'hello') this.onHello(from, p, m);
    else if (m.t === 'key') this.onKeyMsg(from, p, m);
  }

  onHello(from, p, m) {
    if (typeof m.pub !== 'string' || !HEX64.test(m.pub)) return;
    const hasKey = isEpoch(m.epoch) && isId(m.origin);
    if (!hasKey && (m.epoch !== 0 || m.origin !== null)) return;
    if (hasKey && !inReach(m.epoch, this.cur)) return;
    const isNew = p.pub !== m.pub;
    p.pub = m.pub;
    p.keyId = hasKey ? { epoch: m.epoch, origin: m.origin } : null;
    if (!m.reply) p.sent = null; // a HELLO (not a reply to ours) asks for the key again
    if (isNew) this.hello(from, true);
    if (better(p.keyId, this.cur)) this.arm();
    this.serve();
    this.emitFp();
  }

  onKeyMsg(from, p, m) {
    if (!isEpoch(m.epoch) || !isId(m.origin) || typeof m.pub !== 'string' || !HEX64.test(m.pub)) return;
    const w = m.wraps && typeof m.wraps === 'object' ? m.wraps[this.identity] : null;
    const kid = { epoch: m.epoch, origin: m.origin };
    if (!w || typeof w.n !== 'string' || typeof w.c !== 'string' || !better(kid, this.cur)) return;
    if (!inReach(m.epoch, this.cur)) return;
    // Created by someone in the room (the sender, us, or a peer): no made-up origin winning the tie-break
    if (m.origin !== from && m.origin !== this.identity && !this.peers.has(m.origin)) return;
    if (p.pub && p.pub !== m.pub) return; // not the key it announced: stale, or someone in between
    let key;
    try {
      key = xchacha20poly1305(this.wrapKey(m.pub, m.epoch), hexToBytes(w.n), this.aad(kid, from, this.identity))
        .decrypt(hexToBytes(w.c));
    } catch {
      return; // tampered or not for us
    }
    if (key.length !== 32) return;
    p.pub = m.pub;
    p.keyId = kid;
    this.adopt(kid, key);
  }

  // ─── internals ───

  send(payload, to) {
    this.sendFn({ v: PROTOCOL_VERSION, ...payload }, to);
  }

  hello(to, reply = false) {
    this.send({ t: 'hello', pub: this.pub, epoch: this.cur?.epoch || 0, origin: this.cur?.origin || null, ...(reply ? { reply } : {}) }, to);
  }

  create(epoch) {
    this.adopt({ epoch, origin: this.identity }, this.randomBytes(32));
  }

  adopt(kid, key) {
    this.cur = { ...kid, key };
    this.tries = 0;
    this.onKey(key, kid.epoch);
    this.hello();
    this.serve();
    this.emitFp();
  }

  best() {
    let b = this.cur && { epoch: this.cur.epoch, origin: this.cur.origin };
    for (const p of this.peers.values()) if (better(p.keyId, b)) b = p.keyId;
    return b;
  }

  isLeader() {
    if (!this.cur || !same(this.cur, this.best())) return false;
    for (const [id, p] of this.peers) if (same(p.keyId, this.cur) && id < this.identity) return false;
    return true;
  }

  /** Leader: wrap the key for everyone (with a known pub) not holding it yet, in one message. */
  serve() {
    if (!this.isLeader()) return;
    const tag = (pub) => `${this.cur.epoch}|${this.cur.origin}|${pub}`;
    const needy = [...this.peers].filter(([, p]) => p.pub && !same(p.keyId, this.cur) && p.sent !== tag(p.pub));
    if (!needy.length) return;
    const wraps = {};
    for (const [id, p] of needy) {
      const n = this.randomBytes(24);
      const c = xchacha20poly1305(this.wrapKey(p.pub, this.cur.epoch), n, this.aad(this.cur, this.identity, id)).encrypt(this.cur.key);
      wraps[id] = { n: bytesToHex(n), c: bytesToHex(c) };
      p.sent = tag(p.pub);
    }
    this.send({ t: 'key', epoch: this.cur.epoch, origin: this.cur.origin, pub: this.pub, wraps }, needy.length === 1 ? needy[0][0] : undefined);
  }

  wrapKey(peerPub, epoch) {
    const shared = x25519.getSharedSecret(this.priv, hexToBytes(peerPub));
    return hkdf(sha256, shared, utf8ToBytes(this.room), utf8ToBytes(`rendex-e2ee-v1|${epoch}`), 32);
  }

  aad(kid, from, to) {
    return utf8ToBytes(`${this.room}|${kid.epoch}|${kid.origin}|${from}|${to}`);
  }

  /** No key yet / a better one announced but never received: ask again, then take over. */
  arm() {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;
      const b = this.best();
      if (this.cur && same(this.cur, b)) return;
      if (!b) return this.create(1);
      if (++this.tries > this.maxRetries) return this.create(b.epoch + 1);
      this.hello();
      this.arm();
    }, this.retryMs);
  }

  /** Short code to compare out of band: same for everyone with the same key and the same view of the room. */
  fingerprint() {
    if (!this.cur) return null;
    const pubs = [[this.identity, this.pub], ...[...this.peers].filter(([, p]) => p.pub).map(([id, p]) => [id, p.pub])]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([id, pub]) => `${id}:${pub}`);
    const h = bytesToHex(sha256(utf8ToBytes(`rendex-e2ee-fp|${this.cur.epoch}|${this.cur.origin}|${bytesToHex(this.cur.key)}|${pubs.join(',')}`)));
    return h.slice(0, 20).match(/.{4}/g).join(' ');
  }

  /** Per-peer code (30 digits, 6 groups of 5) to read aloud with that one person; null until their pub is known. */
  pairCode(peer) {
    const p = this.peers.get(peer);
    if (!p?.pub) return null;
    const pair = [[this.identity, this.pub], [peer, p.pub]].sort((a, b) => (a[0] < b[0] ? -1 : 1)).flat();
    const h = sha256(utf8ToBytes(JSON.stringify(['rendex-e2ee-pair-v1', this.room, ...pair])));
    const v = new DataView(h.buffer, h.byteOffset);
    const groups = [];
    for (let i = 0; i < 24; i += 4) groups.push(String(v.getUint32(i) % 100000).padStart(5, '0'));
    return groups.join(' ');
  }

  /** identity -> pairCode for every peer in the room. */
  pairCodes() {
    return Object.fromEntries([...this.peers.keys()].map((id) => [id, this.pairCode(id)]));
  }

  emitFp() {
    const fp = this.fingerprint();
    if (fp !== this.lastFp) this.onFingerprint((this.lastFp = fp));
    const codes = this.pairCodes();
    const json = JSON.stringify(codes);
    if (json !== this.lastPairs) {
      this.lastPairs = json;
      this.onPeers(codes);
    }
  }
}
