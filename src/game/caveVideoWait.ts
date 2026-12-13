// A slow SDK is not a skipped ad. Keep the original promise until the
// server's ten-minute attempt window has elapsed. No timer proves a view.
export async function waitForVideo(show: Promise<unknown>, slow: () => void) {
  const warn = setTimeout(slow, 180_000);
  let expiry: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      show.then(() => 'done' as const),
      new Promise<'expired'>(resolve => {
        expiry = setTimeout(() => resolve('expired'), 600_000);
      }),
    ]);
  } finally {
    clearTimeout(warn);
    clearTimeout(expiry);
  }
}
