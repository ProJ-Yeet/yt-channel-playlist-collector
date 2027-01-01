// Music-library filing logic, run against the real userscript source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../channel-full-playlist.user.js'), 'utf8');

const start = source.indexOf('  const LIB_SITE =');
const end = source.indexOf('  function libToast(', start);
const section = source.slice(start, end);

function harness({ videos = {}, buckets = {}, failAddTo = null, extra = {} } = {}) {
  const calls = [];
  const db = { meta: { buckets: JSON.parse(JSON.stringify(buckets)) }, chunks: Array(32).fill(null).map(() => ({})) };
  const ctx = vm.createContext({
    PLAYLIST_CAP: 5000,
    TOPIC_SUFFIX: /\s*-\s*Topic$/i,
    console: { warn() {} },
    loadCfg: () => ({ batchSize: 50, batchDelayMs: 0 }),
    sleep: async () => {},
    archivePatch() {}, invalidateExclCache() {},
    playlistTitleOf: (p) => p,
    journalRemovals: (entries, src, to) => calls.push(['journal', entries.map((e) => `${e.id}@${e.playlistId}`).join(','), src, to && to.id]),
    createPlaylist: async (title, ids) => { calls.push(['create', title, ids.join(',')]); return 'NEW_' + title; },
    addToPlaylist: async (pid, ids) => {
      if (pid === failAddTo) throw new Error('STATUS_FAILED');
      calls.push(['add', pid, ids.join(',')]);
    },
    removeFromPlaylist: async (pid, vid) => calls.push(['removeCur', pid, vid]),
    api: async (path, body) => {
      if (path === 'player') return { videoDetails: { title: 'New one', author: 'Artist - Topic', lengthSeconds: '1000' } };
      if (path === 'browse/edit_playlist') { calls.push(['remove', body.playlistId, body.actions.map((a) => a.removedVideoId).join(',')]); return {}; }
      throw new Error('unexpected api ' + path);
    },
    window: { addEventListener() {}, removeEventListener() {}, postMessage() {} },
    location: { origin: 'https://www.youtube.com' },
    setTimeout, clearTimeout, setInterval, clearInterval, Date, Map, Set, Promise, Object, Array, String, Number, Math, JSON,
    ...extra,
  });
  vm.runInContext(section, ctx);
  // Replace the bridge with an in-memory database.
  for (const [id, v] of Object.entries(videos)) db.chunks[vm.runInContext(`libChunkOf(${JSON.stringify(id)})`, ctx)][id] = v;
  ctx.__db = db;
  vm.runInContext(`libBridge = async (op, args) => {
    const db = __db;
    if (op === 'ping') return { signedIn: true };
    if (op === 'getAll') return JSON.parse(JSON.stringify(db));
    if (op === 'setMeta') { Object.assign(db.meta, JSON.parse(JSON.stringify(args.fields))); return {}; }
    if (op === 'putVideos') { for (const it of args.items) db.chunks[Number(it.chunk.slice(1))][it.id] = JSON.parse(JSON.stringify(it.rec)); return {}; }
    if (op === 'putViews') { (db.views = db.views || {})[args.pid] = args.list; return {}; }
    if (op === 'addLog') { (db.log = db.log || []).push(...JSON.parse(JSON.stringify(args.entries))); return {}; }
    if (op === 'deleteVideos') { for (const it of args.items) delete db.chunks[Number(it.chunk.slice(1))][it.id]; return {}; }
    throw new Error('op ' + op);
  };`, ctx);
  const rec = (id) => {
    for (const c of db.chunks) if (c[id]) return c[id];
    return null;
  };
  return { ctx, calls, db, rec, run: (code) => vm.runInContext(code, ctx) };
}

test('the Hololive category recognises VTubers in general', () => {
  const h = harness();
  const is = (s) => h.run(`LIB_HOLO_RE.test(${JSON.stringify(s)})`);
  for (const s of ['Mori Calliope Ch. hololive-EN', 'しぐれうい', 'にじさんじ', 'Ironmouse', 'VSPO! 【ぶいすぽっ！】', 'indie VTuber cover', '花譜']) assert.ok(is(s), s);
  for (const s of ['Michael Jackson', 'Karaoke Ch.', 'Victor Entertainment', 'THE FIRST TAKE', 'Kanaria']) assert.ok(!is(s), s);
});

const SONGS = { '4-song': [{ id: 'PL_S1', name: 'Songs', n: 5000 }, { id: 'PL_S3', name: 'Songs 3', n: 104 }] };

test('bucket names and next playlist names', () => {
  const h = harness();
  assert.equal(h.run(`libBucketName('3-relax-L')`), '3★ Relax · Long');
  assert.equal(h.run(`libBucketName('4-acoustic')`), '4★ Acoustic');
  assert.equal(h.run(`libNextName('4-song', [{ name: 'Songs 3' }])`), 'Songs 4');
  assert.equal(h.run(`libNextName('3-epic', [{ name: 'Epic' }])`), 'Epic 2');
  assert.equal(h.run(`libNextName('4-soft-L', [])`), '4★ Soft · Long');
});

test('rating a new song files it into its combination and leaves the current playlist', async () => {
  const h = harness({ buckets: SONGS });
  const r = await h.run(`libFile('aaaaaaaaaaa', { c: 'song', s: 4 }, { listId: 'PL_INBOX', canEdit: true })`);
  // 1000 s is over 15 min → Long → its own new playlist.
  assert.equal(r.key, '4-song-L');
  assert.deepEqual(h.calls[0], ['create', '4★ Song · Long', 'aaaaaaaaaaa']);
  assert.deepEqual(h.calls[1], ['removeCur', 'PL_INBOX', 'aaaaaaaaaaa']);
  assert.equal(r.leftCurrent, true);
  const saved = h.rec('aaaaaaaaaaa');
  assert.equal(saved.a, 'Artist');
  assert.equal(saved.f, 'L');
  assert.equal(saved.p, 'NEW_4★ Song · Long');
  assert.ok(h.db.meta.buckets['4-song-L']);
});

test('changing stars moves the song out of its old home', async () => {
  const h = harness({
    buckets: { ...SONGS, '5-song': [{ id: 'PL_BEST', name: 'Best Songs', n: 12 }] },
    videos: { bbbbbbbbbbb: { t: 'x', a: 'y', d: 200, c: 'song', s: 4, f: '', p: 'PL_S3' } },
  });
  await h.run(`libFile('bbbbbbbbbbb', { s: 5 }, { listId: 'PL_S3', canEdit: true, setVideoId: 'SV' })`);
  assert.deepEqual(h.calls.filter((c) => c[0] !== 'journal'), [
    ['add', 'PL_BEST', 'bbbbbbbbbbb'],
    ['removeCur', 'PL_S3', 'bbbbbbbbbbb'],
  ]);
  assert.equal(h.rec('bbbbbbbbbbb').p, 'PL_BEST');
  assert.equal(h.db.meta.buckets['5-song'][0].n, 13);
});

const SHORT_SONG = { t: 'x', a: 'y', d: 200, c: 'song', s: 3, f: '', p: 'PL_SOFT' };
const WITH_SOFT = (chain) => ({ '4-song': chain, '3-song': [{ id: 'PL_SOFT', name: 'Soft songs', n: 9 }] });

test('a full playlist rolls over to the next one', async () => {
  const h = harness({ buckets: WITH_SOFT([{ id: 'PL_S3', name: 'Songs 3', n: 5000 }]), videos: { ccccccccccc: SHORT_SONG } });
  await h.run(`libFile('ccccccccccc', { s: 4 }, {})`);
  assert.deepEqual(h.calls[0], ['create', 'Songs 4', 'ccccccccccc']);
  assert.equal(h.db.meta.buckets['4-song'].length, 2);
  assert.equal(h.rec('ccccccccccc').p, 'NEW_Songs 4');
});

test('an out-of-date count that hits a full playlist also rolls over', async () => {
  const h = harness({ buckets: WITH_SOFT([{ id: 'PL_S3', name: 'Songs 3', n: 4950 }]), videos: { ddddddddddd: SHORT_SONG }, failAddTo: 'PL_S3' });
  await h.run(`libFile('ddddddddddd', { s: 4 }, {})`);
  assert.deepEqual(h.calls[0], ['create', 'Songs 4', 'ddddddddddd']);
});

test('songs rated on the website are moved in batches', async () => {
  const h = harness({
    buckets: { ...SONGS, '3-relax': [{ id: 'PL_RELAX', name: 'Relaxing Music', n: 10 }] },
    videos: {
      e1eeeeeeeee: { t: 'a', d: 100, c: 'relax', s: 3, f: '', p: 'PL_S3' }, // changed on the site
      e2eeeeeeeee: { t: 'b', d: 100, c: 'relax', s: 3, f: '', p: 'PL_S1' }, // changed on the site
      e3eeeeeeeee: { t: 'c', d: 100, c: 'song', s: 4, f: '', p: 'PL_S3' },  // already right
    },
  });
  const n = await h.run('libSyncPending()');
  assert.equal(n, 2);
  const nonJournal = h.calls.filter((c) => c[0] !== 'journal');
  assert.deepEqual([nonJournal[0][0], nonJournal[0][1], nonJournal[0][2].split(',').sort().join(',')],
    ['add', 'PL_RELAX', 'e1eeeeeeeee,e2eeeeeeeee']);
  assert.deepEqual(nonJournal.slice(1).sort(), [['remove', 'PL_S1', 'e2eeeeeeeee'], ['remove', 'PL_S3', 'e1eeeeeeeee']]);
  assert.equal(h.rec('e1eeeeeeeee').p, 'PL_RELAX');
  assert.equal(h.rec('e3eeeeeeeee').p, 'PL_S3');
});

test('an unused same-name copy is dropped from the playlist chain', async () => {
  const h = harness({
    buckets: { '4-soft': [{ id: 'PL_REAL', name: '4★ Soft', n: 2 }, { id: 'PL_COPY', name: '4★ Soft', n: 2 }, { id: 'PL_SOFT2', name: '4★ Soft 2', n: 0 }] },
    videos: { f1fffffffff: { t: 'a', d: 100, c: 'soft', s: 4, f: '', p: 'PL_REAL' } },
  });
  const n = await h.run('libSyncPending()');
  assert.equal(n, 0);
  assert.deepEqual(h.db.meta.buckets['4-soft'].map((p) => p.id), ['PL_REAL', 'PL_SOFT2']);
  assert.equal(h.rec('f1fffffffff').p, 'PL_REAL');
});

// Dead songs: a suspect is only removed when a logged-out player call says it
// is really gone; then it leaves the playlist and stays on record with z.
function deadHarness(players, views = {}) {
  const vid = (t) => ({ t, a: 'x', d: 200, c: 'song', s: 4, f: '', p: 'PL_S3' });
  const videos = { aaaaaaaaaa1: vid('deleted one'), aaaaaaaaaa2: vid('plays fine'), aaaaaaaaaa3: vid('blocked here'), aaaaaaaaaa4: vid('age gate'), aaaaaaaaaa5: vid('healthy') };
  const entries = Object.keys(videos).map((id) => ({ id, dead: id === 'aaaaaaaaaa1', views: views[id] ?? null }));
  const hidden = new Set(entries.filter((e) => ['aaaaaaaaaa2', 'aaaaaaaaaa3', 'aaaaaaaaaa4'].includes(e.id)));
  const read = Object.assign(entries.slice(), { hiddenEntries: hidden });
  return harness({
    buckets: { '4-song': [{ id: 'PL_S3', name: '4★ Song 3', n: 5 }] },
    videos,
    extra: {
      ORIGIN: 'https://www.youtube.com',
      ytcfgGet: () => 'x',
      textOf: (t) => (t && t.simpleText) || '',
      lsSet() {}, parsePlaylistId: (p) => p, saveCfg() {},
      deadKind: (v) => (v.dead ? 'deleted' : null),
      readWithUnavailable: async () => read,
      fetch: async (url, opt) => {
        const id = JSON.parse(opt.body).videoId;
        return { ok: true, json: async () => ({ playabilityStatus: players[id] || { status: 'OK' } }) };
      },
    },
  });
}

test('only confirmed dead songs are taken out and kept on record', async () => {
  const h = deadHarness({
    aaaaaaaaaa1: { status: 'ERROR', reason: 'This video has been removed by the uploader' },
    aaaaaaaaaa2: { status: 'UNPLAYABLE', reason: 'The page needs to be reloaded.' },
    aaaaaaaaaa3: { status: 'UNPLAYABLE', reason: 'The uploader has not made this video available in your country' },
    aaaaaaaaaa4: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' },
  });
  await h.run('libLoad(true)');
  const dead = await h.run(`libCheckPlaylist({ id: 'PL_S3', name: '4★ Song 3' })`);
  assert.deepEqual(JSON.parse(JSON.stringify(dead.map((d) => d.id).sort())), ['aaaaaaaaaa1', 'aaaaaaaaaa3']);
  const removed = h.calls.filter((c) => c[0] === 'remove');
  assert.deepEqual(removed.map((c) => c[2].split(',').sort().join(',')), ['aaaaaaaaaa1,aaaaaaaaaa3']);
  assert.ok(h.calls.some((c) => c[0] === 'journal' && c[2] === 'dead'));
  assert.match(h.rec('aaaaaaaaaa1').z.why, /removed by the uploader/);
  assert.equal(h.rec('aaaaaaaaaa3').z.pl, 'PL_S3');
  assert.equal(h.rec('aaaaaaaaaa3').z.pn, '4★ Song 3');
  for (const id of ['aaaaaaaaaa2', 'aaaaaaaaaa4', 'aaaaaaaaaa5']) assert.equal(h.rec(id).z, undefined, id);
  assert.equal(h.db.meta.buckets['4-song'][0].n, 3);
});

test('the dead check saves the view counts it read', async () => {
  const h = deadHarness({}, { aaaaaaaaaa2: 1200000, aaaaaaaaaa5: 0 });
  await h.run('libLoad(true)');
  await h.run(`libCheckPlaylist({ id: 'PL_S3', name: '4★ Song 3' })`);
  assert.deepEqual({ ...h.db.views }, { PL_S3: 'aaaaaaaaaa2:1200000,aaaaaaaaaa5:0' });
  // None read (another page language, an older layout): nothing is overwritten.
  const none = deadHarness({});
  await none.run('libLoad(true)');
  await none.run(`libCheckPlaylist({ id: 'PL_S3', name: '4★ Song 3' })`);
  assert.equal(none.db.views, undefined);
});

test('dead songs are not moved by the sync, and rating one again revives it', async () => {
  const h = harness({
    buckets: { '4-song': [{ id: 'PL_S3', name: '4★ Song 3', n: 1 }], '5-song': [{ id: 'PL_BEST', name: '5★ Song', n: 1 }] },
    videos: { fffffffffff: { t: 'gone', d: 100, c: 'song', s: 5, f: '', p: 'PL_S3', z: { at: 1, why: 'deleted' } } },
  });
  assert.equal(await h.run('libSyncPending()'), 0);
  await h.run(`libFile('fffffffffff', { s: 5 }, {})`);
  assert.equal(h.rec('fffffffffff').z, undefined);
  assert.equal(h.rec('fffffffffff').p, 'PL_BEST');
});

test('visitor reports are checked from here before anything is removed', async () => {
  const h = deadHarness({ aaaaaaaaaa1: { status: 'ERROR', reason: 'Video unavailable' } });
  const cleared = [];
  h.ctx.__reports = [{ id: 'aaaaaaaaaa1', why: 'thumb' }, { id: 'aaaaaaaaaa5', why: 'e150' }, { id: 'zzzzzzzzzzz', why: 'thumb' }];
  h.ctx.__cleared = cleared;
  h.run(`{ const inner = libBridge; libBridge = async (op, args) => {
    if (op === 'getReports') return __reports;
    if (op === 'clearReports') { __cleared.push(...args.ids); return {}; }
    return inner(op, args);
  }; }`);
  const dead = await h.run('libHandleReports()');
  assert.equal(dead.length, 1);
  assert.equal(h.rec('aaaaaaaaaa1').z.why, 'Video unavailable');
  assert.equal(h.rec('aaaaaaaaaa5').z, undefined);
  assert.deepEqual(h.calls.filter((c) => c[0] === 'remove').map((c) => c[2]), ['aaaaaaaaaa1']);
  assert.deepEqual([...cleared].sort(), ['aaaaaaaaaa1', 'aaaaaaaaaa5', 'zzzzzzzzzzz']);
});

test('songs deleted on the website leave their playlist, then the library', async () => {
  const h = harness({
    buckets: SONGS,
    videos: {
      f1fffffffff: { t: 'a', d: 100, c: 'song', s: 4, f: '', p: 'PL_S3', del: 1 },
      f2fffffffff: { t: 'b', d: 100, c: 'song', s: 4, f: '', p: 'PL_S1', z: { at: 1 }, del: 1 }, // dead: no playlist call
      f3fffffffff: { t: 'c', d: 100, c: 'song', s: 4, f: '', p: 'PL_S3' },
    },
  });
  assert.equal(await h.run('libSyncDeletes()'), 2);
  assert.deepEqual(h.calls.filter((c) => c[0] !== 'journal'), [['remove', 'PL_S3', 'f1fffffffff']]);
  assert.deepEqual(h.calls.find((c) => c[0] === 'journal'), ['journal', 'f1fffffffff@PL_S3', 'library', null]);
  assert.equal(h.rec('f1fffffffff'), null);
  assert.equal(h.rec('f2fffffffff'), null);
  assert.ok(h.rec('f3fffffffff'));
  assert.equal(h.db.meta.buckets['4-song'][1].n, 103);
  // Nothing left for the move step either.
  assert.equal(await h.run('libSyncPending()'), 0);
});

test('a deleted song rated again on YouTube stays in the library', async () => {
  const h = harness({ buckets: SONGS, videos: { g1ggggggggg: { t: 'a', a: 'b', d: 100, c: 'song', s: 4, f: '', p: 'PL_S3', del: 1 } } });
  await h.run(`libFile('g1ggggggggg', { s: 4 }, {})`);
  assert.equal(h.rec('g1ggggggggg').del, undefined);
});

// The rating strip on a tiny stand-in for the DOM.
function stripHarness(opts) {
  const errors = [];
  const h = harness({ ...opts, extra: {
    el: (tag, attrs = {}, ...kids) => {
      const on = new Set(String(attrs.class || '').split(' '));
      return { attrs, kids, classList: { contains: (c) => on.has(c), add: (c) => on.add(c), remove: (c) => on.delete(c), toggle: (c, v) => (v ? on.add(c) : on.delete(c)) },
        on: {}, addEventListener(n, fn) { this.on[n] = fn; }, append(...k) { this.kids.push(...k); } };
    },
    markRowDone: (id) => h.calls.push(['rowDone', id]),
    showQuickActionError: (m) => errors.push(m),
  } });
  h.run(source.slice(source.indexOf('  let libRateQueue'), source.indexOf('  // --- 🗂 dialog')));
  const strip = (id, ctx) => {
    h.ctx.__args = [id, ctx];
    const wrap = h.run('buildRatingStrip(...__args)');
    const buttons = wrap.kids.flatMap((row) => row.kids);
    const find = (x) => buttons.find((b) => b.attrs['data-c'] === x || b.attrs.title === x);
    return {
      wrap,
      click: (x) => find(x).on.click({ preventDefault() {}, stopPropagation() {} }),
      on: (x) => find(x).classList.contains('ycfp-on'),
      ticks: () => wrap.kids.filter((k) => k.attrs.class === 'ycfp-rate-tick').length,
    };
  };
  return { ...h, errors, strip, idle: () => h.run('libRateQueue') };
}
const RATED = { t: 'T', a: 'A', d: 200, c: 'song', s: 4, f: '', p: 'PL_4S' };
const CHAINS = { '4-song': [{ id: 'PL_4S', name: '4S', n: 9 }], '4-music': [{ id: 'PL_4M', name: '4M', n: 9 }], '5-music-S': [{ id: 'PL_5MS', name: '5MS', n: 9 }] };

test('strip: clicks during a save show at once, are queued and saved together', async () => {
  const h = stripHarness({ videos: { aaaaaaaaaaa: RATED }, buckets: CHAINS });
  await h.run('libLoad()');
  const s = h.strip('aaaaaaaaaaa', { listId: 'PL_4S', canEdit: true });
  s.click('music');
  await Promise.resolve(); // the first save starts
  s.click('5 stars');
  s.click('Secondary');
  assert.ok(s.on('music') && s.on('5 stars') && s.on('Secondary'));
  await h.idle();
  const { c, s: stars, f, p } = h.rec('aaaaaaaaaaa');
  assert.deepEqual([c, stars, f, p], ['music', 5, 'S', 'PL_5MS']);
  assert.equal(s.ticks(), 1); // one ✓, after the last save
  assert.deepEqual(h.calls.filter((x) => x[0] === 'add').map((x) => x[1]), ['PL_4M', 'PL_5MS']);
  // Taken out of the playlist you are in only once.
  assert.equal(h.calls.filter((x) => x[0] === 'removeCur').length, 1);
  assert.deepEqual(h.errors, []);
});

test('strip: clicking back to the first rating really puts the song back', async () => {
  const h = stripHarness({ videos: { aaaaaaaaaaa: RATED }, buckets: CHAINS });
  await h.run('libLoad()');
  const s = h.strip('aaaaaaaaaaa', { listId: 'PL_4S', canEdit: true });
  s.click('music');
  await h.idle();
  s.click('song');
  await h.idle();
  assert.equal(h.rec('aaaaaaaaaaa').p, 'PL_4S');
  assert.ok(h.calls.some((x) => x[0] === 'add' && x[1] === 'PL_4S'));
});

const LIB_X = { t: 'X', a: 'A', d: 200, c: 'song', s: 5, f: '', p: 'PL_4S', r: 7, k: [0, 5] };
const X = 'aaaaaaaaaaa';

test('clean-up: a removed library song leaves the library, and Undo restores its rating', async () => {
  const h = harness({ videos: { [X]: LIB_X, bbbbbbbbbbb: { ...LIB_X } }, buckets: CHAINS });
  h.ctx.entries = [{ id: X, playlistId: 'PL_4S' }];
  await h.run('libNoteRemoved(entries, [], () => {})');
  assert.equal(h.rec(X), null);
  assert.ok(h.rec('bbbbbbbbbbb'));
  assert.equal(h.ctx.entries[0].lib.s, 5);
  await h.run('libRestoreRecs(entries)');
  const back = h.rec(X);
  assert.deepEqual([back.s, back.r, back.p, back.k.join()], [5, 7, 'PL_4S', '0,5']);
});

test('clean-up: only the copy in its own playlist counts, and a copy kept elsewhere becomes the home', async () => {
  const h = harness({ videos: { [X]: LIB_X }, buckets: CHAINS });
  h.ctx.other = [{ id: X, playlistId: 'PL_other' }];
  await h.run('libNoteRemoved(other, [], () => {})');
  assert.equal(h.rec(X).p, 'PL_4S');
  h.ctx.own = [{ id: X, playlistId: 'PL_4S' }];
  await h.run("libNoteRemoved(own, [{ id: 'aaaaaaaaaaa', playlistId: 'PL_4S' }], () => {})"); // a second copy stays there
  assert.equal(h.rec(X).p, 'PL_4S');
  await h.run("libNoteRemoved(own, [{ id: 'aaaaaaaaaaa', playlistId: 'PL_4M' }], () => {})");
  assert.equal(h.rec(X).p, 'PL_4M');
  assert.equal(h.ctx.own[0].lib, undefined);
});

test('collecting skips library and waiting songs without touching the cached exclusions', async () => {
  const h = harness({ videos: { [X]: LIB_X, ddddddddddd: { ...LIB_X, z: { at: 1 } } }, buckets: CHAINS,
    extra: { dupeKey: (v) => `${v.title}|${v.seconds}`, fuzzBucketAdd() {}, titleVariants: () => [] } });
  h.db.meta.stage = { batch: { items: [{ id: 'wwwwwwwwwww' }] } };
  h.ctx.base = { exclIds: new Set(['zzzzzzzzzzz']), exclKeys: new Set(), exclFuzz: new Map(), gone: 1 };
  const out = await h.run('libKnown({ dedupeByTitleDuration: true }, base)');
  assert.deepEqual([...out.exclIds].sort(), [X, 'wwwwwwwwwww', 'zzzzzzzzzzz']);
  assert.deepEqual([[...out.exclKeys].join(), out.gone, h.ctx.base.exclIds.size], ['X|200', 1, 1]);
});

test('"not duplicates" marks are shared both ways', async () => {
  let here = new Set(['a b']);
  const h = harness({ buckets: CHAINS, extra: { loadUnlinkedPairs: () => new Set(here), saveUnlinkedPairs: (s) => { here = new Set(s); } } });
  h.db.meta.nodup = ['c d'];
  await h.run('libSyncNodup()');
  assert.deepEqual([[...here].sort(), h.db.meta.nodup.slice().sort()], [['a b', 'c d'], ['a b', 'c d']]);
});

test('strip: a category files a new song as 4 stars, and a rated one keeps its stars', async () => {
  const h = stripHarness({ buckets: CHAINS });
  await h.run('libLoad()');
  const s = h.strip('bbbbbbbbbbb', {});
  s.click('music');
  await h.idle();
  assert.deepEqual([h.rec('bbbbbbbbbbb').c, h.rec('bbbbbbbbbbb').s], ['music', 4]);
  assert.equal(s.ticks(), 1);
  s.click('2 stars');
  s.click('song');
  await h.idle();
  assert.deepEqual([h.rec('bbbbbbbbbbb').c, h.rec('bbbbbbbbbbb').s], ['song', 2]);
});

test('strip: a failed save shows the old rating again and does not block the next song', async () => {
  const h = stripHarness({ videos: { aaaaaaaaaaa: RATED, ccccccccccc: { ...RATED } }, buckets: CHAINS, failAddTo: 'PL_4M' });
  await h.run('libLoad()');
  const a = h.strip('aaaaaaaaaaa', {});
  const c = h.strip('ccccccccccc', {});
  a.click('music');
  c.click('5 stars');
  await h.idle();
  assert.equal(h.errors.length, 1);
  assert.ok(a.on('song') && !a.on('music'));
  assert.deepEqual([a.ticks(), c.ticks()], [0, 1]);
  assert.equal(h.rec('ccccccccccc').s, 5);
});

test("the website's log: ratings made here, and past moves copied once", async () => {
  const store = {};
  const T = Date.UTC(2026, 10, 25);
  const buckets = { '3-song': [{ id: 'PL_3S', name: '3★ Song', n: 5 }], '4-song': [{ id: 'PL_4S', name: '4★ Song', n: 5 }] };
  const row = (id, t, from, to, more = {}) => ({ id, t, kind: 'moved', src: 'move', title: `T ${id}`, channel: 'A', playlistId: from, to: to ? [{ id: to }] : [], ...more });
  const h = harness({
    videos: { aaaaaaaaaaa: { ...RATED, s: 3, p: 'PL_3S', g: ['pop'] } }, buckets,
    extra: {
      localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
      evAll: async () => [
        row('ddddddddddd', T + 9e6, 'PLXFF7ObRPc2Q', 'PL_4S'), // out of New batch
        row('bbbbbbbbbbb', T, 'PL_3S', 'PL_4S'), row('ccccccccccc', T, 'PL_3S', 'PL_4S'), row('eeeeeeeeeee', T + 5000, 'PL_3S', 'PL_4S'),
        row('fffffffffff', T + 8e6, 'PL_3S', '', { kind: 'removed', src: 'library', lib: { ...RATED, s: 3, p: 'PL_3S' } }),
        row('ggggggggggg', T + 8.5e6, 'PL_other', 'PL_4S'), // not from the library
        row('hhhhhhhhhhh', Date.now() + 1e6, 'PL_3S', 'PL_4S'), // logged as it was made
      ],
    },
  });
  await h.run(`libFile('aaaaaaaaaaa', { s: 4 })`);
  assert.equal(h.db.log.length, 1);
  assert.deepEqual([h.db.log[0].w, h.db.log[0].items.map((i) => i.slice(3))], ['yt', [['3-song+pop', '4-song+pop']]]);
  await h.run(`libFile('aaaaaaaaaaa', { s: 4 })`); // no change, no entry
  assert.equal(h.db.log.length, 1);
  assert.equal(await h.run('libLogPast()'), 3);
  const past = h.db.log.slice(1);
  assert.deepEqual(Array.from(past, (e) => Array.from(e.items, (i) => `${i[0][0]} ${i[3]}>${i[4]}`).join(', ')),
    ['b 3-song>4-song, c 3-song>4-song, e 3-song>4-song', 'f 3-song>', 'd ?>4-song']);
  assert.equal(past[1].items[0][5].s, 3);
  assert.equal(await h.run('libLogPast()'), 0);
});
