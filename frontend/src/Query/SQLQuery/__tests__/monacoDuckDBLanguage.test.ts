import { describe, expect, it, vi } from 'vitest';
import {
  DUCKDB_BUILTIN_FUNCTIONS,
  DUCKDB_KEYWORDS,
  DUCKDB_LANGUAGE_CONFIGURATION,
  DUCKDB_MONACO_LANGUAGE_ID,
  DUCKDB_MONARCH_LANGUAGE,
  DUCKDB_TYPES,
  registerDuckDBLanguage,
} from '../monacoDuckDBLanguage';

describe('monacoDuckDBLanguage', () => {
  it('uses the expected DuckDB language id and comment/word configuration', () => {
    expect(DUCKDB_MONACO_LANGUAGE_ID).toBe('duckdb-sql');
    expect(DUCKDB_LANGUAGE_CONFIGURATION.comments).toEqual({
      lineComment: '--',
      blockComment: ['/*', '*/'],
    });

    const wordPattern = DUCKDB_LANGUAGE_CONFIGURATION.wordPattern;
    expect(wordPattern).toBeInstanceOf(RegExp);
    const flags = wordPattern!.flags.includes('g') ? wordPattern!.flags : `${wordPattern!.flags}g`;
    const re = new RegExp(wordPattern!.source, flags);
    const matches = 'SELECT 科目余额表, order_total_2026 FROM "tbl"'.match(re);
    expect(matches).toEqual(['SELECT', '科目余额表', 'order_total_2026', 'FROM', '"tbl"']);
  });

  it('includes DuckDB 2.0 keywords, types, and functions without ANY colliding in types', () => {
    expect(DUCKDB_KEYWORDS).toContain('SELECT');
    expect(DUCKDB_KEYWORDS).toContain('QUALIFY');
    expect(DUCKDB_KEYWORDS).toContain('PIVOT');
    expect(DUCKDB_KEYWORDS).toContain('UNPIVOT');
    expect(DUCKDB_KEYWORDS).toContain('ASOF');
    expect(DUCKDB_KEYWORDS).toContain('ANY');

    expect(DUCKDB_TYPES).toContain('DECIMAL');
    expect(DUCKDB_TYPES).toContain('BIGINT');
    expect(DUCKDB_TYPES).toContain('VARCHAR');
    expect(DUCKDB_TYPES).toContain('HUGEINT');
    expect(DUCKDB_TYPES).not.toContain('ANY');

    expect(DUCKDB_BUILTIN_FUNCTIONS.length).toBeGreaterThan(0);
    expect(DUCKDB_BUILTIN_FUNCTIONS.map((fn) => fn.toLowerCase())).toContain('read_parquet');
  });

  it('defines case-insensitive Monarch rules with call-site lookahead, $$ strings, and nested comments', () => {
    expect(DUCKDB_MONARCH_LANGUAGE.ignoreCase).toBe(true);

    const rootRules = DUCKDB_MONARCH_LANGUAGE.tokenizer.root;
    const allSources: string[] = [];
    for (const rules of Object.values(DUCKDB_MONARCH_LANGUAGE.tokenizer)) {
      for (const rule of rules) {
        if (Array.isArray(rule) && rule[0] instanceof RegExp) {
          allSources.push(rule[0].source);
        }
      }
    }

    expect(rootRules.length).toBeGreaterThan(0);
    expect(allSources).toContain('\\$\\$');
    expect(allSources).toContain('\\/\\*');
    expect(allSources).toContain('\\*\\/');
    // Call-site rule (e.g. COUNT(...), YEAR(...), COALESCE(...)) precedes bare-word identifier lookup
    const serializedRoot = rootRules
      .map((rule) => (Array.isArray(rule) && rule[0] instanceof RegExp ? rule[0].source : JSON.stringify(rule)))
      .join('\n');
    expect(serializedRoot).toContain('(?=\\s*\\()');
    expect(DUCKDB_MONARCH_LANGUAGE.keywords).toContain('ANY');
  });

  it('registers the DuckDB language idempotently', () => {
    const registered: Array<{ id: string; aliases?: string[] }> = [];
    const register = vi.fn((lang: { id: string; aliases?: string[] }) => {
      registered.push(lang);
    });
    const setLanguageConfiguration = vi.fn();
    const setMonarchTokensProvider = vi.fn();

    const mockMonaco = {
      languages: {
        getLanguages: vi.fn(() => registered),
        register,
        setLanguageConfiguration,
        setMonarchTokensProvider,
      },
    };

    registerDuckDBLanguage(mockMonaco as never);
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({ id: DUCKDB_MONACO_LANGUAGE_ID })
    );
    expect(setLanguageConfiguration).toHaveBeenCalledTimes(1);
    expect(setLanguageConfiguration).toHaveBeenCalledWith(
      DUCKDB_MONACO_LANGUAGE_ID,
      DUCKDB_LANGUAGE_CONFIGURATION
    );
    expect(setMonarchTokensProvider).toHaveBeenCalledTimes(1);
    expect(setMonarchTokensProvider).toHaveBeenCalledWith(
      DUCKDB_MONACO_LANGUAGE_ID,
      DUCKDB_MONARCH_LANGUAGE
    );

    // Second invocation skips duplicate registration
    registerDuckDBLanguage(mockMonaco as never);
    expect(register).toHaveBeenCalledTimes(1);
    expect(setLanguageConfiguration).toHaveBeenCalledTimes(1);
    expect(setMonarchTokensProvider).toHaveBeenCalledTimes(1);
  });
});
