export async function closeWithDeadline(
  close: () => Promise<void>,
  timeoutMilliseconds: number,
  onDeadline: () => void,
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds < 1) {
    throw new RangeError('API shutdown timeout must be a positive safe integer');
  }

  let timeout: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      onDeadline();
      reject(new Error(`API shutdown exceeded ${timeoutMilliseconds}ms`));
    }, timeoutMilliseconds);
  });

  try {
    await Promise.race([close(), deadline]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}
