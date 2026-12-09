import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiClient } from '../client';
import { autocompleteDuckDBSQL } from '../queryApi';

describe('autocompleteDuckDBSQL', () => {
  afterEach(() => vi.restoreAllMocks());

  it('posts sql, cursor_offset, limit and signal and normalizes standard success payload', async () => {
    const controller = new AbortController();
    const postSpy = vi.spyOn(apiClient, 'post').mockResolvedValue({
      status: 200,
      data: {
        success: true,
        messageCode: 'OPERATION_SUCCESS',
        message: 'Operation succeeded',
        timestamp: '2026-12-09T00:00:00Z',
        data: {
          items: [
            {
              suggestion: 'debit_amount',
              suggestion_start: 10,
              suggestion_type: 'column',
              extra_char: '',
              data_type: 'DECIMAL(18,2)',
              table_name: 'trial_balance',
              detail: 'DECIMAL(18,2) · trial_balance',
            },
          ],
          total: 1,
          cursor_offset: 13,
          available: true,
        },
      },
    } as never);

    const result = await autocompleteDuckDBSQL({
      sql: 'SELECT tb.deb',
      cursorOffset: 13,
      limit: 50,
      signal: controller.signal,
    });

    expect(postSpy).toHaveBeenCalledWith(
      '/api/duckdb/autocomplete',
      {
        sql: 'SELECT tb.deb',
        cursor_offset: 13,
        limit: 50,
      },
      { signal: controller.signal }
    );
    expect(result).toEqual({
      items: [
        {
          suggestion: 'debit_amount',
          suggestion_start: 10,
          suggestion_type: 'column',
          extra_char: '',
          data_type: 'DECIMAL(18,2)',
          table_name: 'trial_balance',
          detail: 'DECIMAL(18,2) · trial_balance',
        },
      ],
      total: 1,
      cursor_offset: 13,
      available: true,
    });
  });

  it('propagates request errors and cancellations without swallowing them', async () => {
    const abortErr = Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' });
    vi.spyOn(apiClient, 'post').mockRejectedValue(abortErr);

    await expect(autocompleteDuckDBSQL({ sql: 'SELECT 1' })).rejects.toMatchObject({
      code: 'ERR_CANCELED',
    });
  });
});
