const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readTrackerEnv } = require('../dist/main/tracker-keys.js');

const ORIGIN = 'http://projektmanga.localhost:47811';

test('tracker keys pass to the server with this app as the callback, and nothing else does', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-tracker-keys-'));
  const file = path.join(dir, 'tracker-keys.env');
  fs.writeFileSync(
    file,
    [
      'ANILIST_CLIENT_ID=123',
      'ANILIST_CLIENT_SECRET="s3cret"',
      'MAL_CLIENT_ID=abc',
      'MAL_REDIRECT_URI=http://example.test/cb',
      'SHIKIMORI_CLIENT_SECRET=orphan',
      'DATABASE_URL=file:/elsewhere.db',
    ].join('\n'),
  );
  try {
    assert.deepEqual(readTrackerEnv(file, ORIGIN), {
      ANILIST_CLIENT_ID: '123',
      ANILIST_CLIENT_SECRET: 's3cret',
      ANILIST_REDIRECT_URI: `${ORIGIN}/api/trackers/anilist/callback`,
      MAL_CLIENT_ID: 'abc',
      MAL_REDIRECT_URI: 'http://example.test/cb',
      SHIKIMORI_CLIENT_SECRET: 'orphan',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no keys file means no tracker keys', () => {
  assert.deepEqual(
    readTrackerEnv(path.join(os.tmpdir(), 'pm-missing-tracker-keys.env'), ORIGIN),
    {},
  );
  assert.deepEqual(readTrackerEnv(undefined, ORIGIN), {});
});
