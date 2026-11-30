/** One server-sent event, after parsing. */
export interface SSEMessage {
  /** The event type; "message" when the stream gave none. */
  event: string;
  data: string;
  /** The last event id seen on the stream so far (it carries over between events). */
  lastEventId: string;
}

/**
 * An incremental parser for text/event-stream, following the WHATWG
 * server-sent events rules: lines end in CRLF, LF or CR; `data:` lines join
 * with "\n"; lines starting with ":" are comments; `id` carries over between
 * events; `retry` sets the reconnection time.
 */
export class SSEParser {
  /** Reconnection time in ms from the last `retry:` field, if any. */
  retry: number | undefined;

  // The id of the last dispatched event, and the id read for the event in progress.
  // An id only takes effect when its event is complete, so a connection cut
  // mid-event resumes from the last event actually delivered.
  private committedId = "";
  private pendingId = "";
  private buffer = "";
  private sawBom = false;
  private pendingCR = false;
  private eventType = "";
  private data: string[] = [];
  private hasData = false;

  /** The last event id: what to send as Last-Event-ID when reconnecting. */
  get lastEventId(): string {
    return this.committedId;
  }

  set lastEventId(id: string) {
    this.committedId = id;
    this.pendingId = id;
  }

  /** Feeds decoded text and returns the events completed by it. */
  push(chunk: string): SSEMessage[] {
    if (!this.sawBom && chunk.length > 0) {
      this.sawBom = true;
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    }
    // A CR at the end of the last chunk may be the first half of CRLF.
    if (this.pendingCR) {
      this.pendingCR = false;
      if (chunk.startsWith("\n")) chunk = chunk.slice(1);
    }
    this.buffer += chunk;
    const out: SSEMessage[] = [];
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const c = this.buffer.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      const line = this.buffer.slice(start, i);
      if (c === 13) {
        if (i + 1 < this.buffer.length) {
          if (this.buffer.charCodeAt(i + 1) === 10) i++;
        } else {
          this.pendingCR = true;
        }
      }
      start = i + 1;
      const msg = this.line(line);
      if (msg) out.push(msg);
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }

  /** Clears any half-received event, e.g. before reconnecting. Keeps lastEventId and retry. */
  reset(): void {
    this.pendingId = this.committedId;
    this.buffer = "";
    this.sawBom = false;
    this.pendingCR = false;
    this.eventType = "";
    this.data = [];
    this.hasData = false;
  }

  private line(line: string): SSEMessage | undefined {
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    let field = line;
    let value = "";
    if (colon !== -1) {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
    }
    switch (field) {
      case "event":
        this.eventType = value;
        break;
      case "data":
        this.data.push(value);
        this.hasData = true;
        break;
      case "id":
        if (!value.includes("\0")) this.pendingId = value;
        break;
      case "retry":
        if (/^\d+$/.test(value)) this.retry = Number(value);
        break;
      default:
        break;
    }
    return undefined;
  }

  private dispatch(): SSEMessage | undefined {
    this.committedId = this.pendingId;
    const event = this.eventType || "message";
    const hasData = this.hasData;
    const data = this.data.join("\n");
    this.eventType = "";
    this.data = [];
    this.hasData = false;
    if (!hasData) return undefined;
    return { event, data, lastEventId: this.committedId };
  }
}
