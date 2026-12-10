import { throwIfAborted } from '../throwIfAborted';

it('использует метод сигнала и передаёт его исключение', () => {
  const { signal } = new AbortController();
  const reason = new Error('native');

  Object.defineProperty(signal, 'throwIfAborted', {
    value(this: AbortSignal) {
      expect(this).toBe(signal);
      throw reason;
    },
  });

  expect(() => {
    throwIfAborted(signal);
  }).toThrow(reason);
});
