// Records a brief's narration as an MP3 beside it and names the file in meta.audio.
// Usage: node generator/record.mjs <path to brief.json> [--voice <id>] [--model <id>]
//
// The narration is private, so messages are fixed text plus an HTTP status at most.
// Requests go through curl, because Node's fetch does not use the environment's proxy.
// That proxy adds the credential.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { rowsOf, text } from '../app/core/brief.js';
import { validateBrief } from '../app/core/validate.js';
import {
  MAX_CHARACTERS, durationBounds, isRecordingName, narrationText, recordingName,
} from '../app/core/recording.js';

const HOST = 'api.elevenlabs.io';
const MODEL = 'eleven_multilingual_v2';
const VOICE_ID = '';
const OUTPUT_FORMAT = 'mp3_22050_32';

const REQUEST_SECONDS = 60;
const RETRY_PAUSE_MS = 1000;
const TOOL_MS = 30000;
// Speech averages about -20 dB and digital silence reads -91 dB.
const SILENCE_FLOOR_DB = -50;

const CURL_TIMEOUT = 28;
// Name lookup, connecting and the TLS handshake: the request was never sent, so it cannot
// have been billed. A connection lost later may have been.
const CURL_NEVER_SENT = [5, 6, 7, 35];

// Answers from a proxy in front of the service, which may have finished and billed the request.
const GATEWAY_TIMEOUTS = ['504', '524'];

const ID = /^[A-Za-z0-9_-]+$/;
const TEMPORARY = /^\.(?:recording|brief)-\d+\.tmp$/;

// Its message is safe to print. Any other error may quote the brief and is never printed.
class Stop extends Error {}

function options() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: { voice: { type: 'string', default: VOICE_ID }, model: { type: 'string', default: MODEL } },
    });
  } catch {
    parsed = { positionals: [] };
  }
  const { positionals, values } = parsed;
  if (positionals.length !== 1) {
    throw new Stop('Usage: node generator/record.mjs <path to brief.json> [--voice <id>] [--model <id>]');
  }
  return { path: resolve(positionals[0]), voice: values.voice, model: values.model };
}

function readBrief(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Stop('The brief could not be read as JSON.');
  }
}

const metaOf = (json) => rowsOf(json).find((r) => r && r.section === 'meta');

// Renamed into place, so a run killed mid-write cannot leave half a brief.
function writeBrief(path, json) {
  const temporary = join(dirname(path), `.brief-${process.pid}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(json, null, 2)}\n`);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function withAudio(json, name) {
  const copy = structuredClone(json);
  const meta = metaOf(copy);
  if (meta) meta.audio = name;
  return copy;
}

function run(command, args, extra = {}) {
  return spawnSync(command, args, { encoding: 'utf8', timeout: TOOL_MS, ...extra });
}

// Checked before any request, so a missing tool never costs a paid recording.
function requireTools() {
  for (const tool of ['ffprobe', 'ffmpeg']) {
    if (run(tool, ['-version']).status !== 0) {
      throw new Stop('ffmpeg and ffprobe are needed to check a recording, and one is missing.');
    }
  }
}

// Returns the reason the file is not a usable recording, or null.
function fault(file, characters) {
  const local = ['-protocol_whitelist', 'file'];
  const probe = run('ffprobe', [
    '-v', 'error', ...local, '-of', 'json',
    '-show_entries', 'format=format_name:stream=codec_name,channels,sample_rate', file,
  ]);
  let info;
  try {
    info = JSON.parse(probe.stdout);
  } catch {
    info = {};
  }
  const streams = info.streams || [];
  const [audio] = streams;
  if (probe.status !== 0 || streams.length !== 1 || info.format?.format_name !== 'mp3' || audio.codec_name !== 'mp3') {
    return 'The recording is not an MP3.';
  }
  if (audio.channels !== 1) return 'The recording is not mono.';

  const decode = run('ffmpeg', [
    '-hide_banner', '-nostats', '-nostdin', ...local, '-i', file, '-af', 'volumedetect', '-f', 'null', '-',
  ]);
  // ffmpeg also reports a trial run of the filter, with zero samples.
  const samples = /n_samples: ([1-9]\d*)/.exec(decode.stderr);
  const volume = /mean_volume: (-?[\d.]+) dB/.exec(decode.stderr);
  if (decode.status !== 0 || !samples || !volume) return 'The recording could not be decoded.';
  // Counted from decoded samples: a truncated MP3's header still claims the full length.
  const seconds = Number(samples[1]) / Number(audio.sample_rate);
  const { min, max } = durationBounds(characters);
  if (!(seconds >= min && seconds <= max)) return 'The recording is too short or too long for the narration.';
  if (!(Number(volume[1]) > SILENCE_FLOOR_DB)) return 'The recording is silent.';
  return null;
}

function request(narration, voice, model, file) {
  const result = run('curl', [
    // Must come first: it keeps a ~/.curlrc from changing the request.
    '--disable',
    '--silent', '--max-time', String(REQUEST_SECONDS),
    '--request', 'POST', '--header', 'Content-Type: application/json',
    '--data-binary', '@-', '--output', file, '--write-out', '%{http_code} %{http_connect}',
    `https://${HOST}/v1/text-to-speech/${voice}?output_format=${OUTPUT_FORMAT}`,
  ], {
    input: JSON.stringify({ text: narration, model_id: model }),
    // Longer than curl's own limit, which normally acts first.
    timeout: (REQUEST_SECONDS + 5) * 1000,
  });
  if (result.error?.code === 'ENOENT') throw new Stop('curl is missing.');
  if (result.status === CURL_TIMEOUT || result.status === null) {
    throw new Stop('The voice service took too long. The request may have been billed, so it was not repeated.');
  }
  const [status, proxy] = result.stdout.split(' ');
  if (/^[45]\d\d$/.test(proxy)) {
    return { retry: false, message: `The environment's proxy refused the connection with HTTP ${proxy}. Nothing was sent.` };
  }
  if (CURL_NEVER_SENT.includes(result.status)) {
    return { retry: true, message: 'The voice service could not be reached.' };
  }
  const code = /^[1-5]\d\d$/.test(status) ? status : null;
  if (code && code !== '200') {
    return { retry: code.startsWith('5') && !GATEWAY_TIMEOUTS.includes(code), message: `The voice service answered with HTTP ${code}.` };
  }
  if (result.status !== 0 || !code) {
    return { retry: false, message: 'The connection to the voice service was lost.' };
  }
  return null;
}

function fetchRecording(narration, voice, model, file) {
  let problem = request(narration, voice, model, file);
  if (problem?.retry) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_PAUSE_MS);
    problem = request(narration, voice, model, file);
  }
  if (problem) throw new Stop(problem.message);
}

function removeFiles(folder, matches) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isFile() && matches(entry.name)) rmSync(join(folder, entry.name));
  }
}

// After a failure the brief names no recording, so an old one never plays over new words.
function dropAudio(path, json) {
  const copy = structuredClone(json);
  const named = rowsOf(copy).filter((r) => r && r.section === 'meta' && 'audio' in r);
  if (!named.length) return;
  for (const meta of named) delete meta.audio;
  writeBrief(path, copy);
}

function record(path, brief, voice, model) {
  const folder = dirname(path);
  removeFiles(folder, (name) => TEMPORARY.test(name));

  if (!voice) throw new Stop('No voice is chosen. Set VOICE_ID in generator/record.mjs or pass --voice.');
  if (!ID.test(voice) || !ID.test(model)) throw new Stop('The voice or the model is not a plain identifier.');

  const narration = narrationText(rowsOf(brief));
  if (!narration) throw new Stop('The brief has no narration to record.');
  if (narration.length > MAX_CHARACTERS) {
    throw new Stop(`The narration is over the limit of ${MAX_CHARACTERS} characters.`);
  }
  const hash = createHash('sha256')
    .update(JSON.stringify([narration, voice, model, OUTPUT_FORMAT]))
    .digest('hex')
    .slice(0, 8);
  const name = recordingName(text(metaOf(brief)?.date), hash);
  // Checked before the request, so a brief that could not be updated is never paid for.
  const updated = withAudio(brief, name);
  if (!name || !validateBrief(updated, new Date()).ok) {
    throw new Stop('The brief does not pass the checker.');
  }
  requireTools();

  const file = join(folder, name);
  const reused = existsSync(file) && lstatSync(file).isFile() && fault(file, narration.length) === null;
  if (!reused) {
    const temporary = join(folder, `.recording-${process.pid}.tmp`);
    try {
      fetchRecording(narration, voice, model, temporary);
      const problem = fault(temporary, narration.length);
      if (problem) throw new Stop(problem);
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  try {
    if (metaOf(brief).audio !== name) writeBrief(path, updated);
  } catch (error) {
    if (!reused) rmSync(file, { force: true });
    throw error;
  }
  console.log(reused ? 'The existing recording was reused, with no request.' : 'The narration was recorded.');
  try {
    removeFiles(folder, (other) => other !== name && isRecordingName(other));
  } catch {
    console.error('An old recording could not be removed.');
  }
}

let path;
let brief;
try {
  const chosen = options();
  path = chosen.path;
  brief = readBrief(path);
  record(path, brief, chosen.voice, chosen.model);
} catch (error) {
  process.exitCode = 1;
  console.error(error instanceof Stop ? error.message : 'The recording step failed.');
  try {
    if (brief) dropAudio(path, brief);
  } catch {
    console.error('The brief may still name an old recording.');
  }
}
