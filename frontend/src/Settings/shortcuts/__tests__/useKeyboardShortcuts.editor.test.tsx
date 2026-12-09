/** Regression 2026-10-13: the AI shortcut must work while editing SQL, without enabling other input shortcuts. */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';
vi.mock('../ShortcutContext', async () => {
  const { createContext } = await import('react');
  return { default: createContext({ isLoading: false,
    shortcuts: { toggleAiPanel: { shortcut: 'Cmd+L' }, navigateDataSource: { shortcut: 'Cmd+D' } },
  }) };
});
function Editor({
  ai,
  navigate,
  containerClass = 'cm-editor',
}: {
  ai: () => void;
  navigate: () => void;
  containerClass?: string;
}) {
  useKeyboardShortcuts({ toggleAiPanel: ai, navigateDataSource: navigate });
  return (
    <>
      <div className={containerClass}>
        <textarea aria-label="SQL editor" />
      </div>
      <input aria-label="Connection name" />
    </>
  );
}
describe('AI shortcut in the SQL editor', () => {
  beforeEach(() => { vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel'); });
  afterEach(() => vi.restoreAllMocks());
  it.each(['cm-editor', 'monaco-editor'])(
    'opens AI in %s but keeps navigation shortcuts suppressed while typing',
    (containerClass) => {
      const ai = vi.fn();
      const navigate = vi.fn();
      render(<Editor ai={ai} navigate={navigate} containerClass={containerClass} />);
      const editor = screen.getByLabelText('SQL editor');
      editor.focus();
      fireEvent.keyDown(editor, { key: 'l', metaKey: true });
      expect(ai).toHaveBeenCalledOnce();
      fireEvent.keyDown(editor, { key: 'd', metaKey: true });
      expect(navigate).not.toHaveBeenCalled();
    }
  );
  it('does not intercept the shortcut in an ordinary form input', () => {
    const ai = vi.fn(); render(<Editor ai={ai} navigate={vi.fn()} />);
    const input = screen.getByLabelText('Connection name'); input.focus();
    fireEvent.keyDown(input, { key: 'l', metaKey: true });
    expect(ai).not.toHaveBeenCalled();
  });
  it('suppresses navigation shortcuts on Monaco Chromium native-edit-context surface while allowing AI shortcut', () => {
    const ai = vi.fn();
    const navigate = vi.fn();
    function NativeEditContextEditor() {
      useKeyboardShortcuts({ toggleAiPanel: ai, navigateDataSource: navigate });
      return (
        <div className="monaco-editor">
          <div className="native-edit-context" tabIndex={0} role="textbox" aria-label="Monaco EditContext" />
        </div>
      );
    }
    render(<NativeEditContextEditor />);
    const surface = screen.getByLabelText('Monaco EditContext');
    surface.focus();
    fireEvent.keyDown(surface, { key: 'd', metaKey: true });
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.keyDown(surface, { key: 'l', metaKey: true });
    expect(ai).toHaveBeenCalledOnce();
  });
});
