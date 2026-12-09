import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const diffMock = vi.hoisted(() => {
  const disposeEditor = vi.fn();
  const createdModels: Array<{ value: string; language: string; dispose: ReturnType<typeof vi.fn> }> = [];
  let lastOptions: Record<string, unknown> | null = null;

  const createModel = vi.fn((value: string, language: string) => {
    const model = { value, language, dispose: vi.fn() };
    createdModels.push(model);
    return model;
  });

  const createDiffEditor = vi.fn((host: HTMLElement, options: Record<string, unknown>) => {
    lastOptions = options;
    const originalDom = document.createElement('div');
    const modifiedDom = document.createElement('div');
    host.appendChild(originalDom);
    host.appendChild(modifiedDom);
    return {
      setModel: vi.fn(({ original, modified }: { original: { value: string }; modified: { value: string } }) => {
        originalDom.textContent = original.value;
        modifiedDom.textContent = modified.value;
      }),
      getOriginalEditor: () => ({ getDomNode: () => originalDom }),
      getModifiedEditor: () => ({ getDomNode: () => modifiedDom }),
      dispose: disposeEditor,
    };
  });

  return {
    monaco: {
      editor: {
        createModel,
        createDiffEditor,
        defineTheme: vi.fn(),
        setTheme: vi.fn(),
      },
    },
    disposeEditor,
    createdModels,
    getLastOptions: () => lastOptions,
    reset: () => {
      disposeEditor.mockClear();
      createModel.mockClear();
      createDiffEditor.mockClear();
      createdModels.length = 0;
      lastOptions = null;
    },
  };
});

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../monacoSetup', () => ({ getMonaco: () => diffMock.monaco }));

import { SQLChangePreviewDialog } from '../SQLChangePreviewDialog';

beforeEach(() => diffMock.reset());
afterEach(cleanup);

it('mounts read-only Monaco diff editor with DuckDB models and cancels without applying', async () => {
  const apply = vi.fn();
  const cancel = vi.fn();
  const { unmount } = render(
    <SQLChangePreviewDialog
      beforeSql="SELECT 42"
      afterSql="SELECT 43"
      targetLabel="SQL 1"
      stale={false}
      targetClosed={false}
      onCancel={cancel}
      onApply={apply}
    />
  );

  await waitFor(() =>
    expect(screen.getByLabelText('query.ai.changePreview.before')).toHaveTextContent('SELECT 42')
  );
  expect(screen.getByLabelText('query.ai.changePreview.after')).toHaveTextContent('SELECT 43');
  expect(diffMock.getLastOptions()).toMatchObject({
    readOnly: true,
    originalEditable: false,
    renderSideBySide: true,
  });
  expect(diffMock.createdModels.map((m) => m.language)).toEqual(['duckdb-sql', 'duckdb-sql']);

  fireEvent.click(screen.getByText('actions.cancel'));
  expect(cancel).toHaveBeenCalledOnce();
  expect(apply).not.toHaveBeenCalled();

  unmount();
  expect(diffMock.disposeEditor).toHaveBeenCalledOnce();
  expect(diffMock.createdModels[0].dispose).toHaveBeenCalledOnce();
  expect(diffMock.createdModels[1].dispose).toHaveBeenCalledOnce();
});
