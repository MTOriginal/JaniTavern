export class SerialQueue {
  constructor() {
    this.tail = Promise.resolve();
    this.pending = 0;
  }

  run(task, signal) {
    this.pending += 1;
    const start = async () => {
      if (signal?.aborted) {
        const err = new Error('Aborted before start');
        err.name = 'AbortError';
        throw err;
      }
      return task();
    };
    const result = this.tail.then(start, start);
    this.tail = result.then(
      () => {},
      () => {},
    ).finally(() => {
      this.pending -= 1;
    });
    return result;
  }
}
