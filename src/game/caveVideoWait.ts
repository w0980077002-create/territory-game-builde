// The server started the attempt before acknowledging it. This is an upper
// bound for waiting, never evidence of a view or permission to pay.
export async function waitForVideo(acknowledgedAt: number, show: () => Promise<unknown>, slow: () => void) {
  const deadline = acknowledgedAt + 600_000;
  const remaining = deadline - performance.now();
  if (remaining <= 0) return 'expired' as const;
  const warn = setTimeout(slow, 180_000);
  let expiry: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<'expired'>(resolve => {
        expiry = setTimeout(() => resolve('expired'), remaining);
      }),
      // A suspended WebView can deliver promise callbacks before overdue timers.
      show().then(() => performance.now() >= deadline ? 'expired' as const : 'done' as const),
    ]);
  } finally {
    clearTimeout(warn);
    clearTimeout(expiry);
  }
}
