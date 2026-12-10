/* =====================================================================
   OPERAÇÃO 0 · FIM DOS TEMPOS — MODO LAN (CONTRA BR)
   Salas de até 10 jogadores com código de 4 letras (P2P via WebRTC).
   O HOST é autoritativo: vida, mortes, abates, gás e fim de partida.
   ===================================================================== */
(function () {
    'use strict';

    const $l = id => document.getElementById(id);
    const LS = 'oc0lan';
    const PREFIX = 'oc0fimdos-';
    const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const PC = ['#22c55e', '#38bdf8', '#f59e0b', '#ec4899', '#a855f7', '#14b8a6', '#f43f5e', '#eab308', '#06b6d4', '#f97316'];
    const PUBLIC_TOPIC = 'oc0fim/public/v1';
    const MODES = { br: 'BR · salto individual', ffa: 'MATA-MATA · 5 MIN', bomb: 'PLANTAR BOMBA · 3 ROUNDS', zombie: 'ZUMBI ONLINE' };
    let publicMqtt = null, publicTimer = 0, publicBeat = 0, publicSeekId = '', publicSeekers = new Set();

    const NET = window.NET = {
        on: false,          // conectado a uma sala
        active: false,      // partida em andamento
        role: '',           // 'host' | 'client'
        code: '', name: '', me: 1,
        roster: [],         // [{id,name,host}]
        st: {},             // id -> {hp,dead,kills,vest,helm,last}
        peer: null, hostConn: null, conns: new Map(),
        remotes: new Map(),
        seed: 0, map: 'mexico',
        started: false, over: false, menu: false,
        lastSend: 0, lastRelay: 0, lastGas: 0, gasT: 0, hpMe: 100,
        gas: null, ping: 0, busy: false, mode: 'br', loadouts: {}, teams: {}, elapsed: 0, round: 1, scores: { a: 0, b: 0 }, bomb: null
    };

    /* ---------------- utilidades ---------------- */
    const now = () => performance.now();
    const r2 = v => Math.round(v * 100) / 100;
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const cleanName = n => (String(n || '').replace(/[<>&"'`]/g, '').trim().slice(0, 14) || 'JOGADOR').toUpperCase();

    function mulberry32(a) {
        return function () {
            a |= 0; a = a + 0x6D2B79F5 | 0;
            let t = Math.imul(a ^ a >>> 15, 1 | a);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    function genCode() {
        let c = '';
        const buf = new Uint8Array(4);
        if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(buf);
        for (let i = 0; i < 4; i++) c += CODE_CHARS[(buf[i] || Math.floor(Math.random() * 256)) % CODE_CHARS.length];
        return c;
    }

    function lsGet() { try { return JSON.parse(localStorage.getItem(LS)) || {}; } catch (e) { return {}; } }
    function lsSet(o) { try { localStorage.setItem(LS, JSON.stringify(Object.assign(lsGet(), o))); } catch (e) { } }

    function nameOf(id) { const r = NET.roster.find(p => p.id === id); return r ? r.name : ''; }

    /* ---------------- rede ---------------- */
    function signalOpts() {
        const host = ($l('lanSigHost').value || '').trim();
        if (!host) return null;
        return { host, port: +$l('lanSigPort').value || 9000, path: '/', secure: !!$l('lanSigSecure').checked, debug: 1 };
    }

    function newPeer(id) {
        if (window.makeSmartPeer) return window.makeSmartPeer(id);
        const o = signalOpts();
        return o ? new Peer(id, o) : new Peer(id);
    }

    function peerErr(e) {
        const t = e && e.type ? e.type : 'network';
        if (t === 'peer-unavailable') return 'SALA NÃO ENCONTRADA. CONFIRA O CÓDIGO.';
        if (t === 'unavailable-id') return 'CÓDIGO JÁ EM USO. TENTE NOVAMENTE.';
        if (t === 'network' || t === 'server-error') return 'NÃO FOI POSSÍVEL ABRIR A CONEXÃO PÚBLICA. TENTE NOVAMENTE COM A INTERNET ATIVA.';
        if (t === 'browser-incompatible') return 'NAVEGADOR SEM SUPORTE A WEBRTC.';
        return 'ERRO DE REDE (' + t + ').';
    }

    function sendTo(conn, msg) {
        try { if (conn && conn.open) conn.send(msg); } catch (e) { }
    }
    function broadcast(msg) { NET.conns.forEach(c => sendTo(c, msg)); }
    function sendHost(msg) { sendTo(NET.hostConn, msg); }

    function freeId() {
        for (let i = 2; i <= 10; i++) if (!NET.roster.some(r => r.id === i)) return i;
        return 0;
    }

    function resetRoster() {
        NET.st = {};
        NET.roster.forEach(r => NET.st[r.id] = { hp: 100, dead: false, kills: 0, vest: 0, helm: 0, last: null });
    }

    function publicStop() { if (publicTimer) { clearTimeout(publicTimer); publicTimer = 0; } if (publicBeat) { clearInterval(publicBeat); publicBeat = 0; } publicSeekId = ''; publicSeekers = new Set(); if (publicMqtt) { try { publicMqtt.end(true); } catch (_) {} publicMqtt = null; } }
    function publicAnnounce() {
        if (!publicMqtt || NET.role !== 'host' || !NET.on || NET.started) return;
        try { publicMqtt.publish(PUBLIC_TOPIC, JSON.stringify({ game:'oc0', room:NET.code, name:NET.name, mode:NET.mode, map:NET.map, ts:Date.now() }), { qos:0 }); } catch (_) {}
    }
    function publicAdvertise() {
        if (!window.mqtt || publicMqtt) return;
        try { publicMqtt = mqtt.connect('wss://broker.hivemq.com:8884/mqtt', {clean:true, keepalive:20, reconnectPeriod:3000}); publicMqtt.on('connect', publicAnnounce); publicBeat=setInterval(publicAnnounce,3000); } catch (_) {}
    }
    window.lanPublic = function () {
        if (NET.busy || NET.peer) return;
        const name = cleanName($l('lanName').value); lsSet({name}); NET.busy=true; setBusy(true); lanMsg('PROCURANDO UMA SALA PÚBLICA...');
        if (!window.mqtt) { NET.busy=false; setBusy(false); lanMsg('ROTA PÚBLICA INDISPONÍVEL. TENTE HOSPEDAR A SALA.'); return; }
        try {
            publicSeekId = Math.random().toString(36).slice(2) + Date.now().toString(36);
            publicSeekers = new Set([publicSeekId]);
            publicMqtt = mqtt.connect('wss://broker.hivemq.com:8884/mqtt', {clean:true, keepalive:20, reconnectPeriod:3000});
            let joined=false;
            publicMqtt.on('connect',()=>{
                publicMqtt.subscribe(PUBLIC_TOPIC);
                try { publicMqtt.publish(PUBLIC_TOPIC, JSON.stringify({game:'oc0', type:'seek', id:publicSeekId, ts:Date.now()}), {qos:0}); } catch (_) {}
            });
            publicMqtt.on('message',(topic,payload)=>{
                if(joined)return;
                let d; try{d=JSON.parse(payload.toString())}catch(_){return}
                if(d.game!=='oc0'||!d.ts||d.ts<Date.now()-12000)return;
                if(d.type==='seek' && d.id){ publicSeekers.add(String(d.id)); return; }
                if(!d.room)return;
                joined=true; publicStop(); NET.busy=false; setBusy(false); $l('lanCode').value=d.room; lanJoin();
            });
            const elect = () => {
                if(joined)return;
                const leader=[...publicSeekers].sort()[0];
                if(leader===publicSeekId || !leader){ publicStop(); NET.busy=false; setBusy(false); lanMsg('NENHUMA SALA ENCONTRADA. CRIANDO UMA SALA PÚBLICA...'); lanCreate(); }
                else { publicTimer=setTimeout(()=>{ if(!joined){ publicStop(); NET.busy=false; setBusy(false); lanMsg('A SALA PÚBLICA NÃO RESPONDEU. CRIANDO UMA NOVA...'); lanCreate(); } }, 8000); }
            };
            publicTimer=setTimeout(elect, 5200);
        } catch (_) { publicStop(); NET.busy=false; setBusy(false); lanCreate(); }
    };

    /* ---------------- LOBBY: criação ---------------- */
    window.lanCreate = function () {
        if (NET.busy || NET.peer) return;
        const name = cleanName($l('lanName').value);
        lsSet({ name });
        NET.role = 'host'; NET.name = name; NET.me = 1;
        NET.code = genCode();
        NET.roster = [{ id: 1, name, host: true }];
        NET.map = NET.map || 'mexico';
        NET.mode = NET.mode || 'br'; NET.loadouts = {}; NET.teams = {}; NET.elapsed = 0; NET.round = 1; NET.scores = {a:0,b:0};
        publicAdvertise();
        resetRoster();
        NET.busy = true; NET.on = false; NET.started = false;
        lanMsg('CRIANDO SALA...');
        setBusy(true);
        const attempt = tries => {
            NET.code = genCode();
            $l('lanRoomCode').textContent = NET.code;
            let peer;
            try { peer = newPeer(PREFIX + NET.code); } catch (e) { setBusy(false); NET.busy = false; lanMsg(peerErr(e)); return; }
            NET.peer = peer;
            peer.on('open', () => {
                NET.busy = false; setBusy(false); NET.on = true; publicAdvertise(); publicAnnounce();
                lanMsg('');
                showRoom();
            });
            peer.on('connection', onHostConn);
            peer.on('error', e => {
                if (e.type === 'unavailable-id' && tries < 4) {
                    try { peer.destroy(); } catch (_) { }
                    NET.peer = null;
                    attempt(tries + 1);
                } else {
                    NET.busy = false; setBusy(false);
                    try { peer.destroy(); } catch (_) { }
                    NET.peer = null;
                    lanMsg(peerErr(e));
                }
            });
            peer.on('disconnected', () => { try { peer.reconnect(); } catch (e) { } });
        };
        attempt(0);
    };

    /* ---------------- LOBBY: entrada ---------------- */
    window.lanJoin = function () {
        if (NET.busy || NET.peer) return;
        const code = ($l('lanCode').value || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
        if (code.length !== 4) { lanMsg('DIGITE O CÓDIGO DE 4 LETRAS DA SALA.'); return; }
        const name = cleanName($l('lanName').value);
        lsSet({ name });
        NET.role = 'client'; NET.name = name; NET.code = code; NET.me = 0;
        NET.roster = []; NET.st = {};
        NET.busy = true; NET.on = false; NET.started = false;
        lanMsg('CONECTANDO À SALA ' + code + '...');
        setBusy(true);
        let peer;
        try {
            peer = newPeer('oc0c-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4));
        } catch (e) { setBusy(false); NET.busy = false; lanMsg(peerErr(e)); return; }
        NET.peer = peer;
        peer.on('open', () => {
            let conn;
            try { conn = peer.connect(PREFIX + code, { reliable: true, serialization: 'json' }); } catch (e) { setBusy(false); NET.busy = false; lanMsg(peerErr(e)); return; }
            NET.hostConn = conn;
            const to = setTimeout(() => {
                if (!conn.open) { NET.busy = false; setBusy(false); lanMsg('SALA NÃO ENCONTRADA. CONFIRA O CÓDIGO E A CONEXÃO.'); }
            }, 14000);
            conn.on('open', () => { clearTimeout(to); sendTo(conn, { t: 'hello', name }); });
            conn.on('data', onClientData);
            conn.on('close', onHostGone);
            conn.on('error', onHostGone);
        });
        peer.on('error', e => {
            NET.busy = false; setBusy(false);
            NET.hostConn = null;
            try { peer.destroy(); } catch (_) { }
            NET.peer = null;
            lanMsg(peerErr(e));
        });
        peer.on('disconnected', () => { try { peer.reconnect(); } catch (e) { } });
    };

    /* ---------------- HOST: conexões ---------------- */
    function onHostConn(conn) {
        if (NET.started) {
            conn.on('open', () => {
                sendTo(conn, { t: 'err', msg: 'PARTIDA EM ANDAMENTO. AGUARDE A PRÓXIMA.' });
                setTimeout(() => { try { conn.close(); } catch (e) { } }, 800);
            });
            return;
        }
        conn.on('data', d => onHostData(conn, d));
        conn.on('close', () => onClientGone(conn));
        conn.on('error', () => onClientGone(conn));
        setTimeout(() => { if (!conn._pid) { try { conn.close(); } catch (e) { } } }, 12000);
    }

    function onHostData(conn, d) {
        if (!d || typeof d !== 'object') return;
        if (d.t === 'hello') {
            if (conn._pid) return;
            if (NET.started) { sendTo(conn, { t: 'err', msg: 'PARTIDA EM ANDAMENTO.' }); return; }
            if (NET.roster.length >= 10) { sendTo(conn, { t: 'err', msg: 'SALA CHEIA (10/10).' }); return; }
            const id = freeId();
            if (!id) { sendTo(conn, { t: 'err', msg: 'SALA CHEIA (10/10).' }); return; }
            conn._pid = id;
            NET.conns.set(id, conn);
            NET.roster.push({ id, name: cleanName(d.name), host: false });
            NET.roster.sort((a, b) => a.id - b.id);
            NET.st[id] = { hp: 100, dead: false, kills: 0, vest: 0, helm: 0, last: null };
            sendTo(conn, { t: 'welcome', id, code: NET.code, map: NET.map, players: NET.roster });
            broadcastLobby();
            uiRoom();
            return;
        }
        const id = conn._pid;
        if (!id) return;
        switch (d.t) {
            case 's': {
                const a = d.a;
                if (!Array.isArray(a) || a[0] !== id) return;
                const s = NET.st[id];
                if (!s) return;
                s.last = a; s.vest = +a[9] || 0; s.helm = +a[10] || 0;
                applyRemote(a);
                break;
            }
            case 'hit': hostDamage(+d.v, Math.min(200, +d.d || 0), id, !!d.h); break;
            case 'heal': {
                const s = NET.st[id];
                if (s && !s.dead) {
                    s.hp = Math.min(100, Math.max(s.hp, +d.hp || 0));
                    broadcast({ t: 'hp', v: id, hp: Math.round(s.hp) });
                }
                break;
            }
            case 'box': if (Number.isInteger(d.i)) broadcast({ t: 'box', i: d.i }); break;
            case 'plant': hostPlant(String(d.site||''), id); break;
            case 'config': if (!NET.started) { NET.loadouts[id] = String(d.weapon || 'm4'); NET.teams[id] = d.team === 'b' ? 'b' : 'a'; broadcastLobby(); } break;
            case 'ping': sendTo(conn, { t: 'pong', ts: d.ts }); break;
        }
    }

    function onClientGone(conn) {
        const id = conn._pid;
        if (!id) return;
        const nm = nameOf(id);
        NET.conns.delete(id);
        NET.roster = NET.roster.filter(r => r.id !== id);
        delete NET.st[id];
        if (NET.started) {
            removeRemote(id);
            broadcast({ t: 'left', id, name: nm });
            if (NET.active) {
                feed(0, 0, nm + ' SAIU DA PARTIDA');
                checkWin(0);
            }
        } else broadcastLobby();
        uiRoom();
    }

    function broadcastLobby() {
        broadcast({ t: 'lobby', players: NET.roster, map: NET.map, mode: NET.mode, loadouts: NET.loadouts, teams: NET.teams });
    }

    /* ---------------- CLIENTE: mensagens ---------------- */
    function onClientData(d) {
        if (!d || typeof d !== 'object') return;
        switch (d.t) {
            case 'welcome':
                NET.me = d.id; NET.code = d.code; NET.map = d.map; NET.mode = d.mode || 'br'; NET.roster = d.players || [];
                resetRoster(); NET.on = true; NET.busy = false; setBusy(false);
                lanMsg(''); showRoom();
                break;
            case 'lobby':
                NET.roster = d.players || [];
                if (d.map) NET.map = d.map; if (d.mode) NET.mode = d.mode; if (d.loadouts) NET.loadouts = d.loadouts; if (d.teams) NET.teams = d.teams;
                if (NET.me && !NET.roster.some(r => r.id === NET.me)) { NET.me = 0; }
                uiRoom();
                break;
            case 'start':
                lanBegin({ seed: d.seed, map: d.map, mode: d.mode, loadouts: d.loadouts, teams: d.teams, players: d.players || NET.roster, me: NET.me });
                break;
            case 'rs':
                if (Array.isArray(d.a)) d.a.forEach(a => { if (a[0] !== NET.me) applyRemote(a); });
                break;
            case 'hp': applyHp(d); break;
            case 'box': openBoxNet(d.i); break;
            case 'gas': NET.gas = d; break;
            case 'bomb': NET.bomb = { planted:!!d.planted, site:d.site||'', left:+d.left||40 }; feed(0,0,d.planted?'BOMBA PLANTADA NO PONTO '+String(d.site||'').toUpperCase():'BOMBA RESOLVIDA'); break;
            case 'over':
                if (Array.isArray(d.scores)) d.scores.forEach(s => { if (NET.st[s[0]]) { NET.st[s[0]].kills = s[1]; NET.st[s[0]].dead = s[2]; } });
                lanEnd(d.w);
                break;
            case 'room': toLobby(); break;
            case 'left': removeRemote(d.id); uiRoom(); break;
            case 'pong': NET.ping = Math.round(now() - d.ts); break;
            case 'err': lanMsg(d.msg || 'ERRO'); setBusy(false); NET.busy = false; break;
        }
    }

    function onHostGone() {
        if (!NET.on && !NET.active) return;
        NET.on = false; NET.active = false; NET.started = false;
        lanCleanup();
        closePeer();
        NET.remotes.clear();
        $l('lan').style.display = 'flex';
        $l('hud').style.display = 'none';
        showHome();
        lanMsg('CONEXÃO COM O HOST PERDIDA.');
        setBusy(false);
    }

    /* ---------------- HOST: partida ---------------- */
    window.lanStart = function () {
        if (NET.role !== 'host' || NET.started || !NET.peer) return;
        if (NET.roster.length < 1) { lanMsg('AGUARDE JOGADORES ENTRAREM.'); return; }
        const seed = (Math.random() * 2147483647) | 0;
        const players = NET.roster.map(r => ({ id: r.id, name: r.name, host: r.host }));
        broadcast({ t: 'start', seed, map: NET.map, mode: NET.mode, loadouts: NET.loadouts, teams: NET.teams, players });
        lanBegin({ seed, map: NET.map, mode: NET.mode, loadouts: NET.loadouts, teams: NET.teams, players, me: 1 });
    };

    function lanBegin(msg) {
        NET.active = true; NET.started = true; NET.over = false;
        NET.seed = msg.seed | 0; NET.map = msg.map || 'mexico'; NET.mode = msg.mode || NET.mode || 'br'; NET.loadouts = msg.loadouts || NET.loadouts || {}; NET.teams = msg.teams || NET.teams || {}; NET.elapsed = 0; NET.round = 1; NET.scores = {a:0,b:0};
        NET.roster = (msg.players || []).map(p => ({ id: p.id, name: p.name, host: !!p.host }));
        if (msg.me) NET.me = msg.me;
        resetRoster();
        NET.lastSend = NET.lastRelay = NET.lastGas = NET.gasT = 0;
        NET.hpMe = 100; NET.menu = false; NET.gas = null; NET.ping = 0;
        NET.remotes.clear();
        setBusy(false);

        // tela inicial nunca reaparece
        ['lan', 'vidw', 'menu', 'cin', 'setup', 'end', 'pause', 'credits', 'lanPause', 'lanDead', 'lanBoard'].forEach(i => { const e = $l(i); if (e) e.style.display = 'none'; });
        $l('lanFeed').innerHTML = '';
        try { const v = $l('vid'); if (v) v.pause(); } catch (e) { }
        try { MUS.a.pause(); } catch (e) { }

        lanCleanup();
        SEL.map = NET.map;
        M.storyRun = 0;
        SEL.w[0] = NET.loadouts[NET.me] || SEL.w[0] || 'm4'; SEL.s[0] = 'pist';

        R = mulberry32(NET.seed);
        try { launchGame('lanbr'); } finally { R = Math.random; }

        const p = players[0];
        if (!p) return;
        p.id = NET.me;
        const sp = lanSpawns(NET.seed, NET.roster.length);
        const me = sp[NET.me - 1] || [0, 0];
        p.pos.set(me[0], 1.9, me[1]);
        p.y = NET.mode === 'br' ? 37 : 0; p.vy = 0; p.airState = NET.mode === 'br' ? 'ride' : ''; p.canopy.visible = false;
        p.hp = 100; p.medkits = 1; p.dead = false; p.brEmpty = 1;
        p.yaw = me[2] != null ? me[2] : Math.atan2(me[0], me[1]);
        p.pitch = 0;
        p.body.position.set(me[0], 0, me[1]);

        M.brDropDone = NET.mode === 'br' ? 0 : 1;
        M.airDrop = null;
        if (NET.mode === 'br' && typeof startAirDrop === 'function') startAirDrop();
        if (NET.mode === 'br') gasInit();
        if (NET.mode === 'bomb') setupBombSites();

        NET.roster.forEach(r => { if (r.id !== NET.me) makeRemote(r, sp[r.id - 1] || [0, 0]); });

        $l('mt').textContent = (MODES[NET.mode] || 'ONLINE') + ' · ' + NET.roster.length + ' JOGADORES';
        $l('mp').textContent = NET.mode === 'ffa' ? '5 MINUTOS · MAIS ELIMINAÇÕES VENCE' : NET.mode === 'bomb' ? 'TERRORISTAS: PLANTE EM A OU B · ANTI-BOMBA: DEFENDA' : NET.mode === 'zombie' ? 'SOBREVIVA ÀS ONDAS · ABRA AS CAIXAS COM F' : 'ÚLTIMO VIVO VENCE · ABRA AS CAIXAS COM F';
        $l('lanBoardCode').textContent = NET.code;
        try { MUS.set('action'); } catch (e) { }
        updateHud(true);

        try {
            const pr = renderer.domElement.requestPointerLock();
            if (pr && pr.catch) pr.catch(() => { });
        } catch (e) { }
    }

    function setupBombSites() {
        if (!scene) return;
        const B = M.B || 96;
        NET.sites = { a: {x:-Math.round(B*.42), z:0}, b: {x:Math.round(B*.42), z:0} };
        Object.keys(NET.sites).forEach(k=>{ const q=NET.sites[k], g=new THREE.Group(); const m=new THREE.Mesh(new THREE.CylinderGeometry(7,7,.08,32),new THREE.MeshBasicMaterial({color:k==='a'?0x22d3ee:0xf59e0b,transparent:true,opacity:.45})); m.position.set(q.x,.05,q.z); g.add(m); const c=document.createElement('canvas'); c.width=160;c.height=64;const x=c.getContext('2d');x.fillStyle='#fff';x.font='bold 42px monospace';x.textAlign='center';x.fillText('PONTO '+k.toUpperCase(),80,45);const t=new THREE.Sprite(new THREE.SpriteMaterial({map:new THREE.CanvasTexture(c),transparent:true,depthWrite:false}));t.scale.set(5,2,1);t.position.set(q.x,3,q.z);g.add(t);scene.add(g);q.g=g; });
        NET.bomb = { planted:false, site:'', left:0 };
    }
    function validSite(id) { const q=NET.sites&&NET.sites[id]; const p=players[0]; return q&&p&&!p.dead&&Math.hypot(p.pos.x-q.x,p.pos.z-q.z)<7&&!p.airState; }
    function plantRequest(site) { if(NET.mode!=='bomb'||NET.bomb?.planted||!validSite(site)||NET.teams[NET.me]==='b') return; if(NET.role==='host') hostPlant(site,NET.me); else sendHost({t:'plant',site}); }
    function hostPlant(site,id) { if(NET.mode!=='bomb'||NET.bomb?.planted||NET.teams[id]==='b') return; const st=NET.st[id], a=st&&st.last; const q=NET.sites&&NET.sites[site]; if(!q||!a||Math.hypot(a[1]-q.x,a[3]-q.z)>9) return; NET.bomb={planted:true,site,left:40}; broadcast({t:'bomb',planted:true,site,left:40}); feed(id,0,'BOMBA PLANTADA NO PONTO '+site.toUpperCase()); }

    function openAhead(x, z, yaw) {
        const dx = -Math.sin(yaw), dz = -Math.cos(yaw);
        for (let d = 1; d <= 9; d++) {
            if (blocked(x + dx * d, z + dz * d, .7) || inBuilding(x + dx * d, z + dz * d, .7)) return d - 1;
        }
        return 9;
    }

    function lanSpawns(seed, n) {
        const rnd = mulberry32((seed ^ 0x51ed270b) >>> 0);
        const L = (M.B || 96) - 16;
        const out = [];
        for (let i = 0; i < n; i++) {
            let best = null, bd = -1;
            for (let t = 0; t < 320; t++) {
                const a = (i / n) * Math.PI * 2 + rnd() * .6;
                const rr = L * (.42 + .42 * rnd());
                const x = Math.cos(a) * rr, z = Math.sin(a) * rr;
                if (blocked(x, z, 3.6) || inBuilding(x, z, 3.6)) continue;
                if (Math.abs(gh(x, z, 0)) > .8) continue;
                const yw = Math.atan2(x, z);
                if (openAhead(x, z, yw) < 6) continue;
                let md = 1e9;
                for (const s of out) md = Math.min(md, Math.hypot(x - s[0], z - s[1]));
                if (md > bd) { bd = md; best = [x, z, yw]; }
                if (md > 16) { best = [x, z, yw]; break; }
            }
            out.push(best || [0, 0, 0]);
        }
        return out;
    }

    /* ---------------- MODELOS REMOTOS ---------------- */
    function makeTag(name, color) {
        const c = document.createElement('canvas');
        c.width = 256; c.height = 64;
        const g = c.getContext('2d');
        g.fillStyle = 'rgba(0,0,0,.55)';
        g.fillRect(0, 0, 256, 64);
        g.strokeStyle = color; g.lineWidth = 4;
        g.strokeRect(2, 2, 252, 60);
        g.font = 'bold 30px "Courier New",monospace';
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillStyle = '#fff';
        g.fillText(name, 128, 34, 236);
        const t = new THREE.CanvasTexture(c);
        t.minFilter = THREE.LinearFilter;
        const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, transparent: true, depthWrite: false }));
        s.scale.set(2.4, .6, 1);
        return s;
    }

    function makeRemote(entry, sp) {
        const col = PC[(entry.id - 1) % 10];
        const body = humanoid(col, '#d4a574', true);
        body.position.set(sp[0], 0, sp[1]);
        scene.add(body);
        const canopy = makeParachute();
        canopy.position.set(sp[0], 37, sp[1]);
        const tag = makeTag(entry.name, col);
        tag.position.set(sp[0], 40, sp[1]);
        scene.add(tag);
        const ent = { isPlayer: true, isRemote: true, netId: entry.id, name: entry.name, hp: 100, dead: false };
        body.traverse(o => { o.userData.ent = ent; });
        const r = {
            id: entry.id, name: entry.name, color: col, body, canopy, tag, ent,
            x: sp[0], y: 37, z: sp[1], tx: sp[0], ty: 37, tz: sp[1],
            yaw: 0, tyaw: 0, pitch: 0, air: 1, dead: false, bob: 0, lx: sp[0], lz: sp[1]
        };
        body.rotation.y = Math.PI;
        NET.remotes.set(entry.id, r);
        return r;
    }

    function removeRemote(id) {
        const r = NET.remotes.get(id);
        if (!r) return;
        try { scene.remove(r.body); scene.remove(r.canopy); scene.remove(r.tag); } catch (e) { }
        NET.remotes.delete(id);
    }

    function applyRemote(a) {
        const r = NET.remotes.get(a[0]);
        if (!r) return;
        r.tx = +a[1]; r.ty = +a[2]; r.tz = +a[3]; r.tyaw = +a[4]; r.pitch = +a[5];
        r.air = +a[6] || 0;
        if (a[7]) { r.dead = true; r.ent.dead = true; }
        else if (r.dead) { r.dead = false; r.ent.dead = false; }
    }

    function updateRemote(r, dt) {
        const k = Math.min(1, dt * 12);
        r.x += (r.tx - r.x) * k;
        r.y += (r.ty - r.y) * k;
        r.z += (r.tz - r.z) * k;
        let dy = r.tyaw - r.yaw;
        while (dy > Math.PI) dy -= Math.PI * 2;
        while (dy < -Math.PI) dy += Math.PI * 2;
        r.yaw += dy * k;
        const moved = Math.hypot(r.x - r.lx, r.z - r.lz);
        r.lx = r.x; r.lz = r.z;
        r.bob += Math.min(moved, 1) * 2.4;
        r.body.visible = !r.dead;
        r.body.position.set(r.x, r.y, r.z);
        r.body.rotation.y = r.yaw + Math.PI;
        if (r.body.userData.legs) r.body.userData.legs.forEach((lg, i) => { lg.rotation.x = Math.sin(r.bob) * .6 * (i ? 1 : -1) * Math.min(1, moved * 25); });
        r.canopy.visible = !r.dead && (r.air === 1 || r.air === 2);
        r.canopy.position.set(r.x, r.y, r.z);
        r.tag.visible = !r.dead;
        r.tag.position.set(r.x, r.y + 3.05, r.z);
    }

    /* ---------------- ESTADO / DANO ---------------- */
    function myState(p) {
        return [NET.me, r2(p.pos.x), r2(p.y), r2(p.pos.z), r2(p.yaw), r2(p.pitch),
            p.dead ? 3 : (p.airState === 'fall' ? 1 : p.airState === 'glide' ? 2 : 0),
            p.dead ? 1 : 0, p.moving ? 1 : 0, p.vest || 0, p.helmet || 0];
    }

    function relayStates() {
        const arr = [];
        NET.roster.forEach(r => { const s = NET.st[r.id] && NET.st[r.id].last; if (s) arr.push(s); });
        if (arr.length) broadcast({ t: 'rs', a: arr });
    }

    function armorOf(dmg, s) {
        const v = (s.vest || 0) * .12, h = (s.helm || 0) * .05;
        return dmg * Math.max(.45, 1 - v - h);
    }

    function hostDamage(v, dmg, k, head) {
        if (NET.role !== 'host' || !NET.active) return;
        const s = NET.st[v];
        if (!s || s.dead || M.over || NET.over) return;
        if (!isFinite(dmg) || dmg <= 0) return;
        const real = armorOf(dmg, s);
        s.hp = Math.max(0, s.hp - real);
        const p = players[0];
        if (v === NET.me && p && !p.dead) {
            p.hp = s.hp; p.dmgT = .35;
            NET.hpMe = s.hp;
            SFX.play('player_hurt', .8);
        }
        if (s.hp <= 0) {
            s.dead = true;
            const ks = NET.st[k];
            if (ks && k !== v) ks.kills++;
            broadcast({ t: 'hp', v, hp: 0, dead: 1, k, ks: ks ? ks.kills : 0 });
            feed(k, v);
            if (v === NET.me) lanLocalDead(k);
            checkWin(k);
        } else {
            broadcast({ t: 'hp', v, hp: Math.round(s.hp) });
        }
    }

    function applyHp(d) {
        const s = NET.st[d.v];
        if (s) { s.hp = d.hp; if (d.dead) s.dead = true; }
        const rr = NET.remotes.get(d.v);
        if (rr && d.dead) {
            rr.dead = true; rr.ent.dead = true;
            rr.body.visible = false; rr.canopy.visible = false; rr.tag.visible = false;
        }
        if (d.k != null && NET.st[d.k] && d.ks != null) NET.st[d.k].kills = d.ks;
        const p = players[0];
        if (!p) return;
        if (d.v === NET.me) {
            if (!p.dead) {
                p.hp = d.hp;
                p.dmgT = .35;
                NET.hpMe = d.hp;
                if (d.hp > 0) SFX.play('player_hurt', .8);
            }
            if (d.dead && !p.dead) lanLocalDead(d.k);
        }
    }

    function lanLocalDead(k) {
        const p = players[0];
        if (!p || p.dead) return;
        p.dead = true; p.rsp = 2; p.airState = ''; p.canopy.visible = false; p.body.visible = false;
        p.hp = 0;
        NET.hpMe = 0;
        syncAirWind();
        SFX.play('player_hurt', 1);
        const dl = $l('lanDead');
        if (dl) { dl.style.display = 'block'; dl.innerHTML = 'ABATIDO' + (nameOf(k) ? '<span>POR ' + esc(nameOf(k)) + '</span>' : '') + '<small>AGUARDANDO O FIM DA PARTIDA</small>'; }
    }

    function checkWin(killer) {
        if (NET.role !== 'host' || NET.over) return;
        if (NET.roster.length < 2) return;
        const alive = NET.roster.filter(r => !NET.st[r.id].dead);
        if (alive.length <= 1) {
            NET.over = true;
            const w = alive.length ? alive[0].id : (killer || 0);
            const scores = NET.roster.map(r => [r.id, NET.st[r.id].kills, NET.st[r.id].dead ? 1 : 0]);
            broadcast({ t: 'over', w, scores });
            lanEnd(w);
        }
    }

    function lanEnd(w) {
        if (M.over) return;
        const wn = nameOf(w);
        const title = w && w === NET.me ? 'VOCÊ VENCEU!' : (wn ? wn + ' VENCEU!' : 'PARTIDA ENCERRADA');
        end(title, 'BR LAN · SALA ' + NET.code + ' · ÚLTIMO VIVO');
    }

    /* ---------------- GÁS ---------------- */
    window.lanGas = function (dt) {
        if (!NET.on || !NET.active) return;
        if (NET.role === 'host') {
            gasTick(dt);
            const g = M.gas;
            if (!g) return;
            if (now() - NET.lastGas > 180) {
                NET.lastGas = now();
                broadcast({ t: 'gas', cx: r2(g.cx), cz: r2(g.cz), r: r2(g.r), ph: g.ph, st: g.st });
                NET.gasT += dt;
                if (NET.gasT >= .5) {
                    NET.gasT = 0;
                    NET.roster.forEach(r => {
                        if (r.id === NET.me) return;
                        const s = NET.st[r.id];
                        if (!s || s.dead || !s.last) return;
                        if (s.last[6] === 1 || s.last[6] === 2) return;
                        if (Math.hypot(s.last[1] - g.cx, s.last[3] - g.cz) > g.r) hostDamage(r.id, 1.5 + g.ph * 1.2, 0, 0);
                    });
                }
            }
        } else {
            const g = M.gas, s = NET.gas;
            if (!g || !s) return;
            g.cx = s.cx; g.cz = s.cz; g.r = s.r; g.ph = s.ph; g.st = s.st;
            if (g.m) { g.m.scale.set(g.r, 1, g.r); g.m.position.x = g.cx; g.m.position.z = g.cz; }
            if (g.ring) { g.ring.scale.set(g.r, g.r, 1); g.ring.position.x = g.cx; g.ring.position.z = g.cz; }
            const p = players[0];
            if (!p) return;
            p.inGas = !p.dead && !p.airState && Math.hypot(p.pos.x - g.cx, p.pos.z - g.cz) > g.r;
            $l('mp').textContent = 'ZONA DE GÁS: ' + (g.ph < 4 ? (g.st === 'wait' ? 'FECHANDO EM BREVE' : 'FECHANDO · RAIO ' + Math.round(g.r) + 'm') : 'ZONA FINAL · RAIO ' + Math.round(g.r) + 'm') + (p.inGas ? ' ⚠ VOCÊ ESTÁ NO GÁS!' : '') + ' · Caixas: F';
        }
    };

    /* ---------------- LOOP DE REDE ---------------- */
    window.lanFrame = function (dt) {
        if (!NET.on || !NET.active) return;
        const p = players[0];
        if (NET.mode === 'bomb' && NET.bomb && NET.bomb.planted) { NET.bomb.left -= dt; if (NET.role === 'host' && NET.bomb.left <= 0) { NET.bomb.planted=false; NET.scores.a=(NET.scores.a||0)+1; broadcast({t:'bomb',planted:false,site:NET.bomb.site,left:0}); if (NET.scores.a>=3) { NET.over=true; lanEnd(NET.me); } } }
        const f=!!keys.KeyF; if (NET.mode === 'bomb' && f && !NET._f) { const sites=NET.sites||{}; const site=Object.keys(sites).find(k=>validSite(k)); if(site) plantRequest(site); } NET._f=f;
        NET.elapsed += dt;
        if (NET.mode === 'br' && p && !p.airState && !M.brDropDone) { M.brDropDone = 1; if (NET.role === 'host') gasInit(); }
        if (NET.role === 'host' && NET.mode === 'ffa' && NET.elapsed >= 300 && !NET.over) {
            NET.over = true; const top = NET.roster.slice().sort((a,b)=>(NET.st[b.id]?.kills||0)-(NET.st[a.id]?.kills||0))[0]; const scores = NET.roster.map(r=>[r.id,NET.st[r.id]?.kills||0,0]); broadcast({t:'over',w:top?.id||0,scores}); lanEnd(top?.id||0);
        }
        if (!p) return;
        const t = now();
        if (NET.menu) { for (const k in keys) keys[k] = false; mouseDown = false; mouseR = false; }

        // curativo (H) é local: sincroniza a vida com o host
        if (!p.dead && p.hp > NET.hpMe + .6) {
            NET.hpMe = p.hp;
            if (NET.role === 'host') {
                const s = NET.st[NET.me];
                if (s && !s.dead) { s.hp = Math.min(100, p.hp); broadcast({ t: 'hp', v: NET.me, hp: Math.round(s.hp) }); }
            } else sendHost({ t: 'heal', hp: Math.round(p.hp) });
        }

        if (t - NET.lastSend > 60) {
            NET.lastSend = t;
            const a = myState(p);
            if (NET.role === 'host') {
                const s = NET.st[NET.me];
                if (s) { s.last = a; s.vest = p.vest || 0; s.helm = p.helmet || 0; }
            } else sendHost({ t: 's', a });
        }

        if (NET.role === 'host' && t - NET.lastRelay > 55) {
            NET.lastRelay = t;
            relayStates();
        }

        NET.remotes.forEach(r => updateRemote(r, dt));
        updateHud(false);
    };

    function updateHud(force) {
        const t = now();
        if (!force && t - (NET._hud || 0) < 400) return;
        NET._hud = t;
        const alive = NET.roster.filter(r => NET.st[r.id] && !NET.st[r.id].dead).length;
        if (NET.active && !M.over) {
            const ping = NET.role === 'client' ? (NET.ping ? ' · ' + NET.ping + 'ms' : '') : '';
            $l('mt').textContent = (MODES[NET.mode] || 'ONLINE') + ' · ' + NET.code + ' · ' + alive + '/' + NET.roster.length + (NET.mode==='bomb' && NET.bomb?.planted ? ' · BOMBA '+Math.ceil(NET.bomb.left)+'s' : '') + ping;
        }
        if ($l('lanBoard').style.display === 'block') $l('lanBoardBody').innerHTML = boardHTML();
        if ($l('lanMenuBtn')) $l('lanMenuBtn').style.display = NET.active ? 'block' : 'none';
    }

    /* ---------------- HUD: placar e feed ---------------- */
    function boardHTML() {
        const rows = NET.roster.slice().sort((a, b) => ((NET.st[b.id] || {}).kills || 0) - ((NET.st[a.id] || {}).kills || 0));
        return '<table class="lanTable"><thead><tr><th>JOGADOR</th><th>VIDA</th><th>ABATES</th><th>STATUS</th></tr></thead><tbody>' +
            rows.map(r => {
                const s = NET.st[r.id] || { hp: 100, dead: false, kills: 0 };
                return '<tr class="' + (r.id === NET.me ? 'me ' : '') + (s.dead ? 'dead' : '') + '">' +
                    '<td><span class="lanDot" style="background:' + PC[(r.id - 1) % 10] + '"></span>' + esc(r.name) + '</td>' +
                    '<td><span class="lanHp"><i style="width:' + Math.max(0, Math.min(100, s.hp)) + '%"></i></span></td>' +
                    '<td>' + (s.kills || 0) + '</td><td>' + (s.dead ? 'ABATIDO' : 'VIVO') + '</td></tr>';
            }).join('') + '</tbody></table>';
    }

    function feed(k, v, custom) {
        const el = $l('lanFeed');
        if (!el) return;
        const d = document.createElement('div');
        d.className = 'lanFeedRow';
        d.innerHTML = custom ? esc(custom)
            : '<b style="color:' + (PC[(k - 1) % 10] || '#9ca3af') + '">' + esc(nameOf(k) || 'GÁS') + '</b> ☠ <b style="color:' + (PC[(v - 1) % 10] || '#fff') + '">' + esc(nameOf(v)) + '</b>';
        el.appendChild(d);
        setTimeout(() => { d.classList.add('out'); setTimeout(() => d.remove(), 600); }, 4500);
        while (el.children.length > 6) el.firstChild.remove();
    }

    /* ---------------- MENU DE PAUSA ---------------- */
    const _pause = window.pause;
    window.pause = function (on) {
        if (NET.on && NET.active) {
            NET.menu = !!on;
            $l('lanPause').style.display = on ? 'flex' : 'none';
            if (on) {
                for (const k in keys) keys[k] = false;
                mouseDown = mouseR = false;
                document.exitPointerLock();
            } else {
                mdx = mdy = 0;
                try { const pr = renderer.domElement.requestPointerLock(); if (pr && pr.catch) pr.catch(() => { }); } catch (e) { }
            }
            return;
        }
        _pause(on);
    };
    window.lanResume = function () { window.pause(false); };

    /* ---------------- FIM / REINÍCIO / MENU ---------------- */
    const _end = window.end;
    window.end = function (t, d) {
        _end(t, d);
        if (!NET.on) return;
        const ed = $l('ed');
        if (ed) ed.innerHTML = '<small>' + esc(d) + '</small>' + boardHTML();
        $l('hud').style.display = 'none';
        $l('lanFeed').innerHTML = '';
        const btns = document.querySelectorAll('#end .bg button');
        if (btns[0]) btns[0].textContent = '↻ VOLTAR À SALA';
        if (btns[1]) btns[1].textContent = '⏏ SAIR DA SALA';
        $l('lanBoard').style.display = 'none';
        $l('lanPause').style.display = 'none';
        $l('lanDead').style.display = 'none';
        NET.menu = false;
    };

    const _restart = window.restart;
    window.restart = function () {
        if (NET.on && NET.active) { toLobby(); return; }
        _restart();
    };

    function toLobby() {
        if (!NET.on) return;
        NET.active = false; NET.started = false; NET.over = false; NET.menu = false;
        lanCleanup();
        NET.remotes.clear();
        document.exitPointerLock();
        ['lanBoard', 'lanPause', 'lanDead', 'end', 'pause', 'hud'].forEach(i => { const e = $l(i); if (e) e.style.display = 'none'; });
        $l('lanFeed').innerHTML = '';
        $l('lan').style.display = 'flex';
        showRoom();
        if (NET.role === 'host') broadcast({ t: 'room' });
    }

    function lanCleanup() {
        LID++;
        try { stopSceneAudio(); } catch (e) { }
        try { stopExtractionHelicopter(); } catch (e) { }
        try { SFX.stopLoop('air_wind', .3); } catch (e) { }
        if (renderer) { try { renderer.domElement.remove(); renderer.dispose(); } catch (e) { } renderer = null; }
        document.querySelectorAll('.ph').forEach(e => e.remove());
        scene = null; players = []; enemies = []; allies = []; obst = []; OM = []; fx = []; gens = []; fires = []; picks = []; wpns = []; EMB = null;
        Object.assign(M, {
            over: false, paused: false, mission: 0, wave: 0, t: 0, brk: 0, items: null, ext: null, zone: null,
            boss: null, heliAmbience: 0, airDrop: null, gas: null, airWind: 0, storyAct: 0, storyStep: 0,
            storyItems: [], storyDisguise: 0, mode: '', cut: 0
        });
        if (window.speechSynthesis) speechSynthesis.cancel();
        ['end', 'pause', 'opts', 'sub', 'lanMenuBtn'].forEach(i => { const e = $l(i); if (e) e.style.display = 'none'; });
    }

    const _rtm = window.returnToMenu;
    window.returnToMenu = function () {
        if (NET.peer || NET.on) lanLeave(true);
        _rtm();
    };

    window.quitToMenu = function () {
        if (NET.peer || NET.on) lanLeave(true);
        _rtm();
    };

    window.lanLeave = function (silent) {
        publicStop(); closePeer();
        NET.on = false; NET.active = false; NET.started = false; NET.busy = false;
        NET.roster = []; NET.st = {}; NET.remotes.clear(); NET.me = 0;
        NET.menu = false;
        lanCleanup();
        document.exitPointerLock();
        ['lanBoard', 'lanPause', 'lanDead', 'end', 'pause', 'hud', 'lanFeed', 'lanMenuBtn'].forEach(i => { const e = $l(i); if (e) e.style.display = 'none'; });
        if ($l('lanFeed')) $l('lanFeed').innerHTML = '';
        if (silent) return;
        $l('lan').style.display = 'flex';
        showHome();
        setBusy(false);
        lanMsg('VOCÊ SAIU DA SALA.');
    };

    function closePeer() {
        try { NET.conns.forEach(c => { try { c.close(); } catch (e) { } }); } catch (e) { }
        NET.conns.clear();
        try { if (NET.hostConn) NET.hostConn.close(); } catch (e) { }
        NET.hostConn = null;
        try { if (NET.peer) NET.peer.destroy(); } catch (e) { }
        NET.peer = null;
    }

    /* ---------------- TELAS ---------------- */
    function showHome() {
        publicStop();
        $l('lanHome').style.display = 'block';
        $l('lanRoom').style.display = 'none';
        $l('lanMsg').textContent = '';
        const nm = lsGet().name;
        if (nm) $l('lanName').value = nm;
        $l('lanName').value = cleanName($l('lanName').value);
        $l('lanName').disabled = false;
        $l('lanCode').disabled = false;
        $l('lanCreateBtn').disabled = false;
        $l('lanJoinBtn').disabled = false;
    }

    function showRoom() {
        $l('lanHome').style.display = 'none';
        $l('lanRoom').style.display = 'block';
        $l('lanRoomCode').textContent = NET.code || '----';
        $l('lanHostActions').style.display = NET.role === 'host' ? 'flex' : 'none';
        $l('lanGuestActions').style.display = NET.role === 'host' ? 'none' : 'block';
        $l('lanMapHint').textContent = NET.role === 'host' ? 'ESCOLHA O MAPA DA PARTIDA.' : 'O HOST ESCOLHE O MAPA.';
        uiRoom();
    }

    function uiRoom() {
        if (!$l('lanPlayers')) return;
        const ul = $l('lanPlayers');
        ul.innerHTML = NET.roster.map(r =>
            '<li class="' + (r.id === NET.me ? 'me' : '') + '"><span class="lanDot" style="background:' + PC[(r.id - 1) % 10] + '"></span>' +
            '<span class="lanNm">' + esc(r.name) + '</span>' +
            (r.id === NET.me ? '<span class="lanTag">VOCÊ</span>' : '') +
            (r.host ? '<span class="lanTag host">HOST</span>' : '') +
            '<span class="lanId">P' + r.id + '</span></li>').join('') ||
            '<li class="lanEmpty">AGUARDANDO JOGADORES...</li>';
        $l('lanCount').textContent = NET.roster.length + '/10';
        const maps = $l('lanMaps');
        const MD = (typeof MAPS !== 'undefined' && MAPS) ? MAPS : {};
        const keysMap = Object.keys(MD);
        maps.innerHTML = keysMap.map(k =>
            '<button class="' + (NET.map === k ? 'on' : '') + '" ' + (NET.role !== 'host' ? 'disabled' : '') +
            ' onclick="lanSetMap(\'' + k + '\')">' + (MD[k] || k) + '</button>').join('');
        const modes = $l('lanModes'); if (modes) modes.innerHTML = Object.keys(MODES).map(k => '<button class="' + (NET.mode===k?'on':'') + '" ' + (NET.role!=='host'?'disabled':'') + ' onclick="lanSetMode(\''+k+'\')">'+MODES[k]+'</button>').join('');
        const loads = $l('lanLoadouts'); if (loads) loads.innerHTML = ['m4','ak','ump','shot','snip'].map(k => '<button class="' + ((NET.loadouts[NET.me]||'m4')===k?'on':'') + ' onclick="lanSetLoadout(\''+k+'\')">'+(WP[k]?WP[k].n:k.toUpperCase())+'</button>').join('') + (NET.mode==='bomb' ? '<button class="'+(NET.teams[NET.me]==='b'?'on':'')+'" onclick="lanSetTeam(\'b\')">ANTI-BOMBA</button><button class="'+(NET.teams[NET.me]!=='b'?'on':'')+'" onclick="lanSetTeam(\'a\')">TERRORISTA</button>' : '');
        $l('lanRoomCode').textContent = NET.code || '----';
        if (NET.role === 'host') {
            $l('lanWait').innerHTML = 'AGUARDANDO INICIALIZAÇÃO DE JOGO<span class="lanDots"><i>.</i><i>.</i><i>.</i></span><small>PRESSIONE ▶ INICIAR PARTIDA QUANDO TODOS ESTIVEREM NA SALA</small>';
        } else {
            $l('lanWait').innerHTML = 'AGUARDANDO INICIALIZAÇÃO DE JOGO<span class="lanDots"><i>.</i><i>.</i><i>.</i></span><small>O HOST INICIA A PARTIDA</small>';
        }
    }

    window.lanSetMode = function (k) { if (NET.role !== 'host' || !MODES[k]) return; NET.mode=k; broadcastLobby(); uiRoom(); };
    window.lanSetLoadout = function (k) { NET.loadouts[NET.me]=k; if (NET.role==='host') broadcastLobby(); else sendHost({t:'config',weapon:k,team:NET.teams[NET.me]||'a'}); uiRoom(); };
    window.lanSetTeam = function (k) { NET.teams[NET.me]=k==='b'?'b':'a'; if (NET.role==='host') broadcastLobby(); else sendHost({t:'config',weapon:NET.loadouts[NET.me]||'m4',team:NET.teams[NET.me]}); uiRoom(); };

    window.lanSetMap = function (k) {
        if (NET.role !== 'host' || typeof MAPS === 'undefined' || !MAPS[k]) return;
        NET.map = k;
        broadcastLobby();
        uiRoom();
    };

    function setBusy(b) {
        const a = $l('lanCreateBtn'), j = $l('lanJoinBtn');
        if (a) a.disabled = b;
        if (j) j.disabled = b;
        const nm = $l('lanName'), cd = $l('lanCode');
        if (nm) nm.disabled = b;
        if (cd) cd.disabled = b;
    }

    function lanMsg(t) {
        const m = $l('lanMsg'), r = $l('lanRoomMsg');
        if (m) m.textContent = t || '';
        if (r) r.textContent = t || '';
    }

    window.lanMsg = lanMsg;

    window.openLAN = function () {
        ['menu', 'setup', 'vidw', 'cin'].forEach(i => { const e = $l(i); if (e) e.style.display = 'none'; });
        $l('lan').style.display = 'flex';
        if (NET.peer && NET.on) { showRoom(); return; }
        showHome();
        const adv = lsGet();
        if (adv.sigHost) $l('lanSigHost').value = adv.sigHost;
        if (adv.sigPort) $l('lanSigPort').value = adv.sigPort;
        $l('lanSigSecure').checked = !!adv.sigSecure;
        $l('lanSigHost').onchange = $l('lanSigPort').onchange = () => lsSet({ sigHost: $l('lanSigHost').value.trim(), sigPort: +$l('lanSigPort').value || 9000, sigSecure: $l('lanSigSecure').checked });
        $l('lanCode').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4); });
        setTimeout(() => $l('lanName').focus(), 50);
    };

    window.lanClose = function () {
        if (NET.peer) lanLeave(true);
        $l('lan').style.display = 'none';
        $l('menu').style.display = 'flex';
        $l('mm').style.display = 'flex';
        $l('pad').style.display = 'block';
        $l('setup').style.display = 'none';
    };

    window.lanCopy = function () {
        const c = NET.code || '';
        if (!c) return;
        const done = () => lanMsg('CÓDIGO ' + c + ' COPIADO.');
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(c).then(done).catch(() => prompt('CÓDIGO DA SALA:', c));
        else prompt('CÓDIGO DA SALA:', c);
    };

    /* ---------------- GANCHOS NO JOGO ---------------- */
    window.lanTargets = function (list) {
        if (!NET.on || !NET.active) return;
        NET.remotes.forEach(r => { if (!r.dead) list.push(r.body); });
    };

    window.lanHit = function (p, ent, dmg, head) {
        if (!NET.on || !NET.active || !ent || !ent.netId) return;
        p.hitT = .15;
        SFX.play('hit', .5);
        if (NET.role === 'host') hostDamage(ent.netId, dmg, NET.me, head);
        else sendHost({ t: 'hit', v: ent.netId, d: r2(dmg), h: head ? 1 : 0 });
    };

    window.lanDie = function (p, by) {
        if (!NET.on || !NET.active) return false;
        if (!p || p !== players[0]) return false;
        lanLocalDead(by && by.netId ? by.netId : 0);
        if (NET.role === 'host') {
            const s = NET.st[NET.me];
            if (s && !s.dead) {
                s.dead = true; s.hp = 0;
                broadcast({ t: 'hp', v: NET.me, hp: 0, dead: 1, k: by && by.netId || 0 });
                checkWin(by && by.netId);
            }
        } else sendHost({ t: 'dead', k: by && by.netId || 0 });
        return true;
    };

    // A vida do host também é autoritativa: o gás local passa por hurt()
    const _hurt = window.hurt;
    window.hurt = function (t, dmg, from) {
        _hurt(t, dmg, from);
        if (!NET.on || !NET.active || NET.role !== 'host') return;
        if (!t || !t.isPlayer || t !== players[0]) return;
        const s = NET.st[NET.me];
        if (!s) return;
        s.hp = Math.max(0, t.hp);
        NET.hpMe = s.hp;
        if (t.dead) {
            if (!s.dead) { s.dead = true; broadcast({ t: 'hp', v: NET.me, hp: 0, dead: 1, k: 0 }); checkWin(0); }
        } else broadcast({ t: 'hp', v: NET.me, hp: Math.round(s.hp) });
    };

    const _openBRBox = window.openBRBox;
    window.openBRBox = function (p) {
        if (!NET.on || !NET.active) return _openBRBox(p);
        const b = p.brNear;
        if (!b || b.open) return;
        const i = M.brBoxes.indexOf(b);
        _openBRBox(p);
        if (i >= 0) {
            if (NET.role === 'host') broadcast({ t: 'box', i });
            else sendHost({ t: 'box', i });
        }
    };

    function openBoxNet(i) {
        const b = M.brBoxes && M.brBoxes[i];
        if (b && !b.open) { b.open = 1; b.lid.rotation.x = -1.1; }
    }

    window.lanMM = function (p, dot) {
        if (!NET.on || !NET.active) return;
        NET.remotes.forEach(r => { if (!r.dead) dot({ x: r.x, z: r.z }, r.color, 3.5); });
    };

    /* ---------------- TECLADO ---------------- */
    addEventListener('keydown', e => {
        if (e.code === 'Tab' && NET.on && NET.active) {
            e.preventDefault();
            $l('lanBoard').style.display = 'block';
            $l('lanBoardBody').innerHTML = boardHTML();
        }
        if (e.code === 'Escape' && NET.on && NET.active && !document.pointerLockElement && !NET.menu) {
            window.pause(true);
        }
    });
    addEventListener('keyup', e => { if (e.code === 'Tab' && NET.on) $l('lanBoard').style.display = 'none'; });
    document.addEventListener('pointerlockchange', () => {
        if (NET.on && NET.active && run && !NET.over && !M.over && !document.pointerLockElement && !NET.menu) window.pause(true);
    });

    addEventListener('blur', () => { if (NET.on) $l('lanBoard').style.display = 'none'; });

    // ping periódico
    setInterval(() => { if (NET.on && NET.active && NET.role === 'client') sendHost({ t: 'ping', ts: now() }); }, 3000);

    // fecha a conexão ao sair da página
    addEventListener('pagehide', () => { try { if (NET.peer) NET.peer.destroy(); } catch (e) { } });

    // utilidades de depuração (também usadas nos testes automatizados)
    NET.debug = {
        hit: function (v, d, k) {
            if (NET.role === 'host') hostDamage(v, d, k || NET.me, false);
            else sendHost({ t: 'hit', v, d, h: 0 });
        },
        state: function () { return NET.st; },
        remotes: function () { return [...NET.remotes.keys()]; }
    };

    // estado inicial da tela
    const nm = lsGet().name;
    if (nm) { $l('lanName').value = nm; }
    if (lsGet().sigHost) $l('lanSigHost').value = lsGet().sigHost;
    if (lsGet().sigPort) $l('lanSigPort').value = lsGet().sigPort;
})();
