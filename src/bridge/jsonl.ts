// JSONL framing for the pi RPC protocol:
// - split strictly on \n (never readline, which splits on U+2028/U+2029)
// - strip trailing \r from \r\n

export interface JsonlParser {
  push(chunk: string | Uint8Array): void;
  flush(): void;
}

export function createJsonlParser(onLine: (line: string) => void): JsonlParser {
  const decoder = new TextDecoder("utf-8");
  let fragments: string[] = [];

  function emit(): void {
    let line = fragments.join("");
    fragments = [];
    if (line.endsWith("\r")) line = line.slice(0, -1);
    onLine(line);
  }

  return {
    push(chunk) {
      const text =
        typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      let start = 0;
      let end: number;
      while ((end = text.indexOf("\n", start)) !== -1) {
        fragments.push(text.slice(start, end));
        emit();
        start = end + 1;
      }
      if (start < text.length) fragments.push(text.slice(start));
    },
    flush() {
      const tail = decoder.decode();
      if (tail) fragments.push(tail);
      if (fragments.length > 0) emit();
    },
  };
}

export interface WritableLike {
  write(chunk: string): boolean;
}

export function writeJsonl(stream: WritableLike, obj: unknown): boolean {
  return stream.write(JSON.stringify(obj) + "\n");
}
