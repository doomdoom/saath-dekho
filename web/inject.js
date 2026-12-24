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

  function attach(x) {
    if (v === x) return;
    v = x;
    if (x.__sdHooked) { emit({ t: 'found' }); return; }
    x.__sdHooked = true;
    x.addEventListener('play', function () { if (v === x && !quiet()) emit({ t: 'play', pos: x.currentTime }); });
    x.addEventListener('pause', function () {
      if (v === x && !quiet() && !x.seeking && !x.ended) emit({ t: 'pause', pos: x.currentTime });
    });
    x.addEventListener('seeked', function () {
      if (v === x && !quiet()) emit({ t: 'seek', pos: x.currentTime, playing: !x.paused });
    });
    emit({ t: 'found' });
  }

  setInterval(function () {
    var x = best();
    if (x && (x !== v) && (!v || !v.isConnected || (v.paused && !x.paused))) attach(x);
    if (v) emit({ t: 'tick', pos: v.currentTime || 0, playing: !v.paused && !v.ended });
  }, 1000);

  window.__sd = {
    cmd: function (m) {
      if (!v) { var x = best(); if (x) attach(x); }
      if (!v) { emit({ t: 'novideo' }); return; }
      quietUntil = Date.now() + 1500;
      if (typeof m.pos === 'number' && isFinite(m.pos) && Math.abs(v.currentTime - m.pos) > 1) v.currentTime = m.pos;
      if (m.playing === true) { var p = v.play(); if (p && p.catch) p.catch(function () { emit({ t: 'blocked' }); }); }
      else if (m.playing === false) v.pause();
    }
  };
})();
