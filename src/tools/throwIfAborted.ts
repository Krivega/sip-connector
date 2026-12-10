export const throwIfAborted = (signal: AbortSignal): void => {
  if (typeof signal.throwIfAborted === 'function') {
    signal.throwIfAborted();

    return;
  }

  if (signal.aborted) {
    throw signal.reason === undefined
      ? new DOMException('The operation was aborted.', 'AbortError')
      : signal.reason;
  }
};
