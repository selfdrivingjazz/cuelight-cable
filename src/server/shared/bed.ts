interface Track {
  mediaId: string;
  durationSeconds: number;
  artifactRevision?: string;
}
interface Bed { startsAt: string; tracks: Track[] }
export interface BedSlot {
  key: string;
  track: Track;
  startsAt: number;
  endsAt: number;
}

const lengthMs = (track: Track) => Math.round(track.durationSeconds * 1000);

/** Beds follow the block even when video playback restarts at tune-in. */
export function bedSlot(bed: Bed, now: number): BedSlot {
  const start = Date.parse(bed.startsAt);
  const elapsed = Math.max(0, now - start);
  const cycle = bed.tracks.reduce((sum, track) => sum + lengthMs(track), 0);
  let offset = elapsed % cycle;
  let cursor = start + elapsed - offset;
  for (const track of bed.tracks) {
    const length = lengthMs(track);
    if (offset < length) {
      return { key: JSON.stringify([cursor, track.mediaId, track.artifactRevision]), track, startsAt: cursor, endsAt: cursor + length };
    }
    offset -= length;
    cursor += length;
  }
  throw new Error("Audio bed must have a duration");
}

/** The contiguous portion audible in [from, until), including a possible wrap.
 * Anchor at the first track's original start, never at the join position. */
export function bedWindow(bed: Bed, from: number, until: number) {
  const first = bedSlot(bed, from);
  const index = bed.tracks.indexOf(first.track);
  let end = first.endsAt;
  let count = 1;
  while (end < until && count < bed.tracks.length) {
    end += lengthMs(bed.tracks[(index + count) % bed.tracks.length]!);
    count++;
  }
  if (count === bed.tracks.length) return bed;
  const tracks = bed.tracks.slice(index, index + count);
  if (tracks.length < count) tracks.push(...bed.tracks.slice(0, count - tracks.length));
  return { startsAt: new Date(first.startsAt).toISOString(), tracks };
}
