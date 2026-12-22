import { parse } from 'acorn';
import { parse as parseBabel } from '@babel/parser';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { keyParts } from './test-identity.mjs';

export function within(root, path) {
  return path === root || path.startsWith(`${root}${sep}`);
}

const parseJs = source => parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
const parseSource = (source, file) => file.endsWith('.ts')
  ? parseBabel(source, { sourceType: 'unambiguous', plugins: ['typescript', 'estree'] }).program
  : parseJs(source);
const call = node => node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression' && node.expression;
const identifier = (node, name) => node?.type === 'Identifier' && node.name === name;
const literal = node => node?.type === 'Literal' &&
  (node.value === null || ['string', 'number', 'boolean'].includes(typeof node.value));
const callback = node => ['ArrowFunctionExpression', 'FunctionExpression'].includes(node?.type) &&
  node.params.length === 0 && !node.async && !node.generator && node.body.type === 'BlockStatement';
const member = node => node?.type === 'MemberExpression' && !node.computed && !node.optional &&
  node.object.type === 'Identifier' && node.property.type === 'Identifier';

function literalFields(node) {
  if (node?.type !== 'ObjectExpression' || !node.properties.length) return null;
  const fields = new Map();
  for (const property of node.properties) {
    if (property.type !== 'Property' || property.computed || property.method || property.kind !== 'init' ||
        property.key.type !== 'Identifier' || property.key.name === '__proto__' || !literal(property.value) ||
        fields.has(property.key.name)) return null;
    fields.set(property.key.name, property.value.value);
  }
  return fields;
}

function exportedMutators(program) {
  const assignment = program.body.at(-1)?.expression;
  const commonJs = assignment?.type === 'AssignmentExpression' && assignment.operator === '=' &&
    member(assignment.left) && identifier(assignment.left.object, 'module') &&
    identifier(assignment.left.property, 'exports') && assignment.right.type === 'ObjectExpression';
  const stores = new Map();
  const functions = commonJs
    ? program.body.filter(node => node.type === 'FunctionDeclaration' && assignment.right.properties.some(
      property => property.shorthand && property.key.name === node.id.name))
    : program.body.filter(node => node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'FunctionDeclaration')
      .map(node => node.declaration);
  for (const node of program.body) {
    if (node.type !== 'VariableDeclaration') continue;
    for (const { id, init } of node.declarations) {
      if (id.type === 'Identifier' && node.kind === 'let') {
        const fields = literalFields(init);
        if (fields) stores.set(id.name, fields);
      }
    }
  }
  const approved = new Map();
  for (const node of functions) {
    if (node.async || node.generator || node.params.length > 1 || node.body.body.length !== 1) continue;
    const expression = node.body.body[0].expression;
    if (expression?.type !== 'AssignmentExpression') continue;
    const { left, right, operator } = expression;
    const [param] = node.params;
    if (!param && operator === '=' && left.type === 'Identifier' && stores.has(left.name)) {
      const original = stores.get(left.name);
      const restored = literalFields(right);
      if (restored?.size === original.size && [...original].every(([key, value]) => Object.is(value, restored.get(key)))) {
        approved.set(node.id.name, { arity: 0, kind: 'reset', store: left.name });
      }
    }
    if (!member(left) || !stores.get(left.object.name)?.has(left.property.name)) continue;
    const store = left.object.name;
    if (!param && ['=', '+='].includes(operator) && literal(right)) {
      approved.set(node.id.name, { arity: 0, kind: operator === '+=' ? 'increment' : 'assign', store });
    }
    if (param && operator === '=' && param.type === 'Identifier' && !stores.has(param.name) && identifier(right, param.name)) {
      approved.set(node.id.name, { arity: 1, kind: 'assign', store });
    }
  }
  return approved;
}

export function localTypeScriptSource(file, specifier) {
  if (!/^\.\.?\//.test(specifier)) return null;
  const base = resolve(dirname(file), specifier);
  const paths = /\.[\w]+$/.test(base) ? [base] : [base, `${base}.ts`, `${base}.js`, `${base}.cjs`,
    `${base}.json`, resolve(base, 'index.ts'), resolve(base, 'index.js')];
  const existing = paths.filter(path => existsSync(path));
  return existing.length === 1 && /\.(?:ts|c?js)$/.test(existing[0]) ? existing[0] : null;
}

// Only allow namespace uses as direct member objects; aliases, rebinding and shadowing fail closed.
function namespaceReferencesAreDirect(node, name, binding, parent, grandparent) {
  if (!node || typeof node !== 'object') return true;
  if (node.type === 'Identifier' && node.name === name && node !== binding) {
    return parent?.type === 'MemberExpression' && parent.object === node && !parent.computed &&
      grandparent?.type === 'CallExpression' && grandparent.callee === parent;
  }
  return Object.entries(node).every(([key, value]) => key === 'loc' || (Array.isArray(value)
    ? value.every(child => namespaceReferencesAreDirect(child, name, binding, node, parent))
    : namespaceReferencesAreDirect(value, name, binding, node, parent)));
}

function fixtures(project, file, program) {
  const found = new Map();
  for (const declaration of program.body.filter(node => node.type === 'VariableDeclaration' && node.kind === 'const')) {
    for (const { id, init } of declaration.declarations) {
      if (id.type !== 'Identifier' || init?.type !== 'CallExpression' || !identifier(init.callee, 'require') ||
          init.arguments.length !== 1 || !literal(init.arguments[0]) ||
          typeof init.arguments[0].value !== 'string' || !/^\.\.?\//.test(init.arguments[0].value)) continue;
      if (!namespaceReferencesAreDirect(program, id.name, id)) continue;
      const path = realpathSync(createRequire(file).resolve(init.arguments[0].value));
      if (within(project, path) && /\.c?js$/.test(path) && !relative(project, path).split(sep).includes('node_modules')) {
        found.set(id.name, exportedMutators(parseJs(readFileSync(path, 'utf8'))));
      }
    }
  }
  if (file.endsWith('.ts')) {
    for (const node of program.body) {
      if (node.type !== 'ImportDeclaration' || node.importKind === 'type' || node.specifiers.length !== 1 ||
          node.specifiers[0].type !== 'ImportNamespaceSpecifier') continue;
      const { local } = node.specifiers[0];
      if (!namespaceReferencesAreDirect(program, local.name, local)) continue;
      const path = localTypeScriptSource(file, node.source.value);
      if (path && within(project, path) && realpathSync(path) === path && statSync(path).isFile() &&
          !relative(project, path).split(sep).includes('node_modules')) {
        found.set(local.name, exportedMutators(parseSource(readFileSync(path, 'utf8'), path)));
      }
    }
  }
  return found;
}

function blocks(program) {
  const found = [];
  function visit(body, owners) {
    for (const statement of body) {
      const expression = call(statement);
      if (!expression || expression.callee.type !== 'Identifier') continue;
      const kind = expression.callee.name;
      const [title, fn] = expression.arguments;
      if (['describe', 'test', 'it'].includes(kind) && expression.arguments.length === 2 && literal(title) &&
          typeof title.value === 'string' && callback(fn)) {
        if (kind === 'describe') visit(fn.body.body, [...owners, title.value]);
        else found.push({ kind: 'test', names: [...owners, title.value], body: fn.body, location: expression.loc.start });
      } else if (kind === 'beforeAll' && expression.arguments.length === 1 && callback(title)) {
        found.push({ kind, names: owners, body: title.body });
      }
    }
  }
  visit(program.body, []);
  return found;
}

export function repairOptions(project, item) {
  if (item.ambiguity) throw new Error('Ambiguous identities are not eligible for automatic repair.');
  if (!/^(?![./])(?:[\w.-]+\/)*[\w.-]+\.(?:c?js|ts)$/.test(item.file) ||
      item.file.split('/').some(part => ['.', '..', 'node_modules'].includes(part))) {
    throw new Error('Unsupported test path.');
  }
  const file = resolve(project, item.file);
  if (realpathSync(file) !== file || !within(project, file)) throw new Error('Test path must be a regular in-project path.');
  const key = keyParts(item.id);
  const [identityFile, ...names] = key ? [key.file, ...key.names] : JSON.parse(item.id);
  if (key && key.parameters !== null) throw new Error('Parameterized registrations are not supported by automatic repair.');
  const [line, column] = key?.site?.split(':').map(Number) ?? [];
  const location = key ? (key.site ? { line, column } : undefined) :
    typeof names.at(-1) === 'object' ? names.pop() : undefined;
  if (identityFile !== item.file || names.some(name => typeof name !== 'string') || names.join(' ') !== item.name ||
      (location !== undefined && (!Number.isSafeInteger(location?.line) || location.line < 1 ||
        !Number.isSafeInteger(location?.column) || location.column < 0))) throw new Error('Detector test identity mismatch.');
  const source = readFileSync(file, 'utf8');
  const program = parseSource(source, file);
  const scopes = blocks(program);
  const sameNames = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const target = scopes.filter(scope => scope.kind === 'test' && sameNames(scope.names, names) &&
    (!location || (scope.location.line === location.line && scope.location.column + 1 === location.column)));
  if (target.length !== 1 || !target[0].body.body.length) throw new Error('No unique supported target test body.');
  const hooks = scopes.filter(scope => scope.kind === 'beforeAll' && sameNames(scope.names, names.slice(0, -1)));
  const escapedFile = item.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stackLine = new RegExp(`(?:^|[\\s(/])${escapedFile}:(\\d+):\\d+`, 'm');
  const failedReplay = item.evidence?.reproduction?.attempts.find(attempt => attempt.status === 'failed');
  const failureLines = (failedReplay?.errors ?? []).map(error => Number(stackLine.exec(error)?.[1])).filter(Boolean);
  const hook = !location && hooks.length === 1 && names.length > 1 ? hooks[0] : null;
  const hookFailed = hook?.body.body.length && failureLines.length && failureLines.every(line =>
    line >= hook.body.loc.start.line && line <= hook.body.loc.end.line);
  const destinations = hookFailed ? [{ id: 'beforeAll', scope: hook }] : [{ id: 'test', scope: target[0] }];
  const mutators = fixtures(project, file, program);
  const calls = new Map();
  for (const { body } of scopes.filter(scope => scope !== target[0] && !hooks.includes(scope))) {
    for (const statement of body.body) {
      const expression = call(statement);
      if (!expression || expression.optional || !member(expression.callee) || !expression.arguments.every(literal)) continue;
      const { object, property } = expression.callee;
      const methods = mutators.get(object.name);
      const mutator = methods?.get(property.name);
      if (mutator?.arity !== expression.arguments.length || mutator.kind === 'reset') continue;
      let setup = source.slice(expression.start, expression.end);
      if (mutator.kind === 'increment') {
        const reset = [...methods].find(([, method]) => method.kind === 'reset' && method.store === mutator.store);
        if (!reset) continue;
        setup = `${object.name}.${reset[0]}(); ${setup}`;
      }
      if (/^[^\r\n]+$/.test(setup)) calls.set(setup, { setup, donorLine: statement.loc.start.line });
    }
  }
  if (!calls.size) throw new Error('No existing, supported fixture setup call to transplant.');
  const firstStatement = plan => {
    const destination = destinations.find(({ id }) => id === plan?.destination);
    if (!destination || !calls.has(plan?.setup)) throw new Error('Plan is not an allowed setup-only insertion.');
    return destination.scope.body.body[0];
  };
  return { file, source, choices: [...calls.values()], destinations: destinations.map(({ id }) => id),
    insertionLine: plan => firstStatement(plan).loc.start.line,
    apply(plan) {
      const first = firstStatement(plan);
      const indent = source.slice(source.lastIndexOf('\n', first.start - 1) + 1, first.start);
      if (!/^[ \t]+$/.test(indent)) throw new Error('Unsupported inline setup location.');
      const newline = source.includes('\r\n') ? '\r\n' : '\n';
      const patched = `${source.slice(0, first.start)}${plan.setup};${newline}${indent}${source.slice(first.start)}`;
      parseSource(patched, file);
      return patched;
    } };
}
