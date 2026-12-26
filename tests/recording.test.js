import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_CHARACTERS, durationBounds, isRecordingName, narrationText, recordingName,
} from '../app/core/recording.js';

test('narration is one paragraph per spoken row, in ord order, worded for the ear', () => {
  const rows = [
    { section: 'spoken', ord: 1, text: 'Tea & toast.  It is 40° out.' },
    { section: 'tip', ord: 0, title: 'Not spoken' },
    { section: 'spoken', ord: 0, text: ' Good morning. ' },
    { section: 'spoken', ord: 2, text: '   ' },
    { section: 'spoken', ord: 3, text: 'Go gently.' },
  ];
  assert.equal(narrationText(rows), 'Good morning.\n\nTea and toast. It is 40 degrees out.\n\nGo gently.');
});

test('a brief with no spoken rows has empty narration', () => {
  assert.equal(narrationText([{ section: 'meta', title: 'A quiet day.' }]), '');
});

test('a recording is named by date and hash', () => {
  assert.equal(recordingName('2026-03-02', '0a1b2c3d'), 'brief-2026-03-02-0a1b2c3d.mp3');
  assert.equal(recordingName('2026-3-2', '0a1b2c3d'), null);
  assert.equal(recordingName('2026-03-02', '0a1b2c3'), null);
  assert.equal(recordingName('', '0a1b2c3d'), null);
});

test('only the exact pattern is a recording name', () => {
  assert.equal(isRecordingName('brief-2026-03-02-0a1b2c3d.mp3'), true);
  for (const name of [
    'brief-2026-03-02-0A1B2C3D.mp3', 'brief-2026-03-02-0a1b2c3d4.mp3', 'brief-2026-03-02-0a1b2c3g.mp3',
    'my-brief-2026-03-02-0a1b2c3d.mp3', 'brief-2026-03-02-0a1b2c3d.mp3.bak', 'brief-2026-03-02-0a1b2c3d.mp3\n',
    'brief-2026-03-02-0a1b2c3dxmp3', 'brief.json', undefined,
  ]) {
    assert.equal(isRecordingName(name), false, String(name));
  }
});

test('duration bounds: 1,200 characters take 60 to 125 seconds', () => {
  // 1200 / 20 a second, and 1200 / 10 a second plus 5 seconds of pauses.
  assert.deepEqual(durationBounds(1200), { min: 60, max: 125 });
});

test('the limit is 2,500 characters', () => {
  assert.equal(MAX_CHARACTERS, 2500);
});
