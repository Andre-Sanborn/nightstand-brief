import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../generator/record.mjs', import.meta.url));

// 27 characters, a blank line, then 17: 46 in all, so 2.3 to 9.6 seconds are accepted.
const SPOKEN = ['Good morning. It is Monday.', 'The kettle is on.'];
const NARRATION = 'Good morning. It is Monday.\n\nThe kettle is on.';
// Python's hashlib: SHA-256 of ["<narration>","voice1","model1","mp3_22050_32"], first 8 digits.
const NAME = 'brief-2026-03-02-d84b790b.mp3';
// The same with "voice2".
const NAME_VOICE_2 = 'brief-2026-03-02-db6a685a.mp3';

const root = mkdtempSync(join(tmpdir(), 'record-test-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

function makeAudio(name, source, seconds, channels = 1) {
  const file = join(root, name);
  const result = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', source, '-t', String(seconds),
    '-ac', String(channels), '-ar', '22050', '-b:a', '32k', '-f', 'mp3', file]);
  return result.status === 0 ? readFileSync(file) : null;
}

const tone = makeAudio('tone.mp3', 'sine=frequency=300', 4);
const hasProbe = spawnSync('ffprobe', ['-version']).status === 0;
const audio = { skip: tone && hasProbe ? false : 'ffmpeg with MP3 encoding, and ffprobe, are not installed' };

function executable(file, content) {
  writeFileSync(file, content);
  chmodSync(file, 0o755);
}

// Each call takes the next reply from replies.json and logs its arguments and standard input.
const STUB_CURL = `#!${process.execPath}
const fs = require('node:fs');
const at = (name) => __dirname + '/' + name;
const input = fs.readFileSync(0, 'utf8');
const calls = fs.existsSync(at('calls.json')) ? JSON.parse(fs.readFileSync(at('calls.json'))) : [];
const reply = JSON.parse(fs.readFileSync(at('replies.json')))[calls.length];
const args = process.argv.slice(2);
calls.push({ args, input });
fs.writeFileSync(at('calls.json'), JSON.stringify(calls));
if (reply.briefBecomesFolder) {
  const brief = require('node:path').join(args[args.indexOf('--output') + 1], '..', 'brief.json');
  fs.rmSync(brief);
  fs.mkdirSync(brief);
}
if (reply.body) fs.writeFileSync(args[args.indexOf('--output') + 1], Buffer.from(reply.body, 'base64'));
process.stderr.write('stub-curl-noise');
process.stdout.write(reply.status);
process.exitCode = reply.exit || 0;
`;

let count = 0;
function setup({ spoken = SPOKEN, meta = {}, replies = [], tools = 'real', files = {} } = {}) {
  count += 1;
  const bin = join(root, `bin-${count}`);
  const folder = join(root, `clone-${count}`);
  mkdirSync(bin);
  mkdirSync(folder);
  executable(join(bin, 'curl'), STUB_CURL);
  if (tools === 'stub') {
    for (const tool of ['ffmpeg', 'ffprobe']) executable(join(bin, tool), '#!/bin/sh\nexit 0\n');
  }
  writeFileSync(join(bin, 'replies.json'), JSON.stringify(
    replies.map((r) => ({ ...r, body: r.body && Buffer.from(r.body).toString('base64') })),
  ));
  const brief = join(folder, 'brief.json');
  writeFileSync(brief, JSON.stringify({
    rows: [{ section: 'meta', ord: 0, date: '2026-03-02', ...meta },
      ...spoken.map((text, ord) => ({ section: 'spoken', ord, text }))],
  }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, name), content);
  return { bin, folder, brief, before: readFileSync(brief), path: tools === 'real' ? bin + delimiter + process.env.PATH : bin };
}

function run(place, args = ['--voice', 'voice1', '--model', 'model1'], preload = []) {
  const result = spawnSync(process.execPath, [...preload, SCRIPT, place.brief, ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: place.path },
  });
  const log = join(place.bin, 'calls.json');
  const output = result.stdout + result.stderr;
  // Nothing from the narration, the service's reply or a tool may be printed.
  assert.doesNotMatch(output, /good morning|monday|kettle|secret-reply|stub-curl-noise|SyntaxError|\bat .*:\d+/i);
  return { status: result.status, output, calls: existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : [] };
}

const audioOf = (place) => JSON.parse(readFileSync(place.brief, 'utf8')).rows[0].audio;

function assertUntouched(place, files = ['brief.json']) {
  assert.deepEqual(readFileSync(place.brief), place.before);
  assert.deepEqual(readdirSync(place.folder).sort(), [...files].sort());
}

const errorReply = (status) => ({ status, body: `{"detail":"secret-reply ${NARRATION.replace('\n\n', ' ')}"}` });
const good = { status: '200', body: tone };

test('success: the MP3 is written and named in the brief', audio, () => {
  const place = setup({ replies: [good] });
  const { status, output, calls } = run(place);
  assert.equal(output, 'The narration was recorded.\n');
  assert.equal(status, 0);
  assert.deepEqual(readFileSync(join(place.folder, NAME)), tone);
  assert.deepEqual(readdirSync(place.folder).sort(), [NAME, 'brief.json']);
  assert.deepEqual(JSON.parse(readFileSync(place.brief, 'utf8')), {
    rows: [
      { section: 'meta', ord: 0, date: '2026-03-02', audio: NAME },
      { section: 'spoken', ord: 0, text: 'Good morning. It is Monday.' },
      { section: 'spoken', ord: 1, text: 'The kettle is on.' },
    ],
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].input), { text: NARRATION, model_id: 'model1' });
  const { args } = calls[0];
  // curl honours --disable only as its first argument.
  assert.equal(args[0], '--disable');
  assert.equal(args.at(-1), 'https://api.elevenlabs.io/v1/text-to-speech/voice1?output_format=mp3_22050_32');
  assert.equal(args[args.indexOf('--max-time') + 1], '60');
  assert.doesNotMatch(args.join(' '), /kettle|api-key|authorization/i);
});

test('an existing good recording is reused with no request', audio, () => {
  const place = setup({ files: { [NAME]: tone } });
  const { status, calls } = run(place);
  assert.equal(status, 0);
  assert.equal(calls.length, 0);
  assert.equal(audioOf(place), NAME);
});

test('an existing recording that fails the checks is replaced', audio, () => {
  const place = setup({ replies: [good], files: { [NAME]: 'not audio' } });
  const { status, calls } = run(place);
  assert.equal(status, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(readFileSync(join(place.folder, NAME)), tone);
});

test('another voice makes another recording', audio, () => {
  const place = setup({ replies: [good], files: { [NAME]: tone } });
  const { calls } = run(place, ['--voice', 'voice2', '--model', 'model1']);
  assert.equal(calls.length, 1);
  assert.equal(audioOf(place), NAME_VOICE_2);
});

test('a 5xx is retried once, and the second reply is used', audio, () => {
  const place = setup({ replies: [errorReply('503'), good] });
  const { status, calls } = run(place);
  assert.equal(status, 0);
  assert.equal(calls.length, 2);
  assert.equal(audioOf(place), NAME);
});

test('old recordings are removed only when their names match exactly', audio, () => {
  const old = 'brief-2026-03-01-0a1b2c3d.mp3';
  const kept = ['brief-2026-03-01-0A1B2C3D.mp3', 'brief-2026-03-01.mp3', 'brief-2026-03-01-0a1b2c3d.mp3.bak', 'song.mp3', 'notes.txt'];
  const files = Object.fromEntries([old, ...kept].map((name) => [name, 'x']));
  const place = setup({ replies: [good], files });
  mkdirSync(join(place.folder, 'brief-2026-02-28-0a1b2c3d.mp3'));
  assert.equal(run(place).status, 0);
  assert.deepEqual(readdirSync(place.folder).sort(),
    [...kept, NAME, 'brief.json', 'brief-2026-02-28-0a1b2c3d.mp3'].sort());
});

const half = 6000; // Of about 16,000 bytes at 32 kbps, so 1.5 seconds, under the 2.3 minimum.
const badAudio = [
  ['HTTP 200 with JSON', () => errorReply('200').body, 'The recording is not an MP3.\n'],
  ['an empty reply', () => '', 'The recording is not an MP3.\n'],
  ['truncated audio', () => tone.subarray(0, half), 'The recording is too short or too long for the narration.\n'],
  ['audio far too long', () => makeAudio('long.mp3', 'sine=frequency=300', 12), 'The recording is too short or too long for the narration.\n'],
  ['silent audio', () => makeAudio('silent.mp3', 'anullsrc', 4), 'The recording is silent.\n'],
  ['stereo audio', () => makeAudio('stereo.mp3', 'sine=frequency=300', 4, 2), 'The recording is not mono.\n'],
];
for (const [what, body, message] of badAudio) {
  test(`${what} is rejected, and old recordings stay`, audio, () => {
    const old = 'brief-2026-03-01-0a1b2c3d.mp3';
    const place = setup({ replies: [{ status: '200', body: body() }], files: { [old]: 'x' } });
    const { status, output, calls } = run(place);
    assert.equal(output, message);
    assert.equal(status, 1);
    assert.equal(calls.length, 1);
    assertUntouched(place, ['brief.json', old]);
  });
}

const TIMED_OUT = 'The voice service took too long. The request may have been billed, so it was not repeated.\n';
const failures = [
  ['a 401 is not retried', [errorReply('401')], 1, 'The voice service answered with HTTP 401.\n'],
  ['a 5xx twice gives up', [errorReply('500'), errorReply('502')], 2, 'The voice service answered with HTTP 502.\n'],
  ['a 504 is not retried', [errorReply('504')], 1, 'The voice service answered with HTTP 504.\n'],
  ['a 524 is not retried', [errorReply('524')], 1, 'The voice service answered with HTTP 524.\n'],
  ['a timeout is not retried', [{ status: '000', exit: 28 }], 1, TIMED_OUT],
  ['a timeout partway through a reply is not retried', [{ status: '200', exit: 28, body: 'secret-reply' }], 1, TIMED_OUT],
  ['a failure to connect is retried once', [{ status: '000', exit: 7 }, { status: '000', exit: 6 }], 2, 'The voice service could not be reached.\n'],
  ['a refusal by the proxy is named and not retried', [{ status: '000 403', exit: 56 }], 1, "The environment's proxy refused the connection with HTTP 403. Nothing was sent.\n"],
  ['a service error through the proxy keeps its own status', [{ status: '401 200' }], 1, 'The voice service answered with HTTP 401.\n'],
  ['a connection lost after sending is not retried', [{ status: '000', exit: 56 }], 1, 'The connection to the voice service was lost.\n'],
  ['a reply cut short is rejected', [{ status: '200', exit: 18, body: 'secret-reply' }], 1, 'The connection to the voice service was lost.\n'],
];
for (const [what, replies, requests, message] of failures) {
  test(what, () => {
    const place = setup({ replies, tools: 'stub' });
    const { status, output, calls } = run(place);
    assert.equal(output, message);
    assert.equal(status, 1);
    assert.equal(calls.length, requests);
    assertUntouched(place);
  });
}

const refusals = [
  ['narration over the limit', { spoken: [`The kettle ${'a'.repeat(2490)}`] }, undefined, 'The narration is over the limit of 2500 characters.\n'],
  ['no narration', { spoken: [] }, undefined, 'The brief has no narration to record.\n'],
  ['no voice', {}, [], 'No voice is chosen. Set VOICE_ID in generator/record.mjs or pass --voice.\n'],
  ['a voice that would change the address', {}, ['--voice', '../kettle'], 'The voice or the model is not a plain identifier.\n'],
  ['a voice of two dots', {}, ['--voice', '..'], 'The voice or the model is not a plain identifier.\n'],
  ['a model with a dot', {}, ['--voice', 'voice1', '--model', 'model.1'], 'The voice or the model is not a plain identifier.\n'],
  ['a brief with no real date', { meta: { date: 'Monday' } }, undefined, 'The brief does not pass the checker.\n'],
  // An empty spoken row is an error to the checker, though the other rows give text to record.
  ['a brief the checker rejects', { spoken: [...SPOKEN, ''] }, undefined, 'The brief does not pass the checker.\n'],
  ['missing ffmpeg', { tools: 'none' }, undefined, 'ffmpeg and ffprobe are needed to check a recording, and one is missing.\n'],
];
for (const [what, options, args, message] of refusals) {
  test(`refused before any request: ${what}`, () => {
    const place = setup({ tools: 'stub', ...options });
    // Passed as an option so that this case holds after VOICE_ID is filled in.
    const { status, output, calls } = run(place, args && args.length === 0 ? ['--voice', ''] : args);
    assert.equal(output, message);
    assert.equal(status, 1);
    assert.equal(calls.length, 0);
    assertUntouched(place);
  });
}

test('a brief that is not JSON is left alone and not quoted', () => {
  const place = setup({ tools: 'stub' });
  writeFileSync(place.brief, 'The kettle is on.');
  const { status, output } = run(place);
  assert.equal(output, 'The brief could not be read as JSON.\n');
  assert.equal(status, 1);
  assert.equal(readFileSync(place.brief, 'utf8'), 'The kettle is on.');
});

for (const [what, files] of [['is missing', {}], ['is there', { 'old.mp3': 'x' }]]) {
  test(`on failure, meta.audio is removed when its file ${what}`, () => {
    const place = setup({ tools: 'stub', meta: { audio: 'old.mp3' }, replies: [errorReply('401')], files });
    assert.equal(run(place).status, 1);
    const expected = JSON.parse(place.before);
    delete expected.rows[0].audio;
    assert.deepEqual(JSON.parse(readFileSync(place.brief, 'utf8')), expected);
    assert.deepEqual(readdirSync(place.folder).sort(), ['brief.json', ...Object.keys(files)]);
  });
}

test('wrong usage changes nothing', () => {
  const place = setup({ tools: 'stub', meta: { audio: 'gone.mp3' }, files: { '.brief-12.tmp': 'x' } });
  const { status, output } = run(place, ['--speed', 'fast']);
  assert.equal(output, 'Usage: node generator/record.mjs <path to brief.json> [--voice <id>] [--model <id>]\n');
  assert.equal(status, 1);
  assertUntouched(place, ['.brief-12.tmp', 'brief.json']);
});

test('temporary files left by a killed run are removed, and nothing else', () => {
  const kept = ['.recording-12.tmp.bak', '.recording-x.tmp', '.brief-.tmp', 'recording-12.tmp'];
  const files = Object.fromEntries(['.recording-12.tmp', '.brief-345.tmp', ...kept].map((name) => [name, 'x']));
  const place = setup({ tools: 'stub', replies: [errorReply('401')], files });
  mkdirSync(join(place.folder, '.recording-7.tmp'));
  run(place);
  assertUntouched(place, [...kept, '.recording-7.tmp', 'brief.json']);
});

test('when the brief cannot be updated, the new MP3 is removed and the error is not shown', audio, () => {
  const place = setup({ replies: [{ ...good, briefBecomesFolder: true }] });
  const { status, output } = run(place);
  assert.equal(output, 'The recording step failed.\n');
  assert.equal(status, 1);
  assert.deepEqual(readdirSync(place.folder), ['brief.json']);
});

test('a brief that cannot be cleared of an old recording is reported', () => {
  const place = setup({ tools: 'stub', meta: { audio: 'old.mp3' }, replies: [{ ...errorReply('401'), briefBecomesFolder: true }] });
  const { status, output } = run(place);
  assert.equal(output, 'The voice service answered with HTTP 401.\nThe brief may still name an old recording.\n');
  assert.equal(status, 1);
  assert.deepEqual(readdirSync(place.folder), ['brief.json']);
});

// Runs before the script and makes one fs function misbehave.
function preload(place, code) {
  const file = join(place.bin, 'preload.cjs');
  writeFileSync(file, `const fs = require('node:fs');\n${code}\nrequire('node:module').syncBuiltinESMExports();\n`);
  return ['--require', file];
}

test('an old recording that cannot be removed does not spoil a good one', audio, () => {
  const old = 'brief-2026-03-01-0a1b2c3d.mp3';
  const place = setup({ replies: [good], files: { [old]: 'x' } });
  const { status, output } = run(place, undefined, preload(place, `
const { rmSync } = fs;
fs.rmSync = (file, options) => { if (file.endsWith('${old}')) throw new Error('kettle'); rmSync(file, options); };`));
  assert.equal(output, 'The narration was recorded.\nAn old recording could not be removed.\n');
  assert.equal(status, 0);
  assert.equal(audioOf(place), NAME);
});

test('a run killed while writing the brief leaves the old brief whole', audio, () => {
  const place = setup({ files: { [NAME]: tone } });
  const { status } = run(place, undefined, preload(place, `
const { writeFileSync } = fs;
fs.writeFileSync = (file, data) => { writeFileSync(file, data.slice(0, 20)); process.kill(process.pid, 'SIGKILL'); };`));
  assert.equal(status, null);
  assert.deepEqual(readFileSync(place.brief), place.before);
});
