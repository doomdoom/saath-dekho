// Injected into any web page opened in Saath Dekho's in-app browser.
// Finds the main <video> on the page (also inside same-origin iframes), reports play/pause/seek
// to the app via window.SDPage.event(json), and applies commands sent back as __sd.cmd({pos, playing}).
(function () {
  if (window.__sd) return;
  var v = null, quietUntil = 0;
  function quiet() { return Date.now() < quietUntil; }
  function emit(o) { try { SDPage.event(JSON.stringify(o)); } catch (e) {} }

  function videos(doc, out) {
    var list = doc.querySelectorAll('video');
    for (var i = 0; i < list.length; i++) out.push(list[i]);
    var frames = doc.querySelectorAll('iframe');
    for (var j = 0; j < frames.length; j++) {
      try { if (frames[j].contentDocument) videos(frames[j].contentDocument, out); } catch (e) { /* cross-origin */ }
    }
    return out;
  }

  // Prefer the video that is playing, then one with a known length, then the biggest on screen.
  function best() {
    var all = videos(document, []), pick = null, top = -1;
    for (var i = 0; i < all.length; i++) {
      var x = all[i], r = x.getBoundingClientRect();
      var score = r.width * r.height + (x.paused ? 0 : 1e8) + (x.duration > 0 ? 1e7 : 0);
      if (score > top) { top = score; pick = x; }
    }
    return pick;
  }

  // The site paused the show to play an ad (another video is playing, or ARY says so): that is not a pause to copy to the partner.
  function adPlaying(x) {
    try { if (window.__aryAdBlockedState && window.__aryAdBlockedState().isAdPlaying) return true; } catch (e) {}
    var all = videos(document, []);
    for (var i = 0; i < all.length; i++) if (all[i] !== x && !all[i].paused && !all[i].ended) return true;
    return false;
  }
  var adWas = false;
  setInterval(function () {
    var on = !!(v && adPlaying(v));
    if (on && !adWas) emit({ t: 'ad', on: true });
    adWas = on;
  }, 1000);

  function attach(x) {
    if (v === x) return;
    v = x;
    if (x.__sdHooked) { emit({ t: 'found' }); return; }
    x.__sdHooked = true;
    x.addEventListener('play', function () { if (v === x && !quiet()) emit({ t: 'play', pos: x.currentTime }); });
    x.addEventListener('pause', function () {
      if (v === x && !quiet() && !x.seeking && !x.ended && !adPlaying(x)) emit({ t: 'pause', pos: x.currentTime });
    });
    x.addEventListener('seeked', function () {
      if (v === x && !quiet()) emit({ t: 'seek', pos: x.currentTime, playing: !x.paused });
    });
    emit({ t: 'found' });
  }

  setInterval(function () {
    var x = best();
    if (x && (x !== v) && (!v || !v.isConnected || (v.paused && !x.paused))) attach(x);
    if (v && voWant && v.muted && !v.paused) { v.muted = false; if (!v.volume) v.volume = 1; }   // sites mute again after ads; their unmute button is hidden here
    if (v) emit({ t: 'tick', pos: v.currentTime || 0, playing: !v.paused && !v.ended });
    if (location.href !== lastUrl) { lastUrl = location.href; emit({ t: 'url', url: lastUrl }); }   // the site moved to another page (e.g. an episode was tapped)
  }, 1000);
  var lastUrl = '';

  // ---- Live share: send this page's video to the partner over WebRTC (for sites only one phone can open) ----
  var sc = null, scFrom = null, scTx = null, scIce = null;
  function scGather(pc) {
    return new Promise(function (res) {
      if (pc.iceGatheringState === 'complete') return res();
      var t = setTimeout(res, 4000);
      pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
    });
  }
  function scStream(x) { return x.captureStream ? x.captureStream() : x.mozCaptureStream(); }
  // Retry a cross-origin video with CORS so it can be captured (works when the video server allows it).
  function scCors(x, done) {
    var src = x.currentSrc, t = x.currentTime;
    if (!src || src.indexOf('blob:') === 0 || x.crossOrigin) return done(false);
    var fin = function (ok) { x.removeEventListener('loadeddata', good); x.removeEventListener('error', bad); done(ok); };
    var good = function () { fin(true); };
    var bad = function () { x.removeAttribute('crossorigin'); x.src = src; x.currentTime = t; x.play(); fin(false); };
    x.addEventListener('loadeddata', good); x.addEventListener('error', bad);
    x.crossOrigin = 'anonymous'; x.src = src; x.currentTime = t; var p = x.play(); if (p && p.catch) p.catch(function () {});
  }
  function scFeed(x) {                       // put x's picture and sound on the connection
    var s;
    try { s = scStream(x); } catch (e) { return false; }
    scFrom = x;
    var put = function () {
      if (!sc || scFrom !== x) return;
      var vt = s.getVideoTracks()[0], at = s.getAudioTracks()[0];
      if (vt) scTx.video.sender.replaceTrack(vt);
      if (at) scTx.audio.sender.replaceTrack(at);
    };
    put(); s.onaddtrack = put;                // tracks appear once the video is actually playing
    return true;
  }
  function scStart(ice) {
    scStop();
    var x = v || best();
    if (!x) { emit({ t: 'sc-error', why: 'novideo' }); return; }
    scIce = ice;
    sc = new RTCPeerConnection({ iceServers: ice || [] });
    scTx = { video: sc.addTransceiver('video', { direction: 'sendonly' }), audio: sc.addTransceiver('audio', { direction: 'sendonly' }) };
    sc.onconnectionstatechange = function () { if (sc) emit({ t: 'sc-state', s: sc.connectionState }); };
    var go = function () {
      var pc = sc;
      pc.createOffer().then(function (o) { return pc.setLocalDescription(o); })
        .then(function () { return scGather(pc); })
        .then(function () { if (sc === pc) emit({ t: 'sc-offer', sdp: pc.localDescription.sdp }); })
        .catch(function (e) { emit({ t: 'sc-error', why: 'webrtc', msg: String(e) }); });
    };
    if (scFeed(x)) return go();
    scCors(x, function (ok) {
      if (ok && scFeed(x)) go();
      else { emit({ t: 'sc-error', why: 'protected' }); scStop(); }
    });
  }
  function scStop() { if (sc) { try { sc.close(); } catch (e) {} } sc = null; scFrom = null; scTx = null; }
  setInterval(function () {                   // the page switched to another video: follow it
    if (!sc || !v || v === scFrom) return;
    scFeed(v);
  }, 1500);

  // ---- Video-only mode: the page sits inside the app's player box, so show just the video, full size ----
  var voWant = false, voVid = null, voOld = null, voCtl = false, voStyle = null;
  var VO_CSS = ';position:fixed!important;left:0!important;top:0!important;right:auto!important;bottom:auto!important;' +
    'width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;margin:0!important;' +
    'transform:none!important;object-fit:contain!important;background:#000!important;z-index:2147483647!important;';
  function voOff() {
    if (voVid) { if (voOld === null) voVid.removeAttribute('style'); else voVid.setAttribute('style', voOld); voVid.controls = voCtl; voVid.removeAttribute('data-sdvo'); }
    if (voStyle && voStyle.parentNode) voStyle.parentNode.removeChild(voStyle);
    voVid = null; voStyle = null;
  }
  function voApply() {
    if (!voWant) return voOff();
    var x = v || best();
    if (!x || x === voVid) return;
    voOff();
    voVid = x; voOld = x.getAttribute('style'); voCtl = x.controls;
    x.setAttribute('style', (voOld || '') + VO_CSS);
    x.controls = true;
    x.setAttribute('data-sdvo', '1');
    if (x.muted) { x.muted = false; x.volume = 1; }   // sites start muted and their unmute button is hidden in video-only view
    var d = x.ownerDocument;
    voStyle = d.createElement('style');
    // Hide the whole site (headers, menus, logos that sit above the player); only the video stays visible.
    voStyle.textContent = 'html,body{overflow:hidden!important;background:#000!important}' +
      'body{visibility:hidden!important}video[data-sdvo]{visibility:visible!important}' +
      // sites test for ad blockers with an off-screen "ad" box: keep it visible or they refuse to play (ARY)
      '.adsbox,.ad-banner,.pub_300x250,.pub_300x250m,.pub_728x90,.text-ad,.textAd,.text_ad,.text_ads,.text-ads,.text-ad-links{visibility:visible!important}';
    d.documentElement.appendChild(voStyle);
  }
  setInterval(function () { if (voWant) voApply(); }, 1000);

  window.__sd = {
    cmd: function (m) {
      if (typeof m.videoOnly === 'boolean') { voWant = m.videoOnly; return voApply(); }
      if (typeof m.vol === 'number') { var vv = v || best(); if (vv && isFinite(m.vol)) vv.volume = Math.max(0, Math.min(1, m.vol)); return; }
      if (m.share === 'start') return scStart(m.ice);
      if (m.share === 'answer') { if (sc) sc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(function (e) { emit({ t: 'sc-error', why: 'webrtc', msg: String(e) }); }); return; }
      if (m.share === 'stop') return scStop();
      if (!v) { var x = best(); if (x) attach(x); }
      if (!v) { emit({ t: 'novideo' }); return; }
      quietUntil = Date.now() + 1500;
      if (typeof m.pos === 'number' && isFinite(m.pos) && Math.abs(v.currentTime - m.pos) > 1) v.currentTime = m.pos;
      if (m.playing === true) { if (v.muted) { v.muted = false; v.volume = 1; } var p = v.play(); if (p && p.catch) p.catch(function () { emit({ t: 'blocked' }); }); }
      else if (m.playing === false) v.pause();
    }
  };
})();
