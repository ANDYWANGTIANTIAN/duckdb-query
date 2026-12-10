/**
 * 100% 本地离线 Monaco Editor 初始化入口。
 * - 使用 Vite 原生 ?worker 打包本地 editor.worker，禁止任何外部 CDN 请求。
 * - 仅导入 Monaco 核心编辑器与 VS Code 交互特性（注释/多光标/查找替换/折叠/括号匹配等），
 *   不加载 70+ 无关语言语法与 CSS/HTML/JSON/TS 独立语言 Worker。
 */
import 'monaco-editor/features/register.all';
import 'monaco-editor/editor/contrib/suggest/browser/suggestController';
import 'monaco-editor/editor/contrib/gotoError/browser/markerSelectionStatus';
import 'monaco-editor/editor/contrib/dropOrPasteInto/browser/copyPasteContribution';
import 'monaco-editor/editor/contrib/caretOperations/browser/caretOperations';
import 'monaco-editor/editor/browser/coreCommands';
import 'monaco-editor/editor/common/standaloneStrings';
import * as monaco from 'monaco-editor/editor/editor.api';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';

import { registerDuckDBCompletionProvider } from './monacoDuckDBCompletion';
import { registerDuckDBFormattingProviders } from './monacoDuckDBFormatter';
import { registerDuckDBLanguage } from './monacoDuckDBLanguage';
import { resolveEditorFontFamily, syncMonacoTheme } from './monacoDuckDBTheme';
import { ensureMonacoFontsSynced } from './monacoFontSync';
import { getSqlEditorIsDarkMode } from './useSqlEditorDarkMode';

export type MonacoApi = typeof monaco;

let initialized = false;

function ensureMonacoEnvironment(): void {
  const scope = globalThis as typeof globalThis & {
    MonacoEnvironment?: {
      getWorker: (_moduleId: string, _label: string) => Worker;
    };
  };
  if (!scope.MonacoEnvironment) {
    scope.MonacoEnvironment = {
      getWorker: () => new EditorWorker(),
    };
  }
}

export function getMonaco(): MonacoApi {
  if (!initialized) {
    ensureMonacoEnvironment();
    registerDuckDBLanguage(monaco);
    registerDuckDBCompletionProvider(monaco);
    registerDuckDBFormattingProviders(monaco);
    syncMonacoTheme(monaco, getSqlEditorIsDarkMode());
    ensureMonacoFontsSynced(monaco, {
      fontFamily: resolveEditorFontFamily(),
      fontSize: 13,
    });
    initialized = true;
  }
  return monaco;
}
