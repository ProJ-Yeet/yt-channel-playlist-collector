const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../channel-full-playlist.user.js'), 'utf8');

// Nov 2026: playlist pages end in a continuationItemViewModel whose outer
// continuationCommand wraps the real one — reads stopped at 100 items.
test('video section token: continuationItemViewModel', () => {
  const ctx = vm.createContext({});
  const start = source.indexOf('  function deepFind(obj, key)');
  const end = source.indexOf('  // Continuation token of the list itself');
  vm.runInContext(source.slice(start, end) + ';this.videoSection = videoSection;', ctx);
  const lock = (id) => ({ lockupViewModel: { contentId: id, contentType: 'LOCKUP_CONTENT_TYPE_VIDEO' } });
  const page = {
    contents: { itemSectionRenderer: { contents: [
      lock('aaaaaaaaaaa'), lock('bbbbbbbbbbb'),
      { continuationItemViewModel: { continuationCommand: {
        innertubeCommand: { continuationCommand: { token: 'TOKEN-2', request: 'X' } } } } },
    ] } },
  };
  const sec = ctx.videoSection(page);
  assert.equal(sec.count, 2);
  assert.equal(sec.token, 'TOKEN-2');
  // The old renderer still works.
  const old = { contents: { itemSectionRenderer: { contents: [lock('ccccccccccc'),
    { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'OLD' } } } }] } } };
  assert.equal(ctx.videoSection(old).token, 'OLD');
});

test('view counts are read off both kinds of playlist rows', () => {
  const ctx = vm.createContext({ liveStatus: () => ({ live: false, upcoming: false }) });
  const start = source.indexOf('  function deepFind(obj, key)');
  const end = source.indexOf('  // A playlist page hides unavailable videos');
  const views = source.slice(source.indexOf('  const parseViews ='), source.indexOf('  // "1:02:03" → 3723'));
  const pick = source.slice(source.indexOf('  function extractVideos('), end);
  const dur = source.slice(source.indexOf('  const parseDurationText ='), source.indexOf('  };', source.indexOf('  const parseDurationText =')) + 4);
  vm.runInContext(source.slice(start, source.indexOf('  // Continuation token of the list itself'))
    + source.slice(source.indexOf('  const textOf ='), source.indexOf('  };', source.indexOf('  const textOf =')) + 4)
    + views + dur + pick + ';this.extractVideos = extractVideos; this.parseViews = parseViews;', ctx);
  const row = (id, text) => ({ lockupViewModel: { contentId: id, contentType: 'LOCKUP_CONTENT_TYPE_VIDEO', metadata: { lockupMetadataViewModel: {
    title: { content: id }, metadata: { contentMetadataViewModel: { metadataRows: [
      { metadataParts: [{ text: { content: '5 views' } }] }, // a channel name that looks like a count
      { metadataParts: [{ text: { content: text } }, { text: { content: '3 years ago' } }] },
    ] } } } } } });
  const old = (id, text) => ({ playlistVideoRenderer: { videoId: id, title: { simpleText: id }, lengthSeconds: '100', videoInfo: { runs: [{ text }, { text: ' • ' }] } } });
  const read = (items) => {
    const out = [];
    ctx.extractVideos({ contents: { itemSectionRenderer: { contents: items } } }, new Set(), out);
    return out.map((v) => v.views);
  };
  assert.deepEqual(read([row('aaaaaaaaaaa', '1.2M views'), row('bbbbbbbbbbb', 'No views'), row('ccccccccccc', 'Streamed')]), [1200000, 0, null]);
  assert.deepEqual(read([old('ddddddddddd', '4.3K views'), old('eeeeeeeeeee', '1 view')]), [4300, 1]);
  assert.deepEqual(['1,234 views', '2B views', '1.2 Mio. Aufrufe', '', undefined].map((t) => ctx.parseViews(t)), [1234, 2e9, null, null, null]);
});
