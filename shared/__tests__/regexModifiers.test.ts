import { afterEach, describe, expect, it } from 'vitest';
import { __setRegExpModifierSupportForTest, compileShadowrocketRegex } from '../shadowrocket-spec';

// Node 22 and some WebViews lack ES2025 `(?i:...)`; newer engines have it. Both paths must agree.
const cases: [pattern: string, input: string, expected: boolean][] = [
  ['(?-i)HK', 'hk', false],
  ['(?i)(?-i)HK', 'hk', false],
  ['(?i)a(?-i)B', 'AB', true],
  ['(?i)a(?-i)B', 'Ab', false],
  ['(?:(?i)hk)|JP', 'HK', true],
  ['(?:(?i)hk)|JP', 'jp', false],
  ['(?i)(?:a(?-i)b|c)', 'aB', false],
  ['(?i)(?:a(?-i)b|c)', 'C', false],
  ['(?i:hk)\\d', 'HK1', true],
  ['(?i:[a-c]x)|Y', 'BX', true],
  ['(?i:[a-c]x)|Y', 'y', false],
  ['(?i:[^h])K', 'HK', false],
  ['(?i:[^h])K', 'xK', true],
  ['(?i:\\d{2})B', '12B', true],
  ['(?i:(?<tag>hk))-01', 'Hk-01', true],
  ['(?s:a.b)|c.d', 'a\nb', true],
  ['(?s:a.b)|c.d', 'c\nd', false],
  ['(?i:hk)', 'jp', false],
];

describe('compileShadowrocketRegex scoped flags', () => {
  afterEach(() => __setRegExpModifierSupportForTest(undefined));

  for (const support of [false, undefined] as const) {
    it(`matches ICU semantics ${support === false ? 'without engine modifier support' : 'with the engine as is'}`, () => {
      __setRegExpModifierSupportForTest(support);
      for (const [pattern, input, expected] of cases) {
        expect([pattern, input, compileShadowrocketRegex(pattern).test(input)]).toEqual([pattern, input, expected]);
      }
      expect(() => compileShadowrocketRegex('(?i:unclosed')).toThrow();
    });
  }
});
