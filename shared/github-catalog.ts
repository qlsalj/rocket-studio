import type { CatalogRuleSet } from './types';
import { GOOGLE_CN_REWRITE } from './urlRewrite';

// Import-only metadata keeps the original provider URL and file format intact.
export const CATEGORY_ROUTE_NAMES = new Map([
  ['AI', 'AI 服务'],
  ['广告与隐私', '广告与隐私'],
  ['国内与直连', '国内直连'],
]);

export const RULESET_SOURCE_CATEGORIES = [
  {
    source: /^https:\/\/raw\.githubusercontent\.com\/meslcloud\/Rule\/(?:refs\/heads\/)?main\/(?:Surge|Clash)\/([^/?#]+)\.(?:list|yaml|yml)(?:[?#].*)?$/i,
    categories: [
      { category: 'AI', files: ['Openai', 'Claude', 'AppleIntelligence', 'Perplexity', 'Cursor', 'Ai_other'] },
      { category: '广告与隐私', files: ['Hijacking', 'Privacy', 'Advertising'] },
      { category: '国内与直连', files: ['Apple_cn', 'Microsoft_cn', 'Direct'] },
    ],
  },
];

// The first three usable lines of each public file. Share the sample only
// where the two formats have the same rules in the same order.
function sample(shadowrocket: string[], mihomo = shadowrocket) {
  return { shadowrocket, mihomo };
}

function blackmatrix(file: string, info: Pick<CatalogRuleSet, 'name' | 'category' | 'description' | 'recommendedPolicy' | 'preview'>): CatalogRuleSet {
  const repo = 'blackmatrix7/ios_rule_script';
  const base = `https://raw.githubusercontent.com/${repo}/master/rule`;
  return {
    id: 'bm7-' + file.toLowerCase(), ...info, repo, ruleType: 'RULE-SET',
    url: `${base}/Shadowrocket/${file}/${file}.list`,
    mihomo: { url: `${base}/Clash/${file}/${file}.yaml`, behavior: 'classical', format: 'yaml' },
  };
}

export const GITHUB_RULESET_CATALOG: CatalogRuleSet[] = [
  // AI
  {
    id: 'bm7-openai',
    preview: sample(['DOMAIN,browser-intake-datadoghq.com', 'DOMAIN,chat.openai.com.cdn.cloudflare.net', 'DOMAIN,openai-api.arkoselabs.com']),
    name: 'OpenAI / ChatGPT',
    category: 'AI',
    description: 'OpenAI、ChatGPT、Sora、API 全量域名与规则（blackmatrix7 Shadowrocket 专版）',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/OpenAI/OpenAI.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'AI',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/OpenAI/OpenAI.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-claude',
    preview: sample(['DOMAIN,cdn.usefathom.com', 'DOMAIN-SUFFIX,anthropic.com', 'DOMAIN-SUFFIX,claude.ai']),
    name: 'Claude / Anthropic',
    category: 'AI',
    description: 'Anthropic、Claude.ai、Claude API 规则集',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Claude/Claude.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'AI',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Claude/Claude.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-gemini',
    preview: sample(['DOMAIN,ai.google.dev', 'DOMAIN,alkalimakersuite-pa.clients6.google.com', 'DOMAIN,makersuite.google.com']),
    name: 'Google Gemini / MakerSuite',
    category: 'AI',
    description: '包含 gemini.google.com、ai.google.dev 和 makersuite.google.com 等域名，不含 aistudio.google.com',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Gemini/Gemini.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'AI',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Gemini/Gemini.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-copilot',
    preview: sample(['DOMAIN,api.msn.com', 'DOMAIN,api.statsig.com', 'DOMAIN,assets.msn.com']),
    name: 'GitHub Copilot / Bing AI',
    category: 'AI',
    description: 'Copilot、New Bing AI 相关域名分流',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Copilot/Copilot.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'AI',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Copilot/Copilot.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'mesl-cursor',
    preview: sample(['DOMAIN-SUFFIX,cursor-cdn.com', 'DOMAIN-SUFFIX,cursor.sh', 'DOMAIN-SUFFIX,cursor.com']),
    name: 'Cursor AI',
    category: 'AI',
    description: 'Cursor IDE 与相关 AI 接口分流规则',
    url: 'https://raw.githubusercontent.com/meslcloud/Rule/refs/heads/main/Surge/Cursor.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'AI',
    repo: 'meslcloud/Rule',
    mihomo: {
      url: 'https://raw.githubusercontent.com/meslcloud/Rule/main/Clash/Cursor.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'mesl-perplexity',
    preview: sample(['DOMAIN-SUFFIX,perplexity.ai', 'DOMAIN-SUFFIX,perplexity.com', 'DOMAIN-SUFFIX,pplx.ai']),
    name: 'Perplexity AI',
    category: 'AI',
    description: 'Perplexity 搜索与 API 规则集',
    url: 'https://raw.githubusercontent.com/meslcloud/Rule/refs/heads/main/Surge/Perplexity.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'AI',
    repo: 'meslcloud/Rule',
    mihomo: {
      url: 'https://raw.githubusercontent.com/meslcloud/Rule/main/Clash/Perplexity.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },

  // 开发与工具
  {
    id: 'bm7-github',
    preview: sample(['DOMAIN-SUFFIX,atom.io', 'DOMAIN-SUFFIX,dependabot.com', 'DOMAIN-SUFFIX,ghcr.io']),
    name: 'GitHub',
    category: '开发与工具',
    description: 'GitHub 主站、Raw、Actions、Gist、Assets 全套规则',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/GitHub/GitHub.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'PROXY',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/GitHub/GitHub.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-google',
    preview: sample(['DOMAIN,voice.telephony.goog', 'DOMAIN-SUFFIX,0emm.com', 'DOMAIN-SUFFIX,1e100.net']),
    name: 'Google 全家桶',
    category: '开发与工具',
    description: 'Google 搜索、Drive、Cloud、Gmail、Scholar 规则集',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Google/Google.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'Google',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Google/Google.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-cloudflare',
    preview: sample(['DOMAIN-SUFFIX,cf-ipfs.com', 'DOMAIN-SUFFIX,cf-ns.com', 'DOMAIN-SUFFIX,cf-ns.net']),
    name: 'Cloudflare',
    category: '开发与工具',
    description: 'Cloudflare 控制台与服务域名',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Cloudflare/Cloudflare.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'PROXY',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Cloudflare/Cloudflare.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },

  // 游戏
  blackmatrix('Steam', {
    name: 'Steam', category: '游戏', recommendedPolicy: 'PROXY',
    description: 'Steam 商店、社区与游戏下载，包含 Steam 中国 CDN',
    preview: sample(['DOMAIN-SUFFIX,cdn-ali.content.steamchina.com', 'DOMAIN-SUFFIX,cdn-qc.content.steamchina.com', 'DOMAIN-SUFFIX,cdn-ws.content.steamchina.com']),
  }),
  blackmatrix('Epic', {
    name: 'Epic Games', category: '游戏', recommendedPolicy: 'PROXY',
    description: 'Epic 游戏商城、游戏服务及 Easy Anti-Cheat',
    preview: sample(['DOMAIN-SUFFIX,battlebreakers.com', 'DOMAIN-SUFFIX,eac-cdn.com', 'DOMAIN-SUFFIX,easy.ac']),
  }),
  blackmatrix('Nintendo', {
    name: 'Nintendo 任天堂', category: '游戏', recommendedPolicy: 'PROXY',
    description: 'Nintendo Switch、任天堂游戏与在线服务',
    preview: sample(['DOMAIN-SUFFIX,100classicbooks.com', 'DOMAIN-SUFFIX,ac-pocketcamp.com', 'DOMAIN-SUFFIX,amiibo.com']),
  }),
  blackmatrix('PlayStation', {
    name: 'PlayStation / PSN', category: '游戏', recommendedPolicy: 'PROXY',
    description: 'PlayStation Network、商店与联机服务',
    preview: sample(['DOMAIN-SUFFIX,playstation.com', 'DOMAIN-SUFFIX,playstation.net', 'DOMAIN-SUFFIX,playstationnetwork.com']),
  }),

  // 流媒体
  blackmatrix('Bahamut', {
    name: 'Bahamut（动画疯）', category: '流媒体', recommendedPolicy: '台湾',
    description: '巴哈姆特動畫瘋、gamer.com.tw 与视频 CDN，包含 hinet.net 等共享域名',
    preview: sample(['DOMAIN,bahamut.akamaized.net', 'DOMAIN-SUFFIX,bahamut.com.tw', 'DOMAIN-SUFFIX,digicert.com']),
  }),
  blackmatrix('Twitch', {
    name: 'Twitch', category: '流媒体', recommendedPolicy: 'PROXY',
    description: 'Twitch 直播、扩展和视频分发',
    preview: sample(['DOMAIN-SUFFIX,ext-twitch.tv', 'DOMAIN-SUFFIX,jtvnw.net', 'DOMAIN-SUFFIX,live-video.net']),
  }),
  blackmatrix('Niconico', {
    name: 'Niconico', category: '流媒体', recommendedPolicy: '日本',
    description: '日本妮可动画、漫画及视频服务',
    preview: sample(['DOMAIN-SUFFIX,dmc.nico', 'DOMAIN-SUFFIX,nicodic.jp', 'DOMAIN-SUFFIX,nicomanga.jp']),
  }),
  {
    id: 'bm7-youtube',
    preview: sample(['DOMAIN-SUFFIX,ggpht.cn', 'DOMAIN-SUFFIX,ggpht.com', 'DOMAIN-SUFFIX,googlevideo.com']),
    name: 'YouTube',
    category: '流媒体',
    description: 'YouTube 视频流、Music、TV 专属分流规则',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/YouTube/YouTube.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'YouTube',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/YouTube/YouTube.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-netflix',
    preview: sample(['DOMAIN,e13252.dscg.akamaiedge.net', 'DOMAIN,h-netflix.online-metrix.net', 'DOMAIN,netflix.com.edgesuite.net']),
    name: 'Netflix',
    category: '流媒体',
    description: 'Netflix 影视与 CDN 规则集（建议配合解锁节点）',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Netflix/Netflix.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'Netflix',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Netflix/Netflix_Classical.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-disney',
    preview: sample(['DOMAIN-SUFFIX,20thcenturystudios.com.au', 'DOMAIN-SUFFIX,20thcenturystudios.com.br', 'DOMAIN-SUFFIX,20thcenturystudios.jp']),
    name: 'Disney+',
    category: '流媒体',
    description: 'Disney+ 流媒体解锁分流',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Disney/Disney.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'PROXY',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Disney/Disney.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-spotify',
    preview: sample(['DOMAIN,audio4-ak-spotify-com.akamaized.net', 'DOMAIN,cdn-spotify-experiments.conductrics.com', 'DOMAIN,heads-ak-spotify-com.akamaized.net']),
    name: 'Spotify',
    category: '流媒体',
    description: 'Spotify 音乐流媒体分流规则',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Spotify/Spotify.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'PROXY',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Spotify/Spotify.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-tiktok',
    preview: sample(['DOMAIN,lf16-effectcdn.byteeffecttos-g.com', 'DOMAIN,lf16-pkgcdn.pitaya-clientai.com', 'DOMAIN,p16-tiktokcdn-com.akamaized.net']),
    name: 'TikTok',
    category: '流媒体',
    description: 'TikTok 国际版分流规则',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/TikTok/TikTok.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'PROXY',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/TikTok/TikTok.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-bilibili',
    preview: sample(['DOMAIN,0gr4uqmtt8y41hcjsgrzdrc31.ourdvsss.com', 'DOMAIN,0gr4uqmtt8y41hcjsgrzdrc3s.ourdvsss.com', 'DOMAIN,0gr4uqmtt8y41hcjsgrzdrc3z.ourdvsss.com']),
    name: 'Bilibili 港澳台',
    category: '流媒体',
    description: '哔哩哔哩主站与港澳台番剧分流',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/BiliBili/BiliBili.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'DIRECT',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/BiliBili/BiliBili.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },

  // 社交与通讯
  {
    id: 'bm7-telegram',
    preview: sample(['DOMAIN,api.imem.app', 'DOMAIN,api.swiftgram.app', 'DOMAIN-SUFFIX,cdn-telegram.org']),
    name: 'Telegram',
    category: '社交与通讯',
    description: 'Telegram 域名及全部官方 IP 段（含 no-resolve 友好规则）',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Telegram/Telegram.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'Telegram',
    recommendedOptions: ['no-resolve'],
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Telegram/Telegram.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-twitter',
    preview: sample(['DOMAIN-SUFFIX,ads-twitter.com', 'DOMAIN-SUFFIX,cms-twdigitalassets.com', 'DOMAIN-SUFFIX,grok.com']),
    name: 'X / Twitter',
    category: '社交与通讯',
    description: 'X (Twitter) 及 twimg 媒体域名',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Twitter/Twitter.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'PROXY',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Twitter/Twitter.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-discord',
    preview: sample(['DOMAIN-SUFFIX,airhorn.solutions', 'DOMAIN-SUFFIX,airhornbot.com', 'DOMAIN-SUFFIX,bigbeans.solutions']),
    name: 'Discord',
    category: '社交与通讯',
    description: 'Discord 聊天与语音服务器分流',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Discord/Discord.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'PROXY',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Discord/Discord.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },

  // 广告与隐私
  {
    id: 'bm7-ad-lite',
    preview: sample(['DOMAIN-KEYWORD,112wan', 'DOMAIN-KEYWORD,789htbet', 'DOMAIN-KEYWORD,a.9game.cn'], ['DOMAIN,00-gov.cn', 'DOMAIN,0024aadd.com', 'DOMAIN,0026645142c89aeb1.com']),
    name: 'AdvertisingLite 轻量去广告',
    category: '广告与隐私',
    description: '精简高效广告拦截（内存占用低，推荐 iOS 小火箭）',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/AdvertisingLite/AdvertisingLite.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'REJECT',
    recommendedOptions: ['extended-matching'],
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/AdvertisingLite/AdvertisingLite_Classical.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-privacy',
    preview: sample(['DOMAIN-KEYWORD,analytics.', 'DOMAIN-KEYWORD,app-analytics', 'DOMAIN-KEYWORD,app-log.'], ['DOMAIN,hmma.baidu.com', 'DOMAIN,ios-pclog.i4.cn', 'DOMAIN,js.users.51.la']),
    name: 'Privacy 隐私追踪拦截',
    category: '广告与隐私',
    description: '拦截常见埋点、遥测与隐私追踪域名',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Privacy/Privacy.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'REJECT',
    recommendedOptions: ['extended-matching'],
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Privacy/Privacy_Classical.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-hijacking',
    preview: sample(['DOMAIN,geo2.adobe.com', 'DOMAIN-SUFFIX,17gouwuba.com', 'DOMAIN-SUFFIX,186078.com']),
    name: 'Hijacking 运营商劫持防护',
    category: '广告与隐私',
    description: '拦截常见 HTTP/DNS 运营商劫持与恶意跳转',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Hijacking/Hijacking.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'REJECT',
    recommendedOptions: ['extended-matching'],
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Hijacking/Hijacking.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },

  // 苹果与微软
  {
    id: 'bm7-apple-cn',
    preview: sample(['DOMAIN-KEYWORD,apple-support.akadns.net', 'DOMAIN-KEYWORD,apple.com.akadns.net', 'DOMAIN-KEYWORD,apple.com.edgekey.net'], ['DOMAIN,apple-events.akamaized.net', 'DOMAIN,appleworldwidedeveloper.hb-api.omtrdc.net', 'DOMAIN,appleworldwidedeveloper.sc.omtrdc.net']),
    name: 'Apple 中国直连',
    category: '苹果与微软',
    description: 'Apple App Store / iCloud 云上贵州直连加速',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Apple/Apple.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'DIRECT',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Apple/Apple_Classical.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-microsoft',
    preview: sample(['DOMAIN,vsmarketplacebadge.apphb.com', 'DOMAIN-SUFFIX,1drv.ms', 'DOMAIN-SUFFIX,21vbc.com']),
    name: 'Microsoft 服务',
    category: '苹果与微软',
    description: 'Microsoft 365、OneDrive、Xbox、Azure 规则',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Microsoft/Microsoft.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'PROXY',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Microsoft/Microsoft.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },

  // 国内与直连
  {
    id: 'acl4ssr-china-domain',
    preview: sample(['DOMAIN-SUFFIX,13th.tech', 'DOMAIN-SUFFIX,423down.com', 'DOMAIN-SUFFIX,bokecc.com']),
    name: 'ChinaDomain 轻量国内域名',
    category: '国内与直连',
    description: 'ACL4SSR 精选常用国内域名（轻量防泄露、零卡顿）',
    url: 'https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/ChinaDomain.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'DIRECT',
    recommendedOptions: ['no-resolve'],
    repo: 'ACL4SSR/ACL4SSR',
    mihomo: {
      url: 'https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/Providers/ChinaDomain.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'loyalsoldier-cncidr',
    preview: sample(['IP-CIDR,1.1.8.0/24', 'IP-CIDR,1.2.4.0/24', 'IP-CIDR,1.8.1.0/24'], ['1.1.8.0/24', '1.2.4.0/24', '1.8.1.0/24']),
    name: 'Loyalsoldier 中国大陆 IP 段',
    category: '国内与直连',
    description: '纯 IP-CIDR 大陆段（配合 no-resolve 彻底防止本地海外 DNS 解析）',
    url: 'https://raw.githubusercontent.com/Loyalsoldier/surge-rules/release/ruleset/cncidr.txt',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'DIRECT',
    recommendedOptions: ['no-resolve'],
    repo: 'Loyalsoldier/surge-rules',
    mihomo: {
      url: 'https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/cncidr.txt',
      behavior: 'ipcidr',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-lan',
    preview: sample(['DOMAIN,asusrouter.com', 'DOMAIN,instant.arubanetworks.com', 'DOMAIN,local.adguard.org']),
    name: 'Lan 局域网直连',
    category: '国内与直连',
    description: '内网地址与本地回环 CIDR 规则集',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Lan/Lan.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'DIRECT',
    recommendedOptions: ['no-resolve'],
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Lan/Lan.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
  {
    id: 'bm7-global',
    preview: sample(['DOMAIN-KEYWORD,amazon', 'DOMAIN-KEYWORD,avoddashs', 'DOMAIN-KEYWORD,bbcfmt'], ['DOMAIN,1password.drift.click', 'DOMAIN,adobeereg.com', 'DOMAIN,agb9r0ad.qllfkl.com']),
    name: 'Global 境外常见服务',
    category: '综合分流',
    description: '综合海外网站与常见被屏蔽服务规则集',
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Global/Global.list',
    ruleType: 'RULE-SET',
    recommendedPolicy: 'PROXY',
    repo: 'blackmatrix7/ios_rule_script',
    mihomo: {
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Global/Global_Classical.yaml',
      behavior: 'classical',
      format: 'yaml',
    },
  },
];

export const DEFAULT_STRICT_TEMPLATE = `# Shadowrocket 严格防泄露分流配置 (Rocket Studio 生成)
# 特点：零 DNS 泄露、按需分流、支持 GitHub RULE-SET 实时更新

[General]
bypass-system = true
dns-server = https://doh.pub/dns-query, https://dns.alidns.com/dns-query
direct-dns-server = 223.5.5.5, 114.114.114.114
fallback-dns-server = 223.5.5.5, 114.114.114.114
dns-direct-system = false
dns-fallback-system = false
dns-direct-fallback-proxy = true
hijack-dns = *:53
private-ip-answer = true
ipv6 = false
prefer-ipv6 = false
icmp-auto-reply = true
udp-policy-not-supported-behaviour = REJECT
block-quic = all-proxy
skip-proxy = 127.0.0.0/8, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10, localhost, *.local, captive.apple.com
tun-excluded-routes = 10.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255/32

[Proxy Group]
Auto = url-test, policy-regex-filter=^(?!.*(剩余|到期|官网|重置|流量)).*$, url=http://www.gstatic.com/generate_204, interval=600, tolerance=50, timeout=5
HK-Auto = url-test, policy-regex-filter=香港|HK|Hong Kong, url=http://www.gstatic.com/generate_204, interval=600, tolerance=50, timeout=5
US-Auto = url-test, policy-regex-filter=美国|US|United States, url=http://www.gstatic.com/generate_204, interval=600, tolerance=50, timeout=5
JP-Auto = url-test, policy-regex-filter=日本|JP|Japan, url=http://www.gstatic.com/generate_204, interval=600, tolerance=50, timeout=5
AI = select, US-Auto, JP-Auto, Auto, PROXY
YouTube = select, HK-Auto, JP-Auto, US-Auto, Auto, PROXY
Google = select, Auto, HK-Auto, US-Auto, PROXY
Telegram = select, HK-Auto, JP-Auto, Auto, PROXY
Final = select, Auto, PROXY, DIRECT

[Rule]
# 广告与隐私拦截优先
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/AdvertisingLite/AdvertisingLite.list,REJECT,extended-matching
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Hijacking/Hijacking.list,REJECT,extended-matching
# AI 专属分流（推荐锁定美/日节点）
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/OpenAI/OpenAI.list,AI
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Claude/Claude.list,AI
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Gemini/Gemini.list,AI
# 常用海外与开发服务
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/GitHub/GitHub.list,PROXY
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/YouTube/YouTube.list,YouTube
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Google/Google.list,Google
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Telegram/Telegram.list,Telegram,no-resolve
# 国内域名与局域网直连（防 DNS 泄露）
RULE-SET,https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/ChinaDomain.list,DIRECT,no-resolve
DOMAIN-SUFFIX,cn,DIRECT
IP-CIDR,10.0.0.0/8,DIRECT,no-resolve
IP-CIDR,127.0.0.0/8,DIRECT,no-resolve
IP-CIDR,172.16.0.0/12,DIRECT,no-resolve
IP-CIDR,192.168.0.0/16,DIRECT,no-resolve
IP-CIDR,100.64.0.0/10,DIRECT,no-resolve
RULE-SET,https://raw.githubusercontent.com/Loyalsoldier/surge-rules/release/ruleset/cncidr.txt,DIRECT,no-resolve
FINAL,Final

[Host]
localhost = 127.0.0.1
*.apple.com = server:223.5.5.5
*.icloud.com = server:223.5.5.5

[URL Rewrite]
${GOOGLE_CN_REWRITE}
`;
