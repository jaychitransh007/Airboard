// Enough for any real stream; a client that makes frames drop one by one
// cannot grow the list without limit.
const MAX_MARKS = 256;

/**
 * Translates positions in the audio one provider stream was sent into positions
 * in the audio the browser sent. The two drift apart: a provider stream starts
 * at zero whenever it opens, may begin with silence of ours or with replayed
 * speech, and never sees a frame that was dropped.
 */
export class AudioPositionMap {
  private sentBytes = 0;
  /** From `sentAt` on, provider position + (receivedAt - sentAt) = browser position. */
  private readonly marks: Array<{ sentAt: number; receivedAt: number }> = [];

  /** Browser audio went to the provider; `receivedAt` is where it starts in the browser's audio. */
  sent(bytes: number, receivedAt: number): void {
    const last = this.marks.at(-1);
    if (!last || last.receivedAt - last.sentAt !== receivedAt - this.sentBytes) {
      this.marks.push({ sentAt: this.sentBytes, receivedAt });
      if (this.marks.length > MAX_MARKS) this.marks.shift();
    }
    this.sentBytes += bytes;
  }

  /** Silence of ours went to the provider ahead of any browser audio. */
  sentPrimer(bytes: number): void {
    this.sentBytes += bytes;
  }

  /**
   * Where sound that ended at `sentEnd` ended in the browser's audio, or null
   * when that part did not come from the browser. An end on a mark belongs to
   * the audio before it: a word that stops at a dropped frame stopped there.
   */
  receivedEnd(sentEnd: number): number | null {
    const end = Math.min(sentEnd, this.sentBytes);
    for (let index = this.marks.length - 1; index >= 0; index -= 1) {
      const mark = this.marks[index]!;
      if (mark.sentAt < end) return mark.receivedAt + (end - mark.sentAt);
    }
    return null;
  }
}
