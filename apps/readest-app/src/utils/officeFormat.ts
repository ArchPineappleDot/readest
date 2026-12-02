/**
 * Excel 单元格数字格式（numFmt）的显示规则。
 *
 * xlsx 和 xls 里数值都存成原始浮点数，日期是“距 1900-01-00 的天数”，
 * 要靠单元格的格式码才能还原成人看到的样子。这里实现常用的那一部分：
 * General、小数位、千分位、百分比、科学计数、货币符号、括号负数，
 * 以及 y/m/d/h/s/AM-PM 组成的日期时间格式（含 `yyyy"年"m"月"d"日"` 这类中文格式）。
 * 分数格式、条件区段、颜色等不处理，退回 General。
 */

/** 内置格式号 → 格式码（ECMA-376 18.8.30；29–36、50–58 是东亚日期，统一成中文写法）。 */
const BUILTIN_FORMATS: Record<number, string> = {
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  14: 'yyyy-mm-dd',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'yyyy-mm-dd h:mm',
  27: 'yyyy"年"m"月"',
  28: 'm"月"d"日"',
  29: 'm"月"d"日"',
  30: 'm-d-yy',
  31: 'yyyy"年"m"月"d"日"',
  32: 'h"时"mm"分"',
  33: 'h"时"mm"分"ss"秒"',
  34: 'h"时"mm"分"',
  35: 'h"时"mm"分"ss"秒"',
  36: 'yyyy"年"m"月"',
  37: '#,##0;(#,##0)',
  38: '#,##0;(#,##0)',
  39: '#,##0.00;(#,##0.00)',
  40: '#,##0.00;(#,##0.00)',
  41: '#,##0',
  42: '#,##0',
  43: '#,##0.00',
  44: '#,##0.00',
  45: 'mm:ss',
  46: 'h:mm:ss',
  47: 'mm:ss',
  48: '##0.0E+0',
  49: '@',
  50: 'yyyy"年"m"月"',
  51: 'm"月"d"日"',
  52: 'yyyy"年"m"月"',
  53: 'm"月"d"日"',
  54: 'm"月"d"日"',
  55: 'h"时"mm"分"',
  56: 'h"时"mm"分"ss"秒"',
  57: 'yyyy"年"m"月"',
  58: 'm"月"d"日"',
};

const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const MONTHS_LONG = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS_LONG = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];
const WEEKDAYS_ZH = ['日', '一', '二', '三', '四', '五', '六'];

interface Token {
  text: string;
  /** 引号、反斜杠、货币方括号里的原样文字；不是格式占位符。 */
  literal: boolean;
}

type FormatKind = 'general' | 'text' | 'date' | 'number';

interface ParsedFormat {
  kind: FormatKind;
  sections: Token[][];
}

/** 按分号拆区段，引号和方括号里的分号不算。 */
const splitSections = (code: string): string[] => {
  const sections: string[] = [];
  let current = '';
  let quoted = false;
  let bracketed = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '\\' && i + 1 < code.length) {
      current += ch + code[++i]!;
      continue;
    }
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '[') bracketed = true;
    else if (!quoted && ch === ']') bracketed = false;
    if (ch === ';' && !quoted && !bracketed) {
      sections.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  sections.push(current);
  return sections;
};

const tokenize = (section: string): Token[] => {
  const out: Token[] = [];
  for (let i = 0; i < section.length; i++) {
    const ch = section[i]!;
    if (ch === '"') {
      const end = section.indexOf('"', i + 1);
      out.push({ text: section.slice(i + 1, end < 0 ? undefined : end), literal: true });
      i = end < 0 ? section.length : end;
    } else if (ch === '\\') {
      if (i + 1 < section.length) out.push({ text: section[i + 1]!, literal: true });
      i++;
    } else if (ch === '_') {
      // `_x`：留出与 x 等宽的空白
      out.push({ text: ' ', literal: true });
      i++;
    } else if (ch === '*') {
      // `*x`：用 x 填满列宽，网页里没有意义
      i++;
    } else if (ch === '[') {
      const end = section.indexOf(']', i);
      const body = section.slice(i + 1, end < 0 ? undefined : end);
      i = end < 0 ? section.length : end;
      const currency = /^\$([^-]*)/.exec(body);
      if (currency) {
        if (currency[1]) out.push({ text: currency[1], literal: true });
      } else if (/^(h+|m+|s+)$/i.test(body)) {
        // [h] [mm] [ss] 是经过时间，这里按普通的 h/m/s 显示
        out.push({ text: body[0]!.toLowerCase(), literal: false });
      }
      // [Red]、[>100] 等颜色和条件忽略
    } else {
      out.push({ text: ch, literal: false });
    }
  }
  return out;
};

const parsedCache = new Map<string, ParsedFormat>();

const parseFormat = (code: string): ParsedFormat => {
  const cached = parsedCache.get(code);
  if (cached) return cached;
  const sections = splitSections(code).map(tokenize);
  const first = sections[0] ?? [];
  const placeholders = first
    .filter((t) => !t.literal)
    .map((t) => t.text)
    .join('')
    .toLowerCase();

  let kind: FormatKind;
  if (placeholders.startsWith('general') || code.trim() === '') kind = 'general';
  else if (placeholders === '@') kind = 'text';
  else if (/[ymdhs]/.test(placeholders) || /a{3,}/.test(placeholders)) kind = 'date';
  else kind = 'number';

  const parsed = { kind, sections };
  parsedCache.set(code, parsed);
  return parsed;
};

/** 15 位有效数字，去掉浮点误差（0.1+0.2 显示成 0.3，和 Excel 的 General 一致）。 */
export const formatGeneral = (value: number): string => {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
  const rounded = Number(value.toPrecision(15));
  if (Math.abs(rounded) >= 1e11 || (rounded !== 0 && Math.abs(rounded) < 1e-4)) {
    const [mantissa = '0', exponent = '0'] = rounded.toExponential().split('e');
    const exp = Number(exponent);
    return `${mantissa}E${exp < 0 ? '-' : '+'}${pad(Math.abs(exp))}`;
  }
  return String(rounded);
};

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

interface DateItem {
  type: 'y' | 'm' | 'd' | 'h' | 's' | 'ampm' | 'weekday' | 'lit';
  count: number;
  text: string;
}

const parseDateItems = (tokens: Token[]): DateItem[] => {
  const items: DateItem[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.literal) {
      items.push({ type: 'lit', count: 0, text: token.text });
      continue;
    }
    const c = token.text.toLowerCase();
    const run = (letter: string): number => {
      let n = 1;
      while (
        i + n < tokens.length &&
        !tokens[i + n]!.literal &&
        tokens[i + n]!.text.toLowerCase() === letter
      )
        n++;
      return n;
    };
    if (c === 'y' || c === 'm' || c === 'd' || c === 'h' || c === 's') {
      const n = run(c);
      items.push({ type: c, count: n, text: '' });
      i += n - 1;
    } else if (c === 'a') {
      const ahead = tokens
        .slice(i, i + 5)
        .map((t) => (t.literal ? '\u0000' : t.text.toLowerCase()))
        .join('');
      if (ahead === 'am/pm') {
        items.push({ type: 'ampm', count: 5, text: '' });
        i += 4;
      } else if (ahead.startsWith('a/p')) {
        items.push({ type: 'ampm', count: 3, text: '' });
        i += 2;
      } else {
        // aaa / aaaa：中文星期
        const n = run('a');
        items.push({ type: 'weekday', count: n, text: '' });
        i += n - 1;
      }
    } else if (c === '.' && items[items.length - 1]?.type === 's' && tokens[i + 1]?.text === '0') {
      // 秒的小数位（ss.00）：不显示
      while (tokens[i + 1]?.text === '0' && !tokens[i + 1]!.literal) i++;
    } else {
      items.push({ type: 'lit', count: 0, text: token.text });
    }
  }
  // m 在 h 之后或 s 之前是分钟，否则是月份
  items.forEach((item, index) => {
    if (item.type !== 'm') return;
    let prev: DateItem | undefined;
    for (let j = index - 1; j >= 0; j--) {
      if (items[j]!.type !== 'lit') {
        prev = items[j];
        break;
      }
    }
    let next: DateItem | undefined;
    for (let j = index + 1; j < items.length; j++) {
      if (items[j]!.type !== 'lit') {
        next = items[j];
        break;
      }
    }
    if (prev?.type === 'h' || next?.type === 's') item.text = 'minute';
  });
  return items;
};

/** Excel 序列号 → 日期时间各部分（UTC 计算，不受本机时区影响）。 */
const serialToParts = (serial: number, date1904: boolean) => {
  let days = serial;
  if (date1904) days += 1462;
  // 1900 年闰年错误：序列号 60 是不存在的 1900-02-29，之前的日期要多算一天
  const epoch = days < 61 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
  const totalSeconds = Math.round(days * 86400);
  const wholeDays = Math.floor(totalSeconds / 86400);
  const secondsOfDay = totalSeconds - wholeDays * 86400;
  const date = new Date(epoch + wholeDays * 86400000);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth(),
    day: date.getUTCDate(),
    weekday: date.getUTCDay(),
    hour: Math.floor(secondsOfDay / 3600),
    minute: Math.floor((secondsOfDay % 3600) / 60),
    second: secondsOfDay % 60,
  };
};

const formatDate = (serial: number, tokens: Token[], date1904: boolean): string => {
  const items = parseDateItems(tokens);
  const p = serialToParts(serial, date1904);
  const twelveHour = items.some((item) => item.type === 'ampm');
  return items
    .map((item) => {
      switch (item.type) {
        case 'y':
          return item.count <= 2 ? pad(p.year % 100) : pad(p.year, 4);
        case 'm':
          if (item.text === 'minute') return item.count >= 2 ? pad(p.minute) : String(p.minute);
          if (item.count === 1) return String(p.month + 1);
          if (item.count === 2) return pad(p.month + 1);
          if (item.count === 3) return MONTHS_SHORT[p.month]!;
          if (item.count === 4) return MONTHS_LONG[p.month]!;
          return MONTHS_LONG[p.month]!.slice(0, 1);
        case 'd':
          if (item.count === 1) return String(p.day);
          if (item.count === 2) return pad(p.day);
          if (item.count === 3) return WEEKDAYS_SHORT[p.weekday]!;
          return WEEKDAYS_LONG[p.weekday]!;
        case 'h': {
          const hour = twelveHour ? p.hour % 12 || 12 : p.hour;
          return item.count >= 2 ? pad(hour) : String(hour);
        }
        case 's':
          return item.count >= 2 ? pad(p.second) : String(p.second);
        case 'ampm':
          return p.hour < 12 ? 'AM' : 'PM';
        case 'weekday':
          return (item.count >= 4 ? '星期' : '周') + WEEKDAYS_ZH[p.weekday]!;
        default:
          return item.text;
      }
    })
    .join('');
};

const groupThousands = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

const isPatternChar = (token: Token): boolean => !token.literal && /^[#0?,.]$/.test(token.text);

const formatNumberSection = (value: number, tokens: Token[]): string | null => {
  const first = tokens.findIndex(isPatternChar);
  if (first < 0) {
    // 没有数字占位符的区段（比如 "-" 或 "零"）：原样输出文字
    return tokens.map((t) => t.text).join('');
  }
  let last = first;
  while (last + 1 < tokens.length && isPatternChar(tokens[last + 1]!)) last++;
  const pattern = tokens
    .slice(first, last + 1)
    .map((t) => t.text)
    .join('');
  const before = tokens
    .slice(0, first)
    .map((t) => t.text)
    .join('');
  let after = tokens.slice(last + 1);

  // 分数（# ?/?）不支持
  if (tokens.some((t) => !t.literal && t.text === '/')) return null;

  // 科学计数：E+00 / E-00 里的 0 是指数位数，不是第二段数字占位符
  const scientific =
    after[0] &&
    !after[0].literal &&
    after[0].text.toLowerCase() === 'e' &&
    /^[+-]$/.test(after[1]?.text ?? '');
  let exponentDigits = 0;
  if (scientific) {
    let i = 2;
    while (after[i] && !after[i]!.literal && after[i]!.text === '0') {
      exponentDigits++;
      i++;
    }
    after = after.slice(i);
  }

  // 第二段占位符（电话号码之类）不支持
  if (after.some(isPatternChar)) return null;

  const percent = tokens.some((t) => !t.literal && t.text === '%');
  const scaled = percent ? Math.abs(value) * 100 : Math.abs(value);

  const [intPattern = '', fracPattern = ''] = pattern.split('.');
  const decimals = fracPattern.replace(/,/g, '').length;
  const minInt = (intPattern.match(/0/g) ?? []).length;
  const thousands = /[#0?],[#0?]/.test(intPattern);

  let body: string;
  if (scientific) {
    const [mantissa = '0', exponent = '0'] = scaled.toExponential(decimals).split('e');
    const exp = Number(exponent);
    body = `${mantissa}E${exp < 0 ? '-' : '+'}${pad(Math.abs(exp), Math.max(exponentDigits, 1))}`;
  } else {
    const fixed = scaled.toFixed(decimals);
    const [intPart = '0', fracPart = ''] = fixed.split('.');
    let integer = intPart.replace(/^0+(?=\d)/, '');
    if (minInt === 0 && integer === '0' && decimals > 0) integer = '';
    if (integer.length < minInt) integer = integer.padStart(minInt, '0');
    if (thousands) integer = groupThousands(integer);
    body = decimals > 0 ? `${integer}.${fracPart}` : integer;
    // `#.##` 这类占位符不强制补零：去掉小数末尾多余的 0
    const optionalDecimals = (fracPattern.match(/[#?]/g) ?? []).length;
    if (optionalDecimals > 0 && decimals > 0) {
      const required = decimals - optionalDecimals;
      const [i2 = '', f2 = ''] = body.split('.');
      let trimmed = f2;
      while (trimmed.length > required && trimmed.endsWith('0')) trimmed = trimmed.slice(0, -1);
      body = trimmed ? `${i2}.${trimmed}` : i2;
    }
  }
  return before + body + after.map((t) => t.text).join('');
};

/**
 * 按格式码把一个数值显示成单元格里看到的文字。
 * `formatCode` 为空时当作 General；`builtinId` 是 xlsx/xls 的内置格式号。
 */
export const formatCellNumber = (
  value: number,
  formatCode: string | undefined,
  builtinId: number | undefined,
  date1904 = false,
): string => {
  const code = formatCode ?? (builtinId !== undefined ? BUILTIN_FORMATS[builtinId] : undefined);
  if (!code) return formatGeneral(value);
  const parsed = parseFormat(code);
  if (parsed.kind === 'general' || parsed.kind === 'text') return formatGeneral(value);

  if (parsed.kind === 'date') {
    // 日期必须是合理的序列号；负数或过大的数当普通数字显示
    if (value < 0 || value >= 2958466) return formatGeneral(value);
    return formatDate(value, parsed.sections[0] ?? [], date1904);
  }

  const { sections } = parsed;
  let section = sections[0] ?? [];
  let signed = value;
  if (value < 0 && sections.length >= 2) {
    section = sections[1]!;
    signed = Math.abs(value);
  } else if (value === 0 && sections.length >= 3) {
    section = sections[2]!;
  }
  const text = formatNumberSection(signed, section);
  if (text === null) return formatGeneral(value);
  // 单区段格式下的负数：负号放最前面，和 Excel 一致
  return value < 0 && sections.length < 2 ? `-${text}` : text;
};

/** 内置格式号是否是日期或时间（xls 的 FORMAT 记录里找不到时用）。 */
export const isDateFormat = (
  formatCode: string | undefined,
  builtinId: number | undefined,
): boolean => {
  const code = formatCode ?? (builtinId !== undefined ? BUILTIN_FORMATS[builtinId] : undefined);
  return code ? parseFormat(code).kind === 'date' : false;
};
