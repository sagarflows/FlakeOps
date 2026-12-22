import { parse } from '@babel/parser';

export const identityVersion = 3;
export const testKey = (project, file, suites, title, parameters = null) =>
  JSON.stringify([identityVersion, project, file, suites, title, parameters]);

const unknown = Symbol('unknown parameter');
function stableValue(node) {
  if (node?.type === 'Literal' && (node.value === null || ['boolean', 'string'].includes(typeof node.value) ||
      Number.isFinite(node.value))) return Object.is(node.value, -0) ? unknown : node.value;
  if (node?.type === 'UnaryExpression' && node.operator === '-' && Number.isFinite(node.argument?.value) && node.argument.value !== 0) {
    return -node.argument.value;
  }
  if (node?.type === 'ArrayExpression') {
    const values = node.elements.map(stableValue);
    if (!values.includes(unknown)) return values;
  }
  return unknown;
}

// Only reproduce deliberately supported Jest title substitutions. Never use a
// row index (even one embedded in a title) as the identity of a parameter.
function render(title, parameters, rowIndex) {
  let index = 0;
  let rowIndexUsed = false;
  let supported = !/\$\w/.test(title);
  const rendered = title.replace(/%(.|$)/g, (_, kind) => {
    if (kind === '%') return '%';
    if (kind === '#' && !rowIndexUsed) {
      rowIndexUsed = true;
      return String(rowIndex);
    }
    const value = parameters[index++];
    if ((kind === 's' && typeof value === 'string') || (kind === 'i' && Number.isSafeInteger(value)) ||
        (kind === 'd' && typeof value === 'number')) return String(value);
    supported = false;
    return '';
  });
  return supported ? rendered : null;
}

const position = node => `${node.loc.start.line}:${node.loc.start.column + 1}`;
const callback = node => ['ArrowFunctionExpression', 'FunctionExpression'].includes(node?.type);

// Inventory declarations from the original source, not the randomized result
// order. An assertion must point back to one supported declaration and row.
export function registrations(source, file) {
  const byLocation = new Map();
  const counts = new Map();
  if (source === null) return { byLocation, counts };
  let program;
  try {
    program = parse(source, { sourceType: 'unambiguous', plugins: ['estree',
      ...(/\.[cm]?tsx?$/.test(file) ? ['typescript'] : []), ...(/\.[jt]sx$/.test(file) ? ['jsx'] : [])] }).program;
  } catch {
    return { byLocation, counts };
  }
  function visit(statements, suites) {
    for (const statement of statements) {
      const call = statement.expression;
      if (statement.type !== 'ExpressionStatement' || call?.type !== 'CallExpression') continue;
      let callee = call.callee;
      let rows = null;
      if (callee.type === 'CallExpression' && !callee.callee.computed && callee.callee.property?.name === 'each') {
        rows = stableValue(callee.arguments[0]);
        if (!Array.isArray(rows) || !rows.length) continue;
        callee = callee.callee.object;
      }
      if (callee.type === 'MemberExpression' && !callee.computed && ['skip', 'only', 'concurrent'].includes(callee.property.name)) {
        callee = callee.object;
      }
      const [title, fn] = call.arguments;
      if (callee.type !== 'Identifier' || typeof title?.value !== 'string') continue;
      if (callee.name === 'describe' && rows === null && callback(fn) && fn.body.type === 'BlockStatement') {
        visit(fn.body.body, [...suites, title.value]);
        continue;
      }
      if (!['test', 'it', 'xtest', 'xit', 'fit'].includes(callee.name) || !callback(fn)) continue;
      const table = rows === null ? [null] : rows.every(Array.isArray) ? rows : rows.map(row => [row]);
      const parameterCounts = new Map();
      for (const parameters of table) {
        const key = JSON.stringify(parameters);
        parameterCounts.set(key, (parameterCounts.get(key) ?? 0) + 1);
      }
      const candidates = table.map((parameters, rowIndex) => {
        const displayed = parameters === null ? title.value : render(title.value, parameters, rowIndex);
        const signature = JSON.stringify([suites, title.value, parameters]);
        counts.set(signature, (counts.get(signature) ?? 0) + 1);
        return { suites, title: title.value, parameters, displayed, signature, site: position(call),
          repeatedParameters: parameterCounts.get(JSON.stringify(parameters)) > 1 };
      });
      // Jest can report the invocation after the table in test.each(table)(...).
      // Store ranges, not one entry per column, including multiline tables.
      const start = call.loc.start;
      const end = call.callee.loc.end;
      const range = { start, end, candidates };
      for (const line of new Set([start.line, end.line])) {
        if (!byLocation.has(line)) byLocation.set(line, []);
        byLocation.get(line).push(range);
      }
    }
  }
  visit(program.body, []);
  return { byLocation, counts };
}

export function keyParts(id) {
  const parts = JSON.parse(id);
  if (!Array.isArray(parts) || parts[0] !== identityVersion) return null;
  const [, project, file, suites, title, parameters, site] = parts;
  if (parts.length < 6 || parts.length > 7 || typeof project !== 'string' || typeof file !== 'string' ||
      !Array.isArray(suites) || suites.some(name => typeof name !== 'string') || typeof title !== 'string' ||
      (parameters !== null && !Array.isArray(parameters)) || (site !== undefined && !/^[1-9]\d*:[1-9]\d*$/.test(site))) {
    throw new Error('Detector test identity mismatch.');
  }
  return { project, file, names: [...suites, title], parameters, site };
}

// An assertion number is an execution address, never a cross-run join key.
export function identifyTests(project, file, assertions, inventory, executionId, insertionLine) {
  return assertions.map((test, index) => {
    const { line, column } = test.location ?? {};
    const originalLine = insertionLine !== undefined && line > insertionLine ? line - 1 : line;
    const candidates = line === insertionLine || !Number.isSafeInteger(column) || column < 1 ? [] :
      (inventory.byLocation.get(originalLine) ?? []).filter(({ start, end }) =>
        (originalLine !== start.line || column >= start.column + 1) &&
        (originalLine !== end.line || column <= end.column + 1)).flatMap(({ candidates }) => candidates);
    const matching = candidates.filter(entry => entry.displayed === test.title &&
      JSON.stringify(entry.suites) === JSON.stringify(test.ancestorTitles));
    const repeatedParameters = matching.some(candidate => candidate.repeatedParameters);
    const entry = matching.length === 1 && !repeatedParameters ? matching[0] : null;
    const group = JSON.stringify([project, file, test.ancestorTitles, test.title]);
    let id = entry ? testKey(project, file, entry.suites, entry.title, entry.parameters) : null;
    if (entry && inventory.counts.get(entry.signature) > 1) id = `${id.slice(0, -1)},${JSON.stringify(entry.site)}]`;
    return { id, group, executionId: `${executionId}:${index}`, name: test.fullName, status: test.status,
      errors: test.failureMessages ?? [], location: test.location ?? null,
      ambiguity: entry ? null : repeatedParameters ? 'identical-parameters' :
        matching.length ? 'registration-collision' : 'unverified-registration' };
  });
}

// Check cardinality before constructing any map keyed by logical identity.
export function indexTests(run) {
  const files = new Map();
  for (const { file } of run.suites) files.set(file, (files.get(file) ?? 0) + 1);
  const entries = run.suites.flatMap(suite => suite.tests.map(test => ({ ...test, file: suite.file, revision: suite.revision })));
  const counts = new Map();
  for (const { id } of entries) counts.set(id, (counts.get(id) ?? 0) + 1);
  const unresolved = new Set(entries.filter(test => test.ambiguity || !test.id || counts.get(test.id) > 1)
    .map(test => test.group));
  const identified = new Map();
  const ambiguous = [];
  for (const test of entries) {
    const reason = test.ambiguity || (files.get(test.file) > 1 ? 'duplicate-suite-file' :
      counts.get(test.id) > 1 ? 'duplicate-identity' :
      unresolved.has(test.group) || !test.id ? 'unresolved-registration-group' : null);
    if (reason) ambiguous.push({ ...test, ambiguity: reason });
    else identified.set(test.id, test);
  }
  return { identified, ambiguous };
}

export function findTest(run, id) {
  return indexTests(run).identified.get(id);
}
