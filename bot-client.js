// XENTED bot client — real outbound players that can join any IP:port
// Zero dependencies. Node 18+ or Bun.
//
// Usage:
//   node bot-client.js <IP:PORT> [nickPrefix] [count]
//
// Example:
//   node bot-client.js 66.33.22.230:26034 XBot 8

import net from 'node:net';

const args = process.argv.slice(2);
if (!args[0] || !args[0].includes(':')) {
  console.error('Usage: node bot-client.js <IP:PORT> [nickPrefix] [count]');
  process.exit(1);
}

const [host, portStr] = args[0].split(':');
const port = +portStr;
const nickPrefix = args[1] || 'XBot';
const count = Math.max(1, Math.min(30, +(args[2] || 1)));

const TAU = Math.PI * 2;

function wrap(a) {
  a %= TAU;
  return a < 0 ? a + TAU : a;
}

class Bot {
  constructor(id, nick) {
    this.id = id;
    this.nick = nick;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.joined = false;
    this.ang = Math.random() * TAU;
    this.wantAng = this.ang;
    this.boost = false;
    this.lastCmd = 0;
    this.alive = true;
  }

  connect() {
    this.sock = net.connect({ host, port }, () => {
      console.log(`[${this.nick}] connected`);
      this.sendFirst([0x63]);
    });

    this.sock.on('data', (chunk) => this.onData(chunk));
    this.sock.on('error', (e) => console.error(`[${this.nick}] error:`, e.message));
    this.sock.on('close', () => {
      console.log(`[${this.nick}] closed`);
      this.alive = false;
      setTimeout(() => {
        if (!this.alive) {
          this.alive = true;
          this.connect();
        }
      }, 2000 + Math.random() * 3000);
    });
  }

  sendFirst(payload) {
    const body = Buffer.from(payload);
    const h = Buffer.alloc(4);
    h.writeUInt32BE(body.length);
    this.sock.write(Buffer.concat([h, body]));
  }

  send(payload) {
    const body = Buffer.from(payload);
    const h = Buffer.alloc(2);
    h.writeUInt16BE(body.length);
    this.sock.write(Buffer.concat([h, body]));
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const len = this.buf.readUInt16BE(0);
      if (this.buf.length < 2 + len) break;
      const pkt = this.buf.subarray(2, 2 + len);
      this.buf = this.buf.subarray(2 + len);
      this.handle(pkt);
    }
  }

  handle(pkt) {
    if (!pkt.length) return;
    const c = pkt[0];

    if (c === 0x6b || c === 0x36) {
      this.send([0x63, ...pkt.slice(1, 9)]);
      this.doJoin();
      return;
    }

    if (c === 0x61) {
      this.joined = true;
      console.log(`[${this.nick}] joined`);
      this.loop();
      return;
    }

    if (c === 0x73 && pkt.length >= 4 && pkt[3] === 1) {
      console.log(`[${this.nick}] died`);
      this.joined = false;
      setTimeout(() => this.sock.destroy(), 500);
    }
  }

  doJoin() {
    const nick = Buffer.from(this.nick.slice(0, 24), 'latin1');
    const body = [
      0x73,
      0x00,
      0x00, 0x10,
      1 + (Math.random() * 20 | 0),
      nick.length,
      ...nick,
      0x00,
      255
    ];
    this.send(body);
  }

  decide() {
    this.wantAng = wrap(this.wantAng + (Math.random() - 0.5) * 0.15);
    if (Math.random() < 0.02) this.wantAng = wrap(this.wantAng + Math.PI);
    this.boost = Math.random() < 0.05;
  }

  loop() {
    if (!this.joined || !this.alive) return;
    this.decide();
    const now = Date.now();
    if (now - this.lastCmd > 55) {
      this.lastCmd = now;
      const c = Math.round(wrap(this.wantAng) / TAU * 251) % 251;
      this.send([c]);
      this.send([this.boost ? 253 : 254]);
    }
    setTimeout(() => this.loop(), 20);
  }
}

console.log(`Starting ${count} bot(s) → ${host}:${port}`);

for (let i = 0; i < count; i++) {
  const nick = count === 1 ? nickPrefix : `${nickPrefix}${i + 1}`;
  const bot = new Bot(i, nick);
  setTimeout(() => bot.connect(), i * 300);
}
