// Saath Dekho relay: sends and receives room messages over several free public servers at once,
// so the app keeps working when one of them is blocked on a network.
//   - MQTT brokers over WebSocket (EMQX, HiveMQ): a tiny MQTT 3.1.1 client, QoS 0 only
//   - ntfy.sh (HTTP publish + EventSource)
// Every message gets an id; copies arriving from more than one server are dropped.
// Large messages are split into parts and joined again on arrival.
(function (root) {
  'use strict';

  const MQTT_SERVERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
  const NTFY = 'https://ntfy.sh/';
  const PART = 30000;            // characters per part for big messages (voice notes, call setup)
  const NTFY_MAX = 3500;         // ntfy turns bigger messages into files: send those only over MQTT

  const enc = new TextEncoder(), dec = new TextDecoder();
  const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

  function cat(parts) {
    let n = 0; parts.forEach(p => { n += p.length; });
    const out = new Uint8Array(n); let o = 0;
    parts.forEach(p => { out.set(p, o); o += p.length; });
    return out;
  }
  const u16 = n => Uint8Array.of(n >> 8, n & 255);
  const mstr = s => { const b = enc.encode(s); return cat([u16(b.length), b]); };
  function varint(n) { const o = []; do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; o.push(d); } while (n > 0); return Uint8Array.from(o); }
  const packet = (type, body) => cat([Uint8Array.of(type), varint(body.length), body]);

  // ---------- MQTT over WebSocket ----------
  function mqtt(url, topic, onText, onState) {
    let ws = null, ok = false, closed = false, ping = 0, retry = 1000, buf = new Uint8Array(0);
    const clientId = 'sd_' + rid();

    function connect() {
      if (closed) return;
      try { ws = new WebSocket(url, ['mqtt']); } catch (e) { return later(); }
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        // CONNECT: "MQTT", level 4, clean session, keep-alive 60 s
        ws.send(packet(0x10, cat([mstr('MQTT'), Uint8Array.of(4, 0x02, 0, 60), mstr(clientId)])));
      };
      ws.onmessage = ev => { buf = cat([buf, new Uint8Array(ev.data)]); drain(); };
      ws.onclose = () => { setOk(false); clearInterval(ping); later(); };
      ws.onerror = () => { try { ws.close(); } catch (e) {} };
    }
    function later() { if (!closed) { setTimeout(connect, retry); retry = Math.min(retry * 2, 20000); } }
    function setOk(v) { if (ok !== v) { ok = v; onState(); } }

    function drain() {
      for (;;) {
        if (buf.length < 2) return;
        let len = 0, mul = 1, i = 1, b;
        do { if (i >= buf.length) return; b = buf[i++]; len += (b & 127) * mul; mul *= 128; } while (b & 128);
        if (buf.length < i + len) return;
        const type = buf[0] >> 4, flags = buf[0] & 15, body = buf.subarray(i, i + len);
        buf = buf.slice(i + len);
        if (type === 2) {                                   // CONNACK
          if (body[1] !== 0) { ws.close(); return; }
          retry = 1000;
          ws.send(packet(0x82, cat([u16(1), mstr(topic), Uint8Array.of(0)])));   // SUBSCRIBE qos 0
          clearInterval(ping);
          ping = setInterval(() => { try { ws.send(Uint8Array.of(0xC0, 0)); } catch (e) {} }, 30000);
        } else if (type === 9) {                            // SUBACK
          setOk(true);
        } else if (type === 3) {                            // PUBLISH
          const tl = (body[0] << 8) | body[1];
          let p = 2 + tl;
          if ((flags >> 1) & 3) p += 2;                     // packet id when qos > 0
          try { onText(dec.decode(body.subarray(p))); } catch (e) {}
        }
      }
    }

    connect();
    return {
      name: url,
      get ok() { return ok; },
      maxLen: Infinity,
      publish(text) {
        if (!ok) return false;
        try { ws.send(packet(0x30, cat([mstr(topic), enc.encode(text)]))); return true; } catch (e) { return false; }
      },
      close() { closed = true; clearInterval(ping); try { ws && ws.close(); } catch (e) {} }
    };
  }

  // ---------- ntfy ----------
  function ntfy(base, topic, onText, onState) {
    let es = null, ok = false, closed = false;
    const setOk = v => { if (ok !== v) { ok = v; onState(); } };
    function connect() {
      if (closed || typeof EventSource === 'undefined') return;
      es = new EventSource(base + topic + '/sse');
      es.addEventListener('open', () => setOk(true));
      es.onerror = () => setOk(false);
      es.onmessage = ev => {
        try { const o = JSON.parse(ev.data); if (o.message && o.message.charAt(0) === '{') onText(o.message); } catch (e) {}
      };
    }
    connect();
    return {
      name: base,
      get ok() { return ok; },
      maxLen: NTFY_MAX,
      publish(text) {
        if (!ok) return false;
        fetch(base + topic, { method: 'POST', body: text }).catch(() => setOk(false));
        return true;
      },
      close() { closed = true; if (es) es.close(); }
    };
  }

  /**
   * join(room, onMessage(obj), onState(connectedCount, total)) -> { send(obj) -> bool, close(), count() }
   */
  function join(room, onMessage, onState) {
    const seen = new Map();              // message id -> time, to drop duplicates
    const parts = new Map();             // big message id -> { n, got: [] }
    let links = [];

    function onText(text) {
      let m;
      try { m = JSON.parse(text); } catch (e) { return; }
      if (!m || typeof m !== 'object' || typeof m.id !== 'string') return;
      if (seen.has(m.id)) return;
      seen.set(m.id, Date.now());
      if (seen.size > 800) { const cut = Date.now() - 600000; for (const [k, t] of seen) if (t < cut) seen.delete(k); }
      if (m.t === '_part') {
        const p = parts.get(m.pid) || { n: m.n, got: [] , at: Date.now() };
        p.got[m.i] = m.d; parts.set(m.pid, p);
        if (p.got.filter(x => typeof x === 'string').length === p.n) { parts.delete(m.pid); onText(p.got.join('')); }
        for (const [k, v] of parts) if (Date.now() - v.at > 120000) parts.delete(k);
        return;
      }
      onMessage(m);
    }
    const state = () => onState(links.filter(l => l.ok).length, links.length);

    links = MQTT_SERVERS.map(u => mqtt(u, 'saathdekho/v2/' + room, onText, state))
      .concat([ntfy(NTFY, 'saathdekho_v2_' + room, onText, state)]);

    function publishText(text) {
      let sent = false;
      links.forEach(l => { if (text.length <= l.maxLen && l.publish(text)) sent = true; });
      return sent;
    }

    return {
      send(obj) {
        obj.id = obj.id || rid();
        const text = JSON.stringify(obj);
        seen.set(obj.id, Date.now());
        if (text.length <= PART) return publishText(text);
        const pid = rid(), n = Math.ceil(text.length / PART);
        let ok = true;
        for (let i = 0; i < n; i++) ok = publishText(JSON.stringify({ t: '_part', id: pid + '.' + i, from: obj.from, pid, i, n, d: text.slice(i * PART, (i + 1) * PART) })) && ok;
        return ok;
      },
      count: () => links.filter(l => l.ok).length,
      close() { links.forEach(l => l.close()); links = []; }
    };
  }

  root.SDRelay = { join };
})(typeof window !== 'undefined' ? window : globalThis);
