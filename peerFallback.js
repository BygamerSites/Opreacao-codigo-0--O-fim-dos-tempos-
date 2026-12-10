/* =====================================================================
   ROTA ALTERNATIVA DE CONEXÃO (sinalização por MQTT público + WebRTC)
   Usada junto com o PeerJS: quem abrir primeiro atende a sala. Serve para
   jogadores cujo navegador/rede bloqueia o servidor 0.peerjs.com.
   ===================================================================== */
(function () {
    'use strict';

    const BROKERS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'];
    const TOPIC = 'oc0fim/rtc/v1/';
    const RTC = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }] };
    const roomOf = id => { const m = /^(?:oc0fimdos|cobrafuma)-([A-Z]{4})$/.exec(String(id || '')); return m ? m[1] : null; };
    const warn = (...a) => { try { console.warn('[online]', ...a); } catch (e) { } };

    function Conn(peer, remote, dc) {
        this.peer = peer; this.remote = remote; this.dc = dc; this.open = false; this._h = {};
        const self = this;
        dc.onopen = () => { self.open = true; self._emit('open'); };
        dc.onclose = () => { self.open = false; self._emit('close'); };
        dc.onerror = () => { self._emit('error', { type: 'connection' }); };
        dc.onmessage = ev => { let d; try { d = JSON.parse(ev.data); } catch (e) { return; } self._emit('data', d); };
    }
    Conn.prototype.on = function (ev, cb) { (this._h[ev] = this._h[ev] || []).push(cb); return this; };
    Conn.prototype._emit = function (ev) {
        const a = [].slice.call(arguments, 1), l = this._h[ev] || [];
        for (let i = 0; i < l.length; i++) { try { l[i].apply(null, a); } catch (e) { console.error(e); } }
    };
    Conn.prototype.send = function (m) {
        if (!this.dc || this.dc.readyState !== 'open') return;
        try { this.dc.send(JSON.stringify(m)); } catch (e) { }
    };
    Conn.prototype.close = function () { try { this.dc && this.dc.close(); } catch (e) { } };

    function BridgePeer(id) {
        this.id = id; this.open = false; this.disconnected = false;
        this._h = {}; this._conns = {}; this._pc = {}; this._ice = {};
        this._topic = null; this._mqtt = null; this._dead = false;
    }
    BridgePeer.prototype.on = function (ev, cb) { (this._h[ev] = this._h[ev] || []).push(cb); return this; };
    BridgePeer.prototype._emit = function (ev) {
        const a = [].slice.call(arguments, 1), l = this._h[ev] || [];
        for (let i = 0; i < l.length; i++) { try { l[i].apply(null, a); } catch (e) { console.error(e); } }
    };

    BridgePeer.prototype.start = function () { this._broker(0); };

    BridgePeer.prototype._broker = function (i) {
        if (this._dead) return;
        if (i >= BROKERS.length) { warn('nenhum servidor alternativo respondeu'); this._emit('error', { type: 'network' }); return; }
        const self = this, url = BROKERS[i];
        let client;
        try {
            client = window.mqtt.connect(url, {
                clientId: 'cv' + Math.random().toString(16).slice(2, 10),
                clean: true, keepalive: 20, reconnectPeriod: 3000, connectTimeout: 8000, protocolVersion: 4
            });
        } catch (e) { return this._broker(i + 1); }
        this._mqtt = client;
        let settled = false;
        const next = () => {
            if (settled) return;
            settled = true; clearTimeout(to);
            try { client.end(true); } catch (e) { }
            if (self._mqtt === client) self._mqtt = null;
            self._broker(i + 1);
        };
        const to = setTimeout(next, 10000);
        client.on('connect', () => {
            if (settled) return;
            settled = true; clearTimeout(to);
            client.on('message', (t, payload) => self._msg(payload));
            const room = roomOf(self.id);
            if (room) self._sub(room);
            self.open = true;
            self._emit('open', self.id);
        });
        client.on('error', next);
        // O broker é usado apenas para sinalização. Se a sessão MQTT cair,
        // o WebRTC já estabelecido deve continuar intacto; mqtt.js reconecta
        // sozinho e a inscrição é refeita no próximo evento connect.
        client.on('close', () => {
            if (self._dead) return;
            self._topic = null;
        });
    };

    BridgePeer.prototype._sub = function (room) {
        if (!this._mqtt || this._topic === TOPIC + room) return;
        this._topic = TOPIC + room;
        try { this._mqtt.subscribe(this._topic, { qos: 0 }); } catch (e) { }
    };
    BridgePeer.prototype._send = function (m) {
        if (!this._mqtt || !this._topic) return;
        try { this._mqtt.publish(this._topic, JSON.stringify(m), { qos: 0 }); } catch (e) { }
    };

    BridgePeer.prototype.connect = function (remote) {
        const room = roomOf(remote);
        if (!room) throw new Error('sala invalida');
        this._sub(room);
        const pc = this._makePc(remote, room, true);
        const conn = this._conns[remote];
        const self = this;
        const offer = () => { if (!conn.open && pc.signalingState !== 'closed') self._send({ k: 'offer', f: self.id, t: remote, d: pc.localDescription }); };
        const iv = setInterval(offer, 2500);
        const end = setTimeout(() => {
            clearInterval(iv);
            if (!conn.open) self._emit('error', { type: 'peer-unavailable' });
        }, 16000);
        conn.on('open', () => { clearInterval(iv); clearTimeout(end); });
        return conn;
    };

    BridgePeer.prototype._makePc = function (remote, room, initiator) {
        const self = this;
        const pc = new RTCPeerConnection(RTC);
        this._pc[remote] = pc;
        pc.onicecandidate = e => { if (e.candidate) self._send({ k: 'ice', f: self.id, t: remote, d: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate }); };
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
                const c = self._conns[remote];
                if (c && c.open) { c.open = false; c._emit('close'); }
            }
        };
        if (initiator) {
            const dc = pc.createDataChannel('data', { ordered: true });
            this._conns[remote] = new Conn(this, remote, dc);
            pc.createOffer().then(o => pc.setLocalDescription(o)).then(() => {
                self._send({ k: 'offer', f: self.id, t: remote, d: pc.localDescription });
            }).catch(e => warn('oferta falhou', e));
        } else {
            pc.ondatachannel = ev => {
                const c = new Conn(self, remote, ev.channel);
                self._conns[remote] = c;
                c.on('open', () => self._emit('connection', c));
                c.on('close', () => { delete self._conns[remote]; });
            };
        }
        return pc;
    };

    BridgePeer.prototype._flush = function (remote, pc) {
        const q = this._ice[remote] || [];
        delete this._ice[remote];
        q.forEach(c => pc.addIceCandidate(c).catch(() => { }));
    };

    BridgePeer.prototype._msg = function (payload) {
        let m;
        try { m = JSON.parse(payload.toString()); } catch (e) { return; }
        if (!m || m.t !== this.id || m.f === this.id) return;
        const self = this;
        const remote = m.f;

        if (m.k === 'offer') {
            if (this._conns[remote]) return;
            let pc = this._pc[remote];
            if (!pc) pc = this._makePc(remote, roomOf(remote) || (this._topic || '').slice(TOPIC.length), false);
            pc.setRemoteDescription(new RTCSessionDescription(m.d)).then(() => {
                self._flush(remote, pc);
                return pc.createAnswer();
            }).then(a => pc.setLocalDescription(a)).then(() => {
                self._send({ k: 'answer', f: self.id, t: remote, d: pc.localDescription });
            }).catch(e => warn('resposta falhou', e));
            return;
        }
        if (m.k === 'answer') {
            const pc = this._pc[remote];
            if (!pc) return;
            pc.setRemoteDescription(new RTCSessionDescription(m.d)).then(() => self._flush(remote, pc)).catch(() => { });
            return;
        }
        if (m.k === 'ice') {
            const pc = this._pc[remote];
            if (!pc) return;
            const cand = new RTCIceCandidate(m.d);
            if (pc.remoteDescription && pc.remoteDescription.type) pc.addIceCandidate(cand).catch(() => { });
            else (this._ice[remote] = this._ice[remote] || []).push(cand);
        }
    };

    BridgePeer.prototype.destroy = function () {
        this._dead = true;
        const self = this;
        Object.keys(this._conns).forEach(k => { try { self._conns[k].close(); } catch (e) { } });
        Object.keys(this._pc).forEach(k => { try { self._pc[k].close(); } catch (e) { } });
        this._conns = {}; this._pc = {}; this._ice = {};
        if (this._mqtt) { try { this._mqtt.end(true); } catch (e) { } this._mqtt = null; }
        this.open = false;
    };

    /* ---------------- Peer inteligente: usa as duas rotas ---------------- */
    function SmartPeer(id) {
        this.id = id; this.open = false; this.disconnected = false;
        this._h = {}; this._pj = null; this._br = null; this._pjOk = false; this._brOk = false;
        this._err = null; this._dead = false;
        const self = this;

        // Rota 1: PeerJS
        try {
            const pj = new Peer(id);
            this._pj = pj;
            pj.on('open', () => { if (self._dead) return; self._pjOk = true; if (!self.open) { self.open = true; self._emit('open', id); } });
            pj.on('connection', c => { if (!self._dead) self._emit('connection', c); });
            pj.on('disconnected', () => { self.disconnected = true; self._emit('disconnected'); });
            pj.on('error', e => {
                const t = e && e.type;
                if (t === 'unavailable-id') { self._fatal({ type: t }); return; }
                if (!self._pjOk && !self._dead) { warn('PeerJS indisponível (' + t + ')'); self._pj = null; try { pj.destroy(); } catch (_) { } self._check(); return; }
                self._emit('error', e);
            });
        } catch (e) { this._pj = null; }

        // Rota 2: sinalização alternativa
        if (window.mqtt) {
            try {
                const br = new BridgePeer(id);
                this._br = br;
                br.on('open', () => { if (self._dead) return; self._brOk = true; if (!self.open) { self.open = true; self._emit('open', id); } });
                br.on('connection', c => { if (!self._dead) self._emit('connection', c); });
                br.on('disconnected', () => { self.disconnected = true; self._emit('disconnected'); });
                br.on('error', e => { if (!self._brOk && !self._dead) { warn('rota alternativa indisponível'); self._br = null; self._check(); return; } self._emit('error', e); });
                br.start();
            } catch (e) { this._br = null; }
        }
        setTimeout(() => this._check(true), 12000);
    }
    SmartPeer.prototype.on = function (ev, cb) { (this._h[ev] = this._h[ev] || []).push(cb); return this; };
    SmartPeer.prototype._emit = function (ev) {
        const a = [].slice.call(arguments, 1), l = this._h[ev] || [];
        for (let i = 0; i < l.length; i++) { try { l[i].apply(null, a); } catch (e) { console.error(e); } }
    };
    SmartPeer.prototype._fatal = function (e) {
        if (this._dead) return;
        this._dead = true;
        try { this._pj && this._pj.destroy(); } catch (_) { }
        try { this._br && this._br.destroy(); } catch (_) { }
        this._emit('error', e);
    };
    SmartPeer.prototype._check = function (timeout) {
        if (this._dead || this.open) return;
        if (!this._pj && !this._br) { this._fatal({ type: 'network' }); return; }
        if (timeout && !this.open) { warn('nenhuma rota abriu'); this._fatal({ type: 'network' }); }
    };

    SmartPeer.prototype.connect = function (remote, opts) {
        const self = this;
        const outer = {
            open: false, _inner: null, _closed: false, _h: {},
            on(ev, cb) { (this._h[ev] = this._h[ev] || []).push(cb); return this; },
            _emit(ev) { const a = [].slice.call(arguments, 1), l = this._h[ev] || []; for (let i = 0; i < l.length; i++) { try { l[i].apply(null, a); } catch (e) { console.error(e); } } },
            send(m) { if (this._inner) this._inner.send(m); },
            close() { this._closed = true; this._list.forEach(c => { try { c.close(); } catch (e) { } }); }
        };
        const mk = impl => { try { return impl ? impl.connect(remote, opts) : null; } catch (e) { return null; } };
        outer._list = [mk(this._pj), mk(this._br)].filter(Boolean);
        if (!outer._list.length) { setTimeout(() => outer._emit('error', { type: 'peer-unavailable' }), 0); return outer; }
        outer._list.forEach(c => {
            c.on('open', () => {
                if (outer._closed) { try { c.close(); } catch (e) { } return; }
                if (outer._inner) { try { c.close(); } catch (e) { } return; }
                outer._inner = c; outer.open = true;
                outer._list.forEach(o => { if (o !== c) { try { o.close(); } catch (e) { } } });
                outer._emit('open');
            });
            c.on('data', d => outer._emit('data', d));
            c.on('close', () => { if (outer._inner === c) { outer.open = false; outer._emit('close'); } });
            c.on('error', e => { if (outer._inner === c) outer._emit('error', e); });
        });
        return outer;
    };

    SmartPeer.prototype.destroy = function () {
        this._dead = true;
        try { this._pj && this._pj.destroy(); } catch (e) { }
        try { this._br && this._br.destroy(); } catch (e) { }
        this._pj = null; this._br = null; this.open = false;
    };

    window.makeSmartPeer = function (id) { return new SmartPeer(id); };
})();
