// Adapts Cloudflare's TCP sockets (cloudflare:sockets) to the small part of the Node
// socket API that Inbox Hub's IMAP and SMTP clients use: on/once, write, destroy,
// setTimeout, and an `upgrade` call for SMTP STARTTLS.

export class CfSocket {
  constructor(socket) {
    this.socket = socket;
    this.listeners = {};
    this.destroyed = false;
    this.upgraded = false;
    this.writer = socket.writable.getWriter();
    this.reader = socket.readable.getReader();
    queueMicrotask(() => this.pump());
  }

  on(event, fn) { (this.listeners[event] ??= []).push(fn); return this; }
  once(event, fn) { const wrap = (...a) => { this.off(event, wrap); fn(...a); }; return this.on(event, wrap); }
  off(event, fn) { this.listeners[event] = (this.listeners[event] ?? []).filter((f) => f !== fn); return this; }
  emit(event, ...args) { for (const fn of [...(this.listeners[event] ?? [])]) fn(...args); }

  async pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.touch();
        this.emit('data', Buffer.from(value));
      }
    } catch (error) {
      if (!this.destroyed && !this.upgraded) this.emit('error', error);
    } finally {
      if (!this.destroyed && !this.upgraded) { this.destroyed = true; clearTimeout(this.timer); this.emit('close'); }
    }
  }

  write(data) {
    this.touch();
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
    this.writer.write(bytes).catch((error) => { if (!this.destroyed) this.emit('error', error); });
    return true;
  }

  // Node's socket timeout is an idle timeout; restart it on every read or write.
  setTimeout(ms, fn) { this.idleMs = ms; this.onIdle = fn; this.touch(); }
  touch() {
    if (!this.idleMs) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.onIdle?.(), this.idleMs);
  }

  destroy(error) {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.timer);
    if (error) this.emit('error', error);
    try { this.socket.close(); } catch { /* already closed */ }
  }

  // STARTTLS: hand the connection to TLS and return the new wrapped socket.
  startTls() {
    this.upgraded = true;
    clearTimeout(this.timer);
    try { this.reader.releaseLock(); } catch { /* pending read is cancelled */ }
    try { this.writer.releaseLock(); } catch { /* nothing pending */ }
    const next = new CfSocket(this.socket.startTls());
    if (this.idleMs) next.setTimeout(this.idleMs, () => next.destroy(new Error('Connection timed out')));
    return next;
  }
}

// connect(options) as Inbox Hub calls it: { host, port, servername } for a new
// connection, or { socket, upgrade: true } to switch an SMTP connection to TLS.
export function createConnect(cfConnect) {
  return (options) => {
    if (options.upgrade) return options.socket.startTls();
    const plainFirst = [25, 143, 587].includes(Number(options.port));
    return new CfSocket(cfConnect({ hostname: options.host, port: Number(options.port) }, { secureTransport: plainFirst ? 'starttls' : 'on', allowHalfOpen: false }));
  };
}
