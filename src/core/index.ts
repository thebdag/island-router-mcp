/**
 * Island Router core — shared actions for MCP and AXI CLI.
 * Prefer this layer for new router capabilities; adapt at the surface.
 * MCP progressive discovery lives in actionCatalog.ts.
 */

export {
  closeAllSessions,
  configureSessionPool,
  deviceLockKey,
  sessionPoolEnabledFromEnv,
  withDeviceLock,
  withSession,
  type SessionPoolOptions,
} from "./session.js";
export {
  configureRouterLock,
  lockFileName,
  RouterBusyError,
  withRouterLock,
  type RouterLockHolder,
  type RouterLockOptions,
} from "./routerLock.js";
export {
  validateMac,
  validateIp,
  validateSafe,
  validateDomain,
  requireParam,
  validateVlanId,
  validateInterfaceName,
  validateCidr,
  validateDhcpScope,
} from "./validate.js";
export { SYSLOG_LEVEL_NAMES } from "./syslog.js";
export {
  QUERY_ACTIONS,
  type QueryAction,
  type QueryParams,
  dispatchQuery,
  queryStatus,
  queryInterfaces,
  queryNeighbors,
  queryRoutes,
  queryLogs,
  queryConfig,
  queryConfigDiff,
  queryVpns,
  queryDhcpReservations,
  querySpeedtest,
  queryHistory,
  queryNtp,
  queryDnsRedirects,
  queryCommand,
  queryPing,
  queryVlans,
  querySubscribers,
  queryAudit,
  queryFirmwareSnapshot,
} from "./query.js";
export {
  buildDeterministicRemediationPlan,
  collectDeviceAuditSnapshot,
  computeConfigDrift,
  evaluateDeviceCompliance,
  extractVpnPeers,
  normalizeConfigLines,
  type ConfigDriftResult,
  type DeviceAuditResult,
  type DeviceAuditSnapshot,
  type DeviceComplianceCheck,
  type FleetAuditReport,
  type FleetCompliancePolicy,
  type RemediationStep,
} from "./fleet.js";
export {
  buildDeterministicUpgradeRunbook,
  captureFirmwareSnapshot,
  diffFirmwareSnapshots,
  type DeterministicUpgradeRunbook,
  type FirmwareDeviceSnapshot,
  type FirmwareSnapshotDiff,
} from "./firmware.js";
export {
  ACTION_CATALOG,
  ActionCatalogError,
  describeAction,
  formatActionError,
  formatDescribe,
  listActions,
  pickActionParams,
  type ActionErrorPayload,
  type ActionKind,
  type ActionSpec,
  type CompactAction,
  type ListActionsResult,
} from "./actionCatalog.js";
export {
  auditWriteAttempt,
  configureAuditSink,
  currentAuditAction,
  describeAuditDestination,
  markDenied,
  redactParams,
  redactString,
  resolveAuditLogPath,
  writeAuditRecord,
  type AuditAttempt,
  type AuditRecord,
  type AuditSink,
  type AuditStatus,
  type AuditSurface,
} from "./audit.js";
export { assertWritesAllowed, isReadOnlyMode, ReadOnlyModeError } from "./readOnly.js";
export {
  assertCliSuccess,
  CliCommandError,
  findCliError,
  VlanPartialFailureError,
  type CliErrorContext,
} from "./cliErrors.js";
export {
  CONFIGURE_ACTIONS,
  type ConfigureAction,
  type ConfigureContext,
  type ConfigureParams,
  type CreateVlanOptions,
  dispatchConfigure,
  configAddDhcp,
  configRemoveDhcp,
  configSyslog,
  configRemoveSyslog,
  configHostname,
  configAutoUpdate,
  configUpdate,
  configClearUpdate,
  configLed,
  configTimezone,
  configNtp,
  configAddDnsRedirect,
  configRemoveDnsRedirect,
  configCreateVlan,
  configDeleteVlan,
} from "./configure.js";
