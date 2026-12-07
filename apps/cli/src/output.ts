import { inspect } from 'node:util';

function nestedValue(row: Record<string, unknown>, field: string, key: string): unknown {
  const nested = row[field];

  if (typeof nested !== 'object' || nested === null) {
    return undefined;
  }

  return (nested as Record<string, unknown>)[key];
}

function writeHumanTable(
  rows: readonly Record<string, unknown>[],
  columns: readonly {
    readonly label: string;
    readonly value: (row: Record<string, unknown>) => unknown;
  }[],
): void {
  if (rows.length === 0) {
    process.stdout.write('No results.\n');

    return;
  }

  const values = rows.map((row) =>
    columns.map(({ value: getValue }) => {
      const value = getValue(row);

      if (value === null || value === undefined) {
        return '-';
      }

      if (typeof value === 'object') {
        return JSON.stringify(value) ?? String(value);
      }

      return String(value);
    }),
  );
  const widths = columns.map(({ label }, index) =>
    Math.min(32, Math.max(label.length, ...values.map((row) => (row[index] ?? '').length))),
  );
  const render = (cells: readonly string[]) =>
    cells.map((cell, index) => cell.slice(0, widths[index]).padEnd(widths[index] ?? 0)).join('  ');

  process.stdout.write(`${render(columns.map(({ label }) => label.toUpperCase()))}\n`);
  process.stdout.write(`${widths.map((width) => '-'.repeat(width)).join('  ')}\n`);

  for (const row of values) {
    process.stdout.write(`${render(row)}\n`);
  }
}

export function writeResult(value: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

    return;
  }

  if (
    typeof value === 'object' &&
    value !== null &&
    'data' in value &&
    Array.isArray((value as { data?: unknown }).data) &&
    'page' in value
  ) {
    const result = value as {
      readonly data: readonly Record<string, unknown>[];
      readonly page: {
        readonly limit: number;
        readonly hasMore: boolean;
        readonly nextCursor?: string;
      };
    };
    const rows = result.data;

    if (rows.length > 0) {
      writeHumanTable(rows, [
        { label: 'provider', value: (row) => nestedValue(row, 'source', 'provider') },
        { label: 'board', value: (row) => nestedValue(row, 'source', 'boardId') },
        { label: 'title', value: (row) => row.title },
        { label: 'employment', value: (row) => row.employmentType },
        { label: 'location', value: (row) => row.locations },
      ]);
    } else {
      process.stdout.write('No results.\n');
    }

    process.stdout.write(
      `\n${rows.length} result(s); has more: ${result.page.hasMore ? 'yes' : 'no'}\n`,
    );

    if (result.page.nextCursor !== undefined) {
      process.stdout.write(`Next cursor: ${result.page.nextCursor}\n`);
    }

    return;
  }

  if (Array.isArray(value)) {
    if (value.length > 0 && typeof value[0] === 'object' && value[0] !== null) {
      const rows = value as readonly Record<string, unknown>[];
      const first = rows[0] ?? {};

      if ('provider' in first && 'boardId' in first && 'status' in first && 'startedAt' in first) {
        writeHumanTable(rows, [
          { label: 'id', value: (row) => row.id },
          { label: 'provider', value: (row) => row.provider },
          { label: 'board', value: (row) => row.boardId },
          { label: 'status', value: (row) => row.status },
          { label: 'started', value: (row) => row.startedAt },
          { label: 'jobs', value: (row) => row.jobsFetched },
          { label: 'pages', value: (row) => row.pagesFetched },
        ]);
      } else if ('source' in first && 'title' in first) {
        writeHumanTable(rows, [
          { label: 'provider', value: (row) => nestedValue(row, 'source', 'provider') },
          { label: 'board', value: (row) => nestedValue(row, 'source', 'boardId') },
          { label: 'external id', value: (row) => nestedValue(row, 'source', 'externalId') },
          { label: 'title', value: (row) => row.title },
          { label: 'location', value: (row) => row.locations },
        ]);
      } else if (
        'provider' in first &&
        'boardId' in first &&
        'status' in first &&
        ('companyName' in first || 'updatedAt' in first)
      ) {
        writeHumanTable(rows, [
          { label: 'provider', value: (row) => row.provider },
          { label: 'board', value: (row) => row.boardId },
          { label: 'status', value: (row) => row.status },
          { label: 'company', value: (row) => row.companyName },
          { label: 'jobs', value: (row) => row.jobCount },
          { label: 'updated', value: (row) => row.updatedAt },
        ]);
      } else if ('provider' in first && 'boardId' in first && 'status' in first) {
        writeHumanTable(rows, [
          { label: 'provider', value: (row) => row.provider },
          { label: 'board', value: (row) => row.boardId },
          { label: 'status', value: (row) => row.status },
          { label: 'jobs', value: (row) => row.jobsFetched },
          { label: 'failure', value: (row) => row.failure },
        ]);
      } else {
        writeHumanTable(
          rows,
          Object.keys(first)
            .slice(0, 7)
            .map((key) => ({
              label: key,
              value: (row: Record<string, unknown>) => row[key],
            })),
        );
      }
    } else {
      const output = value.length === 0 ? 'No results.\n' : `${value.map(String).join('\n')}\n`;

      process.stdout.write(output);
    }

    return;
  }

  process.stdout.write(
    `${inspect(value, { colors: process.stdout.isTTY, depth: 6, compact: false })}\n`,
  );
}
