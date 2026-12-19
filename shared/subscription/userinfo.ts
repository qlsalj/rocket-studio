import { isInfoNodeName } from '../shadowrocket-spec';
import type { SubscriptionUserInfo } from '../model/types';

/**
 * Parse Clash / Shadowrocket `Subscription-Userinfo` HTTP response header.
 * Example: `upload=123456; download=789012; total=10737418240; expire=1735689600`
 */
export function parseSubscriptionUserinfo(header: string): SubscriptionUserInfo {
  const result: SubscriptionUserInfo = {};
  if (!header || typeof header !== 'string') return result;

  const segments = header.split(/[;,]/);
  for (const seg of segments) {
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const key = seg.slice(0, eq).trim().toLowerCase();
    const rawVal = seg.slice(eq + 1).trim();
    if (!rawVal) continue;
    const num = Number(rawVal);
    if (!Number.isFinite(num) || num < 0) continue;

    switch (key) {
      case 'upload':
        result.upload = num;
        break;
      case 'download':
        result.download = num;
        break;
      case 'total':
        result.total = num;
        break;
      case 'expire':
        result.expire = num;
        break;
    }
  }

  return result;
}

/** Extract only numeric subscription facts. Never echo arbitrary banner text or links. */
export function subscriptionNotice(nodes?: readonly { name: string }[]): string {
  let traffic = '';
  let expiry = '';
  for (const { name } of nodes ?? []) {
    if (!isInfoNodeName(name)) continue;
    const pair = name.match(/(\d+(?:\.\d+)?)\s*([gmt]b?)\s*[/／]\s*(\d+(?:\.\d+)?)\s*([gmt]b?)(?:$|[^a-z])/i);
    if (pair) {
      traffic = pair[1] + pair[2].toUpperCase() + ' / ' + pair[3] + pair[4].toUpperCase();
    } else if (!traffic) {
      const item = name.match(/(\d+(?:\.\d+)?)\s*([gmt]b?)(?:$|[^a-z])/i);
      if (item) {
        const label = /已用|used/i.test(name) ? '已用 ' : /剩余|remaining/i.test(name) ? '剩余 ' : '流量 ';
        traffic = label + item[1] + item[2].toUpperCase();
      }
    }
    if (/重置|reset/i.test(name) && !/到期|过期|expir/i.test(name)) continue;
    const date = name.match(/(\d{4})[-/](\d\d?)[-/](\d\d?)/);
    if (!date) continue;
    const iso = [date[1], date[2].padStart(2, '0'), date[3].padStart(2, '0')].join('-');
    if (new Date(Date.UTC(+date[1], +date[2] - 1, +date[3])).toISOString().slice(0, 10) === iso) {
      expiry = iso + ' 到期';
    }
  }
  return [traffic, expiry].filter(Boolean).join(' · ');
}
