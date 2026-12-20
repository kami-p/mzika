// Mzika synced listening: a tiny relay between the people in a room.
//
//   wss://<worker>/room/<CODE>?role=host   create a room
//   wss://<worker>/room/<CODE>?role=guest  join one
//
// One Durable Object per room code. Every message goes to everyone else in the room
// (JSON with a "to" field only to that member), JSON tagged with the sender's "from".
// Song bytes are binary frames. Nothing is stored: when the last person leaves,
// the room is gone. Who is the DJ is worked out by the apps themselves.
import { DurableObject } from 'cloudflare:workers';

const MAX_MEMBERS = 9;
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
  live() { return this.ctx.getWebSockets().filter((w) => !(w.deserializeAttachment() || {}).refused); }
  others(ws) { return this.live().filter((w) => w !== ws); }

  async fetch(req) {
    const create = new URL(req.url).searchParams.get('role') === 'host';
    const [client, server] = Object.values(new WebSocketPair());
    const id = crypto.randomUUID().slice(0, 8);
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id });

    const others = this.others(server);
    const refuse = (msg) => {
      server.serializeAttachment({ id, refused: true });
      server.send(JSON.stringify({ t: 'error', msg })); // the app hangs up when it reads this
    };
    if (create && others.length) refuse('THAT ROOM CODE IS TAKEN');
    else if (!create && !others.length) refuse('NO ROOM WITH THAT CODE');
    else if (others.length >= MAX_MEMBERS) refuse('ROOM IS FULL');
    else {
      const n = others.length + 1;
      server.send(JSON.stringify({ t: 'hello', id, n }));
      for (const o of others) safeSend(o, JSON.stringify({ t: 'join', from: id, n }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, msg) {
    const { id, refused } = ws.deserializeAttachment() || {};
    if (refused || !id) return;
    if (typeof msg !== 'string') { // song bytes
      for (const o of this.others(ws)) safeSend(o, msg);
      return;
    }
    if (msg.length > 8192) return;
    let data;
    try { data = JSON.parse(msg); } catch { return; }
    const out = JSON.stringify({ ...data, from: id });
    const targets = data.to ? this.ctx.getWebSockets(String(data.to)) : this.others(ws);
    for (const t of targets) if (t !== ws) safeSend(t, out);
  }

  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }

  gone(ws) {
    const { id, refused } = ws.deserializeAttachment() || {};
    try { ws.close(1000, 'bye'); } catch { /* already closed */ }
    if (refused) return;
    const others = this.others(ws);
    for (const o of others) safeSend(o, JSON.stringify({ t: 'leave', from: id, n: others.length }));
  }
}

function safeSend(ws, msg) {
  try { ws.send(msg); } catch { /* socket is closing */ }
}
