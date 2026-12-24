/**
 * Incremental SSE parser. Yields `{ event, data }` per dispatched event and
 * accepts any response body: a web ReadableStream or a Node async iterable.
 */
export async function* parseSse(body) {
  let source;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    source = (async function* () {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
    })();
  } else if (body && typeof body[Symbol.asyncIterator] === 'function') {
    source = body;
  } else {
    throw new TypeError('Unsupported SSE body');
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let event = null;
  let data = [];

  function dispatch() {
    if (data.length === 0) {
      event = null;
      return null;
    }
    const payload = { event: event ?? 'message', data: data.join('\n') };
    event = null;
    data = [];
    return payload;
  }

  function consumeLine(rawLine) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') return dispatch();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    return null;
  }

  for await (const chunk of source) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const payload = consumeLine(line);
      if (payload) yield payload;
    }
  }

  buffer += decoder.decode();
  if (buffer.length > 0) {
    for (const line of buffer.split('\n')) {
      const payload = consumeLine(line);
      if (payload) yield payload;
    }
  }
  const trailing = dispatch();
  if (trailing) yield trailing;
}
