// Mzika synced listening: a tiny relay between one host and its listeners.
//
//   wss://<worker>/room/<CODE>?role=host|guest
//
// One Durable Object per room code. The host's messages go to every listener
// (JSON with a "to" field only to that listener); a listener's messages go to the
// host only, tagged with "from". Song bytes are binary frames from the host.
// Nothing is stored: when the host leaves, the room is gone.
import { DurableObject } from 'cloudflare:workers';

const MAX_GUESTS = 8;
const CODE = /^\/room\/([A-Z0-9]{4,8})$/;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/') return new Response('Mzika sync server is running.\n');
    const m = url.pathname.match(CODE);
    if (!m) return new Response('Not found', { status: 404 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(req);
  },
};

export class Room extends DurableObject {
  live(tag) { return this.ctx.getWebSockets(tag).filter((w) => !(w.deserializeAttachment() || {}).refused); }
  host() { return this.live('host')[0]; }
  guests() { return this.live('guest'); }

  async fetch(req) {
    const role = new URL(req.url).searchParams.get('role') === 'host' ? 'host' : 'guest';
    const [client, server] = Object.values(new WebSocketPair());
    const id = crypto.randomUUID().slice(0, 8);
    this.ctx.acceptWebSocket(server, [role, id]);
    server.serializeAttachment({ role, id });

    const refuse = (msg) => {
      server.serializeAttachment({ role, id, refused: true });
      server.send(JSON.stringify({ t: 'error', msg })); // the app hangs up when it reads this
    };
    const host = this.host();
    if (role === 'host' && this.live('host').length > 1) refuse('THAT ROOM CODE IS TAKEN');
    else if (role === 'guest' && !host) refuse('NO ROOM WITH THAT CODE');
    else if (role === 'guest' && this.guests().length > MAX_GUESTS) refuse('ROOM IS FULL');
    else {
      server.send(JSON.stringify({ t: 'hello', id, role }));
      if (role === 'guest') host.send(JSON.stringify({ t: 'join', from: id, n: this.guests().length }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, msg) {
    const { role, id } = ws.deserializeAttachment() || {};
    if (role === 'host') {
      if (typeof msg !== 'string') { // song bytes: to every listener
        for (const g of this.guests()) safeSend(g, msg);
        return;
      }
      let to = null;
      try { to = JSON.parse(msg).to || null; } catch { return; }
      for (const g of to ? this.ctx.getWebSockets(to) : this.guests()) safeSend(g, msg);
    } else if (role === 'guest') {
      if (typeof msg !== 'string' || msg.length > 4096) return;
      let data;
      try { data = JSON.parse(msg); } catch { return; }
      const host = this.host();
      if (host) safeSend(host, JSON.stringify({ ...data, from: id }));
    }
  }

  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }

  gone(ws) {
    const { role, id, refused } = ws.deserializeAttachment() || {};
    try { ws.close(1000, 'bye'); } catch { /* already closed */ }
    if (refused) return;
    if (role === 'host') {
      for (const g of this.guests()) { safeSend(g, JSON.stringify({ t: 'end' })); try { g.close(1000, 'host left'); } catch { /* */ } }
    } else if (role === 'guest') {
      const host = this.host();
      const n = this.guests().filter((g) => g !== ws).length;
      if (host) safeSend(host, JSON.stringify({ t: 'leave', from: id, n }));
    }
  }
}

function safeSend(ws, msg) {
  try { ws.send(msg); } catch { /* socket is closing */ }
}
