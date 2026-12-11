/** Records the value of a promise once it settles, without awaiting it. */
export function settle<T>(promise: Promise<T>) {
  const state: { done: boolean, value: T | undefined } = { done: false, value: undefined }
  void promise.then((value) => {
    state.done = true
    state.value = value
  })
  return state
}

/** Lets pending promise callbacks run; no timers involved. */
export async function flushMicrotasks(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}
