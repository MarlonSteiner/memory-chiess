// Online rooms. Phones talk through a free public MQTT relay, so the game needs no server of its own.
// The relay keeps the latest room state, which is what lets a phone rejoin after locking or reloading.
// Anyone on the relay can wipe or replace that saved copy, so the host also sends it again (see republish).
// Everything is encrypted with a long secret that the accounts server hands only to signed-in players who
// know the room code, so the relay (and anyone listening to it) only sees scrambled bytes under a random name.
const Net = (() => {
  const BROKER = 'wss://broker.hivemq.com:8884/mqtt';
  const ROOM_LIFETIME = 24 * 60 * 60;
  const MAX_BYTES = 16 * 1024; // a real room message is a few kilobytes
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  async function loadClient() {
    if (window.mqtt) return;
    await new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = 'vendor/mqtt.min.js';
      s.onload = ok;
      s.onerror = () => fail(new Error('relay client failed to load'));
      document.head.append(s);
    });
  }

  const sha = (text) => crypto.subtle.digest('SHA-256', enc.encode(text));
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

  // Each phone signs what it sends with its own key; signer.verify checks a message against the sender's key,
  // which the accounts server vouches for. So nobody in a room can speak in someone else's name.
  // A phone keeps one signing key per room (in IndexedDB, where the private half can't be read out), so a
  // reload doesn't need a new key and the room's saved state stays checkable.
  // Never hangs: anything that goes wrong, or takes over 2 seconds, ends in a rejection, and then a fresh key is used.
  const keyStore = (mode, run) => new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('key store timed out')), 2000);
    try {
      const req = indexedDB.open('memory-chiess-keys', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('rooms');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction('rooms', mode);
          let r;
          tx.oncomplete = () => { resolve(r?.result); db.close(); };
          tx.onerror = tx.onabort = () => { reject(tx.error ?? new Error('key store failed')); db.close(); };
          r = run(tx.objectStore('rooms'));
        } catch (e) { reject(e); db.close(); }
      };
    } catch (e) { reject(e); }
  });
  const savedPair = (code) => (code ? keyStore('readonly', (st) => st.get(code)).catch(() => null) : Promise.resolve(null));
  async function keepPair(code, pair) {
    await keyStore('readwrite', (st) => {
      st.put({ pair, at: Date.now() }, code);
      // Rooms last a day; keys of older rooms go.
      const all = st.openCursor();
      all.onsuccess = () => { const c = all.result; if (!c) return; if (Date.now() - (c.value?.at ?? 0) > 2 * 86400000) c.delete(); c.continue(); };
    }).catch(() => {});
  }

  async function signer(code, keyOf) {
    const pair = (await savedPair(code))?.pair ?? await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pub = b64(await crypto.subtle.exportKey('raw', pair.publicKey));
    const ALG = { name: 'ECDSA', hash: 'SHA-256' };
    let keys = {};
    let fetched = 0;
    let useless = 0; // when a fresh copy of the keys last failed to check a message
    const load = async () => { fetched = Date.now(); keys = (await keyOf().catch(() => null)) || keys; };
    const imported = new Map();
    const keyFor = async (raw) => {
      if (!imported.has(raw)) imported.set(raw, crypto.subtle.importKey('raw', unb64(raw), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']));
      return imported.get(raw);
    };
    const check = async (who, data, sig) => {
      for (const raw of Object.hasOwn(keys, who) ? [].concat(keys[who]) : []) {
        try { if (await crypto.subtle.verify(ALG, await keyFor(raw), unb64(sig), data)) return true; } catch {}
      }
      return false;
    };
    return {
      pub,
      keep: (room) => keepPair(room, pair),
      sign: async (data) => b64(await crypto.subtle.sign(ALG, pair.privateKey, data)),
      async verify(who, data, sig) {
        if (typeof who !== 'string' || typeof sig !== 'string' || sig.length > 200) return false;
        if (await check(who, data, sig)) return true;
        // A new player, or one who came back with a new key: ask the server again, at most every 2 seconds.
        // Messages are handled one at a time, so this waits instead of dropping the message, but only while
        // fresh keys help: right after they didn't, a badly signed message is dropped at once, so a flood of
        // them can't hold up the room.
        if (Date.now() - useless < 2000) return false;
        const left = 2000 - (Date.now() - fetched);
        if (left > 0) await new Promise((r) => setTimeout(r, left));
        await load();
        if (await check(who, data, sig)) return true;
        useless = Date.now();
        return false;
      },
    };
  }

  async function open(secret, handlers, sig) {
    if (typeof secret !== 'string' || secret.length < 40) throw new Error('no room secret');
    await loadClient();
    const key = await crypto.subtle.importKey('raw', await sha(`memory-chiess:key:${secret}`), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const base = `memory-chiess/v2/${hex(await sha(`memory-chiess:topic:${secret}`))}`;
    const STATE = `${base}/state`, ASK = `${base}/ask`;

    let client = null;
    let closed = false;
    let hiddenAt = 0;
    let inbox = Promise.resolve(); // decrypting is async; this keeps messages in arrival order
    // The latest state this phone sent, until the relay sends it back. A reconnect sends it again in case it was lost.
    let last = null;
    // The newest state this phone sent or took, as sent, so it can go out again unchanged (still signed by its sender).
    let current = null;
    let currentSeq = 0;
    let upAt = 0; // when the connection last came up
    let againAt = 0; // when the state last went out again
    let unread = 0; // messages still being checked; one of them may be newer than current
    const RETAIN = { qos: 1, retain: true, properties: { messageExpiryInterval: ROOM_LIFETIME } };

    async function seal(obj) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const d = JSON.stringify(obj);
      const signed = JSON.stringify({ d, s: await sig.sign(enc.encode(d)) });
      const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(signed));
      const out = new Uint8Array(12 + body.byteLength);
      out.set(iv);
      out.set(new Uint8Array(body), 12);
      return out;
    }

    // Gives the message, or null when it isn't signed by the player it names.
    async function unseal(bytes, topic) {
      const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
      const { d, s } = JSON.parse(dec.decode(data));
      if (typeof d !== 'string') return null;
      const msg = JSON.parse(d);
      const who = topic === STATE ? msg?.by : msg?.id;
      return await sig.verify(who, enc.encode(d), s) ? msg : null;
    }

    // Sealing is async, so two quick sends can finish out of order: only a newer state replaces current.
    function keep(bytes, seq) {
      if (seq < currentSeq) return;
      current = bytes;
      currentSeq = seq;
    }

    function connect() {
      const c = mqtt.connect(BROKER, { protocolVersion: 5, clean: true, keepalive: 20, reconnectPeriod: 1500, connectTimeout: 8000, resubscribe: false });
      client = c;
      c.on('connect', () => {
        upAt = Date.now();
        c.subscribe([STATE, ASK], { qos: 1 });
        handlers.onStatus(true);
        // A move that may not have gone out goes again, unless the room's latest state (it arrives first) is as new.
        if (last) setTimeout(() => { if (last && c === client && c.connected && !closed) c.publish(STATE, last.bytes, RETAIN); }, 1500);
      });
      c.on('close', () => { if (c === client && !closed) handlers.onStatus(false); });
      c.on('error', () => {});
      c.on('message', (topic, payload) => {
        const bytes = new Uint8Array(payload);
        if (bytes.length < 29 || bytes.length > MAX_BYTES) return;
        unread++;
        inbox = inbox.then(async () => {
          let msg;
          try { msg = await unseal(bytes, topic); } catch { return; } // not from this room
          if (closed || !msg) return;
          if (topic === STATE && last && msg.seq >= last.seq) last = null; // it got through, or something newer did
          if (topic === STATE) { if (handlers.onState(msg) !== false) keep(bytes, msg.seq); } // false: the game didn't take it
          else handlers.onAsk(msg);
        }).catch(console.error).finally(() => { unread--; }); // a broken message mustn't stop the ones after it
      });
    }

    // iPhones freeze sockets in the background, and a frozen one can still look open. Start fresh on return.
    function onVisibility() {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt > 3000) {
        const old = client;
        connect();
        old.end(true);
      }
      hiddenAt = 0;
    }
    document.addEventListener('visibilitychange', onVisibility);
    // Losing the internet is shown at once instead of after the relay's half-minute check.
    const onOffline = () => handlers.onStatus(false);
    const onOnline = () => { const old = client; connect(); old.end(true); };
    addEventListener('offline', onOffline);
    addEventListener('online', onOnline);

    connect();

    return {
      async state(obj) {
        const bytes = await seal(obj);
        last = { bytes, seq: obj.seq };
        keep(bytes, obj.seq);
        client.publish(STATE, bytes, RETAIN);
      },
      // Sends the room's newest state again, as the relay's saved copy. At most once a second, and only once
      // the connection has been up long enough for the newest state to have arrived and nothing is still
      // being checked, so an old one can't go out over a newer one.
      republish() {
        if (!current || closed || unread || !client.connected || Date.now() - upAt < 3000 || Date.now() - againAt < 1000) return;
        againAt = Date.now();
        client.publish(STATE, current, RETAIN);
      },
      async ask(obj) {
        client.publish(ASK, await seal(obj), { qos: 0 });
      },
      close() {
        closed = true;
        document.removeEventListener('visibilitychange', onVisibility);
        removeEventListener('offline', onOffline);
        removeEventListener('online', onOnline);
        client.end(false);
      },
    };
  }

  return { open, signer };
})();
