export function fallbackFetch(url, init = {}) {
  const fb = process.env.FALLBACK_RPC_URL;
  const primaryInit = init.signal ? init : { ...init, signal: AbortSignal.timeout(10000) };
  return fetch(url, primaryInit)
    .then((res) => {
      if (fb && (res.status === 429 || res.status >= 500)) {
        console.log(`[RPC_FALLBACK] primary ${res.status}, pindah ke cadangan`);
        return fetch(fb, init);
      }
      return res;
    })
    .catch((err) => {
      if (!fb) throw err;
      console.log(`[RPC_FALLBACK] primary error (${err.message}), pindah ke cadangan`);
      return fetch(fb, init);
    });
}
