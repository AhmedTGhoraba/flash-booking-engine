import { stableHash, stableStringify } from '../../src/common/stable-hash';

describe('stableStringify', () => {
  it('is independent of object key order', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
  });

  it('preserves array order', () => {
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]));
  });

  it('drops undefined properties like JSON.stringify does', () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it('handles primitives and null', () => {
    expect(stableStringify(null)).toBe('null');
    expect(stableStringify('x')).toBe('"x"');
    expect(stableStringify(undefined)).toBe('null');
  });
});

describe('stableHash', () => {
  it('produces equal hashes for semantically equal payloads', () => {
    expect(stableHash({ seatIds: ['a'], params: { id: 1 } })).toBe(stableHash({ params: { id: 1 }, seatIds: ['a'] }));
  });

  it('produces different hashes for different payloads', () => {
    expect(stableHash({ seatIds: ['a'] })).not.toBe(stableHash({ seatIds: ['b'] }));
  });
});
