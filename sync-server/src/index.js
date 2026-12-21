// Mzika synced listening: a tiny relay between the people in a room (protocol 2).
//
//   wss://<worker>/room/<CODE>?role=host   create a room (you become its host)
//   wss://<worker>/room/<CODE>?role=guest  join one
//
// One Durable Object per room code. The host owns the room: it plays the music and
// gives the others permissions (co-admin, add songs, play/seek, skip, fx). The relay
// checks those permissions itself, so a modified app can't get around them.
// Everyone gets a "roster" { owner, roles } whenever someone joins, leaves or has their
// permissions changed. If the host leaves, the oldest co-admin (or else the oldest member)
// takes over. Nothing is stored: when the last person leaves, the room is gone.
// Member info lives in each socket's attachment, so it survives the object hibernating.
import { DurableObject } from 'cloudflare:workers';

const PROTOCOL = 2;
const MAX_MEMBERS = 9;
const CODE = /^\/room\/([A-Z0-9]{4,8})$/;
const RIGHTS = ['co', 'add', 'playback', 'skip', 'fx'];
// Messages only the host may send.
const HOST_ONLY = new Set(['state', 'queue', 'file', 'fetch', 'role']);
// Messages that go to the host only, never to everyone.
const TO_HOST = new Set(['submit', 'upload']);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/') return new Response(`Mzika sync server is running (protocol ${PROTOCOL}).\n`);
    const m = url.pathname.match(CODE);
    if (!m) return new Response('Not found', { status: 404 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(req);
  },
};

const info = (ws) => ws.deserializeAttachment() || {};
const rightFor = (action) => action === 'fx' ? 'fx' : ['next', 'prev'].includes(action) ? 'skip' : 'playback';

export class Room extends DurableObject {
  members() {
    return this.ctx.getWebSockets().filter((w) => { const a = info(w); return a.id && !a.refused && !a.gone; });
  }
  ownerSocket() { return this.members().find((w) => info(w).owner); }

  // Each member's rights; the host's entry is empty (the host can do everything).
  roster() {
    const roles = {};
    let owner = null;
    for (const w of this.members()) {
      const a = info(w);
      roles[a.id] = a.owner ? {} : { ...a.roles };
      if (a.owner) owner = a.id;
    }
    return { t: 'roster', owner, roles };
  }
  broadcastRoster() {
    const msg = JSON.stringify(this.roster());
    for (const w of this.members()) safeSend(w, msg);
  }

  // Can this member do `key`? The host and co-admins can do everything.
  can(a, key) { return !!a.owner || !!a.roles?.co || !!a.roles?.[key]; }

  async fetch(req) {
    const create = new URL(req.url).searchParams.get('role') === 'host';
    const [client, server] = Object.values(new WebSocketPair());
    const id = crypto.randomUUID().slice(0, 8);
    this.ctx.acceptWebSocket(server, [id]);

    const others = this.members().filter((w) => w !== server);
    const refuse = (msg) => {
      server.serializeAttachment({ id, refused: true });
      server.send(JSON.stringify({ t: 'error', msg })); // the app hangs up when it reads this
    };
    if (create && others.length) refuse('THAT ROOM CODE IS TAKEN');
    else if (!create && !others.length) refuse('NO ROOM WITH THAT CODE');
    else if (others.length >= MAX_MEMBERS) refuse('ROOM IS FULL');
    else {
      const joined = Math.max(0, ...others.map((w) => info(w).joined || 0)) + 1;
      server.serializeAttachment({ id, joined, owner: create, roles: {} });
      server.send(JSON.stringify({ t: 'hello', id, n: others.length + 1, protocol: PROTOCOL }));
      this.broadcastRoster();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, msg) {
    const a = info(ws);
    if (a.refused || a.gone || !a.id) return;

    if (typeof msg !== 'string') { // song bytes
      if (a.owner) { for (const o of this.members()) if (o !== ws) safeSend(o, msg); }
      else if (this.can(a, 'add')) { // a shared song, for the host: stamped with the sender's 8-char id
        const h = this.ownerSocket();
        if (!h) return;
        const body = new Uint8Array(msg);
        const out = new Uint8Array(8 + body.byteLength);
        out.set(new TextEncoder().encode(a.id.padEnd(8).slice(0, 8)));
        out.set(body, 8);
        safeSend(h, out.buffer);
      }
      return;
    }
    if (msg.length > 65536) return;
    let data;
    try { data = JSON.parse(msg); } catch { return; }
    if (!data || typeof data !== 'object' || typeof data.t !== 'string') return;

    if (HOST_ONLY.has(data.t) && !a.owner) return;
    if (data.t === 'role') return this.setRole(data);
    if (data.t === 'cmd' && !this.can(a, rightFor(data.action))) return;
    if (data.t === 'submit' && !(this.can(a, 'add') && (data.mode !== 'play' || (this.can(a, 'playback') && this.can(a, 'skip'))))) return;
    if (data.t === 'upload' && !this.can(a, 'add')) return;

    const out = JSON.stringify({ ...data, from: a.id });
    let targets;
    if (TO_HOST.has(data.t)) { const h = this.ownerSocket(); targets = h ? [h] : []; }
    else if (data.to) targets = this.members().filter((w) => info(w).id === String(data.to));
    else targets = this.members();
    for (const t of targets) if (t !== ws) safeSend(t, out);
  }

  setRole({ to, key, enabled }) {
    if (!RIGHTS.includes(key)) return;
    const target = this.members().find((w) => info(w).id === String(to));
    if (!target) return;
    const t = info(target);
    if (t.owner) return;
    t.roles = { ...t.roles, [key]: !!enabled };
    target.serializeAttachment(t);
    this.broadcastRoster();
  }

  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }

  gone(ws) {
    const a = info(ws);
    try { ws.close(1000, 'bye'); } catch { /* already closed */ }
    if (a.refused || a.gone || !a.id) return;
    ws.serializeAttachment({ ...a, gone: true, owner: false });
    const rest = this.members();
    if (!rest.length) return;
    if (a.owner) { // hand the room to the oldest co-admin, or else the oldest member
      const byAge = rest.slice().sort((x, y) => (info(x).joined || 0) - (info(y).joined || 0));
      const next = byAge.find((w) => info(w).roles?.co) || byAge[0];
      next.serializeAttachment({ ...info(next), owner: true, roles: {} });
    }
    this.broadcastRoster();
  }
}

function safeSend(ws, msg) {
  try { ws.send(msg); } catch { /* socket is closing */ }
}
