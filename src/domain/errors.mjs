// 领域错误：所有违反现场规则的办理都用 DomainError，节点层转成结构化回执，不抛崩进程。
export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code, message, details) {
  throw new DomainError(code, message, details);
}

export function isDomainError(value) {
  return value instanceof DomainError;
}
