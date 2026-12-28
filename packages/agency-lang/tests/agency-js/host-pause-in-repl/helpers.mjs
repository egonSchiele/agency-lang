export const pause = new AbortController();

export function requestPause() {
  pause.abort();
}
