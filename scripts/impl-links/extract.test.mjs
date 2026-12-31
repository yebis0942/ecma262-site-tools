import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { extract as extractQjs } from './extract/qjs.mjs';
import { extract as extractSm } from './extract/sm.mjs';
import { intlVariantByLine } from './extract/v8.mjs';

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

describe('sm extractor', () => {
  // MapObject::set is overloaded: an internal helper comes first, the
  // JSNative that the table references comes second.
  const MAP_CPP = `
bool MapObject::set(JSContext* cx, const Value& key, const Value& val) {
  return true;
}

bool MapObject::set(JSContext* cx, unsigned argc, Value* vp) {
  return true;
}

static bool TypedArray_fill(JSContext* cx, const CallArgs& args) {
  return true;
}

static bool TypedArray_fill(JSContext* cx, unsigned argc, Value* vp) {
  return true;
}

const JSFunctionSpec MapObject::methods[] = {
    JS_FN("set", set, 2, 0),
    JS_FS_END,
};

const JSFunctionSpec TypedArrayObject::protoFunctions[] = {
    JS_FN("fill", TypedArray_fill, 1, 0),
    JS_FS_END,
};
`;
  const root = mkdtempSync(join(tmpdir(), 'sm-fixture-'));
  mkdirSync(join(root, 'js/src/builtin'), { recursive: true });
  writeFileSync(join(root, 'js/src/builtin/MapObject.cpp'), MAP_CPP);
  after(() => rmSync(root, { recursive: true, force: true }));

  it('links the JSNative (or its CallArgs body), not an internal overload', async () => {
    const { records } = await extractSm(root);
    const byName = new Map(records.map(r => [r.name, r]));
    const line = name => byName.get(name).links.find(l => l.label === 'impl (C++)').line;
    assert.strictEqual(line('Map.prototype.set'), 6);
    assert.strictEqual(line('TypedArray.prototype.fill'), 10);
  });
});

describe('v8 extractor', () => {
  it('tracks V8_INTL_SUPPORT conditionals per line', () => {
    const at = intlVariantByLine(
      [
        'a', // 1
        '#ifdef V8_INTL_SUPPORT', // 2
        'b', // 3
        '#if DEBUG', // 4
        'c', // 5
        '#endif', // 6
        '#else', // 7
        'd', // 8
        '#endif  // V8_INTL_SUPPORT', // 9
        '#ifndef V8_INTL_SUPPORT', // 10
        'e', // 11
        '#endif', // 12
        'f', // 13
      ].join('\n'),
    );
    assert.deepStrictEqual(
      [1, 3, 5, 8, 11, 13].map(at),
      [null, 'Intl', 'Intl', 'no Intl', 'no Intl', null],
    );
  });
});
