export type DeferredType<ValueType> = {
  promise: Promise<ValueType>;
  resolve: (value: ValueType) => void;
  reject: (reason?: unknown) => void;
};

export function createDeferred<ValueType>(): DeferredType<ValueType> {
  let resolveFn: (value: ValueType) => void = (): void => undefined;
  let rejectFn: (reason?: unknown) => void = (): void => undefined;
  const promise = new Promise<ValueType>((resolve, reject): void => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

export async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 20; step += 1) {
    await Promise.resolve();
  }
}
