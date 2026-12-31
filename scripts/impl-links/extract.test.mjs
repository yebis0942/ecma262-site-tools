import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { extract as extractQjs } from './extract/qjs.mjs';

// A miniature quickjs.c exercising the shapes the extractor understands:
// a mapped table with a plain function, a magic function and an accessor,
// plus an unmapped table that must produce a warning, not a record.
const QUICKJS_C = `
static JSValue js_array_map(JSContext *ctx, JSValueConst this_val,
                            int argc, JSValueConst *argv)
{
    return JS_UNDEFINED;
}

static JSValue js_array_at(JSContext *ctx, JSValueConst this_val,
                           int argc, JSValueConst *argv, int magic)
{
    return JS_UNDEFINED;
}

static JSValue js_get_length(JSContext *ctx, JSValueConst this_val)
{
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry js_array_proto_funcs[] = {
    JS_CFUNC_DEF("map", 1, js_array_map ),
    JS_CFUNC_MAGIC_DEF("at", 1, js_array_at, 0 ),
    JS_CGETSET_DEF("length", js_get_length, NULL ),
};

static const JSCFunctionListEntry js_mystery_funcs[] = {
    JS_CFUNC_DEF("whatever", 0, js_array_map ),
};
`;

describe('qjs extractor', () => {
  const root = mkdtempSync(join(tmpdir(), 'qjs-fixture-'));
  writeFileSync(join(root, 'quickjs.c'), QUICKJS_C);
  after(() => rmSync(root, { recursive: true, force: true }));

  it('extracts entry and impl links for mapped tables and warns on unmapped ones', async () => {
    const { records, warnings } = await extractQjs(root);
    const byName = new Map(records.map(r => [r.name, r]));

    const map = byName.get('Array.prototype.map');
    assert(map, 'expected a record for Array.prototype.map');
    assert.deepStrictEqual(
      map.links.map(l => l.label),
      ['entry', 'impl (C)'],
    );
    assert(map.links.every(l => l.path === 'quickjs.c'));
    // The impl link points at the definition of js_array_map (line 2 of the fixture).
    assert.strictEqual(map.links[1].line, 2);

    assert(byName.has('Array.prototype.at'), 'magic defs are extracted');
    assert(byName.has('get Array.prototype.length'), 'getters get a get-prefixed name');

    assert(
      warnings.some(w => w.includes('js_mystery_funcs')),
      `expected an unmapped-table warning, got: ${JSON.stringify(warnings)}`,
    );
    assert(!byName.has('whatever'), 'unmapped tables produce no records');
  });
});

// quickjs-ng >= v0.19 names table entries by built-in atom instead of a
// string literal; the strings live in quickjs-atom.h.
const QUICKJS_ATOM_H = `
DEF(length, "length")
DEF(at, "at")
DEF(map, "map")
DEF(values, "values")
DEF(Symbol_iterator, "Symbol.iterator")
`;

const QUICKJS_C_ATOMS = `
static JSValue js_array_map(JSContext *ctx, JSValueConst this_val,
                            int argc, JSValueConst *argv)
{
    return JS_UNDEFINED;
}

static JSValue js_array_values(JSContext *ctx, JSValueConst this_val,
                               int argc, JSValueConst *argv, int magic)
{
    return JS_UNDEFINED;
}

static JSValue js_get_length(JSContext *ctx, JSValueConst this_val)
{
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry js_array_proto_funcs[] = {
    JS_CFUNC_DEF(&builtin[JS_ATOM_map], 1, js_array_map ),
    JS_CFUNC_MAGIC_DEF(&builtin[JS_ATOM_values], 0, js_array_values, 0 ),
    JS_ALIAS_DEF(&builtin[JS_ATOM_Symbol_iterator], &builtin[JS_ATOM_values] ),
    JS_CGETSET_DEF(&builtin[JS_ATOM_length], js_get_length, NULL ),
    JS_CFUNC_DEF(&builtin[JS_ATOM_not_an_atom], 0, js_array_map ),
};
`;

describe('qjs extractor (atom-named entries)', () => {
  const root = mkdtempSync(join(tmpdir(), 'qjs-atom-fixture-'));
  writeFileSync(join(root, 'quickjs.c'), QUICKJS_C_ATOMS);
  writeFileSync(join(root, 'quickjs-atom.h'), QUICKJS_ATOM_H);
  after(() => rmSync(root, { recursive: true, force: true }));

  it('resolves &builtin[JS_ATOM_x] through quickjs-atom.h', async () => {
    const { records, warnings } = await extractQjs(root);
    const byName = new Map(records.map(r => [r.name, r]));

    const map = byName.get('Array.prototype.map');
    assert(map, 'expected a record for Array.prototype.map');
    assert.strictEqual(map.links[1].line, 2);

    assert(byName.has('get Array.prototype.length'));
    assert(byName.has('Array.prototype.values'));

    // Well-known symbols are bracketed, and the alias resolves to the C
    // function of the aliased atom-named entry.
    const iter = byName.get('Array.prototype[Symbol.iterator]');
    assert(iter, `expected a symbol-keyed record, got: ${[...byName.keys()]}`);
    assert.deepStrictEqual(
      iter.links.map(l => l.label),
      ['entry', 'impl (C)'],
    );

    assert(
      warnings.some(w => w.includes('JS_ATOM_not_an_atom')),
      `expected an unresolved-name warning, got: ${JSON.stringify(warnings)}`,
    );
  });
});
