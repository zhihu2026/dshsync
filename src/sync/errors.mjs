export class SyncError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

const VAULT_CODES = {
  AUTH: { code: 'permission', message: '服务器拒绝了身份验证，请检查 WebDAV 账号。' },
  FORBIDDEN: { code: 'permission', message: '没有权限访问该同步目录。' },
  NETWORK: { code: 'network', message: '网络故障，无法连接同步服务器。', retryable: true },
  TIMEOUT: { code: 'network', message: '连接同步服务器超时。', retryable: true },
  UNSUPPORTED_CONDITIONAL_WRITES: {
    code: 'conditional-write-unsupported',
    message: '服务器不支持同步所需的条件写入，已停止以避免覆盖。',
  },
  PROBE_CLEANUP_FAILED: {
    code: 'probe-cleanup-failed',
    message: '无法确认服务器上的本机探针文件已清理。已保留待清理记录，连接和权限恢复后可重试。',
    retryable: true,
  },
  INVALID_HEAD: { code: 'head-invalid', message: '服务器上的同步指针无效，需要显式修复。' },
  HEAD_NOT_INVALID: { code: 'head-valid', message: '服务器同步指针正常，不允许上传修复。' },
  HEAD_CONFLICT: { code: 'remote-changed', message: '服务器同步指针在修复过程中被其他设备修改。' },
  HEAD_VERSION_UNSUPPORTED: {
    code: 'head-version-unsupported',
    message: '服务器同步指针来自不受支持的版本，已停止。',
  },
  REVISION_TOO_LARGE: { code: 'snapshot-too-large', message: '快照超过服务器允许的大小。' },
  RESPONSE_TOO_LARGE: { code: 'snapshot-too-large', message: '服务器响应超过允许的大小。' },
  REVISION_NOT_FOUND: { code: 'base-revision-missing', message: '缺少上次同步的快照修订。' },
  REVISION_INTEGRITY: { code: 'remote-data-invalid', message: '服务器快照内容与修订标识不一致。' },
  REVISION_COLLISION: { code: 'remote-data-invalid', message: '服务器修订对象内容冲突。' },
  MISSING_ETAG: { code: 'etag-unavailable', message: '服务器未提供同步所需的强 ETag。' },
  WRITE_OUTCOME_UNKNOWN: { code: 'write-unknown', message: '写入结果无法确认，已保留为待核对。' },
  DAV_DISCOVERY_INVALID: { code: 'remote-data-invalid', message: '服务器目录响应无法解析。' },
  INVALID_VAULT_ID: { code: 'invalid-config', message: '同步目录标识无效。' },
  INVALID_DEVICE_ID: { code: 'invalid-config', message: '设备标识无效。' },
  INVALID_OPTION: { code: 'invalid-config', message: '同步配置不完整。' },
  DEVICE_ID_REQUIRED: { code: 'invalid-config', message: '缺少设备标识。' },
};

const SEAL_CODES = {
  AUTH_FAILED: { code: 'passphrase', message: '口令不正确，无法解密服务器快照；本机未做任何修改。' },
  BAD_PASSPHRASE: { code: 'passphrase', message: '口令为空或过长；本机未做任何修改。' },
  PAYLOAD_TOO_LARGE: { code: 'snapshot-too-large', message: '快照超过支持的大小。' },
  UNSUPPORTED_ENVELOPE: { code: 'remote-data-invalid', message: '服务器快照格式不受支持。' },
};

const PEER_CODES = {
  PEER_NOT_PAIRED: { code: 'peer-untrusted', message: '设备尚未配对，不能登记同步记录。' },
  PEER_RECORD_UNTRUSTED: { code: 'peer-untrusted', message: '服务器上的设备记录无法通过认证。' },
  INVALID_DEVICE_ID: { code: 'peer-untrusted', message: '设备记录标识无效。' },
  INVALID_VAULT_ID: { code: 'peer-untrusted', message: '设备记录所属同步目录无效。' },
  INVALID_MAC: { code: 'passphrase', message: '口令无法验证设备记录；本机未做任何修改。' },
};

function lookup(table, error) {
  const entry = table[error.code];
  if (!entry) return null;
  return { ...entry, source: error.code, retryable: entry.retryable === true };
}

export function describeError(error) {
  if (error instanceof SyncError) {
    return { code: error.code, message: error.message, details: error.details ?? {}, retryable: false };
  }
  if (error === null || typeof error !== 'object') {
    return {
      code: 'unexpected',
      message: '同步操作失败。',
      details: { errorName: 'NonObjectError' },
      retryable: false,
    };
  }
  const mapped = lookup(VAULT_CODES, error)
    ?? lookup(SEAL_CODES, error)
    ?? lookup(PEER_CODES, error);
  if (mapped) return mapped;
  if (error.name === 'PlanInputError') {
    return {
      code: 'invalid-plan',
      message: `同步计划输入无效：${error.message}`,
      details: { reason: error.code ?? null },
      retryable: false,
    };
  }
  if (error.name === 'SnapshotError' || error.name === 'ZipError') {
    return {
      code: 'snapshot-invalid',
      message: `快照内容无效：${error.message}`,
      details: { reason: error.code ?? null },
      retryable: false,
    };
  }
  return {
    code: 'unexpected',
    message: '同步操作失败。',
    details: {
      errorName: error.name ?? null,
      errorCode: error.code ?? null,
      ...(process.env.DSH_DEBUG === '1' ? { stack: error.stack } : {}),
    },
    retryable: false,
  };
}

export function throwSync(code, message, details = {}) {
  throw new SyncError(code, message, details);
}
