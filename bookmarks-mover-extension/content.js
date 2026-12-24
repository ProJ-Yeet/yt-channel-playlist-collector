// Bridges window.postMessage (page world, where the YCFP userscript and the
// Music Library website run) to chrome.runtime messaging (extension world,
// where background.js has chrome.bookmarks access). Two protocols:
//   ycfpBmx  — bookmark requests, answered by background.js
//   ycfpWork — the link between the Music Library website and the YouTube tab
//              that does its work (see background.js)

(function () {
  'use strict';

  // The YouTube tab background.js opened for the website's tools. The mark is
  // kept in sessionStorage because YouTube drops the #hash as it loads.
  const onYouTube = /(^|\.)youtube\.com$/.test(location.hostname);
  if (onYouTube && location.hash.includes('ycfp-worker')) {
    try { sessionStorage.setItem('ycfp-worker', '1'); } catch (e) { /* no storage */ }
  }

  function onMessage(ev) {
    if (ev.source !== window) return;
    if (ev.origin !== location.origin) return;
    const d = ev.data;
    if (!d || !d.reqId) return;
    const tag = d.ycfpBmx ? 'ycfpBmx' : d.ycfpWork ? 'ycfpWork' : null;
    if (!tag || d[tag] === 'result' || d[tag] === 'event') return;

    const answer = (payload) => window.postMessage(
      Object.assign({}, payload, { [tag]: 'result', reqId: d.reqId }), location.origin);
    try {
      chrome.runtime.sendMessage(d, (res) => answer(res || {
        ok: false,
        error: chrome.runtime.lastError
          ? chrome.runtime.lastError.message
          : 'No response from the YCFP Bookmarks Mover background script.',
      }));
    } catch (e) {
      // The extension was reloaded while this page stayed open.
      answer({ ok: false, error: 'The YCFP Bookmarks Mover extension was reloaded: reload this page.' });
    }
  }
  window.addEventListener('message', onMessage);

  // background.js → this page: a message from the other side of the link, or
  // "the bookmarks changed".
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.ycfpWork) return false;
    if (msg.ycfpWork === 'isWorker') {
      let on = false;
      try { on = onYouTube && sessionStorage.getItem('ycfp-worker') === '1'; } catch (e) { /* no storage */ }
      sendResponse({ worker: on });
      return false;
    }
    window.postMessage(Object.assign({}, msg, { ycfpWork: 'event' }), location.origin);
    sendResponse({ ok: true });
    return false;
  });

  console.info('[YCFP mover] content bridge active — waiting for requests.');
})();
