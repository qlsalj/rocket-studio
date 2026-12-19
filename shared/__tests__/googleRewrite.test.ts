import { describe, expect, it } from 'vitest';
import { compileShadowrocket } from '../compile/shadowrocket';
import { DEFAULT_STRICT_TEMPLATE } from '../github-catalog';
import { importShadowrocketConf } from '../import/shadowrocket';
import { parseShadowrocketConf } from '../parser';
import { serializeShadowrocketConf } from '../serializer';
import { compileShadowrocketRegex } from '../shadowrocket-spec';

const broken = "'^https?://(www.)?(g|google).cn' 'https://www.google.com' 302";
const source = '[Rule]\nFINAL,DIRECT\n\n[URL Rewrite]\n' + broken + '\n';

describe('Google China redirect', () => {
  it('repairs only the exact damaged redirect in imported projects and direct exports', () => {
    const { project } = importShadowrocketConf(source);
    const output = compileShadowrocket(project, {}).conf;
    const direct = serializeShadowrocketConf(parseShadowrocketConf(source));
    for (const conf of [output, direct, DEFAULT_STRICT_TEMPLATE]) {
      const [rule] = parseShadowrocketConf(conf).urlRewrites;
      expect(rule.replacement).toBe('https://www.google.com');
      expect(rule.action).toBe('302');
      const regex = compileShadowrocketRegex(rule.pattern);
      for (const url of ['https://www.google.cn/search?q=ok', 'http://g.cn', 'https://google.cn?q=test', 'https://www.g.cn/']) {
        expect(url.replace(regex, rule.replacement)).toBe(url.replace(/^https?:\/\/[^/?]+/, 'https://www.google.com'));
      }
      for (const host of ['wwwXgoogle.cn', 'googleXcn', 'google.cn.example.org', 'google.cnx', 'google.cn@example.org']) {
        expect(regex.test('https://' + host + '/')).toBe(false);
      }
    }
    expect(project.passthrough.shadowrocket?.sections?.[0].lines).toEqual([broken]);
    expect(serializeShadowrocketConf(parseShadowrocketConf(direct))).toBe(direct);
  });

  it('leaves other destinations, actions, patterns, comments and non-rewrite sections intact', () => {
    const lines = [
      broken.replace('google.com', 'example.org'), broken.replace('302', '301'),
      broken.replace('www.', 'www[.]'), '# ' + broken,
    ];
    const { project } = importShadowrocketConf(source + lines.join('\n') + '\n[Header Rewrite]\n' + broken);
    const conf = compileShadowrocket(project, {}).conf;
    expect(conf).toContain(lines.join('\n'));
    expect(conf).toContain('[Header Rewrite]\n' + broken);
  });
});
