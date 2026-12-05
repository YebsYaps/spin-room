(function () {
  var $ = function (s) { return document.querySelector(s); };
  var socket = io(), meId = null, myName = '', started = false;
  var S = { users: [], queue: [], w: 0, m: 0 }, offset = 0, player = null, loaded = null, myVote = null, lastStart = null;
  var pl = [], isOwner = false, ROOM = new URLSearchParams(location.search).get('room') || 'main';
  function save() { fetch('/api/playlist', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pl) }).catch(function () {}); }
  function mk(tag, txt, cls) { var e = document.createElement(tag); if (txt != null) e.textContent = txt; if (cls) e.className = cls; return e; }
  var fmt = function (s) { s = Math.max(0, Math.round(s)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
  var byId = function (id) { return S.users.filter(function (u) { return u.id === id; })[0]; };
  var esc = function (t) { return String(t).replace(/[<>"&]/g, ''); };

  // ---- YouTube player ----
  var tag = document.createElement('script'); tag.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(tag);
  window.onYouTubeIframeAPIReady = function () {
    player = new YT.Player('player', {
      width: '100%', height: '100%',
      playerVars: { controls: 0, disablekb: 1, rel: 0, playsinline: 1, modestbranding: 1 },
      events: {
        onReady: function () { player.setVolume(+$('#vol').value); sync(); },
        onStateChange: function (e) {
          if (S.dj !== meId) return;
          if (e.data === YT.PlayerState.PLAYING && !S.duration) socket.emit('meta', player.getDuration());
          if (e.data === YT.PlayerState.ENDED) socket.emit('ended');
        }
      }
    });
  };
  function sync() {
    if (!player || !player.loadVideoById) return;
    var v = S.video;
    $('#idle').style.display = v ? 'none' : '';
    if (!v) { if (loaded) { player.stopVideo(); loaded = null; } return; }
    var key = v.id + ':' + S.start;
    if (key === loaded) return;
    loaded = key;
    player.loadVideoById({ videoId: v.id, startSeconds: Math.max(0, (Date.now() + offset - S.start) / 1000) });
  }
  $('#vol').oninput = function () { if (player && player.setVolume) player.setVolume(+this.value); };

  // ---- Crowd ----
  var COL = ['#3f8f8a', '#f4f1f7', '#6fc9a0', '#5b3fb0', '#e9e0c2', '#d9533a', '#a9a26a', '#6fb07a', '#f1e4ee'], TY = ['horn', 'mask', 'hat', 'bunny', 'horn'];
  function hash(s) { var h = 0; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
  function crowd() {
    var html = SR.cac(76, 50) + SR.cac(5, 44);
    S.users.slice().sort(function (a, b) { return 0; }).forEach(function (u) {
      var h = hash(u.name + u.id), isDj = u.id === S.dj;
      var c = isDj ? [50, 34, 1.5, COL[h % 9], TY[h % 5]] : [8 + (h >> 3) % 84, 30 + (h >> 7) % 32, 1 + (h % 5) / 10, COL[h % 9], TY[(h >> 2) % 5]];
      html += SR.crit(c, u.id === meId ? 3 : 0).replace('<div class="crit', '<div title="' + esc(u.name) + (isDj ? ' (DJ)' : '') + '" class="crit');
    });
    SR.crowd.innerHTML = html;
  }

  // ---- Render ----
  function render() {
    var dj = byId(S.dj);
    $('#djn').textContent = dj ? dj.name : '–';
    $('#np').textContent = S.video ? S.video.title : 'Nothing playing';
    var tot = S.w + S.m; $('#appr').textContent = tot ? Math.round(S.w / tot * 100) + '%' : '--';
    var u = byId(meId); if (u) { $('#pts').textContent = u.points; $('#plays').textContent = u.plays; }
    var inQ = S.queue.indexOf(meId) >= 0;
    $('#dj').textContent = inQ ? 'Leave the booth' : 'Click to DJ'; $('#dj').classList.toggle('on', inQ);
    $('#nxt').textContent = pl[0] ? pl[0].title : 'Add songs in My playlists';
    $('#skip').disabled = !S.dj || (S.dj !== meId && !isOwner);
    if (S.start !== lastStart) { myVote = null; lastStart = S.start; }
    $('#woot').setAttribute('aria-pressed', myVote === 'w'); $('#meh').setAttribute('aria-pressed', myVote === 'm');
    $('#woot').disabled = $('#meh').disabled = !S.video || S.dj === meId;
    crowd(); sync();
  }
  socket.on('state', function (s) { S = s; offset = s.now - Date.now(); render(); });
  setInterval(function () {
    var t = S.start && S.duration ? (S.start + S.duration - (Date.now() + offset)) / 1000 : null;
    $('#time').textContent = t == null ? '--:--' : fmt(t);
  }, 500);

  // ---- Chat ----
  var log = $('#log'); log.textContent = '';
  function say(n, t, cls) {
    var d = mk('div'); if (n) d.appendChild(mk('b', n + ': ')); d.appendChild(document.createTextNode(t)); if (cls) d.className = cls;
    log.appendChild(d); while (log.children.length > 150) log.firstChild.remove(); log.scrollTop = log.scrollHeight;
  }
  socket.on('chat', function (m) { say(m.name, m.text); });
  socket.on('history', function (a) { log.textContent = ''; a.forEach(function (m) { say(m.name, m.text); }); });
  socket.on('toast', function (t) { say('', t, 'sys'); });
  $('#msg').addEventListener('keydown', function (e) { if (e.key === 'Enter' && this.value.trim()) { socket.emit('chat', this.value); this.value = ''; } });

  // ---- Actions ----
  $('#woot').onclick = function () { myVote = myVote === 'w' ? null : 'w'; socket.emit('vote', myVote); render(); };
  $('#meh').onclick = function () { myVote = myVote === 'm' ? null : 'm'; socket.emit('vote', myVote); render(); };
  $('#skip').onclick = function () { socket.emit('skip'); };
  $('#share').onclick = function () { var t = location.href; if (navigator.clipboard) navigator.clipboard.writeText(t).then(function () { say('', 'Room link copied.', 'sys'); }); };
  $('#dj').onclick = function () {
    var inQ = S.queue.indexOf(meId) >= 0;
    if (!inQ && !pl.length) { openPl('Add at least one song before you DJ.'); return; }
    socket.emit('queue', !inQ);
  };
  socket.on('playlist', function (a) { pl = a; renderPl(); render(); });
  socket.on('kicked', function (m) { alert(m); location.href = '/lobby.html'; });

  // ---- Playlist dialog ----
  var dlg = mk('dialog'); dlg.id = 'plist';
  dlg.innerHTML = '<h2>My playlist</h2><p id="plmsg" class="hint"></p><div class="row"><input id="plq" placeholder="Paste a YouTube link, or search" aria-label="YouTube link or search"><button id="pladd" type="button">Add</button></div><ul id="plres"></ul><h3>Plays in this order</h3><ul id="pllist"></ul><button id="plclose" type="button">Done</button>';
  document.body.appendChild(dlg);
  function plmsg(t) { $('#plmsg').textContent = t || ''; }
  function openPl(m) { plmsg(m); renderPl(); if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', ''); }
  function addSong(o) { if (pl.some(function (p) { return p.id === o.id; })) { plmsg('Already in your playlist.'); return; } pl.push({ id: o.id, title: o.title }); save(); renderPl(); render(); plmsg('Added.'); }
  function renderPl() {
    var ul = $('#pllist'); ul.textContent = '';
    if (!pl.length) ul.appendChild(mk('li', 'Nothing yet.'));
    pl.forEach(function (p, i) {
      var li = mk('li'); li.appendChild(mk('span', p.title));
      var up = mk('button', '↑'); up.setAttribute('aria-label', 'Move up'); up.onclick = function () { if (i) { pl.splice(i - 1, 0, pl.splice(i, 1)[0]); save(); renderPl(); render(); } };
      var rm = mk('button', '✕'); rm.setAttribute('aria-label', 'Remove'); rm.onclick = function () { pl.splice(i, 1); save(); renderPl(); render(); };
      li.appendChild(up); li.appendChild(rm); ul.appendChild(li);
    });
  }
  $('#mypl').onclick = function () { openPl(''); };
  $('#plclose').onclick = function () { dlg.close(); };
  function doAdd() {
    var v = $('#plq').value.trim(); if (!v) return; $('#plres').textContent = ''; plmsg('');
    var m = v.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([\w-]{11})/) || (/^[\w-]{11}$/.test(v) ? [0, v] : null);
    if (m) {
      fetch('/api/info?id=' + m[1]).then(function (r) { return r.json(); }).then(function (j) { if (j.error) plmsg(j.error); else { addSong(j); $('#plq').value = ''; } }).catch(function () { plmsg('Could not reach the server.'); });
    } else {
      fetch('/api/search?q=' + encodeURIComponent(v)).then(function (r) { return r.json(); }).then(function (j) {
        if (j.note) plmsg(j.note);
        (j.results || []).forEach(function (r) { var li = mk('li'); li.appendChild(mk('span', r.title)); var b = mk('button', 'Add'); b.onclick = function () { addSong(r); }; li.appendChild(b); $('#plres').appendChild(li); });
      }).catch(function () { plmsg('Search failed.'); });
    }
  }
  $('#pladd').onclick = doAdd;
  $('#plq').addEventListener('keydown', function (e) { if (e.key === 'Enter') doAdd(); });

  // ---- Join (the click also unlocks audio autoplay) ----
  var ov = mk('div', null, 'ov');
  ov.innerHTML = '<div class="card" role="dialog" aria-label="Join the room"><h1 id="ovt">Join the room</h1><p id="ovm" class="hint"></p><button id="ovgo" type="button">Enter</button></div>';
  document.body.appendChild(ov);
  function join() {
    socket.emit('join', ROOM, function (r) {
      if (r.error) { $('#ovm').textContent = r.error; return; }
      meId = r.id; myName = r.name; isOwner = r.owner;
      $('#myname').textContent = r.name; $('.room').textContent = r.room; document.title = 'Spinroom – ' + r.room;
      started = true; ov.remove(); render();
    });
  }
  fetch('/api/me').then(function (r) { return r.json(); }).then(function (j) {
    if (!j.user) { location.href = '/'; return; }
    $('#ovt').textContent = 'Hi, ' + j.user.name;
    fetch('/api/playlist').then(function (r) { return r.json(); }).then(function (p) { pl = p.songs || []; renderPl(); render(); });
  });
  $('#ovgo').onclick = join;
  socket.on('connect_error', function () { location.href = '/'; });
  socket.on('connect', function () { if (started) join(); });
  var lo = document.querySelector('a[href="#out"]');
  if (lo) lo.onclick = function (e) { e.preventDefault(); fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(function () { location.href = '/'; }); };
})();
