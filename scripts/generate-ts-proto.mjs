#!/usr/bin/env node
/**
 * Deterministic, zero-dependency generator that parses `proto/agentbus/v2/*.proto`
 * and emits TypeScript declarations in `types/agentbus-v2.d.ts`.
 *
 * Usage:
 *   node scripts/generate-ts-proto.mjs          # regenerate types/agentbus-v2.d.ts
 *   node scripts/generate-ts-proto.mjs --check  # exit non-zero if out of date
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_PROTO_DIR = path.join(ROOT, 'proto', 'agentbus', 'v2');
const DEFAULT_OUT_FILE = path.join(ROOT, 'types', 'agentbus-v2.d.ts');

const CANONICAL_ORDER = [
  'envelope.proto',
  'backbone.proto',
  'rpc.proto',
  'protocol.proto',
];

const SCALAR_TS_TYPES = Object.freeze({
  double: 'number',
  float: 'number',
  int32: 'number',
  uint32: 'number',
  sint32: 'number',
  fixed32: 'number',
  sfixed32: 'number',
  int64: 'Int64Like',
  uint64: 'Int64Like',
  sint64: 'Int64Like',
  fixed64: 'Int64Like',
  sfixed64: 'Int64Like',
  bool: 'boolean',
  string: 'string',
  bytes: 'Uint8Array',
});

const MAP_KEY_TS_TYPES = Object.freeze({
  string: 'string',
  bool: 'string',
  int32: 'number',
  uint32: 'number',
  sint32: 'number',
  fixed32: 'number',
  sfixed32: 'number',
  int64: 'string',
  uint64: 'string',
  sint64: 'string',
  fixed64: 'string',
  sfixed64: 'string',
});

function toPascalCase(snake) {
  return snake
    .split('_')
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
}

function tokenizeProto(source, filename) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const n = source.length;

  while (i < n) {
    const ch = source[i];

    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      const startLine = line;
      i += 2;
      const start = i;
      while (i < n && source[i] !== '\n') i += 1;
      tokens.push({ kind: 'comment', value: source.slice(start, i).trim(), line: startLine });
      continue;
    }

    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      const startLine = line;
      i += 2;
      const start = i;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      if (i >= n) throw new Error(`${filename}:${startLine}: unterminated block comment`);
      const text = source.slice(start, i).trim();
      i += 2;
      tokens.push({ kind: 'comment', value: text, line: startLine });
      continue;
    }

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      i += 1;
      let val = '';
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < n) {
          val += source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        val += source[i];
        i += 1;
      }
      if (i >= n) throw new Error(`${filename}:${startLine}: unterminated string literal`);
      i += 1;
      tokens.push({ kind: 'string', value: val, line: startLine });
      continue;
    }

    // Punctuation
    if ('{};=<>,[]()'.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch, line });
      i += 1;
      continue;
    }

    // Number (including optional leading minus for negative enum values)
    if ((ch >= '0' && ch <= '9') || (ch === '-' && source[i + 1] >= '0' && source[i + 1] <= '9')) {
      const start = i;
      if (ch === '-') i += 1;
      if (source[i] === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2;
        while (i < n && /[0-9a-fA-F]/.test(source[i])) i += 1;
      } else {
        while (i < n && /[0-9]/.test(source[i])) i += 1;
      }
      tokens.push({ kind: 'number', value: source.slice(start, i), line });
      continue;
    }

    // Identifier or qualified type name (e.g., agentbus.v2.Envelope)
    if (/[A-Za-z_.]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_.]/.test(source[i])) i += 1;
      tokens.push({ kind: 'ident', value: source.slice(start, i), line });
      continue;
    }

    throw new Error(`${filename}:${line}: unexpected character "${ch}"`);
  }

  return tokens;
}

/**
 * Parse a proto3 file into an AST describing its package, imports, enums, and messages.
 */
export function parseProto(source, filename = '<input>') {
  const tokens = tokenizeProto(source, filename);
  let pos = 0;

  function peek(offset = 0) {
    return tokens[pos + offset];
  }

  function next() {
    return tokens[pos++];
  }

  function collectComments() {
    const comments = [];
    while (pos < tokens.length && tokens[pos].kind === 'comment') {
      comments.push(tokens[pos].value);
      pos += 1;
    }
    return comments;
  }

  function skipComments() {
    while (pos < tokens.length && tokens[pos].kind === 'comment') pos += 1;
  }

  function expect(kind, value) {
    skipComments();
    const tok = next();
    if (!tok || tok.kind !== kind || (value !== undefined && tok.value !== value)) {
      const got = tok ? `${tok.kind}(${tok.value}) at line ${tok.line}` : 'EOF';
      throw new Error(`${filename}: expected ${kind}${value !== undefined ? `(${value})` : ''}, got ${got}`);
    }
    return tok;
  }

  function skipFieldOptions() {
    skipComments();
    if (peek()?.kind === 'punct' && peek().value === '[') {
      let depth = 0;
      while (pos < tokens.length) {
        const tok = next();
        if (tok.kind === 'punct' && tok.value === '[') depth += 1;
        else if (tok.kind === 'punct' && tok.value === ']') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
    }
  }

  function skipUntilSemicolon() {
    while (pos < tokens.length) {
      const tok = next();
      if (tok.kind === 'punct' && tok.value === ';') return;
    }
  }

  function parseEnum(docComments) {
    const name = expect('ident').value;
    expect('punct', '{');
    const values = [];
    while (pos < tokens.length) {
      const itemComments = collectComments();
      if (peek()?.kind === 'punct' && peek().value === '}') {
        next();
        break;
      }
      if (peek()?.kind === 'ident' && (peek().value === 'option' || peek().value === 'reserved')) {
        skipUntilSemicolon();
        continue;
      }
      const valName = expect('ident').value;
      expect('punct', '=');
      const numTok = expect('number');
      skipFieldOptions();
      expect('punct', ';');
      values.push({
        name: valName,
        number: Number.parseInt(numTok.value, 0),
        comments: itemComments,
      });
    }
    return { kind: 'enum', name, values, comments: docComments };
  }

  function parseOneof(docComments) {
    const name = expect('ident').value;
    expect('punct', '{');
    const fields = [];
    while (pos < tokens.length) {
      const fieldComments = collectComments();
      if (peek()?.kind === 'punct' && peek().value === '}') {
        next();
        break;
      }
      if (peek()?.kind === 'ident' && peek().value === 'option') {
        skipUntilSemicolon();
        continue;
      }
      const typeName = expect('ident').value;
      const fieldName = expect('ident').value;
      expect('punct', '=');
      const numTok = expect('number');
      skipFieldOptions();
      expect('punct', ';');
      fields.push({
        name: fieldName,
        type: typeName,
        number: Number.parseInt(numTok.value, 0),
        comments: fieldComments,
      });
    }
    return { name, fields, comments: docComments };
  }

  function parseMessage(docComments) {
    const name = expect('ident').value;
    expect('punct', '{');
    const fields = [];
    const oneofs = [];
    const nestedEnums = [];
    const nestedMessages = [];

    while (pos < tokens.length) {
      const itemComments = collectComments();
      if (peek()?.kind === 'punct' && peek().value === '}') {
        next();
        break;
      }
      if (peek()?.kind === 'punct' && peek().value === ';') {
        next();
        continue;
      }
      const first = expect('ident');
      if (first.value === 'option' || first.value === 'reserved' || first.value === 'extensions') {
        skipUntilSemicolon();
        continue;
      }
      if (first.value === 'enum') {
        nestedEnums.push(parseEnum(itemComments));
        continue;
      }
      if (first.value === 'message') {
        nestedMessages.push(parseMessage(itemComments));
        continue;
      }
      if (first.value === 'oneof') {
        oneofs.push(parseOneof(itemComments));
        continue;
      }
      if (first.value === 'map') {
        expect('punct', '<');
        const keyType = expect('ident').value;
        expect('punct', ',');
        const valueType = expect('ident').value;
        expect('punct', '>');
        const fieldName = expect('ident').value;
        expect('punct', '=');
        const numTok = expect('number');
        skipFieldOptions();
        expect('punct', ';');
        fields.push({
          kind: 'map',
          name: fieldName,
          keyType,
          valueType,
          number: Number.parseInt(numTok.value, 0),
          comments: itemComments,
        });
        continue;
      }

      let label = 'singular';
      let typeName = first.value;
      if (first.value === 'optional' || first.value === 'repeated') {
        label = first.value;
        typeName = expect('ident').value;
      }
      const fieldName = expect('ident').value;
      expect('punct', '=');
      const numTok = expect('number');
      skipFieldOptions();
      expect('punct', ';');
      fields.push({
        kind: 'field',
        label,
        type: typeName,
        name: fieldName,
        number: Number.parseInt(numTok.value, 0),
        comments: itemComments,
      });
    }

    return {
      kind: 'message',
      name,
      fields,
      oneofs,
      nestedEnums,
      nestedMessages,
      comments: docComments,
    };
  }

  const ast = {
    filename,
    syntax: 'proto3',
    packageName: '',
    imports: [],
    declarations: [],
  };

  while (pos < tokens.length) {
    const docComments = collectComments();
    if (pos >= tokens.length) break;
    if (peek()?.kind === 'punct' && peek().value === ';') {
      next();
      continue;
    }
    const kw = expect('ident').value;
    if (kw === 'syntax') {
      expect('punct', '=');
      ast.syntax = expect('string').value;
      expect('punct', ';');
    } else if (kw === 'package') {
      ast.packageName = expect('ident').value;
      expect('punct', ';');
    } else if (kw === 'import') {
      if (peek()?.kind === 'ident' && (peek().value === 'public' || peek().value === 'weak')) {
        next();
      }
      ast.imports.push(expect('string').value);
      expect('punct', ';');
    } else if (kw === 'option') {
      skipUntilSemicolon();
    } else if (kw === 'enum') {
      ast.declarations.push(parseEnum(docComments));
    } else if (kw === 'message') {
      ast.declarations.push(parseMessage(docComments));
    } else {
      throw new Error(`${filename}: unsupported top-level keyword "${kw}"`);
    }
  }

  return ast;
}

function formatJSDoc(comments, indent = '') {
  const clean = comments.filter(Boolean);
  if (!clean.length) return [];
  if (clean.length === 1) {
    return [`${indent}/** ${clean[0].replace(/\*\//g, '* /')} */`];
  }
  const lines = [`${indent}/**`];
  for (const line of clean) {
    lines.push(`${indent} * ${line.replace(/\*\//g, '* /')}`);
  }
  lines.push(`${indent} */`);
  return lines;
}

function collectEnumNames(decls, out = new Set()) {
  for (const decl of decls) {
    if (decl.kind === 'enum') {
      out.add(decl.name);
    } else if (decl.kind === 'message') {
      collectEnumNames(decl.nestedEnums, out);
      collectEnumNames(decl.nestedMessages, out);
    }
  }
  return out;
}

function resolveTypeName(protoType) {
  if (Object.hasOwn(SCALAR_TS_TYPES, protoType)) {
    return SCALAR_TS_TYPES[protoType];
  }
  const parts = protoType.split('.');
  return parts[parts.length - 1];
}

function isMessageType(protoType, enumNames) {
  if (Object.hasOwn(SCALAR_TS_TYPES, protoType)) return false;
  const simple = resolveTypeName(protoType);
  return !enumNames.has(simple);
}

function renderEnum(decl, prefix = '') {
  const fullName = prefix ? `${prefix}_${decl.name}` : decl.name;
  const lines = [];
  lines.push(...formatJSDoc(decl.comments));
  lines.push(`export enum ${fullName} {`);
  for (const val of decl.values) {
    lines.push(...formatJSDoc(val.comments, '  '));
    lines.push(`  ${val.name} = ${val.number},`);
  }
  lines.push('}');
  return lines;
}

function renderMessage(decl, enumNames, prefix = '') {
  const fullName = prefix ? `${prefix}_${decl.name}` : decl.name;
  const lines = [];

  for (const nestedEnum of decl.nestedEnums) {
    lines.push(...renderEnum(nestedEnum, fullName));
    lines.push('');
  }
  for (const nestedMsg of decl.nestedMessages) {
    lines.push(...renderMessage(nestedMsg, enumNames, fullName));
    lines.push('');
  }

  // Emit discriminated union types for each `oneof` before the owning message interface.
  for (const oneof of decl.oneofs) {
    const unionName = `${fullName}${toPascalCase(oneof.name)}`;
    lines.push(...formatJSDoc(oneof.comments));
    if (oneof.fields.length === 0) {
      lines.push(`export type ${unionName} = never;`);
    } else {
      lines.push(`export type ${unionName} =`);
      oneof.fields.forEach((field, idx) => {
        const tsType = resolveTypeName(field.type);
        const suffix = idx === oneof.fields.length - 1 ? ';' : '';
        lines.push(`  | { kind: '${field.name}'; ${field.name}: ${tsType} }${suffix}`);
      });
    }
    lines.push('');
  }

  lines.push(...formatJSDoc(decl.comments));
  if (decl.fields.length === 0 && decl.oneofs.length === 0) {
    lines.push(`export interface ${fullName} {}`);
    return lines;
  }

  lines.push(`export interface ${fullName} {`);
  for (const field of decl.fields) {
    lines.push(...formatJSDoc(field.comments, '  '));
    if (field.kind === 'map') {
      const keyTs = MAP_KEY_TS_TYPES[field.keyType] ?? 'string';
      const valTs = resolveTypeName(field.valueType);
      lines.push(`  ${field.name}: Record<${keyTs}, ${valTs}>;`);
    } else if (field.label === 'repeated') {
      const tsType = resolveTypeName(field.type);
      lines.push(`  ${field.name}: ${tsType}[];`);
    } else {
      const tsType = resolveTypeName(field.type);
      const optional = field.label === 'optional' || isMessageType(field.type, enumNames);
      lines.push(`  ${field.name}${optional ? '?' : ''}: ${tsType};`);
    }
  }
  for (const oneof of decl.oneofs) {
    const unionName = `${fullName}${toPascalCase(oneof.name)}`;
    lines.push(`  ${oneof.name}?: ${unionName};`);
  }
  lines.push('}');
  return lines;
}

/**
 * Parse all `.proto` files in `protoDir` in deterministic order and return the `.d.ts` source.
 */
export function generateTypesFromProtoDir(protoDir = DEFAULT_PROTO_DIR) {
  const entries = fs
    .readdirSync(protoDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.proto'))
    .map((entry) => entry.name);

  const ordered = [
    ...CANONICAL_ORDER.filter((name) => entries.includes(name)),
    ...entries.filter((name) => !CANONICAL_ORDER.includes(name)).sort(),
  ];

  const parsedFiles = ordered.map((name) => {
    const fullPath = path.join(protoDir, name);
    const source = fs.readFileSync(fullPath, 'utf8');
    return parseProto(source, `agentbus/v2/${name}`);
  });

  const enumNames = new Set();
  for (const file of parsedFiles) {
    collectEnumNames(file.declarations, enumNames);
  }

  const lines = [
    '// Code generated by scripts/generate-ts-proto.mjs from proto/agentbus/v2/*.proto. DO NOT EDIT.',
    '// Regenerate with: node scripts/generate-ts-proto.mjs',
    '',
    '/** 64-bit integer wire value (accepts bigint or safe JS number). */',
    'export type Int64Like = bigint | number;',
  ];

  for (const file of parsedFiles) {
    lines.push('');
    lines.push(`// ---------- ${file.filename} ----------`);
    for (const decl of file.declarations) {
      lines.push('');
      if (decl.kind === 'enum') {
        lines.push(...renderEnum(decl));
      } else if (decl.kind === 'message') {
        lines.push(...renderMessage(decl, enumNames));
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

function argValue(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return path.resolve(process.argv[idx + 1]);
  }
  return fallback;
}

function main() {
  const check = process.argv.includes('--check');
  const protoDir = argValue('--proto-dir', DEFAULT_PROTO_DIR);
  const outFile = argValue('--out', DEFAULT_OUT_FILE);
  const generated = generateTypesFromProtoDir(protoDir);

  if (check) {
    let existing = null;
    try {
      existing = fs.readFileSync(outFile, 'utf8');
    } catch {
      existing = null;
    }
    if (existing !== generated) {
      process.stderr.write(
        `${path.relative(ROOT, outFile)} is out of date with proto/agentbus/v2/*.proto. ` +
          'Run: node scripts/generate-ts-proto.mjs\n',
      );
      process.exit(1);
    }
    return;
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, generated, 'utf8');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
