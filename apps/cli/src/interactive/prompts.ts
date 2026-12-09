import { CANCEL_SYMBOL, cancel } from '@clack/prompts';

export function take<T>(
  value: T | typeof CANCEL_SYMBOL,
  message = 'Operation cancelled.',
): T | undefined {
  if (value === CANCEL_SYMBOL) {
    cancel(message);
    process.exitCode = 130;

    return undefined;
  }

  return value;
}
