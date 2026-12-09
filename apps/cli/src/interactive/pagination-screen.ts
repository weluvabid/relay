import { note, select } from '@clack/prompts';

import { take } from './prompts.ts';
import { getArrayPage } from './pagination.ts';

export async function browseArrayPages<T>(options: {
  readonly items: readonly T[];
  readonly pageSize: number;
  readonly title: string;
  readonly message: string;
  readonly emptyMessage: string;
  readonly signal: AbortSignal;
  readonly interactive?: boolean;
  readonly renderItem: (item: T, absoluteIndex: number) => string;
}): Promise<void> {
  const { items, pageSize, title, message, emptyMessage, signal, renderItem } = options;

  if (items.length === 0) {
    note(emptyMessage, title);

    return;
  }

  let pageIndex = 0;

  while (!signal.aborted) {
    const page = getArrayPage(items, pageIndex, pageSize);
    const content = page.items
      .map((item, index) => renderItem(item, page.startIndex + index))
      .join('\n');

    note(
      content,
      `${title} · ${page.startIndex + 1}–${page.startIndex + page.items.length} ` +
        `of ${page.totalItems}`,
    );

    if (options.interactive === false || !(process.stdin.isTTY && process.stdout.isTTY)) {
      const remaining = page.totalItems - page.items.length;

      if (remaining > 0) {
        note(
          `${remaining.toLocaleString('en-US')} more item(s) are available. ${
            options.interactive === false
              ? 'Run without --yes to browse all pages.'
              : 'Use an interactive terminal to browse all pages.'
          }`,
        );
      }

      return;
    }

    const navigation = take(
      await select({
        message,
        signal,
        options: [
          ...(page.hasPrevious ? [{ value: 'previous', label: `Previous ${pageSize}` }] : []),
          ...(page.hasNext
            ? [
                {
                  value: 'next',
                  label:
                    `Next ${Math.min(
                      pageSize,
                      page.totalItems - page.startIndex - page.items.length,
                    )} ` + `(${pageIndex + 2}/${page.totalPages})`,
                },
              ]
            : []),
          { value: 'back', label: 'Back' },
        ],
      }),
    );

    if (navigation === undefined) return;

    if (navigation === 'next' && page.hasNext) {
      pageIndex += 1;
      continue;
    }

    if (navigation === 'previous' && page.hasPrevious) {
      pageIndex -= 1;
      continue;
    }

    return;
  }
}
