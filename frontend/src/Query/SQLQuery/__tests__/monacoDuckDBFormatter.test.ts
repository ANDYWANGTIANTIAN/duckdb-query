import { describe, expect, it, vi } from 'vitest';
import { DUCKDB_MONACO_LANGUAGE_ID } from '../monacoDuckDBLanguage';
import { registerDuckDBFormattingProviders } from '../monacoDuckDBFormatter';

describe('monacoDuckDBFormatter', () => {
  it('registers document and range formatting providers idempotently', () => {
    let docProvider: {
      provideDocumentFormattingEdits: (model: unknown) => Array<{ range: unknown; text: string }>;
    } | null = null;
    let rangeProvider: {
      provideDocumentRangeFormattingEdits: (
        model: unknown,
        range: unknown
      ) => Array<{ range: unknown; text: string }>;
    } | null = null;

    const registerDocumentFormattingEditProvider = vi.fn((_lang, provider) => {
      docProvider = provider;
      return { dispose: vi.fn() };
    });
    const registerDocumentRangeFormattingEditProvider = vi.fn((_lang, provider) => {
      rangeProvider = provider;
      return { dispose: vi.fn() };
    });

    const mockMonaco = {
      languages: {
        registerDocumentFormattingEditProvider,
        registerDocumentRangeFormattingEditProvider,
      },
    };

    registerDuckDBFormattingProviders(mockMonaco as never);
    registerDuckDBFormattingProviders(mockMonaco as never);

    expect(registerDocumentFormattingEditProvider).toHaveBeenCalledTimes(1);
    expect(registerDocumentFormattingEditProvider).toHaveBeenCalledWith(
      DUCKDB_MONACO_LANGUAGE_ID,
      expect.any(Object)
    );
    expect(registerDocumentRangeFormattingEditProvider).toHaveBeenCalledTimes(1);

    const fullRange = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 38 };
    const fullEdits = docProvider!.provideDocumentFormattingEdits({
      getValue: () => 'select a,b from trial_balance where x=1',
      getFullModelRange: () => fullRange,
    });
    expect(fullEdits).toHaveLength(1);
    expect(fullEdits[0].range).toEqual(fullRange);
    expect(fullEdits[0].text).toContain('SELECT');
    expect(fullEdits[0].text).toContain('FROM');
    expect(fullEdits[0].text).toContain('WHERE');

    // Empty / whitespace range yields no edits
    expect(
      rangeProvider!.provideDocumentRangeFormattingEdits(
        { getValueInRange: () => '   ' },
        { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 4 }
      )
    ).toEqual([]);

    // Range formatting formats only selected SQL
    const subRange = { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 16 };
    const rangeEdits = rangeProvider!.provideDocumentRangeFormattingEdits(
      { getValueInRange: () => 'select 1,2 from t' },
      subRange
    );
    expect(rangeEdits).toHaveLength(1);
    expect(rangeEdits[0].range).toEqual(subRange);
    expect(rangeEdits[0].text).toContain('SELECT');
  });
});
