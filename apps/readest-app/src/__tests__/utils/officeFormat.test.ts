import { describe, expect, it } from 'vitest';
import { formatCellNumber, formatGeneral, isDateFormat } from '@/utils/officeFormat';

describe('Excel number formats', () => {
  it('shows General like Excel: no float noise, integers untouched', () => {
    expect(formatGeneral(0.1 + 0.2)).toBe('0.3');
    expect(formatGeneral(12345678)).toBe('12345678');
    expect(formatGeneral(-2.5)).toBe('-2.5');
    expect(formatGeneral(1.5e-7)).toBe('1.5E-07');
  });

  it('handles decimals, thousands separators and percent', () => {
    expect(formatCellNumber(1234.5, '#,##0.00', undefined)).toBe('1,234.50');
    expect(formatCellNumber(1234567.891, '#,##0', undefined)).toBe('1,234,568');
    expect(formatCellNumber(0.256, '0.0%', undefined)).toBe('25.6%');
    expect(formatCellNumber(0.5, '0%', undefined)).toBe('50%');
    expect(formatCellNumber(5, '000', undefined)).toBe('005');
    expect(formatCellNumber(0.5, '#.##', undefined)).toBe('.5');
    expect(formatCellNumber(12345, '0.00E+00', undefined)).toBe('1.23E+04');
  });

  it('handles currency symbols, negative sections and zero sections', () => {
    expect(formatCellNumber(1234.5, '¥#,##0.00', undefined)).toBe('¥1,234.50');
    expect(formatCellNumber(1234.5, '[$¥-804]#,##0.00', undefined)).toBe('¥1,234.50');
    expect(formatCellNumber(1234.5, '"约"0"元"', undefined)).toBe('约1235元');
    expect(formatCellNumber(-5, '#,##0;(#,##0)', undefined)).toBe('(5)');
    expect(formatCellNumber(-5, '0.00', undefined)).toBe('-5.00');
    expect(formatCellNumber(0, '0;-0;"零"', undefined)).toBe('零');
  });

  it('falls back to General for formats it cannot render', () => {
    expect(formatCellNumber(0.75, '# ?/?', undefined)).toBe('0.75');
    expect(formatCellNumber(3.5, 'General', undefined)).toBe('3.5');
    expect(formatCellNumber(3.5, undefined, undefined)).toBe('3.5');
  });
});

describe('Excel date and time formats', () => {
  it('renders dates from serial numbers in UTC, regardless of the local time zone', () => {
    expect(formatCellNumber(45000, 'yyyy-mm-dd', undefined)).toBe('2023-03-15');
    expect(formatCellNumber(45000, 'm/d/yyyy', undefined)).toBe('3/15/2023');
    expect(formatCellNumber(45000, 'mmm d', undefined)).toBe('Mar 15');
    expect(formatCellNumber(45000, 'dddd', undefined)).toBe('Wednesday');
    expect(formatCellNumber(45000, 'aaaa', undefined)).toBe('星期三');
    expect(formatCellNumber(45366, 'yyyy"年"m"月"d"日"', undefined)).toBe('2024年3月15日');
  });

  it('tells minutes from months by their neighbours', () => {
    expect(formatCellNumber(0.75, 'h:mm', undefined)).toBe('18:00');
    expect(formatCellNumber(0.75, 'h:mm AM/PM', undefined)).toBe('6:00 PM');
    expect(formatCellNumber(90 / 86400, 'mm:ss', undefined)).toBe('01:30');
    expect(formatCellNumber(45000.5, 'yyyy-mm-dd hh:mm:ss', undefined)).toBe('2023-03-15 12:00:00');
  });

  it('uses the built-in formats when a cell has no custom one', () => {
    expect(formatCellNumber(45000, undefined, 14)).toBe('2023-03-15');
    expect(formatCellNumber(45000.75, undefined, 22)).toBe('2023-03-15 18:00');
    expect(formatCellNumber(0.256, undefined, 10)).toBe('25.60%');
    expect(formatCellNumber(1234.5, undefined, 4)).toBe('1,234.50');
  });

  it('knows the 1900 leap-year quirk and the 1904 date system', () => {
    expect(formatCellNumber(1, 'yyyy-mm-dd', undefined)).toBe('1900-01-01');
    expect(formatCellNumber(59, 'yyyy-mm-dd', undefined)).toBe('1900-02-28');
    expect(formatCellNumber(61, 'yyyy-mm-dd', undefined)).toBe('1900-03-01');
    expect(formatCellNumber(0, 'yyyy-mm-dd', undefined, true)).toBe('1904-01-01');
  });

  it('detects which formats are dates', () => {
    expect(isDateFormat(undefined, 14)).toBe(true);
    expect(isDateFormat('yyyy"年"m"月"', undefined)).toBe(true);
    expect(isDateFormat('0.00', undefined)).toBe(false);
    expect(isDateFormat('General', undefined)).toBe(false);
    expect(isDateFormat('"d"0', undefined)).toBe(false);
  });
});
