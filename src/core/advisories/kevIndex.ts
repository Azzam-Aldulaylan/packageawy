import { isRecord } from '../validation.js';
import { normalizedIdentifier } from './identifiers.js';

export interface KevIndex {
  releasedAt: string;
  dates: Readonly<Record<string, string>>;
  aliases: Readonly<Record<string, string>>;
}

function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function isIdentifier(type: 'CVE' | 'GHSA', value: string): boolean {
  return normalizedIdentifier(type, value)?.value === value;
}

function isReleaseTime(value: unknown): value is string {
  return typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/.test(value) &&
    isDate(value.slice(0, 10));
}

export function parseKevIndex(body: string): KevIndex {
  const raw: unknown = JSON.parse(body);
  if (!isRecord(raw)) throw new Error('Invalid CISA catalog');
  const released = raw['dateReleased'];
  const entries = raw['vulnerabilities'];
  if (
    !isReleaseTime(released) ||
    !Array.isArray(entries) || raw['count'] !== entries.length
  ) throw new Error('Invalid CISA catalog header');

  const dates: Record<string, string> = {};
  const aliases: Record<string, string> = {};
  for (const entry of entries) {
    if (!isRecord(entry)) throw new Error('Invalid CISA catalog entry');
    const cve = entry['cveID'];
    const date = entry['dateAdded'];
    if (typeof cve !== 'string' || !isIdentifier('CVE', cve) || !isDate(date) || dates[cve] !== undefined) {
      throw new Error('Invalid CISA catalog entry');
    }
    dates[cve] = date;
    if (typeof entry['notes'] !== 'string') continue;
    for (const ghsa of entry['notes'].match(/\bGHSA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}\b/gi) ?? []) {
      aliases[ghsa.toUpperCase()] ??= cve;
    }
  }
  return { releasedAt: released, dates, aliases };
}

export function isKevIndex(raw: unknown): raw is KevIndex {
  if (!isRecord(raw) || !isReleaseTime(raw['releasedAt'])) return false;
  const dates = raw['dates'];
  const aliases = raw['aliases'];
  return isRecord(dates) && isRecord(aliases) &&
    Object.entries(dates).every(([cve, date]) => isIdentifier('CVE', cve) && isDate(date)) &&
    Object.entries(aliases).every(([ghsa, cve]) =>
      isIdentifier('GHSA', ghsa) && typeof cve === 'string' && Object.hasOwn(dates, cve));
}
