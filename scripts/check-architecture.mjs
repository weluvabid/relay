import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import process from 'node:process';
import ts from 'typescript';

const ROOTS = ['apps', 'packages', 'adapters'];
const ALLOWED_DEPENDENCIES = new Map([
  ['@relay/domain', []],
  ['@relay/adapter-sdk', ['@relay/domain']],
  ['@relay/transport', []],
  ['@relay/async', []],
  ['@relay/observability', []],
  ['@relay/events', ['@relay/domain']],
  ['@relay/discovery', ['@relay/adapter-sdk', '@relay/async', '@relay/domain']],
  ['@relay/ingestion', ['@relay/adapter-sdk', '@relay/async', '@relay/discovery', '@relay/domain']],
  [
    '@relay/application',
    [
      '@relay/adapter-sdk',
      '@relay/discovery',
      '@relay/domain',
      '@relay/events',
      '@relay/ingestion',
    ],
  ],
  [
    '@relay/persistence',
    [
      '@relay/adapter-sdk',
      '@relay/discovery',
      '@relay/domain',
      '@relay/events',
      '@relay/ingestion',
    ],
  ],
  ['@relay/delivery', ['@relay/events', '@relay/transport']],
  [
    '@relay/adapter-utils',
    ['@relay/adapter-sdk', '@relay/async', '@relay/domain', '@relay/transport'],
  ],
  [
    '@relay/adapter-ashby',
    ['@relay/adapter-sdk', '@relay/adapter-utils', '@relay/domain', '@relay/transport'],
  ],
  [
    '@relay/adapter-greenhouse',
    ['@relay/adapter-sdk', '@relay/adapter-utils', '@relay/domain', '@relay/transport'],
  ],
  [
    '@relay/adapter-lever',
    ['@relay/adapter-sdk', '@relay/adapter-utils', '@relay/domain', '@relay/transport'],
  ],
  [
    '@relay/adapter-pinpoint',
    ['@relay/adapter-sdk', '@relay/adapter-utils', '@relay/domain', '@relay/transport'],
  ],
  [
    '@relay/adapter-recruitee',
    ['@relay/adapter-sdk', '@relay/adapter-utils', '@relay/domain', '@relay/transport'],
  ],
  [
    '@relay/adapter-smartrecruiters',
    [
      '@relay/adapter-sdk',
      '@relay/adapter-utils',
      '@relay/async',
      '@relay/domain',
      '@relay/transport',
    ],
  ],
  [
    '@relay/adapter-teamtailor',
    ['@relay/adapter-sdk', '@relay/adapter-utils', '@relay/domain', '@relay/transport'],
  ],
  [
    '@relay/adapter-workable',
    ['@relay/adapter-sdk', '@relay/adapter-utils', '@relay/domain', '@relay/transport'],
  ],
  [
    '@relay/adapter-workday',
    [
      '@relay/adapter-sdk',
      '@relay/adapter-utils',
      '@relay/async',
      '@relay/domain',
      '@relay/transport',
    ],
  ],
  [
    '@relay/adapter-catalog',
    [
      '@relay/adapter-ashby',
      '@relay/adapter-greenhouse',
      '@relay/adapter-lever',
      '@relay/adapter-pinpoint',
      '@relay/adapter-recruitee',
      '@relay/adapter-sdk',
      '@relay/adapter-smartrecruiters',
      '@relay/adapter-teamtailor',
      '@relay/adapter-utils',
      '@relay/adapter-workable',
      '@relay/adapter-workday',
    ],
  ],
  [
    '@relay/adapter-readiness',
    [
      '@relay/adapter-ashby',
      '@relay/adapter-greenhouse',
      '@relay/adapter-lever',
      '@relay/adapter-pinpoint',
      '@relay/adapter-recruitee',
      '@relay/adapter-sdk',
      '@relay/adapter-smartrecruiters',
      '@relay/adapter-teamtailor',
      '@relay/adapter-workable',
      '@relay/adapter-workday',
      '@relay/domain',
      '@relay/transport',
    ],
  ],
  [
    '@relay/api',
    [
      '@relay/adapter-catalog',
      '@relay/adapter-sdk',
      '@relay/application',
      '@relay/discovery',
      '@relay/domain',
      '@relay/events',
      '@relay/ingestion',
      '@relay/observability',
      '@relay/persistence',
    ],
  ],
  [
    '@relay/cli',
    [
      '@relay/adapter-catalog',
      '@relay/application',
      '@relay/discovery',
      '@relay/domain',
      '@relay/ingestion',
      '@relay/observability',
      '@relay/persistence',
    ],
  ],
  ['@relay/worker', ['@relay/delivery', '@relay/observability', '@relay/persistence']],
]);

const errors = [];
const manifests = new Map();

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'generated' || entry.name.startsWith('.')) {
      continue;
    }

    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      files.push(...(await walk(path)));
    } else if (/\.(?:[cm]?js|[cm]?ts)x?$/u.test(entry.name)) {
      files.push(path);
    }
  }

  return files;
}

for (const root of ROOTS) {
  const entries = await readdir(root, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const packageDirectory = join(root, entry.name);
    let manifest;

    try {
      manifest = JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8'));
    } catch {
      continue;
    }

    if (typeof manifest.name !== 'string' || !manifest.name.startsWith('@relay/')) {
      continue;
    }

    manifests.set(manifest.name, {
      directory: packageDirectory,
      manifest,
      dependencies: new Set(
        Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith('@relay/')),
      ),
      allDependencies: new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
      ]),
    });
  }
}

const graph = new Map();

for (const [name, entry] of manifests) {
  const internalDependencies = [...entry.dependencies].filter((dependency) =>
    manifests.has(dependency),
  );

  graph.set(name, internalDependencies);

  const allowed = ALLOWED_DEPENDENCIES.get(name);

  if (allowed !== undefined) {
    const unexpected = internalDependencies.filter((dependency) => !allowed.includes(dependency));
    const missing = allowed.filter((dependency) => !internalDependencies.includes(dependency));

    if (unexpected.length > 0) {
      errors.push(`${name} has forbidden internal dependencies: ${unexpected.join(', ')}`);
    }

    if (missing.length > 0) {
      errors.push(`${name} is missing required internal dependencies: ${missing.join(', ')}`);
    }
  }

  for (const file of await walk(entry.directory)) {
    const source = await readFile(file, 'utf8');
    const scriptKind = file.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : file.endsWith('.jsx')
        ? ts.ScriptKind.JSX
        : /\.[cm]?ts$/u.test(file)
          ? ts.ScriptKind.TS
          : ts.ScriptKind.JS;
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind);
    const imports = new Set();

    function addModuleSpecifier(node) {
      if (node !== undefined && ts.isStringLiteralLike(node) && node.text.startsWith('@relay/')) {
        imports.add(node.text);
      }
    }

    function visit(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        addModuleSpecifier(node.moduleSpecifier);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        addModuleSpecifier(node.argument.literal);
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        const specifier = node.arguments[0];

        if (specifier !== undefined) {
          addModuleSpecifier(specifier);
        }
      }

      ts.forEachChild(node, visit);
    }

    visit(sourceFile);

    for (const imported of imports) {
      if (!manifests.has(imported)) {
        continue;
      }

      if (!entry.allDependencies.has(imported)) {
        errors.push(
          `${relative('.', file)} imports ${imported} without declaring it in dependencies or ` +
            'devDependencies',
        );
      }
    }
  }
}

const visited = new Set();
const active = new Set();
const stack = [];

function visit(name) {
  if (active.has(name)) {
    const start = stack.indexOf(name);

    errors.push(`Workspace dependency cycle: ${[...stack.slice(start), name].join(' -> ')}`);

    return;
  }

  if (visited.has(name)) {
    return;
  }

  active.add(name);
  stack.push(name);

  for (const dependency of graph.get(name) ?? []) {
    visit(dependency);
  }

  stack.pop();
  active.delete(name);
  visited.add(name);
}

for (const name of graph.keys()) {
  visit(name);
}

if (errors.length > 0) {
  process.stderr.write(`Architecture checks failed (${errors.length}):\n`);

  for (const error of errors) {
    process.stderr.write(`- ${error}\n`);
  }

  process.exitCode = 1;
} else {
  process.stdout.write(
    `Architecture checks passed: ${manifests.size} workspace packages, no dependency cycles, ` +
      'declared imports and layer rules satisfied.\n',
  );
}
