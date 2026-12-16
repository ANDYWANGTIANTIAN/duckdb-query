/**
 * API Module - Public Exports
 *
 * This module provides typed API utilities as modular replacements for apiClient.js.
 * All API functions are now organized by domain with full TypeScript support.
 *
 * @example
 * import {
 *   executeDuckDBSQL,
 *   listDatabaseConnections,
 *   listConnectionSchemas,
 *   extractMessage,
 *   extractMessageCode,
 *   type ColumnInfo,
 *   type ApiError,
 * } from '@/api';
 */

// ==================== Client & Core ====================
export {
    apiClient,
    uploadClient,
    baseURL,
    setFederatedQueryTimeout,
    getFederatedQueryTimeout,
    extractMessage,
    extractMessageCode,
    getApiErrorCode,
    normalizeResponse,
    handleApiError,
    isStandardSuccess,
    isStandardList,
    isStandardError,
    type ApiError,
} from './client';

// ==================== Types ====================
export * from './types';
export * from './quackApi';

// ==================== Query API ====================
export {
    executeDuckDBSQL,
    executeFederatedQuery,
    saveQueryToDuckDB,
    cancelSyncQuery,
    autocompleteDuckDBSQL,
    parseFederatedQueryError,
    toAttachDatabasesPayload,
    type ExecuteQueryOptions,
    type FederatedQueryOptions,
    type FederatedQueryError,
    type AttachDatabasePayload,
    type SQLAutocompleteColumnPreview,
    type SQLAutocompleteSuggestion,
    type SQLAutocompleteResponse,
    type SQLAutocompleteRequestOptions,
} from './queryApi';

// ==================== Join Query API ====================
export {
    performJoinQuery,
    type JoinQueryPerformRequest,
    type JoinQueryPerformResult,
    type JoinQueryDataSource,
    type JoinQueryJoin,
    type JoinQueryCondition,
    type JoinQueryAttachDatabase,
} from './joinQueryApi';

// ==================== Data Source API ====================
export {
    listDatabaseConnections,
    listDatabaseDataSourcesRaw,
    getDatabaseConnection,
    createDatabaseConnection,
    updateDatabaseConnection,
    deleteDatabaseConnection,
    testDatabaseConnection,
    testConnection,
    refreshDatabaseConnection,
    listAllDataSources,
    listDatabaseDataSources,
    listFileDataSources,
    type CreateConnectionRequest,
    type UpdateConnectionRequest,
    type DataSourceFilter,
    type RawDatabaseDataSourceItem,
} from './dataSourceApi';

// ==================== Upload API (subset of file API) ====================
export {
    uploadFile,
    uploadFileEnhanced,
    uploadFileAuto,
    uploadFileChunked,
    initChunkedUpload,
    uploadChunk,
    completeChunkedUpload,
    cancelChunkedUpload,
    CHUNKED_UPLOAD_THRESHOLD_BYTES,
} from './uploadApi';

// ==================== File API ====================
export {
    readFromUrl,
    getUrlInfo,
    inspectExcelSheets,
    importExcelSheets,
    getServerMounts,
    browseServerDirectory,
    importServerFile,
    inspectServerExcelSheets,
    importServerExcelSheets,
    pasteData,
    type FileImportMode,
    type UploadOptions,
    type UrlImportOptions,
    type ExcelSheet,
    type ExcelImportPayload,
    type ServerMount,
    type ServerFileItem,
    type ServerExcelSheet,
    type ServerExcelInspectResponse,
    type ServerExcelSheetConfig,
    type ServerExcelImportResponse,
    type PasteDataRequest,
    type PasteDataResponse,
} from './fileApi';

// ==================== Async Task API ====================
export {
    listAsyncTasks,
    getAsyncTask,
    submitAsyncQuery,
    cancelAsyncTask,
    retryAsyncTask,
    getAsyncDownloadUrl,
    exportAsyncResultToPath,
    type AsyncExportToPathOptions,
    type AsyncExportToPathResult,
    getConnectionPoolStatus,
    resetConnectionPool,
    getErrorStatistics,
    clearOldErrors,
    type ListTasksOptions,
    type ListTasksResponse,
    type AsyncDownloadFormat,
    type DownloadOptions,
  moveQueryToBackground,
  getBackgroundQueryResult,
} from './asyncTaskApi';

// ==================== Table API ====================
export {
    getDuckDBTables,
    fetchDuckDBTableSummaries,
    getDuckDBTableDetail,
    getDuckDBTableStructure,
    getExternalTableStructure,
    getDuckDBTableOverview,
    getExternalTableOverview,
    type TableStructure,
    deleteDuckDBTable,
    refreshDuckDBTableMetadata,
    getExternalTableDetail,
} from './tableApi';

// ==================== Database schemas (external connections) ====================
export {
    listConnectionSchemas,
    listSchemaTablesForConnection,
    listConnectionTablesFlat,
    type ConnectionSchemaItem,
    type ConnectionTableItem,
    type ExternalTableDetailsPayload,
} from './databaseSchemasApi';

// ==================== Settings (shortcuts) ====================
export {
    fetchShortcutsConfig,
    updateShortcutSetting,
    resetShortcutsSetting,
    type ShortcutRecordApi,
    type ShortcutsConfigPayload,
} from './settingsShortcutsApi';

// ==================== Set Operations API ====================
export {
    generateSetOperation,
    previewSetOperation,
    validateSetOperation,
    executeSetOperation,
    simpleUnionSetOperation,
    type SetOperationTypeApi,
    type SetOperationConfigPayload,
    type SetOperationRequestPayload,
    type SetOperationGenerateResult,
    type SetOperationPreviewResult,
    type SetOperationValidateResult,
    type SetOperationExecuteResult,
    type SimpleUnionSetOperationPayload,
    type SimpleUnionSetOperationResult,
} from './setOperationsApi';

// ==================== Pivot API & SQL Favorites ====================
export {
    generatePivotQuery,
    previewPivotQuery,
    listSqlFavorites,
    getSqlFavorite,
    createSqlFavorite,
    updateSqlFavorite,
    deleteSqlFavorite,
    incrementFavoriteUsage,
    getAppConfig,
    type AppConfigResponse,
} from './pivotQueryApi';
export {
    inferColumnCast,
    type InferCastResult,
    type InferCastReason,
    type InferColumnCastPayload,
} from './columnAnalysisApi';
export * from './columnInsightsApi';

// ==================== AI API ====================
export {
    getAiSettings,
    saveAiSettings,
    testProvider,
    type AiEngineType,
    type AiProviderType,
    type AiProvider,
    type AiFeatureCfg,
    type AiSettings,
} from './aiApi';

// ==================== Pi Plugin & AI Skills API ====================
export {
    getPiPluginStatus,
    installPiPlugin,
    importPiPluginArchive,
    getPiInstallProgress,
    verifyPiPlugin,
    uninstallPiPlugin,
    listAiSkills,
    type PiInstallPhase,
    type PiPluginStatus,
    type PiInstallPayload,
    type PiInstallStartResult,
    type PiInstallProgress,
    type PiVerifyResult,
    type PiUninstallResult,
    type AiSkillItem,
} from './aiPluginApi';

// ==================== Unified Agent API ====================
export {
    streamAgent,
    runAgent,
    sendAgentUiResponse,
    listAiSessions,
    getAiSession,
    forkAiSession,
    deleteAiSession,
    AgentSseParser,
    type AgentMode,
    type AgentRequest,
    type AgentContext,
    type AgentWorkbenchTab,
    type AgentReferencedTable,
    type AgentScopePayload,
    type AgentSelectionContext,
    type AgentLastExecutionColumn,
    type AgentLastExecutionContext,
    type AgentChartSpec,
    type AgentEvent,
    type AgentMessage,
    type AgentRunResult,
    type AgentUiResponsePayload,
    type AgentUiResponseResult,
    type AiSessionSummary,
    type AiSessionEntry,
    type AiSessionDetail,
    type DataQaResult,
    type AgentLimitsInfo,
} from './agentApi';

// ==================== DuckDB Capability Contract ====================
export {
    getDuckDBCapabilities,
    type CapabilityStatus,
    type CapabilitySurface,
    type DuckDBExtensionIdentity,
    type DuckDBFeatureCapability,
    type DuckDBCapabilityContract,
} from './capabilitiesApi';

// ==================== Engine Compat API ====================
export {
    getEngineCompat,
    saveEngineCompat,
    type EngineCompatFlags,
} from './engineCompatApi';

// ==================== DuckDB Extensions API ====================
export {
    listDuckDBExtensions,
    installDuckDBExtension,
    getDuckDBExtensionInstallStatus,
    type ExtensionCategory,
    type DuckDBExtensionItem,
    type ExtensionInstallPhase,
    type ExtensionInstallStatus,
} from './extensionsApi';

// ==================== DuckDB Storage Upgrade API ====================
export {
    getStorageUpgradeStatus,
    scheduleStorageUpgrade,
    type StorageDatabaseStatus,
    type StorageUpgradeReport,
    type StorageUpgradeStatus,
} from './storageUpgradeApi';

export { inspectStorageBackup, openStorageBackup, getResourceBudget,
    type BackupInspection, type ResourceBudget } from './storageUpgradeApi';

// ==================== Query Result Export API ====================
export {
    exportQueryResults,
    getQueryExportDownloadUrl,
    saveQueryExportToPath,
    type ExcelSheetExportSpec,
    type QueryResultExportPayload,
    type QueryResultExportResult,
    type QueryExportSaveToPathResult,
} from './queryExportApi';
