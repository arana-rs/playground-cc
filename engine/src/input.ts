// Line-buffered UTF-8 input stream for `stdin`, supporting interactive pausing (`'wait'`) and
// end-of-file (`'eof'`). Feeds `getchar`, `fgets`, and `scanf` (design/libc.md#stdio).
import { encodeUtf8 } from './source';

export class InputStream {
  readonly #chunks: Uint8Array[] = [];
  #chunkIndex = 0;
  #byteIndex = 0;
  #closed = false;

  /** Appends UTF-8 bytes from `text` to the input queue. */
  push(text: string): void {
    if (this.#closed || text.length === 0) return;
    this.#chunks.push(encodeUtf8(text));
  }

  /** Marks end of input; once queued bytes are read, further reads return `'eof'`. */
  close(): void {
    this.#closed = true;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Returns the next unread byte without consuming it, `'eof'` at end, or `'wait'` if empty. */
  peek(): number | 'eof' | 'wait' {
    while (this.#chunkIndex < this.#chunks.length) {
      const chunk = this.#chunks[this.#chunkIndex] as Uint8Array;
      if (this.#byteIndex < chunk.length) {
        return chunk[this.#byteIndex] as number;
      }
      this.#chunkIndex++;
      this.#byteIndex = 0;
      if (this.#chunkIndex >= 32) {
        this.#chunks.splice(0, this.#chunkIndex);
        this.#chunkIndex = 0;
      }
    }
    return this.#closed ? 'eof' : 'wait';
  }

  /** Consumes and returns the next byte, or returns `'eof'` / `'wait'`. */
  readByte(): number | 'eof' | 'wait' {
    const byte = this.peek();
    if (typeof byte === 'number') {
      this.#byteIndex++;
    }
    return byte;
  }
}
