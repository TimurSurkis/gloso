import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = resolve(directory, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

describe('scaffold boundaries and pinned toolchain', () => {
  it('preserves all eight module boundaries without pretending they are implemented', () => {
    for (const name of ['tenants', 'calls', 'access', 'scheduling', 'bookings', 'relay', 'notifications', 'audit']) {
      expect(readFileSync(resolve(root, 'src/modules', name, 'README.md'), 'utf8')).toContain('domain');
    }
  });

  it('has no import cycles or infrastructure/environment access in domain', () => {
    const files = sources(resolve(root, 'src'));
    const graph = new Map<string, string[]>();
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const imports: string[] = [];
      const walk = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
        if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
        if (file.includes('/domain/')) {
          if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) throw new Error('DOMAIN_DYNAMIC_IMPORT');
          if (ts.isIdentifier(node) && node.text === 'process') throw new Error('DOMAIN_PROCESS_ACCESS');
        }
        ts.forEachChild(node, walk);
      };
      walk(ast);
      const edges = imports.filter((name) => name.startsWith('.')).map((name) => resolve(dirname(file), name.replace(/\.js$/, '.ts')));
      for (const edge of edges) expect(files).toContain(edge);
      graph.set(file, edges);
      if (file.includes('/domain/')) {
        expect(imports.every((name) => name.startsWith('.'))).toBe(true);
        expect(edges.every((path) => path.includes('/domain/'))).toBe(true);
      }
    }
    const visited = new Set<string>();
    const active = new Set<string>();
    const visit = (file: string) => {
      if (active.has(file)) throw new Error('CYCLIC_IMPORT');
      if (visited.has(file)) return;
      active.add(file);
      for (const edge of graph.get(file) ?? []) visit(edge);
      active.delete(file);
      visited.add(file);
    };
    for (const file of files) visit(file);
    const httpDependencies = new Set<string>();
    const follow = (file: string) => {
      if (httpDependencies.has(file)) return;
      httpDependencies.add(file);
      for (const edge of graph.get(file) ?? []) follow(edge);
    };
    follow(resolve(root, 'src/main.ts'));
    expect([...httpDependencies].some((file) => file.includes('/commands/') || file.endsWith('/migrations.ts'))).toBe(false);
  });

  it('pins manifest and lockfile versions, with one target Node generation', () => {
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>; devDependencies: Record<string, string>; packageManager: string;
    };
    const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version: string }>;
    };
    for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(lock.packages[`node_modules/${name}`]?.version).toBe(version);
    }
    expect(manifest.packageManager).toBe('npm@10.9.9');
    expect(readFileSync(resolve(root, '.nvmrc'), 'utf8').trim()).toBe('22.23.5');
    const pins = JSON.parse(readFileSync(resolve(root, 'toolchain.lock.json'), 'utf8')) as {
      node: { image: string }; postgres: { image: string };
    };
    expect(pins.node.image).toMatch(/^node:22\.23\.5-.*@sha256:[a-f0-9]{64}$/);
    expect(pins.postgres.image).toMatch(/^postgres:16\.15-.*@sha256:[a-f0-9]{64}$/);
  });
});
