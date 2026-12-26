import { section } from './brief.js';
import { sentences } from './speech.js';

export const MAX_CHARACTERS = 2500;

const NAME = /^brief-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.mp3$/;

// Ordinary reading aloud runs from 100 to 200 words a minute. At six characters a
// word, counting the space, that is 10 to 20 characters a second.
const SLOWEST = 10;
const FASTEST = 20;
// Room for pauses between paragraphs and silence at either end.
const PAUSES = 5;

// One paragraph per spoken row, worded exactly as the built-in speech says it.
export function narrationText(rows) {
  return section(rows, 'spoken')
    .map((r) => sentences(r.text).join(' '))
    .filter(Boolean)
    .join('\n\n');
}

export function isRecordingName(name) {
  return typeof name === 'string' && NAME.test(name);
}

// Returns null when the date or the hash is not in the expected form.
export function recordingName(date, hash) {
  const name = `brief-${date}-${hash}.mp3`;
  return isRecordingName(name) ? name : null;
}

// The shortest and longest believable recording, in seconds.
export function durationBounds(characters) {
  return { min: characters / FASTEST, max: characters / SLOWEST + PAUSES };
}
