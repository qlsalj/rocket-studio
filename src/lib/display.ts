// Use the desktop modifier for every visible shortcut. WebKitGTK reports Linux
// through navigator.platform, and a browser preview may only have a user agent.
export function shortcut(key = '', options: { shift?: boolean } = {}): string {
  const platform = typeof navigator === 'undefined' ? '' : navigator.platform || navigator.userAgent;
  if (/mac/i.test(platform)) {
    return (options.shift ? '⇧' : '') + '⌘' + (key === 'Enter' ? '↵' : key);
  }
  return ['Ctrl', options.shift && 'Shift', key].filter(Boolean).join(' ');
}

export function undoChangedMessage(): string {
  return `之后已有新修改，请使用 ${shortcut('Z')} 逐步撤销`;
}

type Timestamp = Date | string | number;

// Display local calendar and clock values in the Chinese UI, independent of OS locale.
export function formatAppTime(value: Timestamp): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  return [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
}

export function formatAppDate(value: Timestamp, options: { year?: boolean; time?: boolean } = {}): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const year = options.year ? date.getFullYear() + ' 年 ' : '';
  const time = options.time ? ' ' + formatAppTime(date) : '';
  return year + (date.getMonth() + 1) + ' 月 ' + date.getDate() + ' 日' + time;
}
